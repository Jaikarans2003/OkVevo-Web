/**
 * Reset staging user data so QA can retest from scratch.
 *
 * Targets ONLY:
 *   - Supabase okvevo-staging (wnbaxrmnnnfmrquwgsac)
 *   - Firebase okvevo-testing
 *
 * Refuses okvevo-prod (radwdxigdywwdvizczho) and text2video-16cbf.
 * Never prints DATABASE_URL, passwords, or key material.
 *
 *   cd OkVevo-Web
 *   npx tsx scripts/reset-staging.ts
 *   OKVEVO_RESET_TARGET=staging npx tsx scripts/reset-staging.ts --apply
 *
 * Keeps the media prices, models and settings, and the test admin (sign-in and user row).
 *
 * Apply order (hard):
 *   1. Cancel Razorpay test subscriptions; stop here if one that can still charge is left
 *   2. Wait 10 minutes (late webhooks / resolvePayingWallet)
 *   3. TRUNCATE user-data tables; the kept tables must be the same before and after, else nothing is deleted
 *   4. Firebase Auth (keep l2-admin) + Storage deletes
 *   5. Ledger invariant = 0
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const STAGING_SUPABASE_REF = 'wnbaxrmnnnfmrquwgsac'
const STAGING_SUPABASE_HOST = `db.${STAGING_SUPABASE_REF}.supabase.co`
const PROD_SUPABASE_REF = 'radwdxigdywwdvizczho'
const STAGING_FIREBASE = 'okvevo-testing'
const PROD_FIREBASE = 'text2video-16cbf'
const KEEP_AUTH_EMAIL = 'l2-admin@okvevo.com'

/** Tables that hold per-user / runtime state — truncated on --apply. */
export const USER_DATA_TABLES = [
  'payments',
  'media_job_attempts',
  'media_settlements',
  'media_jobs',
  'media_soul_characters',
  'credit_transactions',
  'gateway_jobs',
  'fal_run_idempotency',
  'fal_queues',
  'spend_daily',
  'razorpay_webhook_events',
  'razorpay_subscriptions',
  'desktop_auth_codes',
  'drama_uploads',
  'upload_rate_limits',
  'fal_media_index',
  'cloned_voices',
  'contact_submissions',
  'ops_alerts',
  'audit_log',
  // org_invitations / invitations / departments dropped in code_join migration
  'join_codes',
  'join_rate_limits',
  'memberships',
  'billing_accounts',
  'organizations',
  'users',
] as const

/** Keep (never truncate): migration history + anything migrations seed as config. */
export const CONFIG_TABLES = [
  'media_models',
  'media_vendor_models',
  'media_prices',
  'media_pricing_settings',
  'media_pricing_audit_log', // who changed a price, and when
] as const

/** The folders this website writes. Everything else in the bucket is only listed, never deleted. */
const USER_STORAGE_PREFIXES = ['users/', 'drama-inputs/', 'media-outputs/'] as const

const ENDED = ['cancelled', 'completed', 'expired']

function loadEnv() {
  for (const file of ['.env.local', '.env', '.ops-billing-secrets.env'] as const) {
    try {
      process.loadEnvFile(file)
    } catch {
      // optional
    }
  }
}

function isApply(): boolean {
  return process.argv.includes('--apply')
}

function dbHost(url: string): string {
  try {
    return new URL(url.replace(/^postgres(ql)?:/i, 'http:')).hostname
  } catch {
    return ''
  }
}

function dbUser(url: string): string {
  try {
    return new URL(url.replace(/^postgres(ql)?:/i, 'http:')).username || ''
  } catch {
    return ''
  }
}

/** Direct host contains the staging ref, or exact STAGING_SUPABASE_HOST.
 *  Pooler (IPv4): username must be postgres.<staging-ref> and host must end
 *  in .pooler.supabase.com. Prod ref anywhere in the URL is refused. */
function isStagingDatabaseUrl(url: string): boolean {
  if (url.includes(PROD_SUPABASE_REF) || /okvevo-prod|text2video/i.test(url)) {
    return false
  }
  const host = dbHost(url)
  if (!host) return false
  if (host.includes(STAGING_SUPABASE_REF) || host === STAGING_SUPABASE_HOST) {
    return true
  }
  const user = dbUser(url)
  return (
    user === `postgres.${STAGING_SUPABASE_REF}` &&
    host.endsWith('.pooler.supabase.com')
  )
}

function assertStagingTargets(opts: {
  databaseUrl: string
  firebaseProjectId: string
  razorpayKeyId: string
}) {
  if (opts.databaseUrl.includes(PROD_SUPABASE_REF) || /okvevo-prod/i.test(opts.databaseUrl)) {
    throw new Error('refusing: DATABASE_URL points at okvevo-prod')
  }
  if (opts.firebaseProjectId === PROD_FIREBASE) {
    throw new Error(`refusing: Firebase project is ${PROD_FIREBASE}`)
  }
  if (!isStagingDatabaseUrl(opts.databaseUrl)) {
    const host = dbHost(opts.databaseUrl)
    throw new Error(
      `refusing: DATABASE_URL must be staging direct (${STAGING_SUPABASE_REF}) or pooler user postgres.${STAGING_SUPABASE_REF}; got host length ${host.length}`
    )
  }
  if (opts.firebaseProjectId !== STAGING_FIREBASE) {
    throw new Error(
      `refusing: Firebase project_id must be ${STAGING_FIREBASE} (got ${opts.firebaseProjectId || 'missing'})`
    )
  }
  if (!opts.razorpayKeyId.startsWith('rzp_test_')) {
    throw new Error('refusing: RAZORPAY_KEY_ID is not rzp_test_* (test mode only)')
  }
}

async function listPublicRelations(sql: import('postgres').ISql) {
  return sql`
    select c.relname as name,
           c.relkind as kind,
           coalesce(s.n_live_tup, 0)::bigint as estimate_rows
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_stat_user_tables s on s.relid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'v', 'p')
    order by c.relname
  `
}

async function exactCount(sql: import('postgres').ISql, table: string): Promise<number> {
  // Identifier only from our allow-lists / pg_class — never from argv.
  const rows = await sql.unsafe(`select count(*)::int as n from public.${table}`)
  return Number(rows[0]?.n ?? 0)
}

/** Row count and a fingerprint of the content of every kept table. */
async function keptTables(tx: import('postgres').ISql): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const t of CONFIG_TABLES) {
    const [r] = await tx.unsafe(`select count(*) || ' rows ' || coalesce(md5(string_agg(x::text, '' order by x::text)), '') as v from public.${t} x`)
    out[t] = String(r.v)
  }
  return out
}

/**
 * Empties the user-data tables and puts the test admin's user row back, in the caller's transaction.
 * Throws, so everything rolls back, when a table is in neither list, a kept table changed or something is left.
 */
export async function clearUserData(tx: import('postgres').TransactionSql): Promise<Record<string, string>> {
  const known = new Set<string>([...USER_DATA_TABLES, ...CONFIG_TABLES])
  const unknown = (await listPublicRelations(tx)).filter((r) => r.kind !== 'v' && !known.has(String(r.name)))
  if (unknown.length) throw new Error(`refusing: tables in neither list: ${unknown.map((r) => r.name).join(', ')}`)
  // Nobody (the price check timer) may write a kept table while we compare it.
  await tx.unsafe(`LOCK TABLE ${CONFIG_TABLES.map((t) => `public.${t}`).join(', ')} IN SHARE MODE`)
  const before = await keptTables(tx)
  const admin = await tx`select id, email, display_name, created_at from users where lower(email) = ${KEEP_AUTH_EMAIL}`
  // No CASCADE: a table we do not know about must stop this, not be emptied along with the rest.
  await tx.unsafe(`TRUNCATE ${USER_DATA_TABLES.map((t) => `public.${t}`).join(', ')} RESTART IDENTITY`)
  if (admin.length) await tx`insert into users ${tx(admin)}`
  for (const t of USER_DATA_TABLES) {
    const n = await exactCount(tx, t)
    if (n !== (t === 'users' ? admin.length : 0)) throw new Error(`refusing: ${t} still has ${n} rows`)
  }
  const after = await keptTables(tx)
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('refusing: a kept table changed')
  return after
}

type Sub = { id: string; status: string; plan_id: string }

/**
 * Every test subscription of our plans that has not ended, asked from Razorpay itself:
 * after an earlier reset our database no longer knows the older ones.
 */
async function liveSubscriptions(razorpay: import('razorpay'), ownIds: Set<string>) {
  const plans = new Set(readFileSync(path.join(import.meta.dirname, '..', 'apphosting.staging.yaml'), 'utf8').match(/plan_\w+/g))
  const all: Sub[] = []
  for (;;) {
    const page = (await razorpay.subscriptions.all({ count: 100, skip: all.length })) as unknown as { items: Sub[] }
    all.push(...page.items)
    if (page.items.length < 100) break
  }
  const live = all.filter((s) => !ENDED.includes(s.status))
  const ours = live.filter((s) => plans.has(s.plan_id) || ownIds.has(s.id))
  return { ours, others: live.length - ours.length }
}

const countBy = (list: string[]) => list.reduce<Record<string, number>>((o, k) => ({ ...o, [k]: (o[k] ?? 0) + 1 }), {})

async function main() {
  loadEnv()
  process.env.OKVEVO_ENV = 'staging'

  const apply = isApply()
  if (apply && process.env.OKVEVO_RESET_TARGET !== 'staging') {
    console.error('refusing --apply: set OKVEVO_RESET_TARGET=staging')
    process.exit(1)
  }

  const databaseUrl = (process.env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    console.error('missing DATABASE_URL (staging pooler / direct URL for okvevo-staging)')
    process.exit(1)
  }

  const key =
    process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FB_SERVICE_ACCOUNT_KEY || ''
  if (!key) {
    console.error('missing FIREBASE_SERVICE_ACCOUNT_KEY / FB_SERVICE_ACCOUNT_KEY')
    process.exit(1)
  }
  const sa = JSON.parse(Buffer.from(key, 'base64').toString('utf8')) as {
    project_id?: string
  }
  const firebaseProjectId =
    (sa.project_id || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  const razorpayKeyId = (process.env.RAZORPAY_KEY_ID || '').trim()
  const razorpayKeySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim()
  if (!razorpayKeySecret) {
    console.error('missing RAZORPAY_KEY_SECRET')
    process.exit(1)
  }

  assertStagingTargets({ databaseUrl, firebaseProjectId, razorpayKeyId })

  // Force client to use the validated URL (never log it).
  process.env.DATABASE_URL = databaseUrl
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = STAGING_FIREBASE

  const { sql } = await import('../src/lib/db/client')
  const { findLedgerMismatches } = await import('../src/lib/billing/ledgerInvariant')
  const { initializeApp, getApps, cert } = await import('firebase-admin/app')
  const { getAuth } = await import('firebase-admin/auth')
  const { getStorage } = await import('firebase-admin/storage')

  if (!getApps().length) {
    initializeApp({
      credential: cert(sa as never),
      projectId: STAGING_FIREBASE,
      storageBucket:
        process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
        `${STAGING_FIREBASE}.firebasestorage.app`,
    })
  }
  const auth = getAuth()
  const bucketName =
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
    `${STAGING_FIREBASE}.firebasestorage.app`
  const bucket = getStorage().bucket(bucketName)

  const relations = await listPublicRelations(sql)
  const userSet = new Set<string>(USER_DATA_TABLES)
  const configSet = new Set<string>(CONFIG_TABLES)

  const tableReport: Array<{
    name: string
    kind: string
    class: 'user data' | 'config' | 'view' | 'other'
    rows: number | null
  }> = []

  for (const rel of relations) {
    const name = String(rel.name)
    const kind = String(rel.kind)
    if (kind === 'v') {
      tableReport.push({ name, kind: 'view', class: 'view', rows: null })
      continue
    }
    if (userSet.has(name)) {
      tableReport.push({
        name,
        kind: 'table',
        class: 'user data',
        rows: await exactCount(sql, name),
      })
    } else if (configSet.has(name)) {
      tableReport.push({
        name,
        kind: 'table',
        class: 'config',
        rows: await exactCount(sql, name),
      })
    } else {
      // Unknown public table — treat as user data for safety listing; do not auto-truncate.
      tableReport.push({
        name,
        kind: 'table',
        class: 'other',
        rows: await exactCount(sql, name),
      })
    }
  }

  // Migration history (not in public)
  let migrationRows = 0
  try {
    const m = await sql`
      select count(*)::int as n from supabase_migrations.schema_migrations
    `
    migrationRows = Number(m[0]?.n ?? 0)
  } catch {
    migrationRows = -1
  }

  // Firebase Auth users
  const authUsers: Array<{ uid: string; email: string | undefined }> = []
  let pageToken: string | undefined
  do {
    const page = await auth.listUsers(1000, pageToken)
    for (const u of page.users) {
      authUsers.push({ uid: u.uid, email: u.email })
    }
    pageToken = page.pageToken
  } while (pageToken)

  const { razorpayClient } = await import('../src/lib/billing/razorpayClient')
  const razorpay = razorpayClient({ key_id: razorpayKeyId, key_secret: razorpayKeySecret })
  const ownIds = new Set((await sql`select id from razorpay_subscriptions`).map((r) => String(r.id)))
  const { ours: activeSubs, others: otherSubs } = await liveSubscriptions(razorpay, ownIds)

  // Storage objects under user paths
  const storageObjects: Record<string, number> = {}
  for (const prefix of USER_STORAGE_PREFIXES) {
    const [files] = await bucket.getFiles({ prefix, autoPaginate: true })
    storageObjects[prefix] = files.length
  }
  const [, , top] = await bucket.getFiles({ delimiter: '/', autoPaginate: false })
  const otherFolders = ((top as { prefixes?: string[] } | undefined)?.prefixes ?? []).filter(
    (p) => !(USER_STORAGE_PREFIXES as readonly string[]).includes(p)
  )

  const keepAuth = authUsers.filter(
    (u) => (u.email || '').toLowerCase() === KEEP_AUTH_EMAIL
  )
  const deleteAuth = authUsers.filter(
    (u) => (u.email || '').toLowerCase() !== KEEP_AUTH_EMAIL
  )

  console.log(
    JSON.stringify(
      {
        mode: apply ? 'apply' : 'dry-run',
        targets: {
          supabase: `okvevo-staging (${STAGING_SUPABASE_REF})`,
          firebase: STAGING_FIREBASE,
          storageBucket: bucketName,
          razorpay: 'rzp_test_*',
        },
        tables: tableReport,
        migrations: {
          schema: 'supabase_migrations.schema_migrations',
          class: 'config',
          rows: migrationRows,
        },
        firebaseAuth: {
          total: authUsers.length,
          keep: keepAuth.map((u) => u.email),
          wouldDelete: deleteAuth.length,
          wouldDeletePeople: deleteAuth.map((u) => u.email ?? '(no email)').filter((e) => !e.endsWith('.invalid')),
        },
        razorpayActiveTestSubscriptions: {
          count: activeSubs.length,
          byStatus: countBy(activeSubs.map((s) => s.status)),
          ofOtherPlansNotTouched: otherSubs,
        },
        storageFilesToDelete: storageObjects,
        storageFoldersNotTouched: otherFolders,
        keptTables: await keptTables(sql),
      },
      null,
      2
    )
  )

  if (!apply) {
    console.log(
      'dry-run only; pass --apply with OKVEVO_RESET_TARGET=staging after explicit yes'
    )
    await sql.end({ timeout: 1 })
    return
  }

  // --- apply (order: cancel → wait 10m → truncate → auth/storage → ledger) ---
  console.log('apply: cancelling Razorpay test subscriptions…')
  let cancelled = 0
  for (const sub of activeSubs) {
    try {
      await razorpay.subscriptions.cancel(sub.id, false)
      cancelled += 1
    } catch (err) {
      console.warn(`cancel ${sub.id} failed (continuing)`, err instanceof Error ? err.message : 'error')
    }
  }
  console.log(`apply: cancelled ${cancelled}/${activeSubs.length} subscriptions`)
  // 'created' was never paid and cannot charge; anything else could, with nobody left to own it.
  const charging = (await liveSubscriptions(razorpay, ownIds)).ours.filter((s) => s.status !== 'created')
  if (charging.length) {
    console.error(`stopped before deleting anything: ${charging.length} subscriptions are still live at Razorpay: ${charging.map((s) => s.id).join(' ')}`)
    process.exit(1)
  }

  const waitMs = 10 * 60 * 1000
  console.log(`apply: waiting ${waitMs / 1000}s for late webhooks…`)
  await new Promise((r) => setTimeout(r, waitMs))
  console.log('apply: wait done')

  console.log('apply: truncating user-data tables…')
  const kept = await sql.begin((tx) => clearUserData(tx))
  console.log(JSON.stringify({ truncated: USER_DATA_TABLES.length, keptUnchanged: kept }, null, 2))

  console.log('apply: deleting Firebase Auth users (keeping l2-admin)…')
  let authDeleted = 0
  for (let i = 0; i < deleteAuth.length; i += 1000) {
    const res = await auth.deleteUsers(deleteAuth.slice(i, i + 1000).map((u) => u.uid))
    authDeleted += res.successCount
    if (res.failureCount) console.warn(`${res.failureCount} auth users not deleted: ${res.errors[0]?.error.message}`)
  }
  console.log(`apply: deleted ${authDeleted} auth users; kept ${keepAuth.length}`)

  console.log('apply: deleting user Storage objects…')
  let storageDeleted = 0
  for (const prefix of USER_STORAGE_PREFIXES) {
    const [files] = await bucket.getFiles({ prefix, autoPaginate: true })
    if (files.length === 0) continue
    await bucket.deleteFiles({ prefix, force: true })
    storageDeleted += files.length
  }
  console.log(`apply: deleted ~${storageDeleted} storage objects`)

  // The truncate was checked in its own transaction; rows here came in afterwards (a timer, an open app).
  const cameInAfter: Record<string, number> = {}
  for (const t of USER_DATA_TABLES) {
    const n = await exactCount(sql, t)
    if (n) cameInAfter[t] = n
  }
  const mismatches = await findLedgerMismatches(sql)

  console.log(
    JSON.stringify(
      {
        verify: {
          rowsNow: cameInAfter,
          ledgerMismatchCount: mismatches.length,
        },
      },
      null,
      2
    )
  )

  if (mismatches.length !== 0) {
    console.error('verify failed: ledger invariant mismatches != 0')
    process.exit(1)
  }

  console.log('reset-staging: ok')
  await sql.end({ timeout: 1 })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
