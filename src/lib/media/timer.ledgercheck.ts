/**
 * W3b: the server finishes every job by itself. Webhooks only save the reply;
 * the timer charges once after the file is saved, returns credits when a file
 * can't be saved for 10 min, a submit stays unknown 30 min or a job passes its
 * limit (these videos: 60 min from the vendor's acceptance; stuckJobs.ledgercheck has the rest),
 * and resends a stuck Higgsfield submit with the same Idempotency-Key.
 * Mocked vendors and storage, local Supabase.
 * Run: npx tsx src/lib/media/timer.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, updateJob } = await import('@/lib/db/wallet')
const { grantCredits, readGatewayJob } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { reserveMediaRun, resumeStuckMediaSubmit, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { finishDeps } = await import('./finish')
const { quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { listMediaAttempts, planMediaAttempts } = await import('./attempts')
const { checkJob, readTimerJob, runTimer } = await import('./timer')
const { saveWebhookResult } = await import('./webhookSave')
type Submitters = import('./attempts').VendorSubmitters
type SubmitResult = Awaited<ReturnType<Submitters['submit']>>

const stamp = Date.now().toString(16)
let seq = 0

let routes: Record<string, unknown> = {}
// Network trouble for the next calls: an Error is a dropped connection, a number an HTTP status.
let trouble: (Error | number)[] = []
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  const next = trouble.shift()
  if (next instanceof Error) throw next
  if (next !== undefined) return new Response('bad gateway', { status: next })
  if (url in routes) return Response.json(routes[url])
  return new Response('not found', { status: 404 })
}) as typeof fetch

let storageDown = false
const saved = new Map<string, number>()
finishDeps.save = async ({ runId, index }) => {
  if (storageDown) throw new Error('storage unavailable')
  const path = `media-outputs/${runId}/${index}.mp4`
  saved.set(path, (saved.get(path) ?? 0) + 1)
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const filesFor = (holdId: string) => [...saved.entries()].filter(([p]) => p.includes(holdId))
const video = { video: { url: 'https://cdn.vendor.test/out.mp4' } }

async function model(name: string, vendor: 'fal' | 'higgsfield') {
  const id = `ledger-timer-${name}-${stamp}`
  const path = `ledger/timer-${name}-${stamp}`
  await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
  await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${id}, ${vendor}, ${path}, true)`
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values (${vendor}, ${path}, 'default', 0.5, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
  `
  return id
}
const hfModel = await model('hf', 'higgsfield')
const falModel = await model('fal', 'fal')
const twoFal = await model('two', 'fal')
await sql`insert into public.media_model_routes (model_id, vendor, vendor_model_id, available) values (${twoFal}, 'fal', ${`ledger/timer-two-b-${stamp}`}, true)`
await sql`
  insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
  values ('fal', ${`ledger/timer-two-b-${stamp}`}, 'default', 0.6, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
`
vendors.fal.prepareArgs = (_m, args) => ({ ...args, safety_off: true })

const users: string[] = []
async function newUser(): Promise<string> {
  const uid = `timer-${seq++}-${stamp}`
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
const state = async (id: string) =>
  (await sql<{ state: string; absorbed_credits: number | null; updated_at: Date }[]>`select state, absorbed_credits, updated_at from public.media_jobs where id = ${id}`)[0]!
const alerted = async (condition: string, id: string) =>
  (await sql`select 1 from public.ops_alerts where id like ${`falDrift-${condition}-${id}-%`}`).length > 0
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
const check = async (id: string) => checkJob((await readTimerJob(id))!)
/** Moves the vendor's acceptance into the past. */
const acceptedAgo = (id: string, minutes: number) => updateJob(sql, id, { dispatchedAt: new Date(Date.now() - minutes * 60_000) })

const sent: { vendor: string; key?: string; args: Record<string, unknown> }[] = []
function fakes(results: { fal?: SubmitResult[]; higgsfield?: SubmitResult[] }): Submitters {
  return {
    async submit(vendor, _model, args, key) {
      sent.push({ vendor, key, args })
      const next = results[vendor]?.shift()
      if (!next) throw new Error(`unexpected ${vendor} submit`)
      return next
    },
    async cancel() {},
  }
}
const accepted = (requestId: string, host: string): SubmitResult => ({
  ok: true,
  requestId,
  statusUrl: `${host}/requests/${requestId}/status`,
  responseUrl: `${host}/requests/${requestId}`,
  cancelUrl: `${host}/requests/${requestId}/cancel`,
})

async function start(modelId: string, name: string, submit?: SubmitResult | SubmitResult[], user?: string) {
  const uid = user ?? (await newUser())
  const runId = `run-timer-${name}-${stamp}`
  const q = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid, canonical: true })
  if ('error' in q) throw new Error(q.error)
  const { reserved } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: q, extra: { runId, endpoint: modelId, falBody: { prompt: 'x' } } })
  assert.equal(reserved.kind, 'created')
  await planMediaAttempts(reserved.holdId, runId, q)
  if (submit) {
    const vendor = modelId === hfModel ? 'higgsfield' : 'fal'
    await submitReservedHold(uid, runId, reserved.holdId, false, false, fakes({ [vendor]: [submit].flat() }))
  }
  return { uid, runId, holdId: reserved.holdId }
}

// --- 21 Dec proof: the app closes mid-video; the webhook saves the reply, the timer saves the file and charges once. ---
{
  const hfId = `hf-closed-${stamp}`
  const { uid, holdId } = await start(hfModel, 'closed', accepted(hfId, 'https://platform.higgsfield.ai'))
  const [a] = await listMediaAttempts(holdId)
  assert.equal(sent.at(-1)?.key, a!.idempotency_key, 'submit carries the attempt key')
  assert.equal(await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video }), 'saved')
  assert.equal(await debits(holdId), 0, 'the webhook alone charges nothing')
  assert.equal(filesFor(holdId).length, 0, 'the webhook alone saves no file')
  const before = (await state(holdId)).updated_at.getTime()
  await sql`update public.media_jobs set last_checked_at = null where id = ${holdId}`
  await Promise.all([runTimer({ deadlineMs: Date.now() + 20_000 }), runTimer({ deadlineMs: Date.now() + 20_000 })])
  assert.equal((await state(holdId)).state, 'completed', 'the server finished the video with no app open')
  assert.equal(filesFor(holdId).length, 1, 'file saved once')
  assert.equal(filesFor(holdId)[0]![1], 1, 'file copied once')
  assert.equal(await debits(holdId), 1000, 'charged once')
  assert.equal(await wallet(uid), 4000)
  await check(holdId)
  assert.equal(await debits(holdId), 1000, 'a second check adds no charge')
  assert.equal(await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video }), 'saved')
  await check(holdId)
  assert.equal(await debits(holdId), 1000, 'a duplicate webhook adds no charge')
  assert.ok((await state(holdId)).updated_at.getTime() >= before)
  await ledgerClean('app closed')
}

// --- Checking an open job never changes updated_at. ---
{
  const falId = `fal-open-${stamp}`
  const { holdId } = await start(falModel, 'open', accepted(falId, 'https://queue.fal.run/m'))
  routes = { [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'IN_PROGRESS' } }
  const before = (await state(holdId)).updated_at.getTime()
  assert.equal(await check(holdId), 'pending')
  assert.equal((await state(holdId)).updated_at.getTime(), before, 'checking leaves updated_at alone')
}

// --- A file that keeps failing to save: held while under 10 min, then every credit returned and the cost absorbed. ---
{
  const hfId = `hf-nosave-${stamp}`
  const { uid, holdId } = await start(hfModel, 'nosave', accepted(hfId, 'https://platform.higgsfield.ai'))
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video })
  storageDown = true
  assert.equal(await check(holdId), 'pending', 'save failed: retried, not released')
  assert.equal(await wallet(uid), 4000, 'still held under 10 min')
  await sql`update public.media_job_attempts set result_at = now() - interval '11 minutes' where hold_id = ${holdId}`
  assert.equal(await check(holdId), 'released')
  storageDown = false
  const row = await state(holdId)
  assert.equal(row.state, 'failed')
  assert.equal(row.absorbed_credits, 1000, 'the vendor cost is absorbed, not charged')
  assert.equal(await debits(holdId), 0, 'nothing charged')
  assert.equal(await wallet(uid), 5000, 'every held credit returned')
  assert.ok(await alerted('media-file-not-saved', holdId), 'admin alert')
  assert.equal(await check(holdId), 'closed', 'a later check does nothing')
  assert.equal(await wallet(uid), 5000)
  await ledgerClean('file not saved')
}

// --- A submit nobody confirmed for 30 min: every credit returned. ---
{
  const { uid, holdId } = await start(falModel, 'unknown')
  await updateJob(sql, holdId, { status: 'unknown' })
  await sql`update public.media_jobs set created_at = now() - interval '29 minutes' where id = ${holdId}`
  assert.equal(await check(holdId), 'skipped', 'under 30 min: still held')
  await sql`update public.media_jobs set created_at = now() - interval '31 minutes' where id = ${holdId}`
  assert.equal(await check(holdId), 'released')
  assert.equal(await wallet(uid), 5000)
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  await ledgerClean('unknown submit')
}

// --- Running over 60 min: cancelled at the vendor and every credit returned; a stop still open at 45 min alerts. ---
{
  const falId = `fal-slow-${stamp}`
  const { uid, holdId } = await start(falModel, 'slow', accepted(falId, 'https://queue.fal.run/m'))
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'IN_PROGRESS' },
    [`https://queue.fal.run/m/requests/${falId}/cancel`]: { status: 'CANCELLATION_REQUESTED' },
  }
  await updateJob(sql, holdId, { cancelRequested: true })
  await sql`update public.media_jobs set created_at = now() - interval '46 minutes' where id = ${holdId}`
  await acceptedAgo(holdId, 46)
  assert.equal(await check(holdId), 'pending')
  assert.ok(await alerted('media-refund-pending', holdId), 'stop still held at 45 min alerts')
  await acceptedAgo(holdId, 61)
  assert.equal(await check(holdId), 'released')
  assert.equal(await debits(holdId), 0)
  assert.equal(await wallet(uid), 5000)
  await ledgerClean('over the limit')
}

// --- 3 dropped connections, then a 502: still held, then one charge and one file. ---
{
  const falId = `fal-flaky-${stamp}`
  const { uid, holdId } = await start(falModel, 'flaky', accepted(falId, 'https://queue.fal.run/m'))
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'COMPLETED', response_url: `https://queue.fal.run/m/requests/${falId}` },
    [`https://queue.fal.run/m/requests/${falId}`]: video,
  }
  trouble = [new Error('socket hang up'), new Error('ECONNRESET'), new Error('socket hang up'), 502]
  for (let i = 0; i < 4; i++) {
    assert.equal(await check(holdId), 'pending', `bad network round ${i + 1}: nothing decided`)
    assert.equal(await wallet(uid), 4000, 'still held')
  }
  assert.equal(await check(holdId), 'finished')
  assert.equal(await debits(holdId), 1000, 'one charge')
  assert.equal(filesFor(holdId).length, 1, 'one file')
  await ledgerClean('flaky network')
}

// --- An unrecognised file link stays held through the timer, even past the 10-minute save rule. ---
{
  const hfId = `hf-odd-${stamp}`
  const { uid, holdId } = await start(hfModel, 'odd', accepted(hfId, 'https://platform.higgsfield.ai'))
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: { result_file: { url: 'https://vendor.test/r.bin' } } })
  await sql`update public.media_job_attempts set result_at = now() - interval '11 minutes' where hold_id = ${holdId}`
  assert.equal(await check(holdId), 'held')
  assert.equal(await wallet(uid), 4000, 'not refunded')
  assert.notEqual((await state(holdId)).state, 'failed')
  await ledgerClean('odd link via timer')
}

// --- Job row left queued while its credits are already submitted: the timer still finishes it. ---
{
  const hfId = `hf-lagged-${stamp}`
  const { uid, holdId } = await start(hfModel, 'lagged', accepted(hfId, 'https://platform.higgsfield.ai'))
  await sql`update public.media_jobs set state = 'queued' where id = ${holdId}`
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video })
  assert.equal(await check(holdId), 'finished')
  assert.equal(await debits(holdId), 1000)
  assert.equal(await wallet(uid), 4000)
  await ledgerClean('queued row, submitted hold')
}

// --- A status check that keeps failing past the limit: every credit returned, admin alerted. ---
{
  const { uid, holdId } = await start(falModel, 'dark', accepted(`fal-dark-${stamp}`, 'https://queue.fal.run/m'))
  await acceptedAgo(holdId, 61)
  trouble = [new Error('ECONNREFUSED')]
  assert.equal(await check(holdId), 'released')
  trouble = []
  assert.equal(await wallet(uid), 5000)
  assert.equal(await debits(holdId), 0)
  assert.ok(await alerted('media-stuck-released', holdId), 'admin alert')
  await ledgerClean('status unreachable')
}

// --- A vendor switch cut off mid-call (attempt 1 failed, attempt 2 never confirmed): released at the limit, admin alerted. ---
{
  const falA = `fal-cut-a-${stamp}`
  const { uid, holdId } = await start(twoFal, 'cutover', accepted(falA, 'https://queue.fal.run/m'))
  await sql`update public.media_job_attempts set status = case when attempt_n = 1 then 'failed' else 'submitting' end where hold_id = ${holdId}`
  routes = { [`https://queue.fal.run/m/requests/${falA}/status`]: { status: 'ERROR', error: 'vendor failed' } }
  assert.equal(await check(holdId), 'pending', 'under the limit it waits')
  assert.ok((await wallet(uid)) < 5000, 'still held under the limit')
  await acceptedAgo(holdId, 61)
  assert.equal(await check(holdId), 'released')
  assert.equal(await debits(holdId), 0)
  assert.equal(await wallet(uid), 5000, 'every held credit returned')
  assert.ok(await alerted('media-stuck-released', holdId), 'admin alert')
  await ledgerClean('cut-off switch')
}

// --- Higgsfield still running at the limit and the stop is not confirmed: released, its known price recorded as absorbed. ---
{
  const hfId = `hf-slow-${stamp}`
  const { uid, holdId } = await start(hfModel, 'hf-slow', accepted(hfId, 'https://platform.higgsfield.ai'))
  routes = { [`https://platform.higgsfield.ai/requests/${hfId}/status`]: { status: 'in_progress' } }
  await acceptedAgo(holdId, 61)
  assert.equal(await check(holdId), 'released')
  assert.equal((await state(holdId)).absorbed_credits, 1000, 'unconfirmed stop: the vendor price is absorbed')
  assert.equal(await debits(holdId), 0)
  assert.equal(await wallet(uid), 5000)
  assert.ok(await alerted('media-stuck-released', holdId))
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video })
  assert.equal((await state(holdId)).absorbed_credits, 1000, 'a late success after the give-up is not absorbed twice')
  await ledgerClean('higgsfield stop unconfirmed')
}

// --- The file-not-saved release waits while another finisher holds the lease. ---
{
  const hfId = `hf-leased-${stamp}`
  const { uid, holdId } = await start(hfModel, 'leased', accepted(hfId, 'https://platform.higgsfield.ai'))
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'higgsfield', attemptKey: a!.idempotency_key, requestId: hfId, state: 'success', result: video })
  storageDown = true
  await sql`update public.media_job_attempts set result_at = now() - interval '11 minutes' where hold_id = ${holdId}`
  const save = finishDeps.save
  finishDeps.save = async () => {
    // A second finisher takes over the lease while this one's save fails.
    await sql`update public.media_jobs set finalizing_until = now() + interval '2 minutes' where id = ${holdId}`
    throw new Error('storage unavailable')
  }
  assert.equal(await check(holdId), 'pending', 'another finisher holds the lease: not released')
  finishDeps.save = save
  assert.equal(await wallet(uid), 4000, 'still held')
  await sql`update public.media_jobs set state = 'running', finalizing_until = null where id = ${holdId}`
  assert.equal(await check(holdId), 'released', 'no lease: released after 10 min')
  storageDown = false
  assert.equal(await wallet(uid), 5000)
  await ledgerClean('lease')
}

// --- A submit stuck mid-call: Higgsfield resent with the same key after 2 min; fal never resent. ---
{
  const hf = await start(hfModel, 'stuck-hf')
  const [a] = await listMediaAttempts(hf.holdId)
  await updateJob(sql, hf.holdId, { status: 'dispatching' })
  await sql`update public.media_job_attempts set status = 'submitting', updated_at = now() - interval '1 minute' where hold_id = ${hf.holdId}`
  const hfFakes = fakes({ higgsfield: [accepted(`hf-resent-${stamp}`, 'https://platform.higgsfield.ai')] })
  assert.equal(await resumeStuckMediaSubmit(hf.holdId, hfFakes), false, 'under 2 min: not resent')
  await sql`update public.media_job_attempts set updated_at = now() - interval '3 minutes' where hold_id = ${hf.holdId}`
  assert.equal(await resumeStuckMediaSubmit(hf.holdId, hfFakes), true)
  assert.equal(sent.at(-1)?.key, a!.idempotency_key, 'resent with the same Idempotency-Key')
  assert.equal((await readGatewayJob(hf.holdId))?.status, 'submitted')
  assert.equal(await wallet(hf.uid), 4000, 'still one hold')

  const fal = await start(falModel, 'stuck-fal')
  await updateJob(sql, fal.holdId, { status: 'dispatching' })
  await sql`update public.media_job_attempts set status = 'submitting', updated_at = now() - interval '3 minutes' where hold_id = ${fal.holdId}`
  const count = sent.length
  assert.equal(await resumeStuckMediaSubmit(fal.holdId, fakes({})), false, 'an unclear fal submit is never resent')
  assert.equal(sent.length, count)
  await ledgerClean('stuck submit')
}

// --- Webhooks: a late reply for an abandoned attempt keeps its id; an unknown reply alerts; nothing settles. ---
{
  const { holdId } = await start(falModel, 'late')
  const [a] = await listMediaAttempts(holdId)
  await sql`update public.media_job_attempts set status = 'abandoned' where hold_id = ${holdId}`
  const falId = `fal-late-${stamp}`
  assert.equal(await saveWebhookResult({ vendor: 'fal', attemptKey: a!.idempotency_key, requestId: falId, state: 'success', result: video }), 'late')
  const [after] = await listMediaAttempts(holdId)
  assert.equal(after!.vendor_request_id, falId, 'the late id is recorded so a later bill is found')
  assert.equal(await saveWebhookResult({ vendor: 'fal', attemptKey: a!.idempotency_key, requestId: 'someone-else', state: 'success', result: video }), 'unmatched', 'a key with the wrong id is not trusted')
  assert.equal(await saveWebhookResult({ vendor: 'higgsfield', attemptKey: null, requestId: `stray-${stamp}`, state: 'success', result: video }), 'unmatched')
  assert.ok(await alerted('webhook-unmatched', `higgsfield-stray-${stamp}`))
  assert.equal(await debits(holdId), 0)
  await ledgerClean('webhooks')
}

const { absorbStrayFalBills } = await import('./finish')
const { deliverLateFiles } = await import('./timer')
function refused(message: string): SubmitResult {
  return { ok: false, status: 422, message, body: { detail: [{ type: 'content_policy_violation', msg: message }] } }
}

// --- A refusal tries the next vendor with the same prompt and the vendor's default safety. ---
{
  const { holdId } = await start(twoFal, 'refuse', [refused('content_policy_violation'), accepted(`fal-refuse-b-${stamp}`, 'https://queue.fal.run/m')])
  const [a1, a2] = await listMediaAttempts(holdId)
  assert.equal(a1!.args.safety_off, true, 'first try uses our safety setting')
  assert.equal(a2!.args.safety_off, undefined, 'the retry keeps default safety')
  assert.equal(sent.at(-1)?.args.safety_off, undefined, 'the retry was sent with default safety')
  assert.equal(a2!.status, 'submitted')
}

// --- The minors rule: a refusal naming minors stops at once, every credit back, admin alert. ---
{
  const before = sent.length
  const { uid, holdId } = await start(twoFal, 'minors', [refused('content_policy_violation: depicts a minor')])
  assert.equal(sent.length, before + 1, 'no second vendor tried')
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  assert.equal(await wallet(uid), 5000)
  assert.ok(await alerted('media-minors-refusal', holdId))
  await ledgerClean('minors')
}

// --- 10 refusals for one user in 24 hours: admin alert. ---
{
  const uid = await newUser()
  for (let i = 0; i < 5; i++) {
    await start(twoFal, `ten-${i}`, [refused('content_policy_violation'), refused('content_policy_violation')], uid)
  }
  assert.ok(await alerted('media-refusals', uid), '10 refusals alert')
  assert.equal(await wallet(uid), 5000, 'refused requests cost nothing')
  await ledgerClean('ten refusals')
}

// --- Late file from a replaced vendor: ignored, never charged; its later bill is absorbed with an alert. ---
{
  const falB = `fal-replaced-b-${stamp}`
  const { uid, holdId } = await start(twoFal, 'replaced', [{ ok: false, status: null, ambiguous: true, message: 'socket hang up' }, accepted(falB, 'https://queue.fal.run/m')])
  const [a1] = await listMediaAttempts(holdId)
  assert.equal(a1!.status, 'abandoned', 'the unclear submit is never resent')
  const { settleFalJob } = await import('@/lib/fal/handleQueue')
  await settleFalJob({ requestId: falB, ok: true, payload: video })
  const charged = await debits(holdId)
  assert.ok(charged > 0)
  const falA = `fal-replaced-a-${stamp}`
  assert.equal(await saveWebhookResult({ vendor: 'fal', attemptKey: a1!.idempotency_key, requestId: falA, state: 'success', result: video }), 'late')
  await settleFalJob({ requestId: falA, ok: true, payload: video })
  await deliverLateFiles()
  assert.equal(await debits(holdId), charged, 'the late file is ignored')
  assert.equal(filesFor(holdId).length, 1)

  const bills = async (id: string) => ({ status: 200, events: id === falA ? [{ request_id: falA, cost_total: 0.4 }] : [] })
  assert.equal(await absorbStrayFalBills(bills), 1)
  assert.equal(await absorbStrayFalBills(bills), 0, 'a bill is recorded once')
  const [m] = await sql<{ absorbed_usd: string }[]>`select absorbed_usd::text from public.media_jobs where id = ${holdId}`
  assert.equal(Number(m!.absorbed_usd), 0.4, 'the stray bill is absorbed')
  assert.ok(await alerted('media-stray-bill', `${holdId}-1`))
  assert.equal(await debits(holdId), charged, 'the user is never charged for it')
  assert.equal(await wallet(uid), 5000 - charged)
  await ledgerClean('replaced vendor')
}

// --- Late file after a full refund: delivered free. ---
{
  const falId = `fal-free-${stamp}`
  const { uid, holdId } = await start(falModel, 'free', accepted(falId, 'https://queue.fal.run/m'))
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'IN_PROGRESS' },
    [`https://queue.fal.run/m/requests/${falId}/cancel`]: { status: 'CANCELLATION_REQUESTED' },
  }
  await acceptedAgo(holdId, 61)
  assert.equal(await check(holdId), 'released')
  assert.equal(await wallet(uid), 5000)
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'COMPLETED', response_url: `https://queue.fal.run/m/requests/${falId}` },
    [`https://queue.fal.run/m/requests/${falId}`]: video,
  }
  const [a] = await listMediaAttempts(holdId)
  await saveWebhookResult({ vendor: 'fal', attemptKey: a!.idempotency_key, requestId: falId, state: 'success', result: video })
  await sql`update public.media_job_attempts set updated_at = now() - interval '1 hour' where hold_id = ${holdId}`
  storageDown = true
  await deliverLateFiles(1_000)
  storageDown = false
  const [moved] = await sql<{ fresh: boolean }[]>`select updated_at > now() - interval '1 minute' as fresh from public.media_job_attempts where hold_id = ${holdId}`
  assert.ok(moved!.fresh, 'a failed delivery goes to the back of the line')
  assert.equal((await state(holdId)).state, 'failed', 'not delivered while storage is down')
  assert.ok((await deliverLateFiles(1_000)) >= 1)
  const [m] = await sql<{ state: string; settled_price_credits: number }[]>`select state, settled_price_credits from public.media_jobs where id = ${holdId}`
  assert.equal(m!.state, 'completed', 'the file is shown')
  assert.equal(m!.settled_price_credits, 0)
  assert.equal(filesFor(holdId).length, 1, 'the file is saved')
  assert.equal(await debits(holdId), 0, 'delivered free')
  assert.equal(await wallet(uid), 5000)
  assert.equal(await deliverLateFiles(), 0, 'delivered once')
  await ledgerClean('free late file')
}

await sql.end()
console.log('timer.ledgercheck: ok')
