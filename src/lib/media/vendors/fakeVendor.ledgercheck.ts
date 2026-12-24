/**
 * W5: a new vendor is one vendor file plus the migration in docs/ADDING-A-VENDOR.md.
 * The fake vendor below lives in this test only, is registered the way a real
 * one is, and runs a paid job end to end through the shared code unchanged:
 * quote, hold, submit, result, saved file, one charge, clean ledger, and no
 * supplier name in any API reply. Mocked storage and sign-in; local Supabase
 * (the gate resets it, so the added CHECK entry doesn't outlive the run).
 * Run: npx tsx src/lib/media/vendors/fakeVendor.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
// Every submit checks that FAL_KEY is set, whatever the vendor (always true on staging and production).
process.env.FAL_KEY ??= 'ledgercheck-key'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { finishDeps } = await import('../finish')
const { jobRouteDeps } = await import('../jobRoutes')
const { supplierNamesIn } = await import('../supplierNames')
const { quoteMediaModel } = await import('../quote')
const { handleFalQueue } = await import('@/lib/fal/handleQueue')
const { vendorOfSnapshot, vendors } = await import('./index')
type MediaVendor = import('./index').MediaVendor
const quoteRoute = await import('@/app/api/gateway/media/quote/route')
const queueRoute = await import('@/app/api/gateway/media/queue/[...path]/route')
const jobRoute = await import('@/app/api/gateway/media/jobs/[id]/route')
const listRoute = await import('@/app/api/gateway/media/jobs/route')

const stamp = Date.now().toString(16)
const NAME = 'fake'

// --- The vendor file: everything vendor-specific, nothing else. --------------
const submitted: string[] = []
let result: 'pending' | 'success' = 'pending'
const fake: MediaVendor = {
  name: NAME as MediaVendor['name'],
  resendSafe: true,
  quoteIsFinal: true,
  billsSourceClip: false,
  falQueue: false,
  settleKey: 'hold',
  listModels: async () => [],
  estimateCost: async (items) => items.map(() => ({ costUsd: 0.5, listUsd: 0.5, percentDiscount: 0 })),
  holdUsd: () => null,
  chargesUpTo: () => false,
  prepareArgs: (_model, args) => args,
  async submit(model, _args, attemptKey) {
    submitted.push(`${model}:${attemptKey}`)
    const id = `fake-${submitted.length}-${stamp}`
    return { ok: true, requestId: id, statusUrl: `https://api.fake.test/jobs/${id}`, responseUrl: `https://api.fake.test/jobs/${id}`, cancelUrl: `https://api.fake.test/jobs/${id}/cancel` }
  },
  getResult: async () => (result === 'success' ? { state: 'success', payload: { video: { url: 'https://files.fake.test/out.mp4' } } } : { state: 'pending', payload: null }),
  cancel: async () => {},
  cancelAndConfirm: async () => true,
  readWebhook: async () => ({ ok: false, status: 404, error: 'no webhooks' }),
  readError: () => ({ code: 'generation_failed' }) as ReturnType<MediaVendor['readError']>,
}

// --- Registered like a real vendor, and the documented migration. ------------
Object.assign(vendors, { [NAME]: fake })
const doc = readFileSync(new URL('../../../../docs/ADDING-A-VENDOR.md', import.meta.url), 'utf8')
const migration = /```sql\n([\s\S]*?)```/.exec(doc)![1]!.replaceAll('<name>', NAME)
await sql.unsafe(migration)
assert.equal(vendorOfSnapshot({ media: { vendor: NAME } }), NAME, 'jobs find their vendor by name')

auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.mp4`
  return { path, signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
jobRouteDeps.sign = async (path) => ({ signedUrl: `https://storage.okvevo.test/${path}?fresh`, expiresAt: new Date(Date.now() + 9e5).toISOString() })
jobRouteDeps.sleep = async () => {
  result = 'success'
}

const modelId = `ledger-fake-${stamp}`
await sql`insert into public.media_models (id, display_name, type, kind, status) values (${modelId}, ${modelId}, 'video', 'model', 'active')`
await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${modelId}, ${NAME}, ${`fake/model-${stamp}`}, true)`

const uid = `fakevendor-${stamp}`
await ensureUserAndBilling(sql, uid, {
  plan: 'starter',
  planStatus: 'active',
  allocationBalance: 0,
  topUpBalance: 0,
  currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
})
await grantCredits({ uid, amount: 5000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })

const replies: unknown[] = []
async function api(res: Response) {
  const body = await res.json()
  replies.push(body)
  assert.ok(res.status < 300, `${res.status}: ${JSON.stringify(body)}`)
  return body
}
const req = (path: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://localhost/api/gateway/media${path}`, {
    method,
    headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const input = { prompt: 'a cat' }
const quote = await api(await quoteRoute.POST(req('/quote', 'POST', { model: modelId, args: input })))
const runId = `run-fake-${stamp}`
const queued = await api(
  await queueRoute.POST(req(`/queue/${modelId}`, 'POST', { ...input, run_id: runId }), { params: Promise.resolve({ path: [modelId] }) })
)
assert.equal(submitted.length, 1, 'submitted once, to the fake vendor')
assert.match(queued.status_url, /\/api\/gateway\/media\/queue\//, 'links point at our media path')
const [{ id }] = await sql<{ id: string }[]>`select id from public.media_jobs where user_id = ${uid}`
assert.equal(queued.job_id, id, 'the submit reply names the job to wait on')
const replay = await api(
  await queueRoute.POST(req(`/queue/${modelId}`, 'POST', { ...input, run_id: runId }), { params: Promise.resolve({ path: [modelId] }) })
)
assert.equal(replay.job_id, id, 'the same run_id again (app reopened) is the same job')
assert.equal(submitted.length, 1, 'and no second generation')
const quotedAgain = await quoteMediaModel({ modelOrEndpoint: modelId, args: { ...input, run_id: runId }, runId, uid, canonical: true })
assert.ok(!('error' in quotedAgain))
// Not added to `replies`: the v1.0.1 address itself says /fal/queue and must not change.
const v101 = await (
  await handleFalQueue(
    new NextRequest(`http://localhost/api/gateway/fal/queue/${modelId}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' },
      body: JSON.stringify(quotedAgain.request),
    }),
    [modelId],
    quotedAgain
  )
).json()
assert.match(v101.status_url, /\/api\/gateway\/fal\/queue\//, 'a v1.0.1 /fal/queue reply keeps /fal/queue links')
assert.equal(submitted.length, 1, 'still one generation')
const job = await api(await jobRoute.GET(req(`/jobs/${id}?wait=25`), { params: Promise.resolve({ id }) }))
assert.equal(job.state, 'completed', JSON.stringify(job))
assert.equal(job.outputs.length, 1)
assert.equal(job.credits, quote.credits, 'charged the quoted price')
await sql`update public.media_jobs set updated_at = now() - interval '1 minute' where id = ${id}`
await api(await listRoute.GET(req('/jobs')))

const billing = (await getBillingByUserId(sql, uid))!
const [charged] = await sql<{ n: number; c: number }[]>`
  select coalesce(sum(amount), 0)::int as n, count(*)::int as c from public.credit_transactions where user_id = ${uid} and type = 'debit'`
assert.deepEqual([charged!.n, charged!.c], [quote.credits, 1], 'one charge')
assert.equal(billing.allocationBalance, 5000 - quote.credits)
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === billing.id), [], 'ledger clean')
assert.deepEqual(supplierNamesIn(replies), [], 'no supplier name in any reply')

await sql.end()
console.log('fakeVendor.ledgercheck: ok')
