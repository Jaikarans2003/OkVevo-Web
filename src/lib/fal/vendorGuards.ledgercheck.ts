/**
 * W0: fal's key only ever goes to fal hosts; Higgsfield jobs use Higgsfield's
 * own key and addresses; a NULL payload reads as "no payload yet".
 * Run: npx tsx src/lib/fal/vendorGuards.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.HF_API_KEY_ID = 'hf-id'
process.env.HF_API_KEY_SECRET = 'hf-secret'
process.env.CRON_SECRET = 'cron-ledgercheck'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, insertJob } = await import('@/lib/db/wallet')
const { readGatewayJob } = await import('@/lib/gateway/debit')
const { falQueueCancel, falQueueGet } = await import('@/lib/fal/client')
const { handleCancel, handleResponse, handleStatus } = await import('@/lib/fal/handleQueue')
const { insertMediaJobRunning } = await import('@/lib/media/jobs')
const sweeper = await import('@/app/api/cron/media-sweeper/route')
const falDrift = await import('@/app/api/cron/fal-drift/route')

const FAL_AUTH = `Key ${process.env.FAL_KEY}`
const HF_AUTH = 'Key hf-id:hf-secret'
type Call = { url: string; method: string; auth: string }
const calls: Call[] = []
let routes: Record<string, unknown> = {}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  const auth = new Headers(init?.headers).get('authorization') ?? ''
  calls.push({ url, method: init?.method ?? 'GET', auth })
  if (url in routes) return Response.json(routes[url])
  return new Response('not found', { status: 404 })
}) as typeof fetch

function falKeyOnlyOnFalHosts() {
  for (const c of calls) {
    if (c.auth !== FAL_AUTH) continue
    const host = new URL(c.url).hostname
    assert.ok(
      ['fal.run', 'fal.ai'].some((d) => host === d || host.endsWith(`.${d}`)),
      `fal key sent to ${c.url}`
    )
  }
}

const stamp = Date.now().toString(16)
let seq = 0

async function user() {
  const uid = `vendor-guards-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 1000,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  return { uid, billingId: (await getBillingByUserId(sql, uid))!.id }
}

const jobBase = { provider: 'fal', estimatedCredits: 100, heldAllocation: 100, heldTopUp: 0 }
const snapshotFor = (vendor: 'fal' | 'higgsfield') => ({
  endpoint: 'ledger/model',
  unit: 'request',
  unitPrice: 0.05,
  source: 'media_quote',
  fetchedAt: new Date().toISOString(),
  rawUsd: 0.05,
  media: { vendor, priceCredits: 100, vendorCostUsd: 0.05 },
})
const hfSnapshot = snapshotFor('higgsfield')

// --- fal helpers refuse any non-fal host (parsed hostname, not text match). ---
for (const bad of [
  'https://api.higgsfield.ai/requests/r1/status',
  'https://fal.run.evil.test/x',
  'https://evil.test/?u=https://queue.fal.run/x',
  'https://evilfal.run/x',
  'not a url',
]) {
  await assert.rejects(falQueueGet(bad), `falQueueGet must refuse ${bad}`)
  await assert.rejects(falQueueCancel(bad), `falQueueCancel must refuse ${bad}`)
}
routes = { 'https://queue.fal.run/m/requests/ok/status': { status: 'IN_PROGRESS' } }
assert.equal((await falQueueGet('https://queue.fal.run/m/requests/ok/status')).status, 200)
assert.equal(await falQueueCancel('https://fal.ai/x'), 404)
assert.equal(calls.filter((c) => c.auth === FAL_AUTH).length, 2, 'refused calls never reach fetch')
falKeyOnlyOnFalHosts()

// --- fal job charged with NULL payload: response fetches the file from fal. ---
{
  const { uid, billingId } = await user()
  const id = `${uid}-fal`
  const responseUrl = `https://queue.fal.run/m/requests/${id}`
  routes = {
    [responseUrl]: { images: [{ url: 'https://v3b.fal.media/out.png' }] },
    [`${responseUrl}/status`]: { status: 'COMPLETED' },
  }
  await insertJob(sql, id, uid, billingId, {
    ...jobBase,
    status: 'settled',
    falStatusUrl: `${responseUrl}/status`,
    falResponseUrl: responseUrl,
  })
  assert.equal((await readGatewayJob(id))?.payload, undefined, 'NULL payload reads as no payload')
  const res = await handleResponse(uid, id)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { images: [{ url: 'https://v3b.fal.media/out.png' }] })
  assert.ok(calls.some((c) => c.url === responseUrl && c.auth === FAL_AUTH))
  falKeyOnlyOnFalHosts()
}

// --- Higgsfield job charged with NULL payload: asks Higgsfield's own status address. ---
{
  const { uid, billingId } = await user()
  const id = `${uid}-hf`
  const statusUrl = `https://api.higgsfield.ai/requests/${id}/status`
  const done = { status: 'completed', images: [{ url: 'https://cdn.test/hf.png' }] }
  routes = { [statusUrl]: done }
  await insertJob(sql, id, uid, billingId, {
    ...jobBase,
    status: 'settled',
    priceSnapshot: hfSnapshot,
    falStatusUrl: statusUrl,
    falResponseUrl: statusUrl,
  })
  const before = calls.length
  const st = await handleStatus(uid, id)
  assert.equal((await st.json()).status, 'COMPLETED', 'charged HF job is not "in progress" forever')
  const res = await handleResponse(uid, id)
  assert.deepEqual(await res.json(), done)
  const hfCalls = calls.slice(before)
  assert.ok(hfCalls.length >= 2)
  for (const c of hfCalls) assert.equal(c.auth, HF_AUTH, `HF address got ${c.auth}`)
  falKeyOnlyOnFalHosts()
}

// --- Higgsfield cancel: Higgsfield's key and cancel address only; released once HF confirms. ---
{
  const { uid, billingId } = await user()
  const id = `${uid}-hfcancel`
  const statusUrl = `https://api.higgsfield.ai/requests/${id}/status`
  const cancelUrl = `https://api.higgsfield.ai/requests/${id}/cancel`
  routes = { [statusUrl]: { status: 'canceled' }, [cancelUrl]: {} }
  await insertJob(sql, id, uid, billingId, {
    ...jobBase,
    status: 'submitted',
    priceSnapshot: hfSnapshot,
    falRequestId: `hf-${id}`,
    falStatusUrl: statusUrl,
    falResponseUrl: statusUrl,
    falCancelUrl: cancelUrl,
  })
  const before = calls.length
  const res = await handleCancel(uid, id)
  assert.deepEqual(await res.json(), { ok: true, state: 'done' })
  const hfCalls = calls.slice(before)
  assert.deepEqual(hfCalls.map((c) => [c.method, c.url, c.auth]), [
    ['POST', cancelUrl, HF_AUTH],
    ['GET', statusUrl, HF_AUTH],
  ])
  assert.equal((await readGatewayJob(id))?.status, 'released')
  falKeyOnlyOnFalHosts()
}

// --- fal-drift never polls a Higgsfield job with fal's key. ---
{
  const { uid, billingId } = await user()
  const id = `${uid}-drift`
  const statusUrl = `https://api.higgsfield.ai/requests/${id}/status`
  await insertJob(sql, id, uid, billingId, {
    ...jobBase,
    status: 'submitted',
    priceSnapshot: hfSnapshot,
    falRequestId: `hf-${id}`,
    falStatusUrl: statusUrl,
    createdAt: new Date(Date.now() - 6 * 3600_000),
    dispatchedAt: new Date(Date.now() - 6 * 3600_000),
  })
  routes = {}
  const before = calls.length
  await falDrift.POST(
    new NextRequest('http://localhost/api/cron/fal-drift', {
      method: 'POST',
      headers: { authorization: 'Bearer cron-ledgercheck' },
    })
  )
  assert.ok(!calls.slice(before).some((c) => c.url === statusUrl), 'fal-drift skipped the HF job')
  falKeyOnlyOnFalHosts()
}

// --- Sweeper finishing a fal job saves the result (response_url), not the status reply. ---
{
  const { uid, billingId } = await user()
  const holdId = `${uid}-sweep`
  const falId = `fal-${holdId}`
  const statusUrl = `https://queue.fal.run/m/requests/${falId}/status`
  const responseUrl = `https://queue.fal.run/m/requests/${falId}`
  const result = { images: [{ url: 'https://v3b.fal.media/swept.png' }] }
  routes = {
    [statusUrl]: { status: 'COMPLETED', response_url: responseUrl },
    [responseUrl]: result,
  }
  await insertJob(sql, holdId, uid, billingId, {
    ...jobBase,
    status: 'submitted',
    priceSnapshot: snapshotFor('fal'),
    falRequestId: falId,
    falStatusUrl: statusUrl,
    falResponseUrl: responseUrl,
  })
  await insertJob(sql, falId, uid, billingId, { ...jobBase, status: 'submitted', aliasOf: holdId })
  await sql`
    insert into public.media_models (id, display_name, type, kind, status)
    values (${`ledger-guard-${stamp}`}, 'Ledger guard', 'image', 'model', 'active')
    on conflict (id) do nothing
  `
  await insertMediaJobRunning({
    id: holdId,
    runId: `run-${holdId}`,
    userId: uid,
    billingAccountId: billingId,
    modelId: `ledger-guard-${stamp}`,
    vendor: 'fal',
    vendorRequestId: falId,
    payload: { status_url: statusUrl },
  })
  const [shape] = await sql`select jsonb_typeof(payload) as t from public.media_jobs where id = ${holdId}`
  assert.equal(shape?.t, 'object', 'media_jobs.payload is saved as an object, not a JSON string')
  // Rows written before the fix hold a JSON string; the sweeper must still read them.
  await sql`
    update public.media_jobs set payload = to_jsonb(payload::text), updated_at = now() - interval '20 minutes'
     where id = ${holdId}
  `
  await sweeper.POST(
    new NextRequest('http://localhost/api/cron/media-sweeper', {
      method: 'POST',
      headers: { authorization: 'Bearer cron-ledgercheck' },
    })
  )
  const swept = await readGatewayJob(holdId)
  assert.equal(swept?.status, 'settled')
  assert.deepEqual((swept?.payload as { images?: unknown })?.images, result.images, 'sweeper saved the file, not the status reply')
  falKeyOnlyOnFalHosts()
}

console.log('vendorGuards.ledgercheck: ok')
await sql.end({ timeout: 1 })
