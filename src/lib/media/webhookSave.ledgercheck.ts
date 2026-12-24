/**
 * W3b webhooks: a signed delivery only saves the reply on its attempt and answers
 * at once, even while the vendor's file server hangs; nothing is charged there.
 * A signed delivery for no job is logged and alerted; a bad signature is refused.
 * Mocked vendors, local Supabase.
 * Run: npx tsx src/lib/media/webhookSave.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.HF_WEBHOOK_SECRET = `whsec_${Buffer.from('ledger-webhook').toString('base64')}`

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { reserveMediaRun, settleFalJob, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { listMediaAttempts, planMediaAttempts } = await import('./attempts')
const route = await import('@/app/api/webhooks/higgsfield/route')
type Submitters = import('./attempts').VendorSubmitters

const stamp = Date.now().toString(16)
let fileFetches = 0
globalThis.fetch = (async () => {
  fileFetches += 1
  return new Promise<Response>(() => {})
}) as typeof fetch

const modelId = `ledger-hook-${stamp}`
const modelPath = `ledger/hook-${stamp}`
await sql`insert into public.media_models (id, display_name, type, kind, status) values (${modelId}, ${modelId}, 'video', 'model', 'active')`
await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${modelId}, 'higgsfield', ${modelPath}, true)`
await sql`
  insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
  values ('higgsfield', ${modelPath}, 'default', 0.5, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
`
const uid = `hook-${stamp}`
await ensureUserAndBilling(sql, uid, {
  plan: 'starter',
  planStatus: 'active',
  allocationBalance: 0,
  topUpBalance: 0,
  currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
})
await grantCredits({ uid, amount: 5000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })

const runId = `run-hook-${stamp}`
const hfId = `hf-hook-${stamp}`
const q = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid, canonical: true })
if ('error' in q) throw new Error(q.error)
const { reserved } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: q, extra: { runId, endpoint: modelId, falBody: { prompt: 'x' } } })
const holdId = reserved.holdId
await planMediaAttempts(holdId, runId, q)
const submitters: Submitters = {
  submit: async () => ({ ok: true, requestId: hfId, statusUrl: `https://platform.higgsfield.ai/requests/${hfId}/status`, responseUrl: `https://platform.higgsfield.ai/requests/${hfId}/status`, cancelUrl: `https://platform.higgsfield.ai/requests/${hfId}/cancel` }),
  cancel: async () => {},
}
await submitReservedHold(uid, runId, holdId, false, false, submitters)
const [attempt] = await listMediaAttempts(holdId)

function signed(body: unknown, attemptKey?: string, sign = true) {
  const raw = JSON.stringify(body)
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', Buffer.from('ledger-webhook')).update(`msg_${stamp}.${ts}.${raw}`).digest('base64')
  return new NextRequest(`http://localhost/api/webhooks/higgsfield${attemptKey ? `?attempt=${encodeURIComponent(attemptKey)}` : ''}`, {
    method: 'POST',
    body: raw,
    headers: { 'webhook-id': `msg_${stamp}`, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sign ? sig : 'AAAA'}` },
  })
}
const debits = async () =>
  (await sql<{ n: number }[]>`select coalesce(sum(amount), 0)::int as n from public.credit_transactions where request_id = ${holdId} and type = 'debit'`)[0]!.n

// --- Signed success while the vendor's file server hangs: answered in under 2 s, reply saved, nothing charged. ---
{
  const body = { request_id: hfId, status: 'completed', payload: { video: { url: 'https://cdn.vendor.test/slow.mp4' } } }
  const t0 = Date.now()
  const res = await route.POST(signed(body, attempt!.idempotency_key))
  assert.ok(Date.now() - t0 < 2000, 'answered in under 2 s')
  assert.equal(res.status, 200)
  assert.equal(fileFetches, 0, 'the webhook never downloads the file')
  const [a] = await listMediaAttempts(holdId)
  assert.equal(a!.result_state, 'success')
  assert.deepEqual(a!.result, body.payload, 'the raw result is saved on the attempt')
  assert.equal(await debits(), 0, 'nothing charged in the webhook')
  const b = (await getBillingByUserId(sql, uid))!
  assert.equal(b.allocationBalance + b.topUpBalance, 4000, 'credits still held')
}

// --- A signed delivery that matches no job: logged with its request id and alerted. ---
{
  const res = await route.POST(signed({ request_id: `stray-hook-${stamp}`, status: 'completed', payload: {} }))
  assert.equal(res.status, 200)
  assert.equal((await sql`select 1 from public.ops_alerts where id like ${`falDrift-webhook-unmatched-higgsfield-stray-hook-${stamp}-%`}`).length, 1)
}

// --- A bad signature is refused and saves nothing. ---
{
  const res = await route.POST(signed({ request_id: hfId, status: 'failed' }, attempt!.idempotency_key, false))
  assert.equal(res.status, 401)
  assert.equal((await listMediaAttempts(holdId))[0]!.result_state, 'success', 'unchanged')
}

// --- A signed "failed" after a saved success never flips the job to failure. ---
{
  const res = await route.POST(signed({ request_id: hfId, status: 'failed' }, attempt!.idempotency_key))
  assert.equal(res.status, 200)
  const [a] = await listMediaAttempts(holdId)
  assert.equal(a!.result_state, 'success', 'the saved success stays')
}

// --- An unclear Higgsfield submit we gave up on, later finished by Higgsfield: its cost is absorbed once, admin alerted. ---
{
  const run2 = `run-hook2-${stamp}`
  const hf2 = `hf-hook2-${stamp}`
  const q2 = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'y' }, runId: run2, uid, canonical: true })
  if ('error' in q2) throw new Error(q2.error)
  const { reserved: r2 } = await reserveMediaRun({ uid, runId: run2, bodyHash: `hash-${run2}`, quote: q2, extra: { runId: run2, endpoint: modelId, falBody: { prompt: 'y' } } })
  await planMediaAttempts(r2.holdId, run2, q2)
  await submitReservedHold(uid, run2, r2.holdId, false, false, { ...submitters, submit: async () => ({ ok: true, requestId: hf2, statusUrl: `https://platform.higgsfield.ai/requests/${hf2}/status`, responseUrl: `https://platform.higgsfield.ai/requests/${hf2}/status`, cancelUrl: `https://platform.higgsfield.ai/requests/${hf2}/cancel` }) })
  await sql`update public.media_job_attempts set status = 'abandoned', vendor_request_id = null where hold_id = ${r2.holdId}`
  const [a2] = await listMediaAttempts(r2.holdId)
  const body = { request_id: hf2, status: 'completed', payload: { video: { url: 'https://cdn.vendor.test/late.mp4' } } }
  for (let i = 0; i < 2; i++) assert.equal((await route.POST(signed(body, a2!.idempotency_key))).status, 200)
  const [job] = await sql<{ absorbed_credits: number | null; absorbed_usd: string | null; absorbed_reason: string | null }[]>`
    select absorbed_credits, absorbed_usd, absorbed_reason from public.media_jobs where id = ${r2.holdId}`
  assert.equal(job!.absorbed_credits, a2!.price_snapshot!.media!.priceCredits, 'absorbed once at the quoted price')
  assert.equal(Number(job!.absorbed_usd), a2!.price_snapshot!.media!.vendorCostUsd)
  assert.equal(job!.absorbed_reason, 'unclear_submit_ran')
  assert.ok((await sql`select 1 from public.ops_alerts where id like ${`falDrift-media-unclear-submit-ran-${r2.holdId}-%`}`).length > 0, 'admin alerted')
  // The job then closes (here: stopped by the user); the absorbed record survives the close.
  await settleFalJob({ requestId: r2.holdId, ok: false, userCancel: true })
  const [closed] = await sql<{ state: string; absorbed_credits: number | null }[]>`select state, absorbed_credits from public.media_jobs where id = ${r2.holdId}`
  assert.equal(closed!.state, 'failed')
  assert.equal(closed!.absorbed_credits, a2!.price_snapshot!.media!.priceCredits, 'closing the job keeps the absorbed cost')
}

await sql.end()
console.log('webhookSave.ledgercheck: ok')
