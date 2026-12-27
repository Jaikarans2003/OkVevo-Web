/**
 * W3b job routes: list (cursor, fresh links, client_ref, available_until), wait
 * (finishes the job itself, wait cap), stop (queued, confirmed, not confirmed)
 * and the error table. Mocked vendors, storage and sign-in; local Supabase.
 * Run: npx tsx src/lib/media/jobRoutes.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits, releaseCredits, reserveCredits } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { reserveMediaRun, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { finishDeps } = await import('./finish')
const { seedProduct } = await import('./priceTable.fixture')
const { quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { planMediaAttempts } = await import('./attempts')
const { WAITER_CAP, jobRouteDeps, listJobs } = await import('./jobRoutes')
const { checkJob, readTimerJob } = await import('./timer')
const listRoute = await import('@/app/api/gateway/media/jobs/route')
const jobRoute = await import('@/app/api/gateway/media/jobs/[id]/route')
const cancelRoute = await import('@/app/api/gateway/media/jobs/[id]/cancel/route')
const quoteRoute = await import('@/app/api/gateway/media/quote/route')
const queueRoute = await import('@/app/api/gateway/media/queue/[...path]/route')
type Submitters = import('./attempts').VendorSubmitters
type SubmitResult = Awaited<ReturnType<Submitters['submit']>>

const stamp = Date.now().toString(16)
let seq = 0

auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
let routes: Record<string, unknown> = {}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url in routes) return Response.json(routes[url])
  return new Response('not found', { status: 404 })
}) as typeof fetch
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.mp4`
  return { path, signedUrl: `https://signed.test/${path}?old`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
let signs = 0
jobRouteDeps.sign = async (path) => ({ signedUrl: `https://signed.test/${path}?fresh=${++signs}`, expiresAt: new Date(Date.now() + 9e5).toISOString() })
const video = { video: { url: 'https://cdn.vendor.test/out.mp4' } }

const modelId = `ledger-jobs-${stamp}`
const modelPath = `ledger/jobs-${stamp}`
await sql`insert into public.media_models (id, display_name, type, kind, status) values (${modelId}, ${modelId}, 'video', 'model', 'active')`
await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${modelId}, 'fal', ${modelPath}, true)`
await sql`
  insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
  values ('fal', ${modelPath}, 'default', 0.5, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
`

// The quote and submit routes price from the price table.
const product = await seedProduct(sql, `ledger-product-${stamp}`, [{ vendor: 'fal', path: `ledger/product-${stamp}`, lines: [{ meter: 'request', usd: 0.5 }] }])

const users: string[] = []
async function newUser(): Promise<string> {
  const uid = `jobs-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  await grantCredits({ uid, amount: 5000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  users.push(uid)
  return uid
}
async function wallet(uid: string) {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}
const debits = async (id: string) =>
  (await sql<{ n: number }[]>`select coalesce(sum(amount), 0)::int as n from public.credit_transactions where request_id = ${id} and type = 'debit'`)[0]!.n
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
const accepted = (requestId: string): SubmitResult => ({
  ok: true,
  requestId,
  statusUrl: `https://queue.fal.run/m/requests/${requestId}/status`,
  responseUrl: `https://queue.fal.run/m/requests/${requestId}`,
  cancelUrl: `https://queue.fal.run/m/requests/${requestId}/cancel`,
})
const fakes = (r: SubmitResult): Submitters => ({ submit: async () => r, cancel: async () => {} })
const completed = (falId: string) => ({
  [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'COMPLETED', response_url: `https://queue.fal.run/m/requests/${falId}` },
  [`https://queue.fal.run/m/requests/${falId}`]: video,
})
const inProgress = (falId: string) => ({ [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'IN_PROGRESS' } })

async function start(uid: string, name: string, submit = true) {
  const runId = `run-jobs-${name}-${stamp}`
  const q = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid, canonical: true })
  if ('error' in q) throw new Error(q.error)
  const { reserved } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: q, extra: { runId, endpoint: modelId, falBody: { prompt: 'x' } } })
  await planMediaAttempts(reserved.holdId, runId, q)
  const falId = `fal-jobs-${name}-${stamp}`
  if (submit) await submitReservedHold(uid, runId, reserved.holdId, false, false, fakes(accepted(falId)))
  return { holdId: reserved.holdId, falId }
}
const call = (path: string, uid: string, method = 'GET') =>
  new NextRequest(`http://localhost/api/gateway/media/jobs${path}`, { method, headers: { authorization: `Bearer ${uid}` } })
const getJob = async (uid: string, id: string, wait = 0) =>
  (await jobRoute.GET(call(`/${id}?wait=${wait}`, uid), { params: Promise.resolve({ id }) })).json()
const stop = async (uid: string, id: string) =>
  (await cancelRoute.POST(call(`/${id}/cancel`, uid, 'POST'), { params: Promise.resolve({ id }) })).json()

// --- Real submit route stores client_ref; job + list return it; a replay keeps the first. ---
{
  const u = await newUser()
  const falSubmit = vendors.fal.submit
  vendors.fal.submit = async () => ({
    ok: true,
    requestId: `fal-jobs-client-ref-${stamp}`,
    statusUrl: `https://queue.fal.run/m/requests/fal-jobs-client-ref-${stamp}/status`,
    responseUrl: `https://queue.fal.run/m/requests/fal-jobs-client-ref-${stamp}`,
    cancelUrl: `https://queue.fal.run/m/requests/fal-jobs-client-ref-${stamp}/cancel`,
  })
  const post = (path: string, body: unknown) =>
    new NextRequest(`http://localhost/api/gateway/media/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${u}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  try {
    const quote = await (await quoteRoute.POST(post('quote', { model: product, args: { prompt: 'x' } }))).json()
    const runId = `run-jobs-client-ref-${stamp}`
    const first = await queueRoute.POST(
      post(`queue/${product}`, { run_id: runId, prompt: 'x', approved_credits: quote.credits, client_ref: { chat_id: 'chat-1' } }),
      { params: Promise.resolve({ path: [product] }) }
    )
    const queued = await first.json()
    assert.equal(first.status, 200, JSON.stringify(queued))
    assert.ok(queued.job_id, 'submit names the job')
    const job = await getJob(u, queued.job_id)
    assert.deepEqual(job.client_ref, { chat_id: 'chat-1' }, 'the job route returns the chat id from submit')
    await sql`update public.media_jobs set updated_at = updated_at - interval '10 seconds' where id = ${queued.job_id}`
    const listed = await (await listRoute.GET(call('', u))).json()
    const row = listed.jobs.find((j: { id: string }) => j.id === queued.job_id)
    assert.deepEqual(row?.client_ref, { chat_id: 'chat-1' }, 'the jobs list returns the same chat id')
    const replay = await queueRoute.POST(
      post(`queue/${product}`, { run_id: runId, prompt: 'x', approved_credits: quote.credits, client_ref: { chat_id: 'chat-2' } }),
      { params: Promise.resolve({ path: [product] }) }
    )
    const replayed = await replay.json()
    assert.equal(replay.status, 200, JSON.stringify(replayed))
    assert.equal(replayed.job_id, queued.job_id, 'the same run_id is the same job')
    assert.deepEqual((await getJob(u, queued.job_id)).client_ref, { chat_id: 'chat-1' }, 'replay keeps the first client_ref')
  } finally {
    vendors.fal.submit = falSubmit
  }
}

// --- Quote → submit → wait → file, with no app needed in between. ---
const uid = await newUser()
const done = await start(uid, 'wait')
{
  routes = inProgress(done.falId)
  jobRouteDeps.sleep = async () => {
    routes = completed(done.falId)
    await sql`update public.media_jobs set last_checked_at = null where id = ${done.holdId}`
  }
  const job = await getJob(uid, done.holdId, 25)
  assert.equal(job.state, 'completed', 'the wait call finished the job')
  assert.equal(job.outputs.length, 1)
  assert.match(job.outputs[0].url, /fresh=/, 'a fresh link, not the saved one')
  assert.equal(job.credits, 1000)
  assert.equal(await debits(done.holdId), 1000, 'charged once')
  const again = await getJob(uid, done.holdId, 25)
  assert.notEqual(again.outputs[0].url, job.outputs[0].url, 'every read signs a new link')
  assert.equal(await debits(done.holdId), 1000)
  assert.ok(Math.abs(Date.parse(job.available_until) - Date.now() - 90 * 864e5) < 60_000, 'kept 90 days')
  assert.equal(job.error, null)
  assert.equal((await getJob('someone-else', done.holdId)).error?.message, 'That job was not found.', "another user's job is hidden")
  await ledgerClean('wait')
}

// --- The wait route and the timer finish the same job at the same moment: one charge, one file. ---
{
  const other = await newUser()
  const both = await start(other, 'both')
  routes = completed(both.falId)
  jobRouteDeps.sleep = async () => {}
  const timerJob = (await readTimerJob(both.holdId))!
  const [viaWait] = await Promise.all([getJob(other, both.holdId, 5), checkJob(timerJob), checkJob(timerJob)])
  const job = viaWait.state === 'completed' ? viaWait : await getJob(other, both.holdId, 5)
  assert.equal(job.state, 'completed')
  assert.equal(job.outputs.length, 1)
  assert.equal(await debits(both.holdId), 1000, 'charged once')
  await ledgerClean('wait and timer together')
}

// --- A short wait answers with poll_after_s while the job runs. ---
const slow = await start(uid, 'slow')
{
  routes = inProgress(slow.falId)
  jobRouteDeps.sleep = async () => {}
  const job = await getJob(uid, slow.holdId, 1)
  assert.equal(job.state, 'running')
  assert.ok(job.poll_after_s > 0)
  assert.equal(job.credits, 1000, 'shows the held amount')
}

// --- 50 waiters: 8 wait, the rest answer at once with poll_after_s. ---
{
  let open!: () => void
  const gate = new Promise<void>((r) => (open = r))
  jobRouteDeps.sleep = () => gate
  const answered: unknown[] = []
  const calls = Array.from({ length: 50 }, () => getJob(uid, slow.holdId, 25).then((j) => (answered.push(j), j)))
  for (let i = 0; i < 100 && answered.length < 50 - WAITER_CAP; i++) await new Promise((r) => setTimeout(r, 20))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(answered.length, 50 - WAITER_CAP, 'beyond the cap answers at once')
  assert.ok(answered.every((j) => (j as { poll_after_s?: number }).poll_after_s! > 0))
  routes = completed(slow.falId)
  await sql`update public.media_jobs set last_checked_at = null where id = ${slow.holdId}`
  open()
  const all = await Promise.all(calls)
  assert.equal(all.filter((j) => j.state === 'completed').length, WAITER_CAP, 'the waiting calls get the file')
  assert.equal(await debits(slow.holdId), 1000, 'charged once')
  await ledgerClean('waiters')
}

// --- List: cursor, at most the limit, fresh links, client_ref. ---
{
  await sql`update public.media_jobs set client_ref = ${sql.json({ session: 's1', message: 'm1' })} where id = ${done.holdId}`
  assert.ok(!(await listJobs(uid, null)).jobs.some((j) => j.id === done.holdId), 'a change from the last 5 s is not listed yet')
  await sql`update public.media_jobs set updated_at = updated_at - interval '10 seconds' where user_id = ${uid}`
  const first = await (await listRoute.GET(call('?limit=1', uid))).json()
  assert.equal(first.jobs.length, 1)
  assert.ok(first.next, 'more to read')
  const seen = [first.jobs[0].id]
  let next = first.next
  while (next) {
    const page = await (await listRoute.GET(call(`?limit=1&after=${next}`, uid))).json()
    seen.push(...page.jobs.map((j: { id: string }) => j.id))
    assert.ok(seen.length <= 2, 'the cursor never repeats a job')
    next = page.next
  }
  assert.deepEqual(new Set(seen), new Set([done.holdId, slow.holdId]), 'every job once')
  assert.equal(seen.length, 2)
  const all = await listJobs(uid, null)
  const row = all.jobs.find((j) => j.id === done.holdId)!
  assert.deepEqual(row.client_ref, { session: 's1', message: 'm1' })
  assert.match(row.outputs[0]!.url, /fresh=/)
  assert.equal((await listJobs('nobody', null)).jobs.length, 0)
  assert.equal((await listRoute.GET(new NextRequest('http://localhost/api/gateway/media/jobs'))).status, 401)
}

// --- Stop: queued → back at once; started + vendor confirms → back; started, not confirmed → made and charged. ---
{
  const u = await newUser()
  const queued = await start(u, 'stop-queued', false)
  assert.equal((await stop(u, queued.holdId)).state, 'done')
  assert.equal(await wallet(u), 5000, 'queued: credits back at once')

  const confirmed = await start(u, 'stop-confirmed')
  routes = {
    [`https://queue.fal.run/m/requests/${confirmed.falId}/cancel`]: {},
    [`https://queue.fal.run/m/requests/${confirmed.falId}/status`]: { status: 'CANCELLED' },
  }
  assert.equal((await stop(u, confirmed.holdId)).state, 'done')
  assert.equal(await wallet(u), 5000, 'vendor confirmed: credits back')
  assert.equal(await debits(confirmed.holdId), 0)

  const late = await start(u, 'stop-late')
  routes = { ...inProgress(late.falId), [`https://queue.fal.run/m/requests/${late.falId}/cancel`]: {} }
  assert.equal((await stop(u, late.holdId)).state, 'running', 'already being made')
  routes = completed(late.falId)
  await checkJob((await readTimerJob(late.holdId))!)
  assert.equal(await debits(late.holdId), 1000, 'delivered and charged as normal')
  assert.equal((await getJob(u, late.holdId)).state, 'completed')
  assert.equal((await stop(u, late.holdId)).state, 'done', 'stopping a finished job changes nothing')
  assert.equal(await debits(late.holdId), 1000)
  await ledgerClean('stop')
}

// --- Error table: our code, 0 credits, no vendor name. ---
{
  const u = await newUser()
  for (const [code, shown] of [['content_rejected', 'content_rejected'], ['file_not_saved', 'generation_failed'], ['no_output', 'generation_failed']] as const) {
    const j = await start(u, `err-${code}`, false)
    await sql`update public.media_jobs set state = 'failed', error = ${sql.json({ code })}, vendor = 'fal' where id = ${j.holdId}`
    const job = await getJob(u, j.holdId)
    assert.equal(job.state, 'failed')
    assert.equal(job.error.code, shown, `${code} shows as ${shown}`)
    assert.equal(job.error.credits_charged, 0)
    assert.equal(job.credits, 0)
    assert.doesNotMatch(JSON.stringify(job), /\bfal\b|higgsfield/i, 'no vendor name')
  }
}

// --- Section E through the routes: quote's credits_short and the submit's error body carry the real amounts. ---
{
  const u = await newUser()
  await reserveCredits({ uid: u, requestId: `run-held-${stamp}`, provider: 'tavily', estimatedCredits: 4500 })
  const post = (path: string, body: unknown) =>
    new NextRequest(`http://localhost/api/gateway/media/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${u}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const quote = await (await quoteRoute.POST(post('quote', { model: product, args: { prompt: 'x' } }))).json()
  assert.equal(quote.affordable, false)
  assert.equal(quote.credits_short.kind, 'credits_held')
  assert.equal(quote.credits_short.message, '4,500 credits are held for chats and generations that are still running or were just stopped. Please try again shortly.')
  const res = await queueRoute.POST(post(`queue/${product}`, { run_id: `run-short-${stamp}`, prompt: 'x' }), { params: Promise.resolve({ path: [product] }) })
  const body = await res.json()
  assert.equal(res.status, 429)
  assert.equal(body.error.code, 'credits_held')
  assert.equal(body.error.message, quote.credits_short.message)
  assert.deepEqual(
    [body.error.credits_needed, body.error.credits_available, body.error.credits_held, body.error.credits_refunding],
    [quote.credits, 500, 4500, 0]
  )
  assert.doesNotMatch(JSON.stringify(body), /\bfal\b|higgsfield/i, 'no vendor name')
  await releaseCredits(`run-held-${stamp}`)
  await ledgerClean('section E routes')
}

await sql.end()
console.log('jobRoutes.ledgercheck: ok')
