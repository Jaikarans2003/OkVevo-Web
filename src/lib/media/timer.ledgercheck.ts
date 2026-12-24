/**
 * W3b: the server finishes every job by itself. Webhooks only save the reply;
 * the timer charges once after the file is saved, returns credits when a file
 * can't be saved for 10 min, a submit stays unknown 30 min or a job runs 2 h,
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
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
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

const users: string[] = []
async function newUser() {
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

const sent: { vendor: string; key?: string }[] = []
function fakes(results: { fal?: SubmitResult[]; higgsfield?: SubmitResult[] }): Submitters {
  return {
    async submit(vendor, _model, _args, key) {
      sent.push({ vendor, key })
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

async function start(modelId: string, name: string, submit?: SubmitResult) {
  const uid = await newUser()
  const runId = `run-timer-${name}-${stamp}`
  const q = await quoteMediaModel({ modelOrEndpoint: modelId, args: { prompt: 'x' }, runId, uid, canonical: true })
  if ('error' in q) throw new Error(q.error)
  const { reserved } = await reserveMediaRun({ uid, runId, bodyHash: `hash-${runId}`, quote: q, extra: { runId, endpoint: modelId, falBody: { prompt: 'x' } } })
  assert.equal(reserved.kind, 'created')
  await planMediaAttempts(reserved.holdId, runId, q)
  if (submit) {
    const vendor = modelId === hfModel ? 'higgsfield' : 'fal'
    await submitReservedHold(uid, runId, reserved.holdId, false, false, fakes({ [vendor]: [submit] }))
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

// --- Running over 2 h: cancelled at the vendor and every credit returned; a stop still open at 45 min alerts. ---
{
  const falId = `fal-slow-${stamp}`
  const { uid, holdId } = await start(falModel, 'slow', accepted(falId, 'https://queue.fal.run/m'))
  routes = {
    [`https://queue.fal.run/m/requests/${falId}/status`]: { status: 'IN_PROGRESS' },
    [`https://queue.fal.run/m/requests/${falId}/cancel`]: { status: 'CANCELLATION_REQUESTED' },
  }
  await updateJob(sql, holdId, { cancelRequested: true })
  await sql`update public.media_jobs set created_at = now() - interval '46 minutes' where id = ${holdId}`
  assert.equal(await check(holdId), 'pending')
  assert.ok(await alerted('media-refund-pending', holdId), 'stop still held at 45 min alerts')
  await sql`update public.media_jobs set created_at = now() - interval '121 minutes' where id = ${holdId}`
  assert.equal(await check(holdId), 'released')
  assert.equal(await debits(holdId), 0)
  assert.equal(await wallet(uid), 5000)
  await ledgerClean('two hours')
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

await sql.end()
console.log('timer.ledgercheck: ok')
