/**
 * B5 failover: one run, many attempts.
 * Vendor 1 fails → vendor 2 succeeds → one hold, one charge.
 * Both vendors return → only the live attempt settles; the late one is ignored.
 * Input errors never fall back; all-moderation → content_blocked.
 * Run: npx tsx src/lib/media/failover.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { readGatewayJob, reserveFalRun } = await import('@/lib/gateway/debit')
const { settleFalJob, submitReservedHold } = await import('@/lib/fal/handleQueue')
const { finishDeps } = await import('./finish')
// The file is saved before the charge: a fake OkVevo storage that always works.
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.png`
  return { path, signedUrl: `https://signed.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}
const madeFile = { images: [{ url: 'https://vendor.test/made.png' }] }
const { mediaQuoteSnapshot, quoteMediaModel } = await import('./quote')
const { vendors } = await import('./vendors')
// Approved manual prices only: every estimate fails, nothing leaves the machine.
for (const v of [vendors.fal, vendors.higgsfield]) v.estimateCost = async (items) => items.map(() => null)
const { listMediaAttempts, planMediaAttempts, resolveAttemptResult } = await import('./attempts')
type Submitters = import('./attempts').VendorSubmitters
type SubmitResult = Awaited<ReturnType<Submitters['submit']>>

const stamp = Date.now().toString(16)
const modelId = `ledger-failover-${stamp}`
const falPath = `ledger/failover-${stamp}`
const hfPath = `ledger/hf-failover-${stamp}`

await sql`
  insert into public.media_models (id, display_name, type, kind, status)
  values (${modelId}, 'Ledger failover', 'image', 'model', 'active')
`
await sql`
  insert into public.media_model_routes (model_id, vendor, vendor_model_id, available)
  values (${modelId}, 'fal', ${falPath}, true), (${modelId}, 'higgsfield', ${hfPath}, true)
`
await sql`
  insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
  values ('fal', ${falPath}, 'default', 0.10, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request'),
         ('higgsfield', ${hfPath}, 'default', 0.12, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
`

let seq = 0

function fakes(
  results: { fal?: SubmitResult[]; higgsfield?: SubmitResult[] },
  calls: string[] = []
): Submitters {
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

async function startRun(submitters: Submitters, model = modelId, order = ['fal', 'higgsfield']) {
  const uid = `failover-${seq}-${stamp}`
  const runId = `run-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 1000,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  const q = await quoteMediaModel({ modelOrEndpoint: model, args: { prompt: 'x' }, runId, uid: 'ledger-user', canonical: true })
  if ('error' in q) throw new Error(q.error)
  assert.deepEqual(
    q.candidates.map((c) => c.vendor),
    order,
    'cheapest manual route first'
  )
  assert.equal(q.holdCredits, 240, 'hold = highest route price (0.12 × 2 × 1000)')
  const reserved = await reserveFalRun({
    uid,
    runId,
    bodyHash: `hash-${runId}`,
    estimatedCredits: q.holdCredits,
    extra: { runId, endpoint: model, falBody: { prompt: 'x' }, priceSnapshot: mediaQuoteSnapshot(q) },
  })
  assert.equal(reserved.kind, 'created')
  const holdId = reserved.holdId
  await planMediaAttempts(holdId, runId, q)
  const outcome = await submitReservedHold(uid, runId, holdId, false, false, submitters)
  return { uid, runId, holdId, outcome }
}

async function balance(uid: string) {
  return (await getBillingByUserId(sql, uid))?.allocationBalance
}

async function settlements(holdId: string) {
  const [r] = await sql<{ n: number }[]>`
    select count(*)::int as n from public.media_settlements where job_id = ${holdId}
  `
  return r!.n
}

async function finishMedia(holdId: string) {
  const [row] = await sql<{ state: string; outputs: unknown[] | null }[]>`select state, outputs from public.media_jobs where id = ${holdId}`
  assert.equal(row?.state, 'completed', 'the settle saves the file and closes the media job itself')
  assert.equal(row?.outputs?.length, 1, 'a completed job has its file')
}

// --- Vendor 1 fails at submit → vendor 2 succeeds → one hold, one charge. ---
{
  const calls: string[] = []
  const { uid, runId, holdId, outcome } = await startRun(
    fakes(
      {
        fal: [{ ok: false, status: 503, message: 'fal submit 503: overloaded' }],
        higgsfield: [accepted(`hf-a-${stamp}`)],
      },
      calls
    )
  )
  assert.deepEqual(outcome, { ok: true, requestId: holdId })
  assert.deepEqual(calls, [`fal:${runId}:1`, `higgsfield:${runId}:2`], 'idempotency key run_id:attempt_n')
  assert.equal(await balance(uid), 760, 'held once (240), not re-held on retry')

  const attempts = await listMediaAttempts(holdId)
  assert.deepEqual(
    attempts.map((a) => [a.status, a.failure_reason]),
    [
      ['failed', 'http_5xx'],
      ['submitted', null],
    ]
  )
  const job = await readGatewayJob(holdId)
  assert.equal(job?.status, 'submitted')
  assert.equal(job?.falRequestId, `hf-a-${stamp}`)
  assert.equal(job?.endpoint, hfPath)

  await settleFalJob({ requestId: holdId, ok: true, payload: madeFile })
  await finishMedia(holdId)
  assert.equal(await balance(uid), 760, 'one charge at the HF route price (240)')
  assert.equal(await settlements(holdId), 1)
  assert.equal((await listMediaAttempts(holdId))[1]!.status, 'succeeded')

  await settleFalJob({ requestId: holdId, ok: true, payload: madeFile })
  assert.equal(await balance(uid), 760, 'duplicate result is a no-op')
}

// --- Higgsfield first (cheaper) fails at submit → Fal backup succeeds → one hold, one charge. ---
{
  const hfFirst = `ledger-hf-first-${stamp}`
  const falBackup = `ledger/fal-backup-${stamp}`
  const hfMain = `ledger/hf-main-${stamp}`
  await sql`
    insert into public.media_models (id, display_name, type, kind, status)
    values (${hfFirst}, 'Ledger HF first', 'video', 'model', 'active')
  `
  await sql`
    insert into public.media_model_routes (model_id, vendor, vendor_model_id, available)
    values (${hfFirst}, 'higgsfield', ${hfMain}, true), (${hfFirst}, 'fal', ${falBackup}, true)
  `
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values ('higgsfield', ${hfMain}, 'default', 0.10, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request'),
           ('fal', ${falBackup}, 'default', 0.12, 'manual', 'ledgercheck', 'https://vendor.test/pricing', 'request')
  `
  const calls: string[] = []
  const { uid, runId, holdId, outcome } = await startRun(
    fakes(
      {
        higgsfield: [{ ok: false, status: 503, message: 'higgsfield submit 503: unavailable' }],
        fal: [accepted(`fal-c-${stamp}`)],
      },
      calls
    ),
    hfFirst,
    ['higgsfield', 'fal']
  )
  assert.deepEqual(outcome, { ok: true, requestId: holdId })
  assert.deepEqual(calls, [`higgsfield:${runId}:1`, `fal:${runId}:2`], 'one Fal job after the Higgsfield failure')
  assert.equal(await balance(uid), 760, 'held once (240)')
  assert.equal((await readGatewayJob(holdId))?.endpoint, falBackup)

  await settleFalJob({ requestId: holdId, ok: true, payload: madeFile })
  await finishMedia(holdId)
  assert.equal(await balance(uid), 760, 'one charge, provisional at the hold (240)')
  const [mj] = await sql`select settle_state from public.media_jobs where id = ${holdId}`
  assert.equal(mj!.settle_state, 'provisional', 'Fal final comes from the capture job, not the vendor quote')
  assert.equal(await settlements(holdId), 0, 'no settlement row until capture books the Fal bill')
  await settleFalJob({ requestId: holdId, ok: true, payload: madeFile })
  assert.equal(await balance(uid), 760, 'duplicate result is a no-op')
  assert.deepEqual(
    (await listMediaAttempts(holdId)).map((a) => [a.vendor, a.status]),
    [
      ['higgsfield', 'failed'],
      ['fal', 'succeeded'],
    ]
  )
}

// --- Both vendors return: attempt 1 failed after accept, attempt 2 took over. ---
{
  const { uid, holdId, outcome } = await startRun(fakes({ fal: [accepted(`fal-b-${stamp}`)] }))
  assert.deepEqual(outcome, { ok: true, requestId: holdId })

  const failedOver = await resolveAttemptResult(
    { vendor: 'fal', vendorRequestId: `fal-b-${stamp}`, ok: false, failureDetail: 'worker crashed' },
    fakes({ higgsfield: [accepted(`hf-b-${stamp}`)] })
  )
  assert.equal(failedOver.action, 'failed_over')
  assert.equal((await readGatewayJob(holdId))?.falRequestId, `hf-b-${stamp}`)
  const [mj] = await sql`select vendor, vendor_request_id, state from public.media_jobs where id = ${holdId}`
  assert.deepEqual({ ...mj }, { vendor: 'higgsfield', vendor_request_id: `hf-b-${stamp}`, state: 'running' })

  // Late OK from the failed Fal attempt arrives via its alias: ignored, never charged.
  assert.equal(await settleFalJob({ requestId: `fal-b-${stamp}`, ok: true }), 'ignored')
  assert.equal(await balance(uid), 760)
  assert.equal((await readGatewayJob(holdId))?.status, 'submitted', 'late result did not settle the run')

  // The live attempt wins and settles exactly once.
  await settleFalJob({ requestId: holdId, ok: true, payload: madeFile })
  await finishMedia(holdId)
  assert.equal(await settleFalJob({ requestId: `fal-b-${stamp}`, ok: true }), undefined)
  assert.equal(await balance(uid), 760)
  assert.equal(await settlements(holdId), 1)
  assert.deepEqual(
    (await listMediaAttempts(holdId)).map((a) => a.status),
    ['failed', 'succeeded']
  )
}

// --- Input error (400): no fallback, hold released once. ---
{
  const calls: string[] = []
  const { uid, holdId, outcome } = await startRun(
    fakes({ fal: [{ ok: false, status: 400, message: 'fal submit 400: bad prompt' }] }, calls)
  )
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.code, 'invalid_setting', 'vendor 400 → our code')
  assert.doesNotMatch(!outcome.ok ? outcome.message : '', /bad prompt|fal/i, 'raw vendor text stays in logs')
  assert.equal(calls.length, 1, 'second route never tried on an input error')
  assert.equal(await balance(uid), 1000)
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  assert.equal((await readGatewayJob(holdId))?.clientCode, 'invalid_setting')
  assert.deepEqual(
    (await listMediaAttempts(holdId)).map((a) => a.status),
    ['failed', 'abandoned']
  )
}

// --- Every route refuses for moderation → content_blocked, credits returned. ---
{
  const refused: SubmitResult = { ok: false, status: 422, message: 'content policy violation' }
  const { uid, holdId, outcome } = await startRun(fakes({ fal: [refused], higgsfield: [{ ...refused }] }))
  assert.equal(outcome.ok, false)
  assert.equal(!outcome.ok && outcome.status, 422)
  assert.equal(await balance(uid), 1000)
  assert.equal((await readGatewayJob(holdId))?.clientCode, 'content_blocked')
}

// --- User cancels while the Higgsfield job is being submitted: the cancel reaches Higgsfield. ---
{
  process.env.HF_API_KEY_ID = 'hf-id'
  process.env.HF_API_KEY_SECRET = 'hf-secret'
  const hit: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    hit.push(`${init?.method ?? 'GET'} ${url}`)
    return Response.json(url.endsWith('/status') ? { status: 'canceled' } : {})
  }) as typeof fetch
  const hfId = `hf-cancel-${stamp}`
  const base = `https://api.higgsfield.ai/requests/${hfId}`
  const { uid, holdId, outcome } = await startRun(
    {
      async submit(_vendor, _model, _args, key) {
        await sql`update public.gateway_jobs set cancel_requested = true where run_id = ${key.split(':')[0]!}`
        return { ok: true, requestId: hfId, statusUrl: `${base}/status`, responseUrl: `${base}/status`, cancelUrl: `${base}/cancel` }
      },
      async cancel() {},
    },
    `ledger-hf-first-${stamp}`,
    ['higgsfield', 'fal']
  )
  globalThis.fetch = realFetch
  assert.deepEqual(outcome, { ok: false, status: 499, message: 'This generation was stopped. Your credits were returned.' })
  assert.deepEqual(hit, [`POST ${base}/cancel`, `GET ${base}/status`])
  assert.equal((await readGatewayJob(holdId))?.status, 'released')
  assert.equal(await balance(uid), 1000, 'cancelled job is not charged')
}

// --- Quote errors in OkVevo names: lookup by name, nearest models, fewest-problem route. ---
{
  const quote = (model: string, args: Record<string, unknown>) =>
    quoteMediaModel({ modelOrEndpoint: model, args, runId: `q-${stamp}`, uid: 'ledger-user', canonical: true })
  await sql`update public.media_models set display_name = ${`Ledger Failover ${stamp}`} where id = ${modelId}`
  const byName = await quote(`ledger FAILOVER ${stamp}`, { prompt: 'x' })
  assert.ok(!('error' in byName) && byName.modelId === modelId, 'display name finds the model')

  const missing = await quote(`ledger-failovr-${stamp}`, { prompt: 'x' })
  assert.ok('error' in missing && missing.body?.error.code === 'model_not_found')
  const nearest = missing.body?.error as { nearest?: string[] } | undefined
  assert.ok(nearest?.nearest?.includes(modelId), 'nearest 5 includes the close match')

  const spelled = await quote(modelId, { prompt: 'x', duration: '8 minutes' })
  assert.ok('error' in spelled && spelled.status === 400)
  assert.deepEqual(
    spelled.body?.error.fields?.map((f) => [f.field, f.reason]),
    [['duration', 'not_allowed']]
  )

  await sql`
    update public.media_model_routes
       set vendor_input_schema = case vendor
         when 'fal' then ${sql.json({ json_schema: { properties: { prompt: { type: 'string' }, seed: { type: 'integer' } } } })}
         else ${sql.json({ json_schema: { properties: { prompt: { type: 'string' } } } })}
       end
     where model_id = ${modelId}
  `
  const unsupported = await quote(modelId, { prompt: 'x', seed: 1, num_outputs: 2 })
  assert.ok('error' in unsupported && unsupported.body?.error.code === 'invalid_setting')
  assert.deepEqual(
    unsupported.body?.error.fields?.map((f) => [f.field, f.reason]),
    [['num_outputs', 'not_supported']],
    'the route with the fewest problems answers'
  )
  const ok = await quote(modelId, { prompt: 'x', seed: 1 })
  assert.ok(!('error' in ok))
  assert.deepEqual(ok.candidates.map((c) => c.vendor), ['fal'], 'only the route that takes seed is quoted')
  assert.equal(ok.request.seed, 1)
}

console.log('failover.ledgercheck: ok')
await sql.end({ timeout: 1 })
