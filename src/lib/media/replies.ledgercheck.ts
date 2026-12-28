/**
 * v1.0.2: every reply the app reads about images and videos, over the real routes: price, start,
 * running, finished, failed with its reason, list, model list, and every refusal. Each one has its
 * code and its plain sentence, holds or returns the right credits, and names no supplier.
 * Chat's own "busy" is in gateway/chatPlaces. Mocked vendors, storage and sign-in; local Supabase.
 * Run: npx tsx src/lib/media/replies.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ??= 'ledgercheck-bucket'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth, getAdminBucket } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits, upsertQueue } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { finishDeps } = await import('./finish')
const { jobRouteDeps } = await import('./jobRoutes')
const { seedProduct } = await import('./priceTable.fixture')
const { supplierNamesIn } = await import('./supplierNames')
const { checkJob, readTimerJob } = await import('./timer')
const { vendors } = await import('./vendors')
const quoteRoute = await import('@/app/api/gateway/media/quote/route')
const queueRoute = await import('@/app/api/gateway/media/queue/[...path]/route')
const listRoute = await import('@/app/api/gateway/media/jobs/route')
const jobRoute = await import('@/app/api/gateway/media/jobs/[id]/route')
const cancelRoute = await import('@/app/api/gateway/media/jobs/[id]/cancel/route')
const modelsRoute = await import('@/app/api/gateway/media/models/route')
const modelRoute = await import('@/app/api/gateway/media/models/[id]/route')
type VendorResult = import('./vendors').VendorResult
type Args = Record<string, unknown>

const stamp = Date.now().toString(16)
let seq = 0

auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}`
  return { path, signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
jobRouteDeps.sign = async (path) => ({ signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: '2030-01-01T00:00:00.000Z' })

// --- Two vendors that answer what the test says; their words must never reach a reply. ---
const RAW = 'fal.ai worker 17 says no'
const sent: string[] = []
const says = new Map<string, VendorResult>()
let refusal: { status: number; body?: string } | null = null
let hang: Promise<void> | null = null
for (const name of ['fal', 'higgsfield'] as const) {
  const v = vendors[name]
  v.prepareArgs = (_m, args) => args
  v.submit = async () => {
    await hang
    if (refusal) return { ok: false, status: refusal.status, message: RAW, body: refusal.body }
    const id = `${name}-rp-${++seq}-${stamp}`
    sent.push(id)
    const url = `https://queue.${name}.test/requests/${id}`
    return { ok: true, requestId: id, statusUrl: `${url}/status`, responseUrl: url, cancelUrl: `${url}/cancel` }
  }
  v.getResult = async (statusUrl) => says.get(statusUrl.split('/').at(-2)!) ?? { state: 'pending', payload: null }
  v.cancelAndConfirm = async () => true
}

// --- Users and calls ---------------------------------------------------------------------------
const users: string[] = []
async function newUser(credits = 5000, planStatus = 'active') {
  const uid = `replies-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, { plan: 'starter', planStatus, allocationBalance: 0, topUpBalance: 0, currentPeriodEnd: new Date(Date.now() + 30 * 864e5) })
  if (credits) await grantCredits({ uid, amount: credits, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  users.push(uid)
  return uid
}
const wallet = async (uid: string) => {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}
const holds = async (uid: string) => (await sql<{ n: number }[]>`select count(*)::int as n from public.gateway_jobs where user_id = ${uid} and alias_of is null`)[0]!.n

type Reply = { status: number; body: any; headers: Headers }
let checked = 0
async function read(res: Response): Promise<Reply> {
  const text = await res.text()
  assert.deepEqual(supplierNamesIn(text), [], `a supplier name in: ${text}`)
  assert.doesNotMatch(text, /worker 17|_KEY|undefined|\bat .*\.ts:/, `internal words in: ${text}`)
  checked += 1
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers }
}
const req = (uid: string | null, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost/api/gateway/media/${path}`, {
    method,
    headers: { ...(uid ? { authorization: `Bearer ${uid}` } : {}), 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const quote = async (uid: string | null, model: string, args: Args = { prompt: 'x' }) => read(await quoteRoute.POST(req(uid, 'quote', 'POST', { model, args })))
const queue = async (uid: string | null, method: 'GET' | 'POST', path: string, body?: unknown) =>
  read(await queueRoute[method](req(uid, `queue/${path}`, method, body), { params: Promise.resolve({ path: path.split('/') }) }))
const submit = (uid: string | null, model: string, args: Args = {}) => queue(uid, 'POST', model, { prompt: 'x', run_id: `run-rp-${seq++}-${stamp}`, ...args })
const job = async (uid: string | null, id: string) => read(await jobRoute.GET(req(uid, `jobs/${id}`), { params: Promise.resolve({ id }) }))
const list = async (uid: string | null) => read(await listRoute.GET(req(uid, 'jobs')))
const stop = async (uid: string | null, id: string) => read(await cancelRoute.POST(req(uid, `jobs/${id}/cancel`, 'POST'), { params: Promise.resolve({ id }) }))

/** The vendor finishes (or fails) the job this user sent last, and the timer looks. */
async function vendorSays(id: string, result: VendorResult) {
  says.set(sent.at(-1)!, result)
  await checkJob((await readTimerJob(id))!)
}
function refused(r: Reply, status: number, code: string | undefined, message: string, why: string) {
  assert.deepEqual([r.status, r.body.error?.code, r.body.error?.message], [status, code, message], `${why}: ${JSON.stringify(r.body)}`)
  if (code) assert.equal(r.body.error.credits_charged, 0, `${why}: says nothing was charged`)
}

const line = (usd: number) => [{ meter: 'request' as const, usd }]
const duration = { duration: { type: 'integer', enum: [5, 10], default: 5 } }
const video = await seedProduct(sql, `rp-video-${stamp}`, [{ vendor: 'fal', path: `ledger/rp-video-${stamp}`, properties: duration, lines: line(0.5) }])
const image = await seedProduct(sql, `rp-image-${stamp}`, [{ vendor: 'fal', path: `ledger/rp-image-${stamp}`, lines: line(0.02) }], 'image')
const both = await seedProduct(sql, `rp-both-${stamp}`, [
  { vendor: 'fal', path: `ledger/rp-both-${stamp}`, properties: duration, lines: line(0.5) },
  { vendor: 'higgsfield', path: `ledger/rp-both-hf-${stamp}`, properties: duration, lines: line(0.3) },
])
const files = await seedProduct(sql, `rp-files-${stamp}`, [
  { vendor: 'fal', path: `ledger/rp-files-${stamp}`, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'], lines: line(0.1) },
])
const dear = await seedProduct(sql, `rp-dear-${stamp}`, [{ vendor: 'fal', path: `ledger/rp-dear-${stamp}`, lines: line(50) }])
const soul = await seedProduct(sql, `rp-soul-${stamp}`, [{ vendor: 'higgsfield', path: `ledger/rp-soul-${stamp}`, properties: { custom_reference_id: { type: 'string' } }, lines: line(0.1) }], 'image')

const made = { state: 'success', payload: { video: { url: 'https://v3.fal.media/files/waves.mp4' } } } as const
const CREDITS_BACK = 'Your credits were returned.'

// === Price =======================================================================================
{
  const uid = await newUser()
  const { status, body } = await quote(uid, both)
  assert.equal(status, 200)
  const { snapshotId, expiresAt, ...rest } = body
  assert.ok(snapshotId && Date.parse(expiresAt) > Date.now(), 'the price has an end time')
  assert.deepEqual(rest, {
    credits: 1000,
    credits_min: 600,
    credits_max: 1000,
    settings: { prompt: 'x', duration: 5 },
    message: 'Two makers can make this. You pay the price of the one that makes it; up to the higher price is held.',
    affordable: true,
    credits_short: null,
    upTo: false,
    needs_ok: rest.needs_ok,
    model: both,
  })
  assert.equal(typeof rest.needs_ok, 'boolean')
  assert.equal(await holds(uid), 0, 'a price holds nothing')

  const poor = await quote(await newUser(300), video)
  assert.equal(poor.body.affordable, false)
  assert.equal(poor.body.credits_short.message, 'This needs 1,000 credits and you have 300 available. Choose a cheaper option, top up or upgrade.')
}

// === Started, running, finished: video ===========================================================
const main = await newUser()
const REF = { chat_id: 'chat-é😀', message: { n: 1, list: [null, true, 'a "b"'] } }
let finishedId = ''
{
  const runId = `run-rp-main-${stamp}`
  const args = { run_id: runId, duration: 5, approved_credits: 1000, client_ref: REF }
  const started = await submit(main, video, args)
  assert.equal(started.status, 200, JSON.stringify(started.body))
  const id = (finishedId = started.body.job_id)
  assert.deepEqual([started.body.status, started.body.state, started.body.queue_position], ['IN_QUEUE', 'running', 0])
  for (const [k, end] of [['response_url', ''], ['status_url', '/status'], ['cancel_url', '/cancel']] as const) {
    assert.ok(started.body[k].endsWith(`/api/gateway/media/queue/${video}/requests/${id}${end}`), `${k}: ${started.body[k]}`)
  }

  const running = (await job(main, id)).body
  assert.deepEqual(
    [running.id, running.model, running.state, running.credits, running.outputs, running.error, running.available_until, running.poll_after_s],
    [id, video, 'running', 1000, [], null, null, 5]
  )
  assert.deepEqual(running.client_ref, REF, 'client_ref comes back exactly as sent')
  assert.equal((await queue(main, 'GET', `${video}/requests/${id}/status`)).body.status, 'IN_PROGRESS')
  const early = await queue(main, 'GET', `${video}/requests/${id}`)
  refused(early, 400, undefined, 'This is still being made.', 'result asked too early')

  // The same message again (the app was closed and opened): the same job. With another file or setting: refused.
  const again = await submit(main, video, args)
  assert.deepEqual([again.status, again.body.job_id], [200, id], 'the same run_id is the same job')
  const other = await submit(main, video, { ...args, duration: 10 })
  refused(other, 409, undefined, 'This was already sent with other settings or files (idempotency conflict). Check your jobs before trying again.', 'other settings')
  assert.deepEqual([sent.length, await holds(main)], [1, 1], 'one job, one hold')

  await vendorSays(id, made)
  const done = (await job(main, id)).body
  assert.deepEqual([done.state, done.credits, done.error, done.outputs.length], ['completed', 1000, null, 1])
  assert.match(done.outputs[0].url, /^https:\/\/storage\.okvevo\.test\//)
  assert.ok(Date.parse(done.available_until) > Date.now() + 89 * 864e5)
  assert.deepEqual(done.client_ref, REF)
  assert.ok(!('draft_until' in done) && !('poll_after_s' in done))
  assert.equal((await queue(main, 'GET', `${video}/requests/${id}/status`)).body.status, 'COMPLETED')
  assert.deepEqual((await queue(main, 'GET', `${video}/requests/${id}`)).body, { id: null }, 'the result call never carries the vendor reply')
  assert.equal(await wallet(main), 4000, 'charged once, whatever is read')

  // A draft says until when it can be finished in full quality.
  await sql`update public.media_jobs set payload = coalesce(payload, '{}') || '{"draft":{"until":"2030-01-01T00:00:00Z"}}' where id = ${id}`
  assert.equal((await job(main, id)).body.draft_until, '2030-01-01T00:00:00Z')
}

// === Pictures: two files, two links ==============================================================
{
  const id = (await submit(main, image)).body.job_id
  await vendorSays(id, { state: 'success', payload: { images: [{ url: 'https://v3.fal.media/0.png' }, { url: 'https://v3.fal.media/1.png' }] } })
  const done = (await job(main, id)).body
  assert.deepEqual([done.state, done.outputs.length, done.credits], ['completed', 2, 40])
}

// === Failed, with the reason =====================================================================
const failedIds: string[] = []
{
  for (const [why, payload, code, message] of [
    ['content rules', { detail: [{ type: 'content_policy_violation', msg: RAW }] }, 'content_rejected', `This request was declined by the content rules. ${CREDITS_BACK} Try a different prompt or file.`],
    ['a file it cannot read', { detail: [{ type: 'image_load_error', msg: RAW }] }, 'unsupported_file', `One of the files could not be used. ${CREDITS_BACK} Check its format and size, then try again.`],
    ['the vendor broke', { error: RAW }, 'generation_failed', `The generation failed. ${CREDITS_BACK} Please try again.`],
  ] as const) {
    const before = await wallet(main)
    const id = (await submit(main, video)).body.job_id
    failedIds.push(id)
    await vendorSays(id, { state: 'failed', payload })
    const { body } = await job(main, id)
    assert.deepEqual([body.state, body.credits, body.outputs], ['failed', 0, []], why)
    assert.deepEqual([body.error.code, body.error.message, body.error.credits_charged], [code, message, 0], why)
    const status = await queue(main, 'GET', `${video}/requests/${id}/status`)
    assert.ok(status.status >= 400)
    assert.deepEqual([status.body.error.code, status.body.error.message], [code, message], `${why}: the status call says the same`)
    assert.equal((await queue(main, 'GET', `${video}/requests/${id}`)).status, 410)
    assert.equal(await wallet(main), before, `${why}: credits are back`)
  }
}

// === Stopped by the user =========================================================================
{
  const id = (await submit(main, video)).body.job_id
  assert.deepEqual((await stop(main, id)).body, { ok: true, state: 'done' })
  const { body } = await job(main, id)
  assert.deepEqual([body.state, body.error.message], ['failed', `This generation was stopped. ${CREDITS_BACK}`])
  failedIds.push(id)
}

// === The list ====================================================================================
{
  await sql`update public.media_jobs set updated_at = updated_at - interval '10 seconds' where user_id = ${main}`
  const { body } = await list(main)
  const byId = new Map<string, any>(body.jobs.map((j: { id: string }) => [j.id, j]))
  assert.equal(byId.size, 6, 'every job of this user')
  assert.deepEqual(byId.get(finishedId), (await job(main, finishedId)).body, 'a job reads the same in the list')
  for (const id of failedIds) assert.ok(byId.get(id).error.message.includes(CREDITS_BACK))
  assert.deepEqual((await list(await newUser())).body, { jobs: [], next: null })
}

// === A setting it does not take ==================================================================
{
  const uid = await newUser()
  for (const r of [await quote(uid, video, { prompt: 'x', duration: 7 }), await submit(uid, video, { duration: 7 })]) {
    refused(r, 400, 'invalid_setting', 'Some settings are not available for this model.', 'wrong length')
    assert.equal(r.body.error.fields.length, 1)
    const [f] = r.body.error.fields
    assert.deepEqual([f.field, f.reason, f.got, f.allowed], ['duration', 'not_allowed', 7, [5, 10]])
  }
  for (const r of [await quote(uid, video, { prompt: 'x', sparkle: 1 }), await submit(uid, video, { sparkle: 1 })]) {
    refused(r, 400, 'invalid_setting', 'Some settings are not available for this model.', 'unknown setting')
    assert.deepEqual([r.body.error.fields[0].field, r.body.error.fields[0].reason], ['sparkle', 'not_supported'])
  }
  // Someone else's trained character.
  const r = await submit(uid, soul, { extra: { custom_reference_id: randomUUID() } })
  refused(r, 400, 'invalid_setting', 'Some settings are not available for this model.', 'a character of someone else')
  assert.deepEqual(r.body.error.fields, [{ field: 'custom_reference_id', reason: 'not_allowed', ask: 'That character is not in your account. Pick one of your own.' }])
  // More than one job may use.
  const rich = await newUser(200_000)
  refused(await submit(rich, dear), 400, 'invalid_setting', 'This would need 100,000 credits. One job can use at most 70,000. Choose a shorter length or a lower quality.', 'too dear')
  assert.deepEqual([await holds(uid), await holds(rich)], [0, 0], 'nothing was held')
}

// === No such model, no such job ==================================================================
{
  const uid = await newUser()
  const typo = video.replace('video', 'vidoe')
  for (const r of [await quote(uid, typo), await submit(uid, typo), await submit(uid, `nobody/makes/${video}`)]) {
    refused(r, 400, 'model_not_found', 'That model was not found.', 'unknown model')
    assert.ok(r.body.error.nearest.length > 0 && r.body.error.nearest.length <= 5)
  }
  assert.ok((await quote(uid, typo)).body.error.nearest.includes(video), 'names the nearest one')
  // Another user's job reads like one that is not there.
  for (const r of [await job(uid, finishedId), await stop(uid, finishedId), await queue(uid, 'GET', `${video}/requests/${finishedId}`), await queue(uid, 'GET', `${video}/requests/nope/status`)]) {
    refused(r, 404, undefined, 'That job was not found.', 'not your job')
  }
}

// === Files =======================================================================================
{
  const uid = await newUser()
  const upload = async () => {
    const id = randomUUID()
    await sql`insert into public.drama_uploads (id, user_id, path, kind, duration_seconds, generation, created_at) values (${id}, ${uid}, 'x', 'video', 5, '1', now())`
    return `drama-upload://${id}`
  }
  let generation = '1'
  Object.getPrototypeOf(getAdminBucket()).file = () => ({
    getMetadata: async () => [{ generation }],
    getSignedUrl: async () => ['https://storage.okvevo.test/upload'],
  })
  const runId = `run-rp-file-${stamp}`
  const [one, two] = [await upload(), await upload()]
  const first = await submit(uid, files, { run_id: runId, video_refs: [one] })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal((await submit(uid, files, { run_id: runId, video_refs: [one] })).body.job_id, first.body.job_id, 'the same file: the same job')
  const other = await submit(uid, files, { run_id: runId, video_refs: [two] })
  assert.equal(other.status, 409, 'another file is never answered with the first job')
  assert.match(other.body.error.message, /idempotency/)
  assert.equal(await holds(uid), 1)
  generation = '2'
  refused(await submit(uid, files, { video_refs: [two] }), 400, 'unsupported_file', 'One of the files is no longer available. Please add it again.', 'file gone')
  assert.equal(await holds(uid), 1, 'nothing was held for a file that is gone')
}

// === Refused by the vendor at the start ==========================================================
{
  const uid = await newUser()
  refusal = { status: 422, body: JSON.stringify({ detail: [{ type: 'content_policy_violation', msg: RAW }] }) }
  refused(await submit(uid, video), 422, 'content_rejected', `This request was declined by the content rules. ${CREDITS_BACK} Try a different prompt or file.`, 'content rules')
  for (const status of [400, 429, 503]) {
    refusal = { status, body: RAW }
    const r = await submit(uid, video)
    const [code, http, message] = status === 400
      ? ['invalid_setting', 400, `This model could not use one of the settings. ${CREDITS_BACK} Change the settings and try again.`] as const
      : ['generation_failed', 502, `This generation could not be started. ${CREDITS_BACK} Please try again.`] as const
    refused(r, http, code, message, `the vendor answers ${status}`)
  }
  refusal = null
  assert.equal(await wallet(uid), 5000, 'credits are back')
}

// === Sent twice at the same moment: the second never starts a second job =========================
{
  const uid = await newUser()
  let open!: () => void
  hang = new Promise<void>((r) => (open = r))
  const runId = `run-rp-twice-${stamp}`
  const first = submit(uid, video, { run_id: runId })
  for (let i = 0; i < 200; i++) {
    const [row] = await sql`select 1 from public.gateway_jobs where user_id = ${uid} and status = 'dispatching'`
    if (row) break
    await new Promise((r) => setTimeout(r, 10))
  }
  const second = await submit(uid, video, { run_id: runId })
  refused(second, 202, undefined, 'This was already sent. Check your jobs before trying again. It is charged only once.', 'while it starts')
  open()
  hang = null
  assert.equal((await first).status, 200)
  assert.equal(await holds(uid), 1)
}

// === Credits, plan, price and places =============================================================
{
  const poor = await newUser(300)
  const short = await submit(poor, video)
  refused(short, 402, 'insufficient_credits', 'This needs 1,000 credits and you have 300 available. Choose a cheaper option, top up or upgrade.', 'too few credits')
  assert.deepEqual([short.body.error.credits_needed, short.body.error.credits_available], [1000, 300])
  refused(await submit(await newUser(0), video), 402, 'insufficient_credits', "You're out of credits. Top up or upgrade to continue.", 'no credits')

  const lapsed = await newUser(5000, 'cancelled')
  refused(await submit(lapsed, video), 403, 'plan_inactive', 'Your plan is not active.', 'plan ended')

  const uid = await newUser()
  refused(await submit(uid, video, { approved_credits: 999 }), 409, undefined, 'The price went up since you confirmed it. Nothing was charged. Please confirm the new price.', 'price went up')

  await upsertQueue(sql, uid, { running: ['a', 'b'], queued: Array.from({ length: 100 }, (_, i) => `w${i}`), queuedCount: 100, needsSubmit: false })
  refused(await submit(uid, video), 429, 'busy', 'You already have 100 generations waiting. Let some finish, then try again.', '100 waiting')
  assert.deepEqual([await holds(poor), await holds(lapsed), await holds(uid)], [0, 0, 0], 'nothing was held')

  // Both places taken: accepted, waits its turn, and says so.
  const waiter = await newUser()
  await submit(waiter, video)
  await submit(waiter, video)
  const third = await submit(waiter, video)
  assert.deepEqual([third.status, third.body.state, third.body.queue_position], [200, 'queued', 1])
  assert.ok(third.body.message.length > 10)
  assert.equal((await job(waiter, third.body.job_id)).body.state, 'running', 'the job list knows it')
}

// === Our own trouble =============================================================================
{
  const uid = await newUser()
  const key = process.env.FAL_KEY
  delete process.env.FAL_KEY
  refused(await submit(uid, video), 500, 'internal_error', 'Something went wrong on our side. You were not charged.', 'a missing key')
  process.env.FAL_KEY = key
  assert.equal(await holds(uid), 0)
  // Not signed in: the app signs in again and resends.
  for (const r of [await quote(null, video), await submit(null, video), await job(null, 'x'), await list(null), await stop(null, 'x'), await queue(null, 'GET', `${video}/requests/x/status`)]) assert.equal(r.status, 401)
}

// === The model list ==============================================================================
{
  await sql`update public.media_vendor_models set example = '{"settings":{"duration":5},"usage":{"settings":{},"amounts":{"request":1}}}' where model_id in ${sql([both, video, image])}`
  const get = async (etag?: string) => read(await modelsRoute.GET(req(main, 'models', 'GET', undefined, etag ? { 'if-none-match': etag } : {})))
  const { body, headers } = await get()
  const rows = body.data.filter((m: { id: string }) => m.id === both)
  assert.equal(rows.length, 1, 'two makers, one name')
  const { released_at, description, ...row } = rows[0]
  assert.deepEqual([typeof description, released_at], ['string', null])
  assert.deepEqual(row, {
    id: both,
    display_name: both,
    type: 'video',
    kind: 'model',
    modes: ['text_to_video'],
    credits: 1000,
    credits_min: 600,
    credits_max: 1000,
    prices: [{ credits: 600, settings: { duration: 5 } }, { credits: 1000, settings: { duration: 5 } }],
    sale: null,
  })
  assert.equal(new Set(body.data.map((m: { display_name: string }) => m.display_name)).size, body.data.length, 'every name once')
  assert.equal((await get(headers.get('etag')!)).status, 304, 'unchanged: not sent again')

  const detail = await read(await modelRoute.GET(req(main, `models/${both}`), { params: Promise.resolve({ id: both }) }))
  assert.deepEqual(detail.body.data.jobs, ['text'])
  assert.deepEqual(detail.body.data.settings.duration.allowed ?? detail.body.data.settings.duration, [5, 10], JSON.stringify(detail.body.data.settings))
  const none = await read(await modelRoute.GET(req(main, 'models/nothing'), { params: Promise.resolve({ id: 'nothing' }) }))
  refused(none, 400, 'model_not_found', 'That model was not found.', 'details of an unknown model')
}

const mine = new Set(await Promise.all(users.map(async (u) => (await getBillingByUserId(sql, u))!.id)))
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => mine.has(m.billingAccountId)), [], 'every wallet matches its ledger')
await sql.end()
console.log(`replies.ledgercheck: ok (${checked} replies)`)
