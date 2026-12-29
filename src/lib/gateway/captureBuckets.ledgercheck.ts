/**
 * W0: capture refunds go back to the bucket that paid, one row per bucket,
 * never a `refund 0` row, and a second capture writes nothing.
 * Run: npx tsx src/lib/gateway/captureBuckets.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, insertCreditTransaction, updateJob } = await import('@/lib/db/wallet')
const { grantCredits, reconcileCredits, reserveCredits } = await import('@/lib/gateway/debit')
const { captureCreditsOn } = await import('@/lib/gateway/captureCredits')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')

const stamp = Date.now().toString(16)
let seq = 0

async function settledHold(grants: { allocation?: number; topUp?: number }, hold: number) {
  const uid = `capture-buckets-${seq++}-${stamp}`
  const requestId = `${uid}-hold`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  if (grants.allocation) {
    await grantCredits({ uid, amount: grants.allocation, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  }
  if (grants.topUp) {
    await grantCredits({ uid, amount: grants.topUp, reason: 'ledgercheck', bucket: 'topUp', requestId: `${uid}-top` })
  }
  await reserveCredits({ uid, requestId, provider: 'fal', estimatedCredits: hold })
  await updateJob(sql, requestId, { status: 'submitted' })
  await reconcileCredits({ requestId, actualCredits: hold, provider: 'fal' })
  const billing = (await getBillingByUserId(sql, uid))!
  return { uid, requestId, billingId: billing.id }
}

async function captureRows(requestId: string) {
  return sql<{ id: string; type: string; amount: number; bucket: string | null }[]>`
    select id, type, amount::int as amount, bucket from credit_transactions
     where request_id = ${requestId} and type = 'refund' order by id
  `
}

async function ledgerClean(billingId: string) {
  const bad = (await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === billingId)
  assert.deepEqual(bad, [], 'wallet matches its ledger')
}

// 2,000 top-up, 2,000 hold, 1,000 final → one top_up refund row of 1,000.
{
  const { uid, requestId, billingId } = await settledHold({ topUp: 2000 }, 2000)
  const r = await captureCreditsOn({ requestId, falUsd: 0.5, falCredits: 1000 })
  assert.equal(r.refund, 1000)
  assert.deepEqual(
    (await captureRows(requestId)).map((x) => [x.id, x.amount, x.bucket]),
    [[`${requestId}:capture:top_up`, 1000, 'top_up']]
  )
  assert.equal((await getBillingByUserId(sql, uid))?.topUpBalance, 1000)
  await ledgerClean(billingId)

  const again = await captureCreditsOn({ requestId, falUsd: 0.5, falCredits: 1000 })
  assert.equal(again.skipped, true, 'second capture is a no-op')
  assert.equal((await captureRows(requestId)).length, 1, 'second capture writes nothing')
  await ledgerClean(billingId)
}

// Split hold (500 plan + 1,500 top-up), final 200 → refund 1,800: top-up first, then plan.
{
  const { uid, requestId, billingId } = await settledHold({ allocation: 500, topUp: 1500 }, 2000)
  const r = await captureCreditsOn({ requestId, falUsd: 0.1, falCredits: 200 })
  assert.equal(r.refund, 1800)
  assert.deepEqual(
    (await captureRows(requestId)).map((x) => [x.id, x.amount, x.bucket]),
    [
      [`${requestId}:capture`, 300, 'allocation'],
      [`${requestId}:capture:top_up`, 1500, 'top_up'],
    ]
  )
  const b = (await getBillingByUserId(sql, uid))!
  assert.equal(b.allocationBalance, 300)
  assert.equal(b.topUpBalance, 1500)
  await ledgerClean(billingId)
}

// Nothing comes back → no `refund 0` row, job still marked captured.
{
  const { requestId, billingId } = await settledHold({ topUp: 2000 }, 2000)
  const r = await captureCreditsOn({ requestId, falUsd: 1, falCredits: 2000 })
  assert.equal(r.refund, 0)
  assert.equal((await captureRows(requestId)).length, 0, 'no refund 0 row')
  const [job] = await sql`select captured from gateway_jobs where id = ${requestId}`
  assert.equal(job?.captured, true)
  assert.equal((await captureCreditsOn({ requestId, falUsd: 1, falCredits: 1000 })).skipped, true)
  assert.equal((await captureRows(requestId)).length, 0)
  await ledgerClean(billingId)
}

// Org wallet with 10,000 sponsored, 2,000 hold, 1,500 final → sponsored ends at 8,500, not at the refund.
{
  const uid = `capture-buckets-org-${stamp}`
  await sql`insert into users (id) values (${uid}) on conflict (id) do nothing`
  const [s] = await sql`
    insert into organizations (public_id, kind, name, created_by)
    values (${`sorg_cap_${stamp}`}, 'super_org', 'Cap Super', ${uid}) returning id
  `
  const orgPublicId = `org_cap_${stamp}`
  const [c] = await sql`
    insert into organizations (public_id, kind, name, created_by, parent_id)
    values (${orgPublicId}, 'org', 'Cap Child', ${uid}, ${s!.id}) returning id
  `
  await sql`
    insert into memberships (org_id, user_id, role, status)
    values (${c!.id}, ${uid}, 'owner', 'active'), (${s!.id}, ${uid}, 'owner', 'active')
  `
  const [cw] = await sql`
    insert into billing_accounts (owner_org_id, account_kind, access_mode, plan_status,
      sponsored_balance, sponsored_reference, allocation_balance)
    values (${c!.id}, 'org', 'prepaid', 'active', 10000, 10000, 0) returning id
  `
  const [sw] = await sql`
    insert into billing_accounts (owner_org_id, account_kind, access_mode, plan_status, top_up_balance, top_up_reference)
    values (${s!.id}, 'super_org', 'subscription', 'active', 0, 0) returning id
  `
  const billingId = String(cw!.id)
  await insertCreditTransaction(sql, `cap_in_${stamp}`, billingId, {
    user_id: uid, org_id: String(c!.id), super_org_id: String(s!.id),
    type: 'transfer_in', amount: 10000, bucket: 'sponsored', reason: 'test.seed',
    counterparty_billing_account_id: String(sw!.id),
  })
  const requestId = `${uid}-hold`
  await reserveCredits({ uid, requestId, provider: 'fal', estimatedCredits: 2000, orgPublicId })
  await updateJob(sql, requestId, { status: 'submitted' })
  await reconcileCredits({ requestId, actualCredits: 2000, provider: 'fal' })
  const r = await captureCreditsOn({ requestId, falUsd: 0.3, falCredits: 1500 })
  assert.equal(r.refund, 500)
  const [w] = await sql`select sponsored_balance::int as s from billing_accounts where id = ${billingId}`
  assert.equal(w?.s, 8500, 'capture keeps the sponsored balance and adds only the refund')
  assert.deepEqual(
    (await captureRows(requestId)).map((x) => [x.amount, x.bucket]),
    [[500, 'sponsored']]
  )
  await ledgerClean(billingId)
}

console.log('captureBuckets.ledgercheck: ok')
await sql.end({ timeout: 1 })
