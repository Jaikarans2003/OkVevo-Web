/**
 * W3a: the file is saved before the charge, and the user is charged exactly once,
 * by the vendor attempt that made it. Mocked vendors and storage, local Supabase.
 * Run: npx tsx src/lib/media/finish.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits, readGatewayJob, reserveFalRun } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { reserveMediaRun, settleFalJob, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { captureLateBill, finishDeps } = await import('./finish')
const { quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { planMediaAttempts, resolveAttemptResult } = await import('./attempts')
type Submitters = import('./attempts').VendorSubmitters
type SubmitResult = Awaited<ReturnType<Submitters['submit']>>

const stamp = Date.now().toString(16)
let seq = 0

async function model(name: string, routes: Array<['fal' | 'higgsfield', number]>) {
  const id = `ledger-finish-${name}-${stamp}`
  await sql`
    insert into public.media_models (id, display_name, type, kind, status)
    values (${id}, ${`Ledger finish ${name}`}, 'image', 'model', 'active')
  `
  for (const [vendor, usd] of routes) {
    const path = `ledger/finish-${name}-${vendor}-${stamp}`
    await sql`
      insert into public.media_model_routes (model_id, vendor, vendor_model_id, available)
      values (${id}, ${vendor}, ${path}, true)
    `
    await sql`
      insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
      values (${vendor}, ${path}, 'default', ${usd}, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
    `
  }
  return id
}

// 0.5 USD → 1,000 credits; 1.0 USD → 2,000 credits.
const hfOnly = await model('hf', [['higgsfield', 0.5]])
const falOnly = await model('fal', [['fal', 0.5]])
const range = await model('range', [['fal', 0.5], ['higgsfield', 1.0]])
// Own model: a failed route trips that model's breaker.
const unclear = await model('unclear', [['fal', 0.5], ['higgsfield', 1.0]])

function fakes(results: { fal?: SubmitResult[]; higgsfield?: SubmitResult[] }, calls: string[] = []): Submitters {
  return {
    async submit(vendor, _model, _args, key) {
      calls.push(`${vendor}:${key}`)
      const next = results[vendor]?.shift()
      if (!next) throw new Error(`unexpected ${vendor} submit`)
      return next
    },
    async cancel(vendor, url) {
      calls.push(`cancel:${vendor}:${url}`)
    },
  }
}

const accepted = (requestId: string): SubmitResult => ({
  ok: true,
  requestId,
  statusUrl: `https://vendor.test/${requestId}/status`,
  responseUrl: `https://vendor.test/${requestId}`,
  cancelUrl: `https://vendor.test/${requestId}/cancel`,
})

// Fake storage: the same run and index always land on the same object.
const saved = new Map<string, number>()
let saveFails = 0
finishDeps.save = async ({ runId, index }) => {
  if (saveFails > 0) {
    saveFails -= 1
    throw new Error('storage unavailable')
  }
  const path = `media-outputs/${runId}/${index}.png`
  saved.set(path, (saved.get(path) ?? 0) + 1)
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const resetSteps = () => {
  finishDeps.step = async () => {}
}
resetSteps()
const filesFor = (holdId: string) => [...saved.keys()].filter((p) => p.includes(holdId))

const payload = { images: [{ url: 'https://vendor.test/out.png' }] }

const users: string[] = []
async function newUser(allocationBalance: number, topUpBalance = 0) {
  const uid = `finish-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  if (allocationBalance) await grantCredits({ uid, amount: allocationBalance, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  if (topUpBalance) await grantCredits({ uid, amount: topUpBalance, reason: 'ledgercheck', bucket: 'topUp', requestId: `${uid}-top` })
  users.push(uid)
  return uid
}

/** Every wallet this check touched still matches its ledger, and none went below zero. */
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

// Money table rows, from what the ledger and job rows say after each case.
const money: string[] = []
async function moneyRow(name: string, holdId: string, held: number, vendorUsd: number) {
  const rows = await ledger(holdId)
  const charged = sum(rows, 'debit') - sum(rows, 'refund')
  const [s] = await sql<{ cpu: number }[]>`
    select s.credits_per_usd::float as cpu from public.media_jobs m
      join public.media_pricing_settings s on s.id = m.settings_row_id where m.id = ${holdId}
  `
  const costCredits = Math.round(vendorUsd * s!.cpu)
  money.push(`| ${name} | ${held} | ${charged} | ${held - charged} | ${costCredits} | ${charged - costCredits} |`)
}

async function startRun(o: { model: string; submitters: Submitters; alloc?: number; topUp?: number; uid?: string; runId?: string }) {
  const uid = o.uid ?? (await newUser(o.alloc ?? 5000, o.topUp ?? 0))
  const runId = o.runId ?? `run-${seq++}-${stamp}`
  const q = await quoteMediaModel({ modelOrEndpoint: o.model, args: { prompt: 'x' }, runId, uid: 'ledger-user', canonical: true })
  if ('error' in q) throw new Error(q.error)
  const { reserved, quote } = await reserveMediaRun({
    uid,
    runId,
    bodyHash: `hash-${runId}`,
    quote: q,
    extra: { runId, endpoint: o.model, falBody: { prompt: 'x' } },
  })
  assert.equal(reserved.kind, 'created')
  const holdId = reserved.holdId
  await planMediaAttempts(holdId, runId, quote)
  const outcome = await submitReservedHold(uid, runId, holdId, false, false, o.submitters)
  return { uid, runId, holdId, outcome, quote }
}

async function wallet(uid: string) {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}

async function ledger(holdId: string) {
  return sql<{ id: string; type: string; bucket: string; amount: number }[]>`
    select id, type, bucket, amount from public.credit_transactions
     where request_id = ${holdId} order by id
  `
}
const sum = (rows: { type: string; amount: number }[], type: string) =>
  rows.filter((r) => r.type === type).reduce((n, r) => n + r.amount, 0)

async function mediaRow(holdId: string) {
  const [r] = await sql<{ state: string; outputs: unknown[] | null; finalizing_until: Date | null; absorbed_credits: number | null }[]>`
    select state, outputs, finalizing_until, absorbed_credits from public.media_jobs where id = ${holdId}
  `
  return r
}

// --- The media money path never rewrites the ledger (append-only by code). ---
for (const file of ['src/lib/media/finish.ts', 'src/lib/media/jobs.ts', 'src/lib/fal/handleQueue.ts', 'src/lib/gateway/debit.ts', 'src/lib/gateway/captureCredits.ts']) {
  assert.doesNotMatch(readFileSync(file, 'utf8'), /(update|delete\s+from)\s+(public\.)?credit_transactions/i, `${file} rewrites credit_transactions`)
}

// --- Exactly 1,000 charged once; the file is saved before the charge; duplicates do nothing. ---
{
  const { uid, holdId, quote } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-once-${stamp}`)] }) })
  const [ps] = await sql<{ markup: number; cpu: number }[]>`
    select s.markup::float as markup, s.credits_per_usd::float as cpu from public.media_jobs m
      join public.media_pricing_settings s on s.id = m.settings_row_id where m.id = ${holdId}
  `
  assert.equal(quote.holdCredits, Math.ceil(0.5 * ps!.markup * ps!.cpu), 'price = vendor cost x the markup read from media_pricing_settings')
  assert.equal(quote.holdCredits, 1000)
  assert.equal((await mediaRow(holdId))?.state, 'running', 'job row written at reserve, running after the vendor accepts')
  let savedAtCharge = -1
  finishDeps.step = async (name) => {
    if (name === 'charge') savedAtCharge = filesFor(holdId).length
  }
  await settleFalJob({ requestId: holdId, ok: true, payload })
  resetSteps()
  assert.equal(savedAtCharge, 1, 'file saved before the charge')
  assert.equal(await wallet(uid), 4000, 'charged 1,000')
  const before = await ledger(holdId)
  assert.equal(sum(before, 'debit'), 1000)
  const row = await mediaRow(holdId)
  assert.equal(row?.state, 'completed')
  assert.equal(row?.outputs?.length, 1, 'saved file recorded on the job')
  const g = await readGatewayJob(holdId)
  assert.equal((g?.payload as { okvevo_media_outputs?: unknown[] })?.okvevo_media_outputs?.length, 1, 'the saved file is kept with the result')

  await settleFalJob({ requestId: holdId, ok: true, payload })
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(await wallet(uid), 4000, 'duplicate webhook: no second charge')
  assert.deepEqual(await ledger(holdId), before, 'ledger rows unchanged by duplicates')
  assert.equal(filesFor(holdId).length, 1, 'one file')
  const [s] = await sql<{ n: number }[]>`select count(*)::int as n from public.media_settlements where job_id = ${holdId}`
  assert.equal(s!.n, 1, 'one settlement row')
  await ledgerClean('charged once')
}

// --- Duplicate request: one hold, one charge. ---
{
  const uid = await newUser(5000)
  const runId = `run-dup-${stamp}`
  const first = await startRun({ model: hfOnly, uid, runId, submitters: fakes({ higgsfield: [accepted(`hf-dup-${stamp}`)] }) })
  const again = await reserveFalRun({ uid, runId, bodyHash: `hash-${runId}`, estimatedCredits: 1000 })
  assert.notEqual(again.kind, 'created', 'same run id + body never reserves again')
  assert.equal(again.holdId, first.holdId)
  await settleFalJob({ requestId: first.holdId, ok: true, payload })
  assert.equal(await wallet(uid), 4000, 'one charge')
  await ledgerClean('duplicate request')
}

// --- Range: the cheaper vendor makes it → 1,000; the dearer one → 2,000, once. ---
{
  const cheap = await startRun({ model: range, submitters: fakes({ fal: [accepted(`fal-range-${stamp}`)] }) })
  assert.equal(cheap.quote.holdCredits, 2000)
  assert.equal(await wallet(cheap.uid), 3000, 'hold = dearer price')
  await settleFalJob({ requestId: cheap.holdId, ok: true, payload })
  assert.equal(await wallet(cheap.uid), 4000, 'charged the producing attempt (1,000), rest released')
  // 21 Dec, Happy Wan: one 1,000 debit, never 2,000 and then a refund.
  assert.deepEqual((await ledger(cheap.holdId)).map((r) => [r.type, r.amount]), [['debit', 1000]], 'one 1,000 debit row, no refund')
  const done = await mediaRow(cheap.holdId)
  assert.ok(done?.state === 'completed' && (done.outputs?.length ?? 0) > 0, 'a finished job always has its file')
  await moneyRow('cheaper vendor made it', cheap.holdId, 2000, 0.5)

  const dear = await startRun({
    model: range,
    submitters: fakes({ fal: [{ ok: false, status: 503, message: 'fal submit 503' }], higgsfield: [accepted(`hf-range-${stamp}`)] }),
  })
  await settleFalJob({ requestId: dear.holdId, ok: true, payload })
  await settleFalJob({ requestId: dear.holdId, ok: true, payload })
  assert.equal(await wallet(dear.uid), 3000, 'charged 2,000 once')
  assert.equal(sum(await ledger(dear.holdId), 'debit'), 2000)
  await moneyRow('dearer vendor made it (cheaper refused the submit)', dear.holdId, 2000, 1.0)

  // First vendor accepted, then failed; the second made it.
  const over = await startRun({ model: range, submitters: fakes({ fal: [accepted(`fal-fo-${stamp}`)] }) })
  const fo = await resolveAttemptResult(
    { vendor: 'fal', vendorRequestId: `fal-fo-${stamp}`, ok: false, failureDetail: 'worker crashed' },
    fakes({ higgsfield: [accepted(`hf-fo-${stamp}`)] })
  )
  assert.equal(fo.action, 'failed_over')
  assert.equal(await settleFalJob({ requestId: `fal-fo-${stamp}`, ok: true, payload }), 'ignored', 'late result from the failed attempt never charges')
  await settleFalJob({ requestId: over.holdId, ok: true, payload })
  assert.equal(sum(await ledger(over.holdId), 'debit'), 2000, 'charged once, by the attempt that made it')
  await moneyRow('first vendor failed, second made it', over.holdId, 2000, 1.0)

  // Both vendors fail: nothing charged, the whole hold returns.
  const both = await startRun({
    model: range,
    submitters: fakes({ fal: [{ ok: false, status: 503, message: 'fal submit 503' }], higgsfield: [{ ok: false, status: 503, message: 'higgsfield submit 503' }] }),
  })
  assert.equal(both.outcome.ok, false)
  assert.equal(await wallet(both.uid), 5000, 'both failed: balance unchanged')
  await moneyRow('both vendors failed', both.holdId, 2000, 0)
  await ledgerClean('range')
}

// --- Credits are held before any vendor call; an unclear fal reply is never sent to fal again. ---
{
  const uid = await newUser(5000)
  const calls: string[] = []
  const heldAtSubmit: number[] = []
  const base = fakes({ fal: [{ ok: false, status: null, ambiguous: true, message: 'fal submit: socket hang up' }], higgsfield: [accepted(`hf-unclear-${stamp}`)] }, calls)
  const watching: Submitters = { ...base, submit: async (...a) => (heldAtSubmit.push(await wallet(uid)), base.submit(...a)) }
  const { runId, holdId } = await startRun({ model: unclear, uid, submitters: watching })
  assert.deepEqual(heldAtSubmit, [3000, 3000], 'the 2,000 hold exists before every vendor call')
  assert.deepEqual(calls, [`fal:${runId}:1`, `higgsfield:${runId}:2`], 'fal got the job once; the next route has its own key')
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(sum(await ledger(holdId), 'debit'), 2000, 'one charge')
  await ledgerClean('unclear fal reply')
}

// --- A balance of 1,200 holds and uses only the 1,000 vendor. ---
{
  const calls: string[] = []
  const { uid, runId, quote } = await startRun({ model: range, alloc: 1200, submitters: fakes({ fal: [accepted(`fal-afford-${stamp}`)] }, calls) })
  assert.equal(quote.holdCredits, 1000)
  assert.deepEqual(quote.candidates.map((c) => c.vendor), ['fal'])
  assert.equal(await wallet(uid), 200, 'held 1,000, not 2,000')
  assert.deepEqual(calls, [`fal:${runId}:1`])
  await ledgerClean('balance 1,200')
}

// --- Failure, refusal, timeout and cancel leave the balance unchanged. ---
{
  const failed = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-fail-${stamp}`)] }) })
  await settleFalJob({ requestId: failed.holdId, ok: false, failureDetail: 'failed' })
  assert.equal(await wallet(failed.uid), 5000, 'failure: balance unchanged')
  assert.equal((await mediaRow(failed.holdId))?.state, 'failed')
  assert.equal((await ledger(failed.holdId)).length, 0)

  const refused = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-nsfw-${stamp}`)] }) })
  await settleFalJob({ requestId: refused.holdId, ok: false, failureDetail: 'nsfw' })
  assert.equal(await wallet(refused.uid), 5000, 'refusal: balance unchanged')
  assert.equal((await ledger(refused.holdId)).length, 0)

  const timedOut = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [{ ok: false, status: 504, message: 'higgsfield submit timeout' }] }) })
  assert.equal(timedOut.outcome.ok, false)
  assert.equal(await wallet(timedOut.uid), 5000, 'timeout: balance unchanged')

  const cancelled = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-cancel-${stamp}`)] }) })
  await settleFalJob({ requestId: cancelled.holdId, ok: false, userCancel: true })
  assert.equal(await wallet(cancelled.uid), 5000, 'cancel: balance unchanged')
  assert.equal((await mediaRow(cancelled.holdId))?.state, 'failed')
  await moneyRow('user cancelled', cancelled.holdId, 1000, 0)
  await ledgerClean('failure, refusal, timeout, cancel')
}

// --- Vendor says success but sends no file: hold returned, cost absorbed, admin alerted. ---
{
  const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-nofile-${stamp}`)] }) })
  assert.equal(await settleFalJob({ requestId: holdId, ok: true, payload: { images: [] } }), undefined)
  assert.equal(await wallet(uid), 5000, 'no file: never charged')
  assert.equal((await ledger(holdId)).length, 0)
  const row = await mediaRow(holdId)
  assert.equal(row?.state, 'failed', 'a job without a file never shows as finished')
  assert.equal(row?.absorbed_credits, 1000, 'what the vendor billed us goes on the job row')
  await ledgerClean('no file')
}

// --- Every reply shape is saved and charged once (upscalers, video lists, single output objects). ---
{
  const shapes: Array<[string, unknown]> = [
    ['image', { image: { url: 'https://vendor.test/up.png' } }],
    ['videos', { videos: [{ url: 'https://vendor.test/v.mp4' }] }],
    ['output', { output: { url: 'https://vendor.test/o.mp4' } }],
  ]
  for (const [name, reply] of shapes) {
    const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-shape-${name}-${stamp}`)] }) })
    await settleFalJob({ requestId: holdId, ok: true, payload: reply })
    await settleFalJob({ requestId: holdId, ok: true, payload: reply })
    assert.equal(filesFor(holdId).length, 1, `${name}: file saved`)
    assert.equal(await wallet(uid), 4000, `${name}: charged 1,000 once`)
    assert.equal((await mediaRow(holdId))?.state, 'completed', `${name}: finished`)
  }
  await ledgerClean('reply shapes')
}

// --- Success with a file link we don't recognise: job stays open, admin alerted, never refunded as no_output. ---
{
  const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-oddlink-${stamp}`)] }) })
  const odd = { result_file: { url: 'https://vendor.test/r.bin' } }
  assert.equal(await settleFalJob({ requestId: holdId, ok: true, payload: odd }), 'retry')
  const row = await mediaRow(holdId)
  assert.notEqual(row?.state, 'failed', 'not refunded as no_output')
  assert.equal(row?.absorbed_credits, null)
  assert.equal(await wallet(uid), 4000, 'credits stay held, nothing charged')
  assert.equal((await ledger(holdId)).length, 0)
  assert.ok((await sql`select 1 from public.ops_alerts where id like ${`falDrift-media-unknown-output-${holdId}-%`}`).length > 0, 'HIGH alert sent')
  await ledgerClean('unknown link')
}

// --- Storage save fails for 10 min: never charged meanwhile; one charge and one file once it works. ---
{
  const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-store-${stamp}`)] }) })
  saveFails = 5
  for (let i = 0; i < 5; i++) {
    assert.equal(await settleFalJob({ requestId: holdId, ok: true, payload }), 'retry')
    assert.equal(await wallet(uid), 4000, 'still held, not charged')
    assert.equal((await ledger(holdId)).length, 0, 'no ledger row while the file is not saved')
    assert.equal((await mediaRow(holdId))?.state, 'running', 'open for the next webhook or sweep')
  }
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(sum(await ledger(holdId), 'debit'), 1000, 'one charge after the save works')
  assert.equal(filesFor(holdId).length, 1)
  await ledgerClean('storage down')
}

// --- Pause between save and charge: a second finisher waits; after the lease lapses it takes over; one charge. ---
{
  const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-pause-${stamp}`)] }) })
  let resume!: () => void
  const paused = new Promise<void>((r) => (resume = r))
  let reached!: () => void
  const atCharge = new Promise<void>((r) => (reached = r))
  finishDeps.step = async (name) => {
    if (name === 'charge') {
      reached()
      await paused
    }
  }
  const first = settleFalJob({ requestId: holdId, ok: true, payload })
  await atCharge
  resetSteps()
  assert.equal(await settleFalJob({ requestId: holdId, ok: true, payload }), 'busy', 'lease held: second finisher stands back')
  assert.equal(await wallet(uid), 4000, 'not charged during the pause')
  await sql`update public.media_jobs set finalizing_until = now() - interval '1 second' where id = ${holdId}`
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(await wallet(uid), 4000, 'taken over and charged once (1,000 held → 1,000 charged)')
  resume()
  await first
  assert.equal(sum(await ledger(holdId), 'debit'), 1000, 'the paused finisher does not charge again')
  assert.equal(filesFor(holdId).length, 1, 'one file')
  await ledgerClean('pause')
}

// --- Kill at each finishJob step: always one charge and one file. ---
for (const killAt of ['claimed', 'saved', 'charge', 'charged']) {
  const { uid, holdId } = await startRun({ model: hfOnly, submitters: fakes({ higgsfield: [accepted(`hf-kill-${killAt}-${stamp}`)] }) })
  finishDeps.step = async (name) => {
    if (name === killAt) throw new Error(`killed at ${killAt}`)
  }
  await assert.rejects(settleFalJob({ requestId: holdId, ok: true, payload }), new RegExp(`killed at ${killAt}`))
  resetSteps()
  await sql`update public.media_jobs set finalizing_until = now() - interval '1 second' where id = ${holdId} and finalizing_until is not null`
  await settleFalJob({ requestId: holdId, ok: true, payload })
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(sum(await ledger(holdId), 'debit'), 1000, `kill at ${killAt}: one charge`)
  assert.equal(await wallet(uid), 4000, `kill at ${killAt}: balance`)
  assert.equal(filesFor(holdId).length, 1, `kill at ${killAt}: one file`)
  assert.equal((await mediaRow(holdId))?.state, 'completed', `kill at ${killAt}: finished`)
  await ledgerClean(`kill at ${killAt}`)
}

// --- Late fal bill: lower → one refund row per bucket; higher → absorbed columns, no ledger row. ---
{
  const { uid, holdId } = await startRun({ model: falOnly, alloc: 600, topUp: 1000, submitters: fakes({ fal: [accepted(`fal-late-${stamp}`)] }) })
  await settleFalJob({ requestId: holdId, ok: true, payload })
  assert.equal(await wallet(uid), 600, 'charged 1,000 at the fal quote')
  await captureLateBill({ jobId: holdId, costUsd: 0.4 })
  await captureLateBill({ jobId: holdId, costUsd: 0.4 })
  const refunds = (await ledger(holdId)).filter((r) => r.type === 'refund')
  assert.equal(sum(refunds, 'refund'), 200, 'billed 800 → 200 back')
  assert.equal(new Set(refunds.map((r) => r.bucket)).size, refunds.length, 'one refund row per bucket')
  assert.equal(await wallet(uid), 800)
  await moneyRow('real bill lower than the hold', holdId, 1000, 0.4)

  const over = await startRun({ model: falOnly, submitters: fakes({ fal: [accepted(`fal-over-${stamp}`)] }) })
  await settleFalJob({ requestId: over.holdId, ok: true, payload })
  const rows = await ledger(over.holdId)
  await captureLateBill({ jobId: over.holdId, costUsd: 0.6 })
  assert.deepEqual(await ledger(over.holdId), rows, 'bill above the charge: no ledger row')
  assert.equal(await wallet(over.uid), 4000, 'never charged above the quote')
  assert.equal((await mediaRow(over.holdId))?.absorbed_credits, 200, 'absorbed on the job row')
  await moneyRow('real bill higher than the hold', over.holdId, 1000, 0.6)

  const free = await startRun({ model: falOnly, submitters: fakes({ fal: [accepted(`fal-zero-${stamp}`)] }) })
  await settleFalJob({ requestId: free.holdId, ok: true, payload })
  const freeRows = await ledger(free.holdId)
  await captureLateBill({ jobId: free.holdId, costUsd: 0 })
  assert.deepEqual(await ledger(free.holdId), freeRows, 'a $0 bill never refunds the job')
  assert.equal(await wallet(free.uid), 4000, 'a $0 bill never makes the job free')
  const [cap] = await sql<{ captured: boolean | null }[]>`select captured from public.gateway_jobs where id = ${free.holdId}`
  assert.equal(cap?.captured, true, 'a $0 bill closes the capture, so it is not picked up again')
  await ledgerClean('late bill')
}

const table = ['| case | held | charged | returned | vendor cost | our profit |', '|---|---:|---:|---:|---:|---:|', ...money].join('\n')
console.log(table)
if (process.env.MONEY_TABLE_OUT) writeFileSync(process.env.MONEY_TABLE_OUT, `${table}\n`)

console.log('finish.ledgercheck: ok')
await sql.end({ timeout: 1 })
