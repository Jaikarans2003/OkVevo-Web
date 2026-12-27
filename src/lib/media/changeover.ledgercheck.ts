/**
 * W3a changeover: jobs started before the deploy finish once; jobs started after
 * it survive a rollback to the old code; rows the old code already charged close
 * with no second charge; v1.0.1 still generates (one charge) and fails (0 credits).
 * Mocked vendors and storage, local Supabase.
 * Run: npx tsx src/lib/media/changeover.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.CRON_SECRET = 'cron-ledgercheck'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, updateJob } = await import('@/lib/db/wallet')
const { grantCredits, readGatewayJob, reconcileCredits, reserveCredits, reserveFalRun } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { creditsFromUsd } = await import('@/lib/gateway/pricing')
const { handleResponse, handleStatus, reserveMediaRun, settleFalJob, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { checkHold } = await import('./timer')
const { finishDeps } = await import('./finish')
const { insertMediaJobRunning } = await import('./jobs')
const { quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { planMediaAttempts } = await import('./attempts')
const sweeper = await import('@/app/api/cron/media-sweeper/route')
type Submitters = import('./attempts').VendorSubmitters
type SubmitResult = Awaited<ReturnType<Submitters['submit']>>

const stamp = Date.now().toString(16)
let seq = 0

// Vendor HTTP: exact URL, or a prefix ending in '*'.
let routes: Record<string, unknown> = {}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  const key = url in routes ? url : Object.keys(routes).find((k) => k.endsWith('*') && url.startsWith(k.slice(0, -1)))
  if (key && routes[key] instanceof Error) throw routes[key]
  if (key) return Response.json(routes[key])
  return new Response('not found', { status: 404 })
}) as typeof fetch

const saved = new Map<string, number>()
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.png`
  saved.set(path, (saved.get(path) ?? 0) + 1)
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const filesFor = (id: string) => [...saved.keys()].filter((p) => p.includes(id))
const payload = { images: [{ url: 'https://vendor.test/out.png' }] }

async function model(name: string, vendor: 'fal' | 'higgsfield') {
  const id = `ledger-change-${name}-${stamp}`
  const path = `ledger/change-${name}-${stamp}`
  await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'image', 'model', 'active')`
  await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${id}, ${vendor}, ${path}, true)`
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values (${vendor}, ${path}, 'default', 0.5, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
  `
  return id
}
const hfModel = await model('hf', 'higgsfield')
const falModel = await model('fal', 'fal')

const users: string[] = []
async function newUser(credits = 5000) {
  const uid = `change-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  await grantCredits({ uid, amount: credits, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  users.push(uid)
  return { uid, billingId: (await getBillingByUserId(sql, uid))!.id }
}

async function wallet(uid: string) {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}
async function ledger(id: string) {
  return sql<{ id: string; type: string; amount: number }[]>`
    select id, type, amount from public.credit_transactions where request_id = ${id} order by id
  `
}
const debits = async (id: string) => (await ledger(id)).filter((r) => r.type === 'debit').reduce((n, r) => n + r.amount, 0)
async function mediaRow(id: string) {
  const [r] = await sql<{ state: string; outputs: unknown[] | null; settle_state: string | null; settlements: number }[]>`
    select state, outputs, settle_state,
           (select count(*)::int from public.media_settlements s where s.job_id = ${id}) as settlements
      from public.media_jobs where id = ${id}
  `
  return r
}
async function ledgerClean(where: string) {
  const ids = new Set<string>()
  for (const uid of users) {
    const b = (await getBillingByUserId(sql, uid))!
    assert.ok(b.allocationBalance >= 0 && b.topUpBalance >= 0, `${where}: balance below zero`)
    ids.add(b.id)
  }
  const bad = (await findLedgerMismatches(sql)).filter((m) => ids.has(m.billingAccountId))
  assert.deepEqual(bad, [], `${where}: wallet matches its ledger`)
}
async function sweep() {
  return (
    await sweeper.POST(
      new NextRequest('http://localhost/api/cron/media-sweeper', { method: 'POST', headers: { authorization: 'Bearer cron-ledgercheck' } })
    )
  ).json()
}
const age = (id: string) => sql`update public.media_jobs set updated_at = now() - interval '20 minutes' where id = ${id}`

function fakes(results: { fal?: SubmitResult[]; higgsfield?: SubmitResult[] }): Submitters {
  return {
    async submit(vendor) {
      const next = results[vendor]?.shift()
      if (!next) throw new Error(`unexpected ${vendor} submit`)
      return next
    },
    async cancel() {},
  }
}
const accepted = (requestId: string, host = 'https://vendor.test'): SubmitResult => ({
  ok: true,
  requestId,
  statusUrl: `${host}/requests/${requestId}/status`,
  responseUrl: `${host}/requests/${requestId}`,
  cancelUrl: `${host}/requests/${requestId}/cancel`,
})

async function quote(modelId: string, runId: string) {
  const q = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid: 'ledger-user', canonical: true })
  if ('error' in q) throw new Error(q.error)
  return q
}

// --- Started before the deploy (old reserve, no job row yet): finishes once under the new code. ---
{
  const { uid } = await newUser()
  const runId = `run-before-${stamp}`
  const q = await quote(hfModel, runId)
  const { mediaQuoteSnapshot } = await import('./quote')
  const reserved = await reserveFalRun({
    uid,
    runId,
    bodyHash: `hash-${runId}`,
    estimatedCredits: q.holdCredits,
    extra: { runId, endpoint: hfModel, falBody: { prompt: 'x' }, priceSnapshot: mediaQuoteSnapshot(q) },
  })
  assert.equal(reserved.kind, 'created')
  assert.equal(await mediaRow(reserved.holdId), undefined, 'old reserve wrote no job row')
  await planMediaAttempts(reserved.holdId, runId, q)
  await submitReservedHold(uid, runId, reserved.holdId, false, false, fakes({ higgsfield: [accepted(`hf-before-${stamp}`)] }))
  await settleFalJob({ requestId: reserved.holdId, ok: true, payload })
  await settleFalJob({ requestId: reserved.holdId, ok: true, payload })
  assert.equal(await debits(reserved.holdId), 1000, 'one charge')
  assert.equal((await mediaRow(reserved.holdId))?.state, 'completed')
  assert.equal(filesFor(reserved.holdId).length, 1)
  await ledgerClean('before deploy')
}

// --- The two stuck rows from 21 Dec: charged by the old code, media row left running. Close, no second charge. ---
for (const [prefix, vendor, captured] of [['0bd9b832', 'higgsfield', true], ['9430d554', 'fal', false]] as const) {
  const { uid, billingId } = await newUser()
  const id = `${prefix}-${stamp}`
  await reserveCredits({ uid, requestId: id, provider: 'fal', estimatedCredits: 1000 })
  await updateJob(sql, id, { status: 'submitted' })
  await reconcileCredits({ requestId: id, actualCredits: 1000, provider: 'fal' })
  await updateJob(sql, id, { settledAt: new Date(), settledCredits: 1000, ...(captured ? { captured: true } : {}), payload })
  await insertMediaJobRunning({
    id,
    runId: `run-${id}`,
    userId: uid,
    billingAccountId: billingId,
    modelId: vendor === 'fal' ? falModel : hfModel,
    vendor,
    vendorRequestId: `vendor-${id}`,
    payload: {},
  })
  await age(id)
  const before = await ledger(id)
  await sweep()
  await sweep()
  const row = await mediaRow(id)
  assert.equal(row?.state, 'completed', `${prefix}: closed`)
  assert.deepEqual(await ledger(id), before, `${prefix}: no ledger row added`)
  assert.equal(await wallet(uid), 4000, `${prefix}: charged once`)
  assert.equal(row?.settlements, captured ? 1 : 0, `${prefix}: settlement once the charge is final`)
  await ledgerClean(prefix)
}

// --- Started after the deploy, then rolled back: the old code charges and delivers; the new code closes the row once. ---
{
  const { uid, billingId } = await newUser()
  const runId = `run-after-${stamp}`
  const { reserved, quote: q } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: await quote(hfModel, runId), extra: { runId, endpoint: hfModel, falBody: { prompt: 'x' } } })
  assert.equal(reserved.kind, 'created')
  const holdId = reserved.holdId
  assert.equal((await mediaRow(holdId))?.state, 'queued', 'job row written with the hold')
  // Old code: its insert at accept does nothing on conflict; it charges and stores the reply on the hold.
  await sql`
    insert into public.media_jobs (id, run_id, user_id, billing_account_id, model_id, state, vendor, vendor_request_id)
    values (${holdId}, ${runId}, ${uid}, ${billingId}, ${hfModel}, 'running', 'higgsfield', ${`hf-after-${stamp}`})
    on conflict (run_id) do nothing
  `
  await updateJob(sql, holdId, { status: 'submitted' })
  await reconcileCredits({ requestId: holdId, actualCredits: q.holdCredits, provider: 'fal' })
  await updateJob(sql, holdId, { settledAt: new Date(), settledCredits: q.holdCredits, captured: true, payload })
  assert.equal((await readGatewayJob(holdId))?.status, 'settled', 'the old code delivered and charged')
  assert.equal((await mediaRow(holdId))?.state, 'queued', 'the new row survives the old code')
  // Redeployed: the sweeper closes it.
  await age(holdId)
  const before = await ledger(holdId)
  await sweep()
  assert.equal((await mediaRow(holdId))?.state, 'completed')
  assert.equal((await mediaRow(holdId))?.settlements, 1)
  assert.deepEqual(await ledger(holdId), before, 'no second charge')
  assert.equal(await wallet(uid), 4000)
  await ledgerClean('after deploy, rolled back')
}

// --- Old finisher crashed after claiming (finalizing, no lease): the sweeper finishes it once. ---
{
  const { uid } = await newUser()
  const runId = `run-crash-${stamp}`
  const { reserved, quote: q } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: await quote(falModel, runId), extra: { runId, endpoint: falModel, falBody: { prompt: 'x' } } })
  const holdId = reserved.holdId
  const falId = `fal-crash-${stamp}`
  await planMediaAttempts(holdId, runId, q)
  await submitReservedHold(uid, runId, holdId, false, false, fakes({ fal: [accepted(falId, 'https://queue.fal.run/m')] }))
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'COMPLETED', response_url: `https://queue.fal.run/m/requests/${falId}` },
    [`https://queue.fal.run/m/requests/${falId}`]: payload,
  }
  await sql`update public.media_jobs set state = 'finalizing', finalizing_until = null, updated_at = now() - interval '20 minutes' where id = ${holdId}`
  await sweep()
  await age(holdId)
  await sweep()
  assert.equal(await debits(holdId), 1000, 'one charge')
  assert.equal((await mediaRow(holdId))?.state, 'completed')
  assert.equal(filesFor(holdId).length, 1)
  await ledgerClean('crashed finisher')
}

// --- The 12-hour fal sweep finds a finished media job: it fetches the file, saves it, charges once. ---
{
  const { uid } = await newUser()
  const runId = `run-drift-${stamp}`
  const { reserved, quote: q } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: await quote(falModel, runId), extra: { runId, endpoint: falModel, falBody: { prompt: 'x' } } })
  const holdId = reserved.holdId
  const falId = `fal-drift-${stamp}`
  await planMediaAttempts(holdId, runId, q)
  await submitReservedHold(uid, runId, holdId, false, false, fakes({ fal: [accepted(falId, 'https://queue.fal.run/m')] }))
  const job = `https://queue.fal.run/m/requests/${falId}`
  const done = { [`${job}/status`]: { status: 'COMPLETED', response_url: job } }
  // One failed fetch never ends the job: credits stay held for the next check.
  routes = { ...done, [job]: new TypeError('fetch failed') }
  assert.equal(await checkHold(holdId), 'pending', 'a throwing fetch leaves the job for the next check')
  assert.equal((await readGatewayJob(holdId))?.status, 'submitted')
  assert.equal(await debits(holdId), 0)
  routes = { ...done, [job]: payload }
  assert.equal(await checkHold(holdId), 'finished')
  assert.equal(await debits(holdId), 1000, 'charged once, not refunded as "no file"')
  const row = await mediaRow(holdId)
  assert.equal(row?.state, 'completed')
  assert.equal(row?.outputs?.length, 1, 'the vendor file is saved')
  await ledgerClean('fal-drift sweep')
}

// --- A finished job whose result the vendor no longer has: failed at once, every credit back. ---
{
  const { uid } = await newUser()
  const runId = `run-expired-${stamp}`
  const { reserved, quote: q } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: await quote(falModel, runId), extra: { runId, endpoint: falModel, falBody: { prompt: 'x' } } })
  const holdId = reserved.holdId
  const falId = `fal-expired-${stamp}`
  await planMediaAttempts(holdId, runId, q)
  await submitReservedHold(uid, runId, holdId, false, false, fakes({ fal: [accepted(falId, 'https://queue.fal.run/m')] }))
  const job = `https://queue.fal.run/m/requests/${falId}`
  routes = { [`${job}/status`]: { status: 'COMPLETED', response_url: job } }
  assert.equal(await checkHold(holdId), 'finished')
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  assert.equal(await debits(holdId), 0)
  assert.equal((await mediaRow(holdId))?.state, 'failed')
  await ledgerClean('expired result')
}

// --- v1.0.1: one full generation (submit, status, response, one charge) and one failure (0 credits). ---
const endpoint = `ledger/v101-${stamp}`
const legacySnapshot = { endpoint, unit: 'request', unitPrice: 0.05, source: 'fal_pricing', fetchedAt: new Date().toISOString(), rawUsd: 0.05 }
const legacyHold = creditsFromUsd(0.05).credits
async function v101Submit(tag: string, hold = legacyHold) {
  const { uid } = await newUser()
  const runId = `run-v101-${tag}-${stamp}`
  const reserved = await reserveFalRun({
    uid,
    runId,
    bodyHash: `hash-${runId}`,
    estimatedCredits: hold,
    extra: { runId, endpoint, requestedModel: endpoint, unit: 'request', unitPrice: 0.05, submitArgs: { prompt: 'x' }, priceSnapshot: legacySnapshot, reservedFalUsd: 0.05, falBody: { prompt: 'x' } },
  })
  const falId = `fal-v101-${tag}-${stamp}`
  const base = `https://queue.fal.run/${endpoint}/requests/${falId}`
  routes = {
    [`https://queue.fal.run/${endpoint}?*`]: { request_id: falId, response_url: base, status_url: `${base}/status`, cancel_url: `${base}/cancel` },
  }
  const out = await submitReservedHold(uid, runId, reserved.holdId, false, false)
  assert.deepEqual(out, { ok: true, requestId: reserved.holdId }, `v1.0.1 ${tag}: submitted`)
  return { uid, holdId: reserved.holdId, base }
}
{
  const { uid, holdId, base } = await v101Submit('ok')
  routes = { [`${base}/status`]: { status: 'COMPLETED', response_url: base }, [base]: payload }
  assert.equal((await (await handleStatus(uid, holdId)).json()).status, 'COMPLETED')
  const res = await handleResponse(uid, holdId)
  assert.equal(res.status, 200)
  const body = (await res.json()) as { images?: unknown[]; okvevo_media_outputs?: unknown[] }
  assert.deepEqual(body.images, payload.images, 'v1.0.1 reply keeps the vendor shape')
  assert.equal(body.okvevo_media_outputs?.length, 1, 'v1.0.1 reply carries the saved file')
  await handleStatus(uid, holdId)
  assert.equal(await debits(holdId), legacyHold, 'one charge')
  assert.equal(await wallet(uid), 5000 - legacyHold)
  await ledgerClean('v1.0.1 generation')
}
{
  // v1.0.1 prices from the markup in media_pricing_settings, never a constant in code.
  const [s] = await sql<{ markup: string; cpu: number }[]>`
    select markup::text, credits_per_usd as cpu from public.media_pricing_settings
     where valid_from <= now() and (valid_to is null or valid_to > now()) order by valid_from desc limit 1
  `
  assert.equal(s!.cpu, 1000)
  await sql`insert into public.media_pricing_settings (markup, credits_per_usd) values (3, ${s!.cpu})`
  try {
    const { uid, holdId, base } = await v101Submit('markup', 200)
    routes = { [`${base}/status`]: { status: 'COMPLETED', response_url: base }, [base]: payload }
    await handleResponse(uid, holdId)
    assert.equal(await debits(holdId), 150, 'v1.0.1 charge = 0.05 USD x markup 3 x 1000 credits per USD')
    assert.equal(await wallet(uid), 5000 - 150)
  } finally {
    await sql`insert into public.media_pricing_settings (markup, credits_per_usd) values (${s!.markup}::numeric, ${s!.cpu})`
  }
  await ledgerClean('v1.0.1 markup')
}
{
  const { uid, holdId, base } = await v101Submit('fail')
  routes = { [`${base}/status`]: { status: 'FAILED', error: 'worker crashed' } }
  const st = await handleStatus(uid, holdId)
  assert.ok(st.status >= 400, 'v1.0.1 failure surfaces as an error')
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  assert.equal(await wallet(uid), 5000, 'failure: 0 credits')
  assert.equal((await ledger(holdId)).filter((r) => r.type === 'debit').length, 0)
  await ledgerClean('v1.0.1 failure')
}

console.log('changeover.ledgercheck: ok')
await sql.end({ timeout: 1 })
