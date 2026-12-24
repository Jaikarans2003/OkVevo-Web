/**
 * r6 quote → provisional settle at hold → capture final + refund (fix 1).
 * Quote == resolve_media_price; capture math in SQL numeric; $0 → hold.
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
const { mediaCaptureOutcome } = await import('@/lib/fal/capture')
const { captureCreditsOn } = await import('@/lib/gateway/captureCredits')
const { mediaQuoteSnapshot, quoteMediaModel } = await import('./quote')
const { resolveMediaPrice } = await import('./mediaPrice')
const { vendors } = await import('./vendors')
// Approved manual prices only: every estimate fails, nothing leaves the machine.
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { finishDeps } = await import('./finish')
// The file is saved before the charge: a fake OkVevo storage that always works.
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.png`
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const {
  finalizeMediaCapture,
  insertMediaJobRunning,
  mediaCaptureInputs,
} = await import('./jobs')

const stamp = Date.now().toString(16)
const modelId = `ledger-media-${stamp}`
const path = `ledger/media-${stamp}`

await sql`
  insert into public.media_models (id, display_name, type, kind, status)
  values (${modelId}, 'Ledger media', 'image', 'model', 'active')
`
await sql`
  insert into public.media_model_routes (model_id, vendor, vendor_model_id, available)
  values (${modelId}, 'fal', ${path}, true)
`
await sql`
  insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
  values ('fal', ${path}, 'default', 0.10, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
`

// Pricing correctness: the approval number equals resolve_media_price.
const quoteOrError = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId: 'r', uid: 'ledger-user' })
if ('error' in quoteOrError) throw new Error(`manual cost must price the route: ${quoteOrError.error}`)
const quoted = quoteOrError
const direct = await resolveMediaPrice({ vendor: 'fal', vendorModelId: path, tierKey: 'default', body: { prompt: 'x' } })
assert.equal(quoted.holdCredits, direct?.priceCredits)
assert.equal(quoted.holdCredits, 200, 'ceil(0.10 × 2 × 1000)')
assert.equal(quoted.chosen.costSource, 'manual')

// Pricing-correctness gate: live estimate → ceil(cost × 2 × 1000), exact decimals.
for (const [costUsd, credits] of [
  [0.07, 140],
  [0.035, 70],
  [0.4, 800],
  [1.2345, 2469],
] as const) {
  const live = await resolveMediaPrice({
    vendor: 'fal',
    vendorModelId: path,
    tierKey: 'default',
    live: { costUsd, listUsd: costUsd },
    body: { prompt: 'x' },
  })
  assert.equal(live?.priceCredits, credits, `live $${costUsd}`)
  assert.equal(live?.costSource, 'live')
}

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
    endpoint: path,
    runId: `run-${holdId}`,
    falRequestId: `fal-${holdId}`,
    priceSnapshot: mediaQuoteSnapshot(quoted),
  })
  await insertMediaJobRunning({
    id: holdId,
    runId: `run-${holdId}`,
    userId: uid,
    billingAccountId: billing.id,
    modelId,
    vendor: 'fal',
    vendorRequestId: `fal-${holdId}`,
    approvedCredits: quoted.holdCredits,
    heldCredits: quoted.holdCredits,
    quote: mediaQuoteSnapshot(quoted).media,
    payload: { endpoint: path },
  })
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
  const { uid, holdId, runId } = await seedSubmitted('a')
  let m = await mediaRow(holdId)
  assert.equal(m.state, 'completed')
  assert.equal(m.settle_state, 'provisional')
  assert.equal(Number(m.settled_price_credits), 200, 'provisional charge = hold')
  assert.equal(Number(m.quoted_price_credits), 200)
  assert.ok(m.settings_row_id)
  assert.equal(m.settlements, 0, 'no settlement row until capture')
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 800)

  // 0.07 × 2 × 1000 is 140.00000000000003 in floats; SQL numeric gives 140.
  const inputs = await mediaCaptureInputs(holdId, 0.07)
  assert.deepEqual(inputs, { formulaCredits: 140, floorCredits: 70, honoured: false, quotedUsd: 0.1 })
  const outcome = mediaCaptureOutcome({ ...inputs!, holdCredits: 200 })
  assert.deepEqual(outcome, { finalCredits: 140, kind: 'capture' })
  const result = await captureCreditsOn({ requestId: holdId, falUsd: 0.07, falCredits: outcome.finalCredits })
  assert.equal(result.refund, 60)
  await finalizeMediaCapture({ jobId: holdId, runId, credits: 140, costUsd: 0.07, kind: outcome.kind })
  assert.equal((await getBillingByUserId(sql, uid))?.allocationBalance, 860)
  m = await mediaRow(holdId)
  assert.equal(m.settle_state, 'final')
  assert.equal(Number(m.settled_price_credits), 140)
  assert.equal(m.settlements, 1)

  const again = await captureCreditsOn({ requestId: holdId, falUsd: 0.07, falCredits: 140 })
  assert.equal(again.skipped, true, 'capture is idempotent')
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
  const { holdId } = await seedSubmitted('c')
  const inputs = await mediaCaptureInputs(holdId, 0.5)
  assert.deepEqual(mediaCaptureOutcome({ ...inputs!, holdCredits: 200 }), {
    finalCredits: 200,
    kind: 'absorbed_cost_overage',
  })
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
