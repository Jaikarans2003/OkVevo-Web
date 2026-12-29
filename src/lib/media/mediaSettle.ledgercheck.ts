/**
 * Quote → provisional settle at the hold → the vendor's bill books the final charge and
 * refunds the rest once. Exact decimals; $0 → hold.
 * Run: npx tsx src/lib/media/mediaSettle.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
delete process.env.FAL_KEY

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, insertJob, updateBillingById } = await import(
  '@/lib/db/wallet'
)
const { settleFalJob } = await import('@/lib/fal/handleQueue')
const { captureCreditsOn } = await import('@/lib/gateway/captureCredits')
const { quoteProduct } = await import('./priceQuote')
const { seedProduct } = await import('./priceTable.fixture')
const { mediaQuoteSnapshot } = await import('./quote')
const { captureLateBill, finishDeps } = await import('./finish')
// The file is saved before the charge: a fake OkVevo storage that always works.
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.png`
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const { finalizeMediaCapture, insertMediaJobRunning } = await import('./jobs')

const stamp = Date.now().toString(16)
const modelId = `ledger-media-${stamp}`
const path = `ledger/media-${stamp}`

const priced = async (name: string, usd: number) => {
  const id = await seedProduct(sql, `${modelId}-${name}`, [{ vendor: 'fal', path: `${path}-${name}`, lines: [{ meter: 'request', usd }] }], 'image')
  const q = await quoteProduct({ modelOrEndpoint: id, args: { prompt: 'x' }, runId: 'r', uid: 'ledger-user', canonical: true })
  if ('error' in q) throw new Error(q.error)
  return q
}
// Price = cost × 2 × 1000, exact decimals: 0.07 × 2 × 1000 is 140.00000000000003 in floats.
for (const [usd, credits] of [[0.07, 140], [0.035, 70], [0.4, 800], [1.2345, 2469]] as const) {
  assert.equal((await priced(String(credits), usd)).holdCredits, credits, `$${usd}`)
}
const quoted = await priced('main', 0.1)
assert.equal(quoted.holdCredits, 200)

async function seedSubmitted(tag: string) {
  const uid = `media-settle-${tag}-${stamp}`
  const holdId = `${uid}-hold`
  await ensureUserAndBilling(sql, uid)
  const billing = (await getBillingByUserId(sql, uid))!
  await updateBillingById(sql, billing.id, { allocationBalance: 1000 - quoted.holdCredits })
  await insertJob(sql, holdId, uid, billing.id, {
    provider: 'fal',
    estimatedCredits: quoted.holdCredits,
    heldAllocation: quoted.holdCredits,
    heldTopUp: 0,
    status: 'submitted',
    endpoint: quoted.modelId,
    runId: `run-${holdId}`,
    falRequestId: `fal-${holdId}`,
    priceSnapshot: mediaQuoteSnapshot(quoted),
  })
  await insertMediaJobRunning({
    id: holdId,
    runId: `run-${holdId}`,
    userId: uid,
    billingAccountId: billing.id,
    modelId: quoted.modelId,
    vendor: 'fal',
    vendorRequestId: `fal-${holdId}`,
    approvedCredits: quoted.holdCredits,
    heldCredits: quoted.holdCredits,
    quote: mediaQuoteSnapshot(quoted).media,
    payload: { endpoint: quoted.chosen.vendorModelId },
  })
  await sql`
    insert into public.media_job_attempts (hold_id, attempt_n, run_id, idempotency_key, vendor, vendor_model_id, args, price_snapshot, vendor_request_id, status)
    values (${holdId}, 1, ${`run-${holdId}`}, ${`run-${holdId}:1`}, 'fal', ${quoted.chosen.vendorModelId}, '{"prompt":"x"}', '{}', ${`fal-${holdId}`}, 'submitted')`
  await settleFalJob({ requestId: holdId, ok: true, payload: { images: [{ url: 'https://vendor.test/made.png' }] } })
  assert.equal((await mediaRow(holdId)).state, 'completed', 'the settle saves the file and closes the media job itself')
  return { uid, holdId, runId: `run-${holdId}` }
}

async function mediaRow(id: string) {
  const [m] = await sql`
    select state, settle_state, settled_price_credits, quoted_price_credits, settings_row_id, absorbed_credits, absorbed_usd, absorbed_reason,
           (select count(*)::int from public.media_settlements s where s.job_id = ${id}) as settlements
    from public.media_jobs where id = ${id}
  `
  return m!
}

// --- Provisional at hold, then capture books the final and refunds. ---
{
  const { uid, holdId } = await seedSubmitted('a')
  let m = await mediaRow(holdId)
  assert.equal(m.state, 'completed')
  assert.equal(m.settle_state, 'provisional')
  assert.equal(Number(m.settled_price_credits), 200, 'provisional charge = hold')
  assert.equal(Number(m.quoted_price_credits), 200)
  assert.ok(m.settings_row_id)
  assert.equal(m.settlements, 0, 'no settlement row until capture')
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 800)

  const estimate = async () => ({ listUsd: 0.07, costUsd: 0.07, percentDiscount: 0, confidence: 'exact' as const })
  assert.deepEqual(await captureLateBill({ jobId: holdId, costUsd: 0.07, estimate }), { skipped: false, kind: 'capture', absorbedCredits: 0 })
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 860, 'exactly 140 charged, 60 back')
  m = await mediaRow(holdId)
  assert.equal(m.settle_state, 'final')
  assert.equal(Number(m.settled_price_credits), 140)
  assert.equal(m.settlements, 1)

  await captureLateBill({ jobId: holdId, costUsd: 0.07, estimate })
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 860, 'the same bill twice gives nothing back twice')
}

// --- $0 event / timeout: final at the hold, nothing refunded. ---
{
  const { uid, holdId, runId } = await seedSubmitted('b')
  const result = await captureCreditsOn({ requestId: holdId, falUsd: 0, falCredits: 200 })
  assert.equal(result.refund, 0)
  await finalizeMediaCapture({ jobId: holdId, runId, credits: 200, costUsd: null, kind: 'capture_timeout' })
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 800)
  assert.equal((await mediaRow(holdId)).settle_state, 'final')
}

// --- Billed above the hold: charge stays at the hold (absorbed). ---
{
  const { uid, holdId } = await seedSubmitted('c')
  const bill = await captureLateBill({ jobId: holdId, costUsd: 0.5 })
  assert.deepEqual([bill!.kind, bill!.absorbedCredits], ['price_too_low', 800])
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 800)
}

// --- A job from before the price table: its bill at our markup, never above the charge, once. ---
{
  const old = async (tag: string) => {
    const j = await seedSubmitted(tag)
    await sql`update public.media_jobs set price_lines = null, settings_row_id = null where id = ${j.holdId}`
    return j
  }
  const balance = async (uid: string) => (await getBillingByUserId(sql, uid))?.allocationBalance
  const lower = await old('old-low')
  for (let i = 0; i < 2; i++) await captureLateBill({ jobId: lower.holdId, costUsd: 0.07 })
  assert.equal(await balance(lower.uid), 860, 'exactly 140 charged, 60 back, once')
  const m = await mediaRow(lower.holdId)
  assert.deepEqual([m.settle_state, Number(m.settled_price_credits), m.settlements], ['final', 140, 1])
  const higher = await old('old-high')
  await captureLateBill({ jobId: higher.holdId, costUsd: 0.5 })
  assert.equal(await balance(higher.uid), 800, 'a higher bill never costs the user more')
  const h = await mediaRow(higher.holdId)
  assert.deepEqual([Number(h.settled_price_credits), h.absorbed_reason], [200, 'absorbed_cost_overage'])
  assert.deepEqual([Number(h.absorbed_credits), Number(h.absorbed_usd)], [800, 0.4], 'OkVevo pays the rest, on record')
  const nothing = await old('old-zero')
  await captureLateBill({ jobId: nothing.holdId, costUsd: 0 })
  assert.equal(await balance(nothing.uid), 800, 'a bill of $0 never makes the job free')
}

// --- A capture overage adds to an absorbed amount recorded earlier (e.g. a stray bill), once even when the capture re-runs. ---
{
  const { holdId, runId } = await seedSubmitted('d')
  await sql`update public.media_jobs set absorbed_credits = 50, absorbed_usd = 0.02, absorbed_reason = 'stray_vendor_bill' where id = ${holdId}`
  const overage = { credits: 30, usd: 0.01, reason: 'absorbed_cost_overage' }
  for (let i = 0; i < 2; i++) await finalizeMediaCapture({ jobId: holdId, runId, credits: 200, costUsd: 0.5, kind: 'absorbed_cost_overage', absorbed: overage })
  const row = await mediaRow(holdId)
  assert.equal(row.absorbed_credits, 80, 'earlier amount kept, overage added once')
  assert.equal(Number(row.absorbed_usd).toFixed(2), '0.03')
  assert.equal(row.absorbed_reason, 'stray_vendor_bill')
}

console.log('mediaSettle.ledgercheck: ok')
await sql.end({ timeout: 1 })
