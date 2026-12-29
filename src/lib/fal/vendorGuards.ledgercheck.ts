/**
 * W0: fal's key only ever goes to fal hosts; Higgsfield jobs use Higgsfield's
 * own key and addresses; reading a result never shows the vendor's own links.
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
const { finishDeps } = await import('@/lib/media/finish')
// The file is saved before the charge: a fake OkVevo storage that always works.
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.png`
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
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
  const status = (routes[url] as { httpStatus?: number } | undefined)?.httpStatus
  if (status) return new Response('vendor error', { status })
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

// --- Reading a job that is ready at the vendor: its own key only, and no vendor link in our reply. ---
for (const vendor of ['fal', 'higgsfield'] as const) {
  const { uid, billingId } = await user()
  const id = `${uid}-read`
  const base = vendor === 'fal' ? `https://queue.fal.run/m/requests/${id}` : `https://api.higgsfield.ai/requests/${id}/status`
  const statusUrl = vendor === 'fal' ? `${base}/status` : base
  routes =
    vendor === 'fal'
      ? { [statusUrl]: { status: 'COMPLETED', response_url: base }, [base]: { images: [{ url: 'https://v3b.fal.media/out.png' }] } }
      : { [statusUrl]: { status: 'completed', images: [{ url: 'https://cdn.test/hf.png' }] } }
  await insertJob(sql, id, uid, billingId, {
    ...jobBase,
    status: 'submitted',
    priceSnapshot: snapshotFor(vendor),
    falRequestId: `req-${id}`,
    falStatusUrl: statusUrl,
    falResponseUrl: base,
  })
  await insertJob(sql, `req-${id}`, uid, billingId, { ...jobBase, status: 'submitted', aliasOf: id })
  assert.equal((await readGatewayJob(id))?.payload, undefined, 'NULL payload reads as no payload')
  const before = calls.length
  const res = await handleResponse(uid, id)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { id: null }, 'files are on /media/jobs/:id, never here')
  assert.equal((await readGatewayJob(id))?.status, 'settled')
  const asked = calls.slice(before)
  assert.ok(asked.length >= 1)
  for (const c of asked) assert.equal(c.auth, vendor === 'fal' ? FAL_AUTH : HF_AUTH, `${c.url} got ${c.auth}`)
  const st = await handleStatus(uid, id)
  assert.equal((await st.json()).status, 'COMPLETED', 'a charged job is not "in progress" forever')
  falKeyOnlyOnFalHosts()
}

// --- A charged job without a saved result: a plain answer, no vendor asked. ---
{
  const { uid, billingId } = await user()
  const id = `${uid}-gone`
  await insertJob(sql, id, uid, billingId, { ...jobBase, status: 'settled', falStatusUrl: `https://queue.fal.run/m/requests/${id}/status` })
  const before = calls.length
  assert.equal((await (await handleStatus(uid, id)).json()).status, 'COMPLETED')
  const res = await handleResponse(uid, id)
  assert.equal(res.status, 410)
  assert.equal((await res.json()).error.message, 'This file is no longer available.')
  assert.equal(calls.length, before, 'no vendor is asked')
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

// --- fal-drift never polls a Higgsfield job; one with no media_jobs row (no sweeper) still alerts. ---
await sql`
  insert into public.media_models (id, display_name, type, kind, status)
  values (${`ledger-guard-${stamp}`}, 'Ledger guard', 'image', 'model', 'active')
  on conflict (id) do nothing
`
{
  const { uid, billingId } = await user()
  const old = new Date(Date.now() - 6 * 3600_000)
  const swept = `${uid}-drift-swept`
  const orphan = `${uid}-drift-orphan`
  for (const id of [swept, orphan]) {
    await insertJob(sql, id, uid, billingId, {
      ...jobBase,
      status: 'submitted',
      priceSnapshot: hfSnapshot,
      falRequestId: `hf-${id}`,
      falStatusUrl: `https://api.higgsfield.ai/requests/${id}/status`,
      createdAt: old,
      dispatchedAt: old,
    })
  }
  await insertMediaJobRunning({
    id: swept,
    runId: `run-${swept}`,
    userId: uid,
    billingAccountId: billingId,
    modelId: `ledger-guard-${stamp}`,
    vendor: 'higgsfield',
    vendorRequestId: `hf-${swept}`,
    payload: { status_url: `https://api.higgsfield.ai/requests/${swept}/status` },
  })
  routes = {}
  const before = calls.length
  await falDrift.POST(
    new NextRequest('http://localhost/api/cron/fal-drift', {
      method: 'POST',
      headers: { authorization: 'Bearer cron-ledgercheck' },
    })
  )
  assert.ok(!calls.slice(before).some((c) => c.url.includes(uid)), 'fal-drift never calls out for HF jobs')
  const alerted = async (id: string) =>
    (await sql`select 1 from public.ops_alerts where id like ${`falDrift-hold-unknown-${id}-%`}`).length > 0
  assert.equal(await alerted(swept), false, 'HF job the sweeper owns: no alert')
  assert.equal(await alerted(orphan), true, 'HF job with no media_jobs row: HIGH hold-unknown, not silent')
  falKeyOnlyOnFalHosts()
}

// --- Sweeper: fal COMPLETED but the result fetch errors → not settled, retried next sweep. ---
{
  const { uid, billingId } = await user()
  const holdId = `${uid}-sweep-err`
  const falId = `fal-${holdId}`
  const statusUrl = `https://queue.fal.run/m/requests/${falId}/status`
  const responseUrl = `https://queue.fal.run/m/requests/${falId}`
  routes = {
    [statusUrl]: { status: 'COMPLETED', response_url: responseUrl },
    [responseUrl]: { httpStatus: 503 },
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
  await sql`update public.media_jobs set updated_at = now() - interval '20 minutes' where id = ${holdId}`
  await sweeper.POST(
    new NextRequest('http://localhost/api/cron/media-sweeper', {
      method: 'POST',
      headers: { authorization: 'Bearer cron-ledgercheck' },
    })
  )
  assert.equal((await readGatewayJob(holdId))?.status, 'submitted', 'an error reply is never settled as the file')
  const [mj] = await sql`select state from public.media_jobs where id = ${holdId}`
  assert.equal(mj?.state, 'running', 'job stays open for the next sweep')
}

// --- Sweeper: fal COMPLETED with error_type (response_url 422) is a failed job → hold released. ---
{
  const { uid, billingId } = await user()
  const holdId = `${uid}-sweep-failed`
  const falId = `fal-${holdId}`
  const statusUrl = `https://queue.fal.run/m/requests/${falId}/status`
  const responseUrl = `https://queue.fal.run/m/requests/${falId}`
  routes = {
    [statusUrl]: { status: 'COMPLETED', error_type: 'content_policy_violation', response_url: responseUrl },
    [responseUrl]: { httpStatus: 422 },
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
  await sql`update public.media_jobs set updated_at = now() - interval '20 minutes' where id = ${holdId}`
  const out = await (
    await sweeper.POST(
      new NextRequest('http://localhost/api/cron/media-sweeper', {
        method: 'POST',
        headers: { authorization: 'Bearer cron-ledgercheck' },
      })
    )
  ).json()
  assert.ok(out.finished >= 1, 'one sweep settles the failed job')
  assert.equal((await readGatewayJob(holdId))?.status, 'released', 'a failed fal job releases its hold')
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
