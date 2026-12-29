/**
 * v1.0.2: no job stays stuck. Every vendor answer of the stuck-job rule, on every path that
 * reads one: the minute timer, the wait route, the queue's status, result and cancel calls,
 * and the 12-hour sweep, also for open holds an old app (1.0.1) left without a job row. After each one the credits,
 * the wallet, the ledger and the user's places are checked.
 * Vendor replies: vendors/replies.fixture.ts. Local Supabase, faked vendors and storage.
 * Every case runs and is reported by name, so it can be shown failing on older code.
 * Run: npx tsx src/lib/media/stuckJobs.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.HF_API_KEY_ID ??= 'ledgercheck-id'
process.env.HF_API_KEY_SECRET ??= 'ledgercheck-secret'
process.env.CRON_SECRET = 'cron-ledgercheck'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, updateJob } = await import('@/lib/db/wallet')
const { claimFalSubmit, commitFalSubmitted, getQueue, grantCredits, readGatewayJob, reserveFalRun } = await import('@/lib/gateway/debit')
const { claimQueuedToDispatching } = await import('@/lib/fal/dispatch')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { dispatchQueuedUsers, handleCancel, handleResponse, handleStatus, reserveMediaRun, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { finishDeps } = await import('./finish')
const { quoteProduct } = await import('./priceQuote')
const { seedProduct } = await import('./priceTable.fixture')
const { vendors } = await import('./vendors')
const { listMediaAttempts, planMediaAttempts } = await import('./attempts')
const { jobRouteDeps, waitJob } = await import('./jobRoutes')
const { checkJob, deliverLateFiles, readTimerJob, runTimer } = await import('./timer')
const falWebhook = await import('@/app/api/webhooks/fal/route')
const falDrift = await import('@/app/api/cron/fal-drift/route')
const R = await import('./vendors/replies.fixture')

const stamp = Date.now().toString(16)
const MIN = 60_000
const FAL = 'https://queue.fal.run'
const HF = 'https://api.higgsfield.ai'

// --- Fakes: vendor HTTP by exact address, storage, signed links. -----------------------------
type Reply = { http?: number; json?: unknown; raw?: string } | Error
let replies: Record<string, Reply> = {}
const asked: string[] = []
let submits = 0
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  const method = init?.method ?? 'GET'
  asked.push(`${method} ${url}`)
  if (url.endsWith('/jwks.json')) return Response.json({ keys: [publicKey.export({ format: 'jwk' })] })
  const r = replies[url]
  if (r instanceof Error) throw r
  if (r?.raw !== undefined) return new Response(r.raw, { status: r.http ?? 200 })
  if (r) return Response.json(r.json ?? {}, { status: r.http ?? 200 })
  // Accept any submit: the next waiting job really goes out.
  if (method === 'POST' && url.startsWith(`${FAL}/ledger/`)) {
    const base = `${url.split('?')[0]}/requests/sub-${submits++}-${stamp}`
    return Response.json({ request_id: base.split('/').at(-1), status_url: `${base}/status`, response_url: base, cancel_url: `${base}/cancel` })
  }
  return new Response('not found', { status: 404 })
}) as typeof fetch
let storageDown = false
finishDeps.save = async ({ runId, index }) => {
  if (storageDown) throw new Error('storage unavailable')
  return { path: `media-outputs/${runId}/${index}`, signedUrl: 'https://signed.test/x', expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
jobRouteDeps.sign = async (path) => ({ signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString() })

// --- Models: one price each, 1,000 credits. --------------------------------------------------
const model = (name: string, type: 'image' | 'video', routes: ['fal' | 'higgsfield', string][]) =>
  seedProduct(sql, `ledger-stuck-${name}-${stamp}`, routes.map(([vendor, path], i) => ({ vendor, path, lines: [{ meter: 'request', usd: 0.5 + i / 10 }] })), type)
const picture = await model('picture', 'image', [['fal', `ledger/stuck-picture-${stamp}`]])
const video = await model('video', 'video', [['fal', `ledger/stuck-video-${stamp}`]])
const hfPicture = await model('hf', 'image', [['higgsfield', `ledger/stuck-hf-${stamp}`]])
const secondPath = `ledger/stuck-two-b-${stamp}`
const twoVendors = await model('two', 'image', [['fal', `ledger/stuck-two-a-${stamp}`], ['fal', secondPath]])

// --- Users and jobs. -------------------------------------------------------------------------
let seq = 0
const users: string[] = []
async function newUser() {
  const uid = `stuck-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, { plan: 'starter', planStatus: 'active', allocationBalance: 0, topUpBalance: 0, currentPeriodEnd: new Date(Date.now() + 30 * 864e5) })
  await grantCredits({ uid, amount: 5000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  users.push(uid)
  return uid
}
type Job = { uid: string; holdId: string; vendorId: string; base: string; held: number }

/** A job the vendor has accepted. */
async function start(modelId: string, user?: string): Promise<Job> {
  const uid = user ?? (await newUser())
  const n = seq++
  const runId = `run-stuck-${n}-${stamp}`
  const vendorId = `v-${n}-${stamp}`
  const base = modelId === hfPicture ? `${HF}/requests/${vendorId}` : `${FAL}/m/requests/${vendorId}`
  const before = await wallet(uid)
  const q = await quoteProduct({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid, canonical: true })
  if ('error' in q) throw new Error(q.error)
  const { reserved } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: q, extra: { runId, endpoint: modelId, falBody: { prompt: 'x' } } })
  await planMediaAttempts(reserved.holdId, runId, q)
  const placement = reserved.kind === 'created' ? reserved.placement : undefined
  if (placement !== 'queued') {
    await submitReservedHold(uid, runId, reserved.holdId, false, false, {
      // Higgsfield has one address for status and result.
      submit: async () => ({ ok: true, requestId: vendorId, statusUrl: `${base}/status`, responseUrl: modelId === hfPicture ? `${base}/status` : base, cancelUrl: `${base}/cancel` }),
      cancel: async () => {},
    })
  }
  return { uid, holdId: reserved.holdId, vendorId, base, held: before - (await wallet(uid)) }
}
/** An open hold as app 1.0.1 left it: no job row, no attempts, no quote from us. Its submit code is gone, so the state is written here. */
async function startOldApp(until: 'queued' | 'dispatching' | 'submitted' = 'submitted'): Promise<Job> {
  const uid = await newUser()
  const n = seq++
  const runId = `run-stuck-old-${n}-${stamp}`
  const endpoint = `ledger/stuck-old-${n}-${stamp}`
  const reserved = await reserveFalRun({
    uid, runId, bodyHash: `hash-${runId}`, estimatedCredits: 100,
    extra: {
      runId, endpoint, requestedModel: endpoint, unit: 'request', unitPrice: 0.05, submitArgs: { prompt: 'x' }, reservedFalUsd: 0.05, falBody: { prompt: 'x' },
      priceSnapshot: { endpoint, unit: 'request', unitPrice: 0.05, source: 'fal_pricing', fetchedAt: new Date().toISOString(), rawUsd: 0.05 },
    },
  })
  const { holdId } = reserved
  const vendorId = `old-${n}-${stamp}`
  const base = `${FAL}/${endpoint}/requests/${vendorId}`
  if (until !== 'queued') {
    assert.ok(await claimQueuedToDispatching(uid, runId, holdId))
    assert.equal(await claimFalSubmit(uid, runId, holdId), 'claimed')
  }
  if (until === 'submitted') {
    const sent = await commitFalSubmitted({ holdId, uid, runId, falRequestId: vendorId, falStatusUrl: `${base}/status`, falResponseUrl: base, falCancelUrl: `${base}/cancel` })
    assert.ok(sent.ok)
  }
  assert.equal((await sql`select 1 from public.media_jobs where id = ${holdId}`).length, 0, 'an old-app job has no job row')
  return { uid, holdId, vendorId, base, held: 5000 - (await wallet(uid)) }
}

const wallet = async (uid: string) => {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}
const debits = async (id: string) =>
  (await sql<{ n: number }[]>`select coalesce(sum(amount), 0)::int as n from public.credit_transactions where request_id = ${id} and type = 'debit'`)[0]!.n
const running = async (uid: string) => ((await getQueue(sql, uid))?.running ?? []) as string[]
const alerted = async (condition: string, id = '') => (await sql`select 1 from public.ops_alerts where id like ${`falDrift-${condition}-${id}%`}`).length > 0
/** Moves the moment the vendor accepted the job into the past. */
const accepted = (j: Job, msAgo: number) => updateJob(sql, j.holdId, { dispatchedAt: new Date(Date.now() - msAgo) })
const check = async (j: Job, inMs = 0) => checkJob((await readTimerJob(j.holdId))!, Date.now() + inMs)
const says = (j: Job, status: Reply, result?: Reply) => {
  replies[`${j.base}/status`] = status
  if (result) replies[j.base] = result
}
const finished = (j: Job, result: Reply) => says(j, { json: R.falCompleted(j.base) }, result)

async function ledgerClean(uid: string) {
  const b = (await getBillingByUserId(sql, uid))!
  assert.ok(b.allocationBalance >= 0 && b.topUpBalance >= 0, 'no balance below zero')
  assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === b.id), [], 'the wallet matches its ledger')
}
const TOLD = /credits were returned/i
const VENDOR_NAME = /\bfal\b|higgsfield|vendor/i
/** Failed: every credit back, nothing charged, the place free, and a sentence the user can act on. */
async function isFailed(j: Job, sentence: RegExp = TOLD) {
  assert.equal((await readGatewayJob(j.holdId))?.status, 'released', 'the hold is released')
  assert.equal(await wallet(j.uid), 5000, 'every credit is back')
  assert.equal(await debits(j.holdId), 0, 'nothing charged')
  assert.ok(!(await running(j.uid)).includes(j.holdId), 'the place is free')
  const view = await waitJob(j.uid, j.holdId, 0)
  if (view) {
    assert.equal(view.state, 'failed')
    assert.match(view.error!.message, sentence)
    assert.match(view.error!.message, TOLD)
    assert.doesNotMatch(JSON.stringify(view), VENDOR_NAME, 'no vendor name in the reply')
  }
  // The queue's status call: an HTTP error with the same sentence.
  const old = await handleStatus(j.uid, j.holdId)
  const body = (await old.json()) as { error?: { message?: string } }
  assert.ok(old.status >= 400 && ![408, 409, 429].includes(old.status), `the caller stops asking, got ${old.status}`)
  assert.match(String(body.error?.message), sentence)
  assert.match(String(body.error?.message), TOLD)
  assert.doesNotMatch(JSON.stringify(body), VENDOR_NAME, 'no vendor name in the status reply')
  await ledgerClean(j.uid)
}
async function isHeld(j: Job, why: string) {
  assert.equal((await readGatewayJob(j.holdId))?.status, 'submitted', why)
  assert.equal(await wallet(j.uid), 5000 - j.held, `${why}: credits still held`)
  assert.equal(await debits(j.holdId), 0, `${why}: nothing charged`)
}
async function isDone(j: Job, credits = j.held) {
  assert.equal((await readGatewayJob(j.holdId))?.status, 'settled')
  assert.equal(await debits(j.holdId), credits, 'charged once')
  assert.equal(await wallet(j.uid), 5000 - credits)
  assert.ok(!(await running(j.uid)).includes(j.holdId), 'the place is free')
  await ledgerClean(j.uid)
}
function signedFal(j: Job, body: unknown) {
  const raw = JSON.stringify(body)
  const ts = String(Math.floor(Date.now() / 1000))
  const message = [j.vendorId, 'account', ts, createHash('sha256').update(raw).digest('hex')].join('\n')
  return new NextRequest('http://localhost/api/webhooks/fal', {
    method: 'POST',
    body: raw,
    headers: {
      'x-fal-webhook-request-id': j.vendorId, 'x-fal-webhook-user-id': 'account', 'x-fal-webhook-timestamp': ts,
      'x-fal-webhook-signature': sign(null, Buffer.from(message), privateKey).toString('hex'),
    },
  })
}
const twelveHourSweep = () =>
  falDrift.POST(new NextRequest('http://localhost/api/cron/fal-drift', { method: 'POST', headers: { authorization: 'Bearer cron-ledgercheck' } }))
const minuteTimer = () => runTimer({ deadlineMs: Date.now() + 30_000 })

const cases: [string, () => Promise<void>][] = []
const test = (name: string, run: () => Promise<void>) => cases.push([name, run])

// === A refused job (status COMPLETED, result 422), on every path ==============================
const refused = async (j: Job) => finished(j, { http: 422, json: R.FAL_REFUSED })
const CONTENT = /content rules/i
test('refused job: the minute timer', async () => {
  const j = await start(picture)
  await refused(j)
  await minuteTimer()
  await isFailed(j, CONTENT)
})
test('refused job: the wait call', async () => {
  const j = await start(picture)
  await refused(j)
  const view = await waitJob(j.uid, j.holdId, 1)
  assert.equal(view?.state, 'failed')
  await isFailed(j, CONTENT)
})
test('refused job: the status call', async () => {
  const j = await start(picture)
  await refused(j)
  assert.ok((await handleStatus(j.uid, j.holdId)).status >= 400)
  await isFailed(j, CONTENT)
})
test('refused job: the result call', async () => {
  const j = await start(picture)
  await refused(j)
  const res = await handleResponse(j.uid, j.holdId)
  assert.ok(res.status >= 400)
  assert.doesNotMatch(await res.text(), VENDOR_NAME, 'the raw refusal is not passed on')
  await isFailed(j, CONTENT)
})
test('refused job: the user presses stop', async () => {
  const j = await start(picture)
  await refused(j)
  replies[`${j.base}/cancel`] = { http: 400, json: { status: 'ALREADY_COMPLETED' } }
  assert.deepEqual(await (await handleCancel(j.uid, j.holdId)).json(), { ok: true, state: 'done' })
  assert.equal((await readGatewayJob(j.holdId))?.status, 'released')
  assert.equal(await wallet(j.uid), 5000)
  assert.ok(!(await running(j.uid)).includes(j.holdId), 'the place is free')
  await ledgerClean(j.uid)
})
test('refused job: the 12-hour sweep', async () => {
  const j = await start(picture)
  await refused(j)
  await accepted(j, 7 * 60 * MIN)
  await twelveHourSweep()
  await isFailed(j)
})
test('refused, open hold from an old app: the minute timer', async () => {
  const j = await startOldApp()
  await refused(j)
  await minuteTimer()
  await isFailed(j)
})
test('refused, open hold from an old app: the status call', async () => {
  const j = await startOldApp()
  await refused(j)
  await handleStatus(j.uid, j.holdId)
  await isFailed(j)
})

// === Every other row of the rule ==============================================================
test('finished with a file: charged once, on every path', async () => {
  const paths: [string, (j: Job) => Promise<unknown>][] = [
    ['timer', minuteTimer],
    ['wait', (j) => waitJob(j.uid, j.holdId, 1)],
    ['status', (j) => handleStatus(j.uid, j.holdId)],
    ['result', (j) => handleResponse(j.uid, j.holdId)],
    ['sweep', async (j) => { await accepted(j, 7 * 60 * MIN); await twelveHourSweep() }],
  ]
  for (const [path, go] of paths) {
    const j = await start(picture)
    finished(j, { json: R.FAL_IMAGE })
    await go(j)
    assert.equal((await waitJob(j.uid, j.holdId, 0))?.state, 'completed', path)
    await isDone(j)
  }
  const hf = await start(hfPicture)
  says(hf, { json: R.HF_COMPLETED })
  assert.equal((await handleResponse(hf.uid, hf.holdId)).status, 200)
  await isDone(hf)
})
test('signed message says failed: failed at once, with its reason, without asking again', async () => {
  const j = await start(picture)
  says(j, { json: { status: 'IN_PROGRESS' } })
  const body = { request_id: j.vendorId, status: 'ERROR', error: R.FAL_REFUSED_ERROR, payload: R.FAL_REFUSED }
  assert.equal((await falWebhook.POST(signedFal(j, body))).status, 200)
  await check(j)
  await isFailed(j, CONTENT)
  assert.ok(!asked.includes(`GET ${j.base}/status`), 'the signed answer is enough')
  assert.equal(await alerted('media-minors-refusal', j.holdId), false, "the user's own words never decide the reason")
})
test('signed message as staging saved it (text only): failed at once', async () => {
  const j = await start(picture)
  finished(j, { http: 422, json: R.FAL_REFUSED })
  await sql`update public.media_job_attempts set result = ${sql.json(R.FAL_REFUSED_ERROR)}, result_state = 'failed', result_at = now() where hold_id = ${j.holdId}`
  await updateJob(sql, j.holdId, { cancelRequested: true })
  await check(j)
  assert.equal((await readGatewayJob(j.holdId))?.status, 'released')
  assert.equal(await wallet(j.uid), 5000)
  await ledgerClean(j.uid)
})
test('Higgsfield nsfw, failed, canceled and status 404: failed at once', async () => {
  for (const [reply, sentence] of [
    [{ json: R.HF_NSFW }, CONTENT],
    [{ json: R.HF_FAILED }, TOLD],
    [{ json: R.HF_CANCELED }, TOLD],
    [{ http: 404, json: R.HF_UNKNOWN_REQUEST }, TOLD],
  ] as [Reply, RegExp][]) {
    const j = await start(hfPicture)
    says(j, reply)
    await check(j)
    await isFailed(j, sentence)
  }
})
test('finished with an error, or result 400, 404, 410, 422: failed, with the reason', async () => {
  const error = await start(picture)
  says(error, { json: { ...R.falCompleted(error.base), error: 'Runner disconnected', error_type: 'runner_disconnected' } })
  await check(error)
  await isFailed(error)
  for (const [result, sentence] of [
    [{ http: 400, json: { detail: 'Bad request' } }, TOLD],
    [{ http: 404, json: R.FAL_EXPIRED }, TOLD],
    [{ http: 410, json: R.FAL_EXPIRED }, TOLD],
    [{ http: 422, json: R.FAL_BAD_SETTING }, /setting/i],
    [{ http: 422, json: R.FAL_BAD_FILE }, /file/i],
  ] as [Reply, RegExp][]) {
    const j = await start(picture)
    finished(j, result)
    await check(j)
    await isFailed(j, sentence)
  }
})
test('finished, result 5xx: tried for 2 minutes, then failed', async () => {
  for (const j of [await start(picture), await startOldApp()]) {
    finished(j, { http: 503, json: { detail: 'busy' } })
    await handleStatus(j.uid, j.holdId)
    await isHeld(j, 'first 5xx')
    await check(j, 1.5 * MIN)
    await isHeld(j, 'under 2 minutes')
    await check(j, 2.5 * MIN)
    await isFailed(j)
  }
})
test('finished, result 5xx, then the file inside 2 minutes: done', async () => {
  const j = await start(picture)
  finished(j, { http: 502 })
  await check(j)
  await isHeld(j, 'first 5xx')
  finished(j, { json: R.FAL_IMAGE })
  await check(j, 1.5 * MIN)
  await isDone(j)
})
const DAMAGED = [JSON.stringify(R.FAL_IMAGE).slice(0, -9), '<html>Bad gateway</html>', '']
test('finished, but the reply is damaged: asked again until it can be read, then done', async () => {
  for (const raw of DAMAGED) {
    const j = await start(picture)
    finished(j, { raw })
    await handleStatus(j.uid, j.holdId)
    await isHeld(j, 'first damaged reply')
    await check(j, 10 * MIN)
    await isHeld(j, 'the file exists: longer than the 2 minutes of a 5xx')
    finished(j, { json: R.FAL_IMAGE })
    await check(j, 11 * MIN)
    await isDone(j)
  }
})
test('finished, the reply stays damaged past the limit: credits back, and the file still comes, free', async () => {
  const j = await start(picture)
  finished(j, { raw: DAMAGED[0] })
  await check(j)
  await check(j, 16 * MIN)
  await isFailed(j, /too long/i)
  assert.equal(await deliverLateFiles(), 0, 'still damaged')
  finished(j, { json: R.FAL_IMAGE })
  assert.equal(await deliverLateFiles(), 1)
  assert.equal((await waitJob(j.uid, j.holdId, 0))?.state, 'completed')
  assert.equal(await wallet(j.uid), 5000, 'free')
  assert.equal(await debits(j.holdId), 0)
  await ledgerClean(j.uid)
})
test('401 and 403 (our key): Karan is alerted, kept until the limit, then returned', async () => {
  for (const [modelId, on, http] of [[picture, 'status', 401], [picture, 'result', 403], [hfPicture, 'status', 401], [hfPicture, 'status', 403]] as const) {
    await sql`delete from public.ops_alerts`
    const j = await start(modelId)
    const no = { http, json: { detail: 'Invalid credentials' } }
    if (on === 'result') finished(j, no)
    else says(j, no)
    await check(j)
    await isHeld(j, `${http} on ${on}`)
    assert.ok(await alerted('media-key-refused'), `alert on ${http}`)
    await check(j, 14 * MIN)
    await isHeld(j, `${http}, 14 minutes`)
    await check(j, 16 * MIN)
    await isFailed(j, /too long/i)
  }
})
test('408, 429, 5xx and network trouble on status: kept until the limit, then returned', async () => {
  for (const reply of [{ http: 408 }, { http: 429 }, { http: 500 }, { http: 503 }, new Error('ECONNRESET')] as Reply[]) {
    for (const modelId of [picture, hfPicture]) {
      const j = await start(modelId)
      says(j, reply)
      await check(j, 14 * MIN)
      await isHeld(j, 'before the limit')
      await check(j, 16 * MIN)
      await isFailed(j, /too long/i)
    }
  }
})
test('trouble on status is not an error for the caller: it keeps waiting', async () => {
  for (const reply of [{ http: 429 }, { http: 500 }, new Error('ECONNRESET')] as Reply[]) {
    const j = await start(picture)
    says(j, reply)
    const res = await handleStatus(j.uid, j.holdId)
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { status: string }).status, 'IN_PROGRESS')
    await isHeld(j, 'trouble on status')
  }
})

// === The limit: 15 minutes for a picture, 60 for a video, from the vendor's acceptance ========
test('limit: a picture at 15 minutes, a video at 60', async () => {
  for (const [modelId, minutes] of [[picture, 15], [video, 60], [hfPicture, 15]] as const) {
    const j = await start(modelId)
    says(j, { json: { status: modelId === hfPicture ? 'in_progress' : 'IN_PROGRESS' } })
    await check(j, (minutes - 1) * MIN)
    await isHeld(j, `${minutes - 1} minutes`)
    await check(j, (minutes + 1) * MIN)
    await isFailed(j, /too long/i)
    assert.ok(asked.some((a) => a.endsWith(`${j.base}/cancel`)), 'stopped at the vendor')
  }
})
test('limit: counted from the acceptance, not from the time spent waiting for a place', async () => {
  const j = await start(picture)
  says(j, { json: { status: 'IN_PROGRESS' } })
  await sql`update public.media_jobs set created_at = now() - interval '3 hours' where id = ${j.holdId}`
  await sql`update public.gateway_jobs set created_at = now() - interval '3 hours' where id = ${j.holdId}`
  await check(j)
  await isHeld(j, 'accepted just now')
})
test('limit on the other paths: wait, status, result, sweep, and an open hold from an old app', async () => {
  const paths: [() => Promise<Job>, (j: Job) => Promise<unknown>][] = [
    [() => start(picture), (j) => waitJob(j.uid, j.holdId, 1)],
    [() => start(picture), (j) => handleStatus(j.uid, j.holdId)],
    [() => start(picture), (j) => handleResponse(j.uid, j.holdId)],
    [() => start(picture), async (j) => { await accepted(j, 7 * 60 * MIN); await twelveHourSweep() }],
    [startOldApp, minuteTimer],
    [startOldApp, (j) => handleStatus(j.uid, j.holdId)],
  ]
  for (const [make, go] of paths) {
    const j = await make()
    says(j, { json: { status: 'IN_PROGRESS' } })
    await accepted(j, 61 * MIN)
    await go(j)
    await isFailed(j, /too long/i)
  }
})
test('limit: a file nobody recognises is not held for ever', async () => {
  const j = await start(hfPicture)
  says(j, { json: { status: 'completed', result_file: { url: 'https://files.vendor.test/r.bin' } } })
  await check(j)
  await isHeld(j, 'an unknown link waits for Karan')
  await check(j, 14 * MIN)
  await isHeld(j, 'before the limit')
  await check(j, 16 * MIN)
  await isFailed(j)
})
test('a file that arrives after the limit is delivered free', async () => {
  const j = await start(picture)
  says(j, { json: { status: 'IN_PROGRESS' } })
  await check(j, 16 * MIN)
  await isFailed(j, /too long/i)
  finished(j, { json: R.FAL_IMAGE })
  assert.equal((await falWebhook.POST(signedFal(j, { request_id: j.vendorId, status: 'OK', payload: R.FAL_IMAGE }))).status, 200)
  assert.equal(await deliverLateFiles(), 1)
  const view = await waitJob(j.uid, j.holdId, 0)
  assert.equal(view?.state, 'completed')
  assert.equal(view?.credits, 0)
  assert.equal(await wallet(j.uid), 5000, 'free')
  assert.equal(await debits(j.holdId), 0)
  await ledgerClean(j.uid)
})

// === Open holds from an old app: nobody can collect the file any more, so every credit comes back ===
test('open hold from an old app, the job finishes well: every credit back, nothing charged', async () => {
  const paths: ((j: Job) => Promise<unknown>)[] = [minuteTimer, (j) => handleStatus(j.uid, j.holdId), (j) => handleResponse(j.uid, j.holdId)]
  for (const go of paths) {
    const j = await startOldApp()
    assert.equal(await wallet(j.uid), 4900, 'credits were held')
    finished(j, { json: R.FAL_IMAGE })
    await go(j)
    await isFailed(j)
  }
})
test('open hold from an old app, still waiting for a place: every credit back, nothing sent', async () => {
  const j = await startOldApp('queued')
  await dispatchQueuedUsers()
  assert.ok(!asked.some((a) => a.startsWith('POST')), 'nothing sent to the vendor')
  await isFailed(j)
})
test('open hold from an old app, the server stopped while sending: every credit back after 30 minutes', async () => {
  const j = await startOldApp('dispatching')
  await accepted(j, 2 * 60 * MIN)
  await sql`update public.gateway_jobs set created_at = now() - interval '2 hours' where id = ${j.holdId}`
  await dispatchQueuedUsers()
  assert.equal((await readGatewayJob(j.holdId))?.status, 'unknown', 'never sent a second time')
  await check(j, 31 * MIN)
  assert.ok(!asked.some((a) => a.startsWith('POST')), 'nothing sent to the vendor')
  await isFailed(j)
})

// === Places, one transaction, and never sending twice =========================================
test('two refused jobs on Starter never block the next one', async () => {
  const uid = await newUser()
  const a = await start(picture, uid)
  const b = await start(picture, uid)
  const next = await start(picture, uid)
  assert.equal((await readGatewayJob(next.holdId))?.status, 'queued', 'Starter has 2 places')
  await refused(a)
  await refused(b)
  await check(a)
  assert.equal((await readGatewayJob(next.holdId))?.status, 'submitted', 'the waiting job started at once')
  await check(b)
  assert.deepEqual(await running(uid), [next.holdId])
  assert.equal(await wallet(uid), 4000, 'only the running job holds credits')
  await ledgerClean(uid)
})
test('failing is one transaction: credits, place and next job together, or nothing', async () => {
  const uid = await newUser()
  const a = await start(picture, uid)
  await start(picture, uid)
  const next = await start(picture, uid)
  says(a, { json: { status: 'FAILED', error: 'worker crashed' } })
  await sql`create function public.okv_boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`
  await sql`create trigger okv_boom before insert or update on public.fal_queues for each row execute function public.okv_boom()`
  try {
    await assert.rejects(check(a), /boom/)
    assert.equal((await readGatewayJob(a.holdId))?.status, 'submitted', 'nothing half done')
    assert.equal(await wallet(uid), 2000, 'all three holds still in place')
  } finally {
    await sql`drop trigger okv_boom on public.fal_queues`
    await sql`drop function public.okv_boom()`
  }
  await sql`update public.media_jobs set state = 'running', finalizing_until = null where id = ${a.holdId}`
  await accepted(a, 16 * MIN)
  await check(a)
  assert.equal((await readGatewayJob(a.holdId))?.status, 'released', 'the next check finishes the job')
  assert.equal((await readGatewayJob(next.holdId))?.status, 'submitted')
  await ledgerClean(uid)
})
test('a file that cannot be saved frees its place and starts the next job', async () => {
  const uid = await newUser()
  const a = await start(picture, uid)
  await start(picture, uid)
  const next = await start(picture, uid)
  finished(a, { json: R.FAL_IMAGE })
  storageDown = true
  try {
    await check(a)
    await check(a, 11 * MIN)
  } finally {
    storageDown = false
  }
  assert.equal((await readGatewayJob(a.holdId))?.status, 'released')
  assert.ok(!(await running(uid)).includes(a.holdId), 'the place is free')
  assert.equal((await readGatewayJob(next.holdId))?.status, 'submitted', 'the next job started')
  await ledgerClean(uid)
})
test('a job the user stopped is never sent to a second vendor', async () => {
  const j = await start(twoVendors)
  await updateJob(sql, j.holdId, { cancelRequested: true })
  says(j, { json: { ...R.falCompleted(j.base), error: 'Request cancelled', error_type: 'client_cancelled' } })
  await check(j)
  assert.ok(!asked.some((a) => a.startsWith('POST') && a.includes(secondPath)), 'no second submit')
  assert.equal((await readGatewayJob(j.holdId))?.status, 'released')
  assert.equal(await wallet(j.uid), 5000)
  assert.equal((await listMediaAttempts(j.holdId)).filter((a) => a.status === 'submitted').length, 0)
  await ledgerClean(j.uid)
})
test('a refused job still tries the second vendor, with its own full limit', async () => {
  const j = await start(twoVendors)
  await accepted(j, 14 * MIN)
  await refused(j)
  await check(j)
  const [, second] = await listMediaAttempts(j.holdId)
  assert.equal(second!.status, 'submitted')
  says({ ...j, base: second!.response_url! }, { json: { status: 'IN_PROGRESS' } })
  await check(j, 14 * MIN)
  await isHeld(j, 'the second vendor accepted 14 minutes ago')
  await check(j, 16 * MIN)
  await isFailed(j, /too long/i)
})
test('a job refused before the vendor accepted it keeps its reason', async () => {
  const uid = await newUser()
  const j = await start(picture, uid)
  await sql`update public.media_jobs set state = 'queued' where id = ${j.holdId}`
  await updateJob(sql, j.holdId, { status: 'dispatching' })
  const { releaseCredits } = await import('@/lib/gateway/debit')
  await releaseCredits(j.holdId, { from: ['dispatching'], patch: { releaseReason: 'fal_not_accepted', clientCode: 'invalid_setting', clientMessage: 'x' } })
  await check(j)
  const view = await waitJob(uid, j.holdId, 0)
  assert.equal(view?.error?.code, 'invalid_setting')
  assert.match(view!.error!.message, TOLD)
})

// === Run ======================================================================================
const only = process.argv[2]
const failed: string[] = []
for (const [name, run] of cases) {
  if (only && !name.includes(only)) continue
  replies = {}
  asked.length = 0
  try {
    await run()
    console.log(`ok    ${name}`)
  } catch (err) {
    failed.push(name)
    console.log(`FAIL  ${name}\n      ${String((err as Error).message).split('\n').slice(0, 6).join('\n      ')}`)
  }
  // An unfinished job of a failed case must not leak into the next one.
  await sql`update public.gateway_jobs set status = 'released' where status in ('submitted', 'queued', 'dispatching', 'unknown')`
  await sql`update public.media_jobs set state = 'failed' where state not in ('completed', 'failed')`
}
await sql.end({ timeout: 1 })
console.log(failed.length ? `stuckJobs.ledgercheck: ${failed.length} of ${cases.length} failed` : 'stuckJobs.ledgercheck: ok')
if (failed.length) process.exit(1)
