/**
 * The price table end to end, with invented prices: every way of billing through every way a job
 * can end (made, failed, refused, time limit, late file, server restart), checked against the
 * ledger, the wallet and the held credits; then the money rules (vendor bills, campaigns, price
 * changes, two vendors, drafts, asking first, files). Mocked vendors, storage and sign-in; local Supabase.
 * Run: npx tsx src/lib/media/priceTable.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ??= 'ledgercheck-bucket'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth, getAdminBucket } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId, updateJob } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { captureLateBill, finishDeps } = await import('./finish')
const { campaignCredits, listCatalog, pricingSettings } = await import('./products')
const { seedPrice, seedProduct } = await import('./priceTable.fixture')
const { supplierNamesIn } = await import('./supplierNames')
const { recordRouteFailure, resetCircuitBreakers } = await import('./router')
const { checkJob, deliverLateFiles, readTimerJob } = await import('./timer')
const { saveWebhookResult } = await import('./webhookSave')
const { vendors } = await import('./vendors')
const quoteRoute = await import('@/app/api/gateway/media/quote/route')
const queueRoute = await import('@/app/api/gateway/media/queue/[...path]/route')
const modelsRoute = await import('@/app/api/gateway/media/models/[id]/route')
type SeedModel = import('./priceTable.fixture').SeedModel
type FileFacts = import('./measure').FileFacts
type VendorResult = import('./vendors').VendorResult
type VendorName = 'fal' | 'higgsfield'

const stamp = Date.now().toString(16)
const START = 20_000
let seq = 0

auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch

// --- Two vendors that answer what the test says. ---
const sent: { vendor: VendorName; model: string; args: Record<string, unknown>; id: string }[] = []
const says = new Map<string, VendorResult>()
let refuseNext: VendorName | null = null
for (const name of ['fal', 'higgsfield'] as const) {
  const v = vendors[name]
  v.prepareArgs = (_m, args) => args
  v.submit = async (model, args) => {
    if (refuseNext === name) {
      refuseNext = null
      return { ok: false, status: 503, message: 'busy' }
    }
    const id = `${name}-pt-${++seq}-${stamp}`
    sent.push({ vendor: name, model, args, id })
    const url = `https://queue.${name}.test/requests/${id}`
    return { ok: true, requestId: id, statusUrl: `${url}/status`, responseUrl: url, cancelUrl: `${url}/cancel` }
  }
  v.getResult = async (statusUrl) => says.get(statusUrl.split('/').at(-2)!) ?? { state: 'pending', payload: null }
  v.cancelAndConfirm = async () => true
}

// --- Files "saved" with the facts the test gives them. ---
let made: (FileFacts | null)[] = []
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}.bin`
  return { path, signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12, facts: made[index] ?? null }
}

async function newUser(plan: { creditsIncluded?: number } = {}) {
  const uid = `pt-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, { plan: 'starter', planStatus: 'active', allocationBalance: 0, topUpBalance: 0, currentPeriodEnd: new Date(Date.now() + 30 * 864e5), ...plan })
  await grantCredits({ uid, amount: START, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  return uid
}
const replies: unknown[] = []
const post = (uid: string, path: string, body: unknown) =>
  new NextRequest(`http://localhost/api/gateway/media/${path}`, { method: 'POST', headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
async function read(res: Response) {
  const body = await res.json()
  replies.push(body)
  return { status: res.status, body }
}
const quote = async (uid: string, model: string, args: Record<string, unknown>) => read(await quoteRoute.POST(post(uid, 'quote', { model, args })))
const submit = async (uid: string, model: string, args: Record<string, unknown>, runId = `run-pt-${seq++}-${stamp}`) =>
  read(await queueRoute.POST(post(uid, `queue/${model}`, { ...args, run_id: runId }), { params: Promise.resolve({ path: [model] }) }))

type JobRow = {
  state: string; credits: number | null; absorbed: number | null; reason: string | null; code: string | null; settle: string | null
  price: { usage: unknown; final?: { credits: number } } | null; draft: Record<string, unknown> | null; outputs: unknown[] | null
}
const row = async (id: string) =>
  (await sql<JobRow[]>`
    select state, settled_price_credits::int as credits, absorbed_credits::int as absorbed, absorbed_reason as reason, error ->> 'code' as code,
           settle_state as settle, price_lines as price, payload -> 'draft' as draft, outputs from public.media_jobs where id = ${id}
  `)[0]!
const vendorIdOf = async (id: string) => (await sql<{ v: string }[]>`select fal_request_id as v from public.gateway_jobs where id = ${id}`)[0]!.v
const check = async (id: string) => checkJob((await readTimerJob(id))!)
const acceptedAgo = (id: string, minutes: number) => updateJob(sql, id, { dispatchedAt: new Date(Date.now() - minutes * 60_000) })
const alerted = async (condition: string, id: string) => (await sql`select 1 from public.ops_alerts where id like ${`%${condition}-${id}-%`}`).length > 0

/** Wallet, held credits and ledger agree after a job. */
async function money(uid: string, where: string, spent: number, held = 0) {
  const b = (await getBillingByUserId(sql, uid))!
  assert.equal(b.allocationBalance + b.topUpBalance, START - spent - held, `${where}: wallet`)
  const [h] = await sql<{ n: number }[]>`
    select coalesce(sum(estimated_credits), 0)::int as n from public.gateway_jobs
     where user_id = ${uid} and alias_of is null and status not in ('settled', 'released')`
  assert.equal(h!.n, held, `${where}: held credits`)
  const [d] = await sql<{ n: number }[]>`
    select coalesce(sum(case type when 'debit' then amount when 'refund' then -amount else 0 end), 0)::int as n
      from public.credit_transactions where user_id = ${uid} and type in ('debit', 'refund')`
  assert.equal(Math.abs(d!.n), spent, `${where}: ledger`)
  assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === b.id), [], `${where}: wallet matches its ledger`)
}

const clip = (seconds: number, o: Partial<FileFacts> = {}): FileFacts => ({ kind: 'video', seconds, width: 1280, height: 720, fps: 24, frames: Math.round(seconds * 24), ...o })
const picture = (width = 1024, height = 1024): FileFacts => ({ kind: 'image', width, height })
const reply = (files: FileFacts[], extra: object = {}) =>
  files[0]?.kind === 'video' ? { video: { url: 'https://cdn.vendor.test/0.mp4' }, ...extra } : { images: files.map((_, i) => ({ url: `https://cdn.vendor.test/${i}.png` })), ...extra }

/** A result of ours whose length is on record, usable as a clip. */
async function knownClip(seconds: number, kind: 'video' | 'audio' = 'video') {
  const url = `https://files.okvevo.test/${randomUUID()}.${kind === 'video' ? 'mp4' : 'mp3'}`
  await sql`insert into public.fal_media_index (id, url, kind, seconds, width, height) values (${createHash('sha256').update(url).digest('hex')}, ${url}, ${kind}, ${seconds}, ${kind === 'video' ? 1280 : null}, ${kind === 'video' ? 720 : null})`
  return url
}

// ---------------------------------------------------------------------------------------------
// 1. Every way of billing through every way a job can end.
// ---------------------------------------------------------------------------------------------
const seconds = { duration: { type: 'integer', minimum: 3, maximum: 15, default: 5 } }
const clips = { video_urls: { type: 'array', items: { type: 'string' }, maxItems: 4 } }
type Way = {
  name: string; type?: 'image'; model: Omit<SeedModel, 'vendor' | 'path'>; args: Record<string, unknown>
  /** Settings this model has no price for. */
  bad: Record<string, unknown>
  held: number; charged: number; files: FileFacts[]; extra?: object
}
const sourceClips = [await knownClip(4), await knownClip(3), await knownClip(2), await knownClip(1)]
const ways: Way[] = [
  {
    name: 'second', model: { job: 'reference', properties: { ...seconds, ...clips }, lines: [{ meter: 'output_second', usd: 0.1 }, { meter: 'input_video_second', usd: 0.04 }] },
    args: { prompt: 'x', job: 'reference', duration: 5, video_refs: sourceClips }, bad: { prompt: 'x', job: 'reference', duration: 40, video_refs: sourceClips }, held: 1800, charged: 1800, files: [clip(5.04)],
  },
  {
    name: 'picture', type: 'image', model: { properties: { num_images: { type: 'integer', minimum: 1, maximum: 4, default: 1 } }, lines: [{ meter: 'output_image', usd: 0.05 }] },
    args: { prompt: 'x', num_outputs: 4 }, bad: { prompt: 'x', num_outputs: 9 }, held: 400, charged: 300, files: [picture(), picture(), picture()],
  },
  {
    name: 'request', model: {
      job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'],
      measure: { settings: { length: { from: 'input_video_second', bands: [[10, 'short'], [30, 'long']] } } },
      lines: [{ meter: 'request', usd: 0.2, when: { length: 'short' } }, { meter: 'request', usd: 0.5, when: { length: 'long' } }],
    },
    args: { prompt: 'x', video_refs: [await knownClip(12)] }, bad: { prompt: 'x', video_refs: [await knownClip(31)] }, held: 1000, charged: 1000, files: [clip(12)],
  },
  {
    name: 'pixel', type: 'image', model: {
      properties: { image_size: { type: 'string', enum: ['square_hd', 'landscape_16_9'], default: 'square_hd' } }, lines: [{ meter: 'output_pixel', usd: 0.04, per: 1_048_576 }],
    },
    args: { prompt: 'x' }, bad: { prompt: 'x', extra: { image_size: 'huge' } }, held: 80, charged: 80, files: [picture()],
  },
  {
    name: 'frame', model: { properties: seconds, measure: { frames: { fps: 24 } }, lines: [{ meter: 'output_frame', usd: 0.01, per: 16, roundUp: true }] },
    args: { prompt: 'x', duration: 5 }, bad: { prompt: 'x', duration: 1 }, held: 160, charged: 160, files: [clip(5)],
  },
  {
    name: 'token', type: 'image', model: {
      properties: { quality: { type: 'string', enum: ['low', 'high'], default: 'low' } },
      measure: { max: { output_token: 5_000 }, reply: { output_token: 'output_tokens' } }, lines: [{ meter: 'output_token', usd: 40, per: 1e6, when: { quality: 'low' } }],
    },
    args: { prompt: 'x' }, bad: { prompt: 'x', extra: { quality: 'high' } }, held: 400, charged: 120, files: [picture()], extra: { usage: { output_tokens: 1_500 } },
  },
]

async function start(uid: string, model: string, w: Pick<Way, 'args' | 'held' | 'files' | 'extra'>) {
  const s = await submit(uid, model, w.args)
  assert.equal(s.status, 200, `${model}: ${JSON.stringify(s.body)}`)
  const id = s.body.job_id as string
  return { id, vendorId: await vendorIdOf(id), result: { state: 'success', payload: reply(w.files, w.extra) } as VendorResult }
}

for (const vendor of ['fal', 'higgsfield'] as const) {
  // One way of billing after the other would take minutes; users are separate, only `made` is shared.
  for (const w of ways) {
    const model = await seedProduct(sql, `pt-${w.name}-${vendor.length}-${stamp}`, [{ vendor, path: `ledger/pt-${w.name}-${vendor}-${stamp}`, ...w.model }], w.type)
    const where = (end: string) => `${vendor} ${w.name}, ${end}`
    made = w.files

    // Made.
    {
      const uid = await newUser()
      const q = await quote(uid, model, w.args)
      assert.equal(q.body.credits, w.held, where('quote') + JSON.stringify(q.body))
      const j = await start(uid, model, w)
      await money(uid, where('running'), 0, w.held)
      says.set(j.vendorId, j.result)
      assert.equal(await check(j.id), 'finished')
      const r = await row(j.id)
      assert.deepEqual([r.state, r.credits, r.settle, r.price?.final?.credits, r.outputs?.length], ['completed', w.charged, vendor === 'fal' ? 'provisional' : 'final', w.charged, w.files.length], where('made'))
      await money(uid, where('made'), w.charged)
      await check(j.id)
      await money(uid, where('checked twice'), w.charged)
    }
    // Failed at the vendor.
    {
      const uid = await newUser()
      const j = await start(uid, model, w)
      says.set(j.vendorId, { state: 'failed', payload: { detail: 'render error' } })
      await check(j.id)
      assert.equal((await row(j.id)).state, 'failed', where('failed'))
      await money(uid, where('failed'), 0)
    }
    // Refused before it runs: no price for these settings.
    {
      const uid = await newUser()
      const before = sent.length
      for (const r of [await quote(uid, model, w.bad), await submit(uid, model, w.bad)]) {
        assert.equal(r.status, 400, where('refused') + JSON.stringify(r.body))
        assert.ok(r.body.error.fields.length > 0, 'the answer names the setting to change')
      }
      assert.equal(sent.length, before, 'nothing sent')
      await money(uid, where('refused'), 0)
    }
    // Time limit, then the file comes after all: delivered free.
    {
      const uid = await newUser()
      const j = await start(uid, model, w)
      await acceptedAgo(j.id, 61)
      assert.equal(await check(j.id), 'released')
      assert.equal((await row(j.id)).code, 'timed_out')
      await money(uid, where('time limit'), 0)
      says.set(j.vendorId, j.result)
      await saveWebhookResult({ vendor, attemptKey: null, requestId: j.vendorId, state: 'success', result: j.result.payload })
      assert.equal(await deliverLateFiles(), 1, where('late file'))
      const r = await row(j.id)
      assert.deepEqual([r.state, r.credits], ['completed', 0])
      await money(uid, where('late file'), 0)
    }
    // The server stops after saving the files and before the charge; the next check finishes it once.
    {
      const uid = await newUser()
      const j = await start(uid, model, w)
      says.set(j.vendorId, j.result)
      finishDeps.step = async (name) => {
        if (name === 'charge') throw new Error('server stopped')
      }
      await assert.rejects(check(j.id), /server stopped/)
      finishDeps.step = async () => {}
      await money(uid, where('stopped'), 0, w.held)
      await sql`update public.media_jobs set finalizing_until = now() - interval '1 second' where id = ${j.id}`
      await check(j.id)
      assert.equal((await row(j.id)).credits, w.charged)
      await money(uid, where('restarted'), w.charged)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 2. The vendor's bill, after the job.
// ---------------------------------------------------------------------------------------------
const perSecond = (vendor: VendorName, name: string, usd: number, o: Partial<SeedModel> = {}): SeedModel => ({
  vendor, path: `ledger/pt-${name}-${stamp}`, properties: { ...seconds, resolution: { type: 'string', enum: ['720p', '1080p'], default: '720p' } }, lines: [{ meter: 'output_second', usd }], ...o,
})
const five = { args: { prompt: 'x', duration: 5 }, held: 0, files: [clip(5)] }
async function finished(uid: string, model: string, w: Pick<Way, 'args' | 'held' | 'files' | 'extra'> = five) {
  made = w.files
  const j = await start(uid, model, w)
  says.set(j.vendorId, j.result)
  await check(j.id)
  return j
}
/** The vendor's free estimate for the same request: its full price, and what is left after `off` percent. */
const says4 = (listUsd: number, off: number | null = 0, confidence: 'exact' | 'approximate' = 'exact') => async () => ({ listUsd, costUsd: off === null ? null : listUsd * (1 - off / 100), percentDiscount: off, confidence })
const paid = async (id: string) => (await sql<{ usd: number | null; full: number | null }[]>`select g.captured_fal_usd::float8 as usd, m.settled_cost_usd::float8 as full from public.gateway_jobs g join public.media_jobs m on m.id = g.id where g.id = ${id}`)[0]!
{
  const m = perSecond('fal', 'bill', 0.1)
  const model = await seedProduct(sql, `pt-bill-${stamp}`, [m])
  const problem = async () => (await sql<{ p: { billed_usd: number; our_usd: number; parts: unknown[] } | null }[]>`select price_problem as p from public.media_vendor_models where vendor_model_id = ${m.path}`)[0]!.p

  const same = await newUser()
  const a = await finished(same, model)
  assert.deepEqual(await captureLateBill({ jobId: a.id, costUsd: 0.502 }), { skipped: false, kind: 'capture', absorbedCredits: 0 }, 'within 1%: the same')
  assert.equal((await row(a.id)).settle, 'final')
  await money(same, 'bill equal', 1000)

  const lower = await newUser()
  const b = await finished(lower, model)
  await captureLateBill({ jobId: b.id, costUsd: 0.4, estimate: says4(0.4) })
  assert.equal((await row(b.id)).credits, 800)
  await money(lower, 'the full price is lower than our saved cost: the rest goes back', 800)
  await captureLateBill({ jobId: b.id, costUsd: 0.4, estimate: says4(0.4) })
  await money(lower, 'the same bill twice', 800)
  assert.equal(await problem(), null)

  const higher = await newUser()
  const c = await finished(higher, model)
  const bill = await captureLateBill({ jobId: c.id, costUsd: 0.6, events: [{ quantity: 6, unit: 'seconds', unit_price: 0.1 }] })
  assert.deepEqual([bill!.kind, bill!.absorbedCredits], ['price_too_low', 200])
  const r = await row(c.id)
  assert.deepEqual([r.credits, r.absorbed, r.reason], [1000, 200, 'price_too_low'], 'the user pays what was shown, we pay the rest')
  assert.deepEqual([(await problem())!.billed_usd, (await problem())!.our_usd, (await problem())!.parts.length], [0.6, 0.5, 1], 'the model is marked: its price is wrong')
  assert.ok(await alerted('media-price-too-low', c.id))
  await money(higher, 'bill higher', 1000)
  await captureLateBill({ jobId: c.id, costUsd: 0.6 })
  assert.equal((await row(c.id)).absorbed, 200, 'the same higher bill twice: our part is added once')
  await money(higher, 'the same higher bill twice', 1000)

  const nothing = await newUser()
  const d = await finished(nothing, model)
  await captureLateBill({ jobId: d.id, costUsd: 0 })
  await money(nothing, 'a bill of $0 never makes the job free', 1000)
}
// A vendor's sale is ours, never the user's. The bill as fal sends it: the sale price, and not a word about a sale.
{
  const { billFor, billingEventsFrom } = await import('@/lib/fal/capture')
  const muse = (request_id: string) => ({ billing_events: [{ request_id, endpoint_id: 'meta/muse-video-2/text-to-video', timestamp: '2026-12-28T17:23:15.129878000Z', quantity: 4, output_units: 4, unit: 'seconds', unit_price: 0.04, percent_discount: 0, cost_subtotal: 0.16, cost_discount: 0, cost_total: 0.16, cost_estimate_nano_usd: 160000000 }], next_cursor: null, has_more: false })
  const four = { args: { prompt: 'x', duration: 4 }, held: 0, files: [clip(4)] }
  const capture = async (o: { saved: number; campaign?: number; id: string; estimate?: Parameters<typeof captureLateBill>[0]['estimate'] }) => {
    const m = perSecond('fal', `muse-${o.id}`, o.saved)
    const model = await seedProduct(sql, `pt-muse-${o.id}-${stamp}`, [m])
    if (o.campaign) await seedPrice(sql, m, { meter: 'output_second', usd: o.saved, campaignCredits: campaignCredits({ percentOff: o.campaign }, { usd: o.saved }, await pricingSettings()) })
    const uid = await newUser()
    const j = await finished(uid, model, four)
    const bill = billFor(billingEventsFrom(muse(j.vendorId)), j.vendorId)
    assert.equal(bill.costUsd, 0.16)
    const asked: unknown[] = []
    await captureLateBill({ jobId: j.id, ...bill, estimate: o.estimate ?? (async (model, args) => (asked.push([model, args.duration]), says4(0.32, 50)())) })
    return { uid, id: j.id, asked, model: m.path }
  }
  const one = await capture({ id: '01a2bdad', saved: 0.08 })
  await money(one.uid, 'Muse Video 2, 4 s, vendor at 50% off', 640)
  assert.deepEqual(one.asked, [[one.model, 4]], 'the estimate is asked for the request as it was sent')
  assert.deepEqual(await paid(one.id), { usd: 0.16, full: 0.32 }, 'what we paid, next to the price before the sale')
  const two = await capture({ id: '01a2bdb2', saved: 0.15 })
  await money(two.uid, 'the same job, held at a saved cost that was too high', 640)
  const three = await capture({ id: 'campaign', saved: 0.08, campaign: 50 })
  await money(three.uid, 'our campaign of 50% comes off the full price, and only that: not 160, not 640', 320)
  const four4 = await capture({ id: 'low', saved: 0.05 })
  assert.deepEqual([(await row(four4.id)).credits, (await row(four4.id)).reason], [400, 'price_too_low'], 'a saved cost below the full price is ours to pay, sale or not')
  // Real use differs from the request: the sale is taken out of the bill itself.
  const five5 = await capture({ id: 'tokens', saved: 0.15, estimate: says4(0.9, 50, 'approximate') })
  await money(five5.uid, 'an approximate estimate gives the discount, the bill gives the use', 640)
}
// A vendor without a bill: its price less the sale we last saw. No estimate, or an old one: not known.
{
  const m: SeedModel = { vendor: 'higgsfield', path: `ledger/pt-nobill-${stamp}`, lines: [{ meter: 'output_image', usd: 0.054 }] }
  const model = await seedProduct(sql, `pt-nobill-${stamp}`, [m], 'image')
  const run = async () => {
    const uid = await newUser()
    const j = await finished(uid, model, { args: { prompt: 'x' }, held: 0, files: [picture()] })
    await money(uid, 'Seedream 5 Pro, vendor at 30% off', 108)
    return (await paid(j.id)).usd
  }
  assert.equal(await run(), null)
  await sql`update public.media_vendor_models set cost_check = '{"estimated": true}' where vendor_model_id = ${m.path}`
  await sql`update public.media_prices set vendor_cost_now_usd = 0.054, vendor_discount_percent = 30, vendor_checked_at = now() where vendor_model_id = ${m.path}`
  assert.equal(await run(), 0.0378)
  await sql`update public.media_prices set vendor_discount_percent = null where vendor_model_id = ${m.path}`
  assert.equal(await run(), null, 'the sale is not known')
  await sql`update public.media_prices set vendor_discount_percent = 30, vendor_checked_at = now() - interval '2 days' where vendor_model_id = ${m.path}`
  assert.equal(await run(), null, 'asked too long ago')
}
// The vendor gives no estimate: a lower bill may be a sale or our saved cost. Nothing back, and the model is marked.
{
  const m = perSecond('fal', 'unknown', 0.1)
  const model = await seedProduct(sql, `pt-unknown-${stamp}`, [m])
  const problem = async () => (await sql<{ p: { billed_usd: number; our_usd: number } | null }[]>`select price_problem as p from public.media_vendor_models where vendor_model_id = ${m.path}`)[0]!.p
  for (const estimate of [async () => null, says4(0.4, null, 'approximate')]) {
    const uid = await newUser()
    const j = await finished(uid, model)
    await captureLateBill({ jobId: j.id, costUsd: 0.25, estimate })
    await money(uid, 'no estimate: a lower bill alone gives nothing back', 1000)
    assert.deepEqual(await paid(j.id), { usd: 0.25, full: 0.5 })
    assert.deepEqual([(await problem())?.billed_usd, (await problem())?.our_usd], [0.25, 0.5], 'marked for /admin')
  }
  const uid = await newUser()
  const j = await finished(uid, model)
  await captureLateBill({ jobId: j.id, costUsd: 0.5, estimate: async () => null })
  assert.equal(await problem(), null, 'a bill that agrees takes the mark away')
  // The estimate did not answer: nothing is decided, the next run asks again.
  const wait = await newUser()
  const w = await finished(wait, model)
  await assert.rejects(captureLateBill({ jobId: w.id, costUsd: 0.25, estimate: async () => { throw new Error('busy') } }), /busy/)
  assert.equal((await row(w.id)).settle, 'provisional')
  await money(wait, 'not decided yet', 1000)

  // Only the bill knows the use: that use at our saved price, never everything that was held.
  const tokens = await seedProduct(sql, `pt-tokens-${stamp}`, [{ vendor: 'fal', path: `ledger/pt-tokens-${stamp}`, measure: { max: { output_token: 1_000_000 } }, lines: [{ meter: 'output_token', usd: 0.5, per: 1_000_000 }] }])
  const use = async (quantity: number, unit: string, costUsd: number) => {
    const who = await newUser()
    const t = await finished(who, tokens, { args: { prompt: 'x' }, held: 0, files: [clip(5)] })
    await captureLateBill({ jobId: t.id, costUsd, events: [{ quantity, unit, unit_price: costUsd / quantity }], estimate: async () => null })
    return who
  }
  await money(await use(400, '1000 tokens', 0.1), '400,000 of 1,000,000 tokens, billed at a hidden 50% off', 400)
  await money(await use(400_000, 'tokens', 0.2), 'the same without a sale', 400)
  await money(await use(1, 'units', 0.15), 'a bill in units we cannot read: its amount', 300)
  // Files that could not be measured: the seconds on the bill.
  const who = await newUser()
  const dub = await seedProduct(sql, `pt-dub-${stamp}`, [{ vendor: 'fal', path: `ledger/pt-dub-${stamp}`, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'], measure: { seconds: 'video' }, lines: [{ meter: 'output_second', usd: 0.1 }] }])
  const d = await finished(who, dub, { args: { prompt: 'x', video_refs: [await knownClip(5)] }, held: 0, files: [{ kind: 'video' }] })
  await captureLateBill({ jobId: d.id, costUsd: 0.2, events: [{ quantity: 4, unit: 'seconds', unit_price: 0.05 }], estimate: async () => null })
  await money(who, '4 of the 5 seconds held', 800)
}
// The file is longer than was held for, or cannot be measured: never above the hold.
{
  const model = await seedProduct(sql, `pt-content-${stamp}`, [{
    vendor: 'higgsfield', path: `ledger/pt-content-${stamp}`, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'],
    measure: { seconds: 'video', round: 'up' }, lines: [{ meter: 'output_second', usd: 0.1 }],
  }])
  const args = { prompt: 'x', video_refs: [await knownClip(5)] }
  const longer = await newUser()
  const a = await finished(longer, model, { ...five, args, files: [clip(8)] })
  const r = await row(a.id)
  assert.deepEqual([r.credits, r.absorbed, r.reason], [1000, 600, 'over_hold'])
  await money(longer, 'longer than held', 1000)
  const shorter = await newUser()
  await finished(shorter, model, { ...five, args, files: [clip(3.2)] })
  await money(shorter, 'shorter than held', 800)
  const unreadable = await newUser()
  const c = await finished(unreadable, model, { ...five, args, files: [{ kind: 'video' }] })
  assert.ok(await alerted('media-not-measured', c.id))
  await money(unreadable, 'not measured: the price shown', 1000)
}

// ---------------------------------------------------------------------------------------------
// 3. Prices that change, campaigns, no price.
// ---------------------------------------------------------------------------------------------
{
  const m = perSecond('fal', 'campaign', 0.1)
  const model = await seedProduct(sql, `pt-campaign-${stamp}`, [m])
  const uid = await newUser()
  const price = async () => (await quote(uid, model, five.args)).body.credits
  const s = await pricingSettings()
  assert.equal(await price(), 1000)

  await sql`update public.media_prices set vendor_cost_now_usd = 0.05, vendor_discount_percent = 50, vendor_checked_at = now() where vendor_model_id = ${m.path}`
  assert.equal(await price(), 1000, 'a vendor sale changes no price')

  for (const [typed, want] of [[{ credits: 150 }, 750], [{ usd: 0.12 }, 600], [{ percentOff: 30 }, 700]] as const) {
    await seedPrice(sql, m, { meter: 'output_second', usd: 0.1, campaignCredits: campaignCredits(typed, { usd: 0.1 }, s) }, new Date(Date.now() + 864e5))
    assert.equal(await price(), want, `campaign ${JSON.stringify(typed)}`)
  }
  // The job runs at the campaign price; the campaign and the price change meanwhile.
  const runner = await newUser()
  made = five.files
  const j = await start(runner, model, five)
  await seedPrice(sql, m, { meter: 'output_second', usd: 0.1, campaignCredits: 10 }, new Date(Date.now() - 1000))
  assert.equal(await price(), 1000, 'an ended campaign is the normal price again')
  await seedPrice(sql, m, { meter: 'output_second', usd: 0.3 })
  assert.equal(await price(), 3000)
  says.set(j.vendorId, j.result)
  await check(j.id)
  await money(runner, 'a running job keeps its price', 700)
  await captureLateBill({ jobId: j.id, costUsd: 0.25, estimate: says4(0.25) })
  await money(runner, 'half the full price: half the campaign price', 350)
  assert.throws(() => campaignCredits({ percentOff: 100 }, { usd: 0.1 }, s), /above 0/)

  assert.ok((await quote(uid, m.path, five.args)).status < 300, 'also by the vendor model path')
  await sql`update public.media_prices set valid_to = now() where vendor_model_id = ${m.path} and valid_to is null`
  const gone = await quote(uid, model, five.args)
  assert.deepEqual([gone.status, gone.body.error.code], [400, 'model_not_found'], 'no price: not offered')
  assert.ok(!(await listCatalog({})).models.some((x) => x.id === model))
}

// ---------------------------------------------------------------------------------------------
// 4. Two vendors: the cheaper first, held at the dearer, charged at the one that makes it.
// ---------------------------------------------------------------------------------------------
{
  const model = await seedProduct(sql, `pt-two-${stamp}`, [perSecond('fal', 'two-a', 0.12), perSecond('higgsfield', 'two-b', 0.1)])
  const uid = await newUser()
  const q = (await quote(uid, model, five.args)).body
  assert.deepEqual([q.credits, q.credits_min, q.credits_max], [1200, 1000, 1200])
  await finished(uid, model)
  assert.equal(sent.at(-1)!.vendor, 'higgsfield', 'the cheaper one first')
  await money(uid, 'made by the cheaper vendor', 1000)

  const other = await newUser()
  made = five.files
  refuseNext = 'higgsfield'
  const j = await start(other, model, five)
  assert.equal(sent.at(-1)!.vendor, 'fal', 'the second vendor takes over')
  says.set(j.vendorId, j.result)
  await check(j.id)
  await money(other, 'made by the dearer vendor', 1200)
}

// ---------------------------------------------------------------------------------------------
// 5. Nothing said: 720p and 5 seconds, sent to the vendor as such. A clip for several jobs: ask.
// ---------------------------------------------------------------------------------------------
{
  const model = await seedProduct(sql, `pt-defaults-${stamp}`, [
    perSecond('fal', 'defaults', 0, { lines: [{ meter: 'output_second', usd: 0.1, when: { resolution: '720p' } }] }),
    { vendor: 'fal', path: `ledger/pt-defaults-edit-${stamp}`, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'], measure: { seconds: 'video', fixed: true }, lines: [{ meter: 'output_second', usd: 0.2 }] },
    { vendor: 'fal', path: `ledger/pt-defaults-extend-${stamp}`, job: 'extend', properties: { ...seconds, video_url: { type: 'string' } }, required: ['video_url'], lines: [{ meter: 'output_second', usd: 0.3 }] },
  ])
  const uid = await newUser()
  const q = await quote(uid, model, { prompt: 'x' })
  assert.deepEqual([q.body.credits, q.body.settings.resolution, q.body.settings.duration], [1000, '720p', 5])
  await submit(uid, model, { prompt: 'x' })
  assert.deepEqual(sent.at(-1)!.args, { prompt: 'x', resolution: '720p', duration: 5 }, 'the vendor gets the priced values')

  const no = await quote(uid, model, { prompt: 'x', resolution: '1080p' })
  assert.equal(no.status, 400)
  assert.deepEqual([no.body.error.fields[0].field, no.body.error.fields[0].allowed], ['resolution', ['720p']], 'refused with the values that have a price')

  const video_refs = [await knownClip(6)]
  const ask = await quote(uid, model, { prompt: 'x', video_refs })
  assert.deepEqual([ask.status, ask.body.error.fields[0].field, ask.body.error.fields[0].allowed], [400, 'job', ['edit', 'extend']])
  assert.equal((await quote(uid, model, { prompt: 'x', video_refs, job: 'edit' })).body.credits, 2400)
  assert.equal((await quote(uid, model, { prompt: 'x', video_refs, job: 'extend' })).body.credits, 3000)

  const detail = await read(await modelsRoute.GET(new NextRequest(`http://localhost/api/gateway/media/models/${model}`, { headers: { authorization: `Bearer ${uid}` } }), { params: Promise.resolve({ id: model }) }))
  assert.deepEqual(detail.body.data.jobs, ['text', 'edit', 'extend'])
}

// ---------------------------------------------------------------------------------------------
// 6. Drafts: only the owner, only the vendor that made it, only while it is kept.
// ---------------------------------------------------------------------------------------------
{
  const model = await seedProduct(sql, `pt-draft-${stamp}`, [
    perSecond('higgsfield', 'draft-make', 0.05, { properties: { ...seconds, draft: { type: 'boolean' } }, measure: { draft: { when: { draft: true }, id: 'draft_id', days: 7 } } }),
    perSecond('higgsfield', 'draft-finish', 0.2, { job: 'finish', properties: { draft_id: { type: 'string' } }, required: ['draft_id'], measure: { seconds: 'draft' } }),
    perSecond('fal', 'draft-finish-other', 0.01, { job: 'finish', properties: { draft_id: { type: 'string' } }, required: ['draft_id'], measure: { seconds: 'draft' } }),
  ])
  const uid = await newUser()
  const j = await finished(uid, model, { args: { prompt: 'x', duration: 6, extra: { draft: true } }, held: 0, files: [clip(6)], extra: { draft_id: 'vendor-draft-1' } })
  const { until, ...mark } = (await row(j.id)).draft!
  assert.deepEqual(mark, { id: 'vendor-draft-1', vendor: 'higgsfield', seconds: 6, video: false }, 'the draft is marked on its job')
  assert.ok(Math.abs(Date.parse(String(until)) - Date.now() - 7 * 864e5) < 60_000)

  assert.equal((await quote(uid, model, { finish_draft: j.id })).body.credits, 2400, 'priced at the draft’s own length, by the vendor that has it')
  const f = await finished(uid, model, { args: { finish_draft: j.id }, held: 0, files: [clip(6)] })
  assert.deepEqual([sent.at(-1)!.vendor, sent.at(-1)!.args], ['higgsfield', { draft_id: 'vendor-draft-1' }])
  assert.equal((await row(f.id)).credits, 2400)
  await money(uid, 'draft and its finish', 600 + 2400)

  const stranger = await newUser()
  const refused = async (who: string, id: string) => {
    const r = await quote(who, model, { finish_draft: id })
    assert.deepEqual([r.status, r.body.error.fields[0].field], [400, 'finish_draft'])
  }
  await refused(stranger, j.id)
  await refused(uid, f.id)
  await sql`update public.media_jobs set payload = jsonb_set(payload, '{draft,until}', to_jsonb(now() - interval '1 minute')) where id = ${j.id}`
  await refused(uid, j.id)
}

// ---------------------------------------------------------------------------------------------
// 7. Asking first: above a tenth of the plan's month, or a model that always asks.
// ---------------------------------------------------------------------------------------------
{
  const model = await seedProduct(sql, `pt-ask-${stamp}`, [perSecond('fal', 'ask', 0.1)])
  const always = await seedProduct(sql, `pt-always-${stamp}`, [perSecond('higgsfield', 'always', 0.001, { alwaysAsk: true })])
  const uid = await newUser({ creditsIncluded: 10_000 })
  const needs = async (who: string, id: string, duration: number) => (await quote(who, id, { prompt: 'x', duration })).body.needs_ok
  assert.equal(await needs(uid, model, 5), false, '1,000 of 10,000 credits: a tenth is still fine')
  assert.equal(await needs(uid, model, 6), true, '1,200 credits: ask')
  assert.equal(await needs(uid, always, 5), true, 'always asked, whatever it costs')
  assert.equal(await needs(await newUser({ creditsIncluded: 0 }), model, 3), true, 'no plan known: ask')
}

// ---------------------------------------------------------------------------------------------
// 8. Files: only what we measured ourselves counts.
// ---------------------------------------------------------------------------------------------
{
  const model = await seedProduct(sql, `pt-files-${stamp}`, [
    { vendor: 'fal', path: `ledger/pt-files-${stamp}`, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'], measure: { seconds: 'video', fixed: true }, lines: [{ meter: 'output_second', usd: 0.1 }] },
  ])
  const uid = await newUser()
  const upload = async (owner: string, secondsLong: number | null, kind = 'video', at = new Date()) => {
    const id = randomUUID()
    await sql`insert into public.drama_uploads (id, user_id, path, kind, duration_seconds, created_at) values (${id}, ${owner}, 'x', ${kind}, ${secondsLong}, ${at})`
    return `drama-upload://${id}`
  }
  const q = async (link: string) => quote(uid, model, { prompt: 'x', video_refs: [link] })
  assert.equal((await q(await upload(uid, 7))).body.credits, 1400, 'an upload counts at its measured length')
  // One of our own saved results, used again.
  const ours = await finished(uid, model, { ...five, args: { prompt: 'x', video_refs: [await knownClip(4)] }, files: [clip(4.2)] })
  const saved = `https://storage.googleapis.com/${process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET}/media-outputs/${ours.id}/0.bin?signed=1`
  assert.equal((await q(saved)).body.credits, 840, 'our own saved result counts at its measured length')
  for (const [why, link] of [
    ['someone else’s upload', await upload(await newUser(), 7)],
    ['an upload that is gone', await upload(uid, 7, 'video', new Date(Date.now() - 8 * 864e5))],
    ['a file of another kind', await upload(uid, 7, 'audio')],
    ['a length nobody measured', await upload(uid, null)],
    ['a link we do not know', 'https://example.com/clip.mp4'],
    ['a space in front', ' https://example.com/clip.mp4'],
    ['no protocol', '//example.com/clip.mp4'],
    ['no address', 'https://'],
    ['a file inside the request', 'data:video/mp4;base64,AAAA'],
    ['a vendor link without https', 'http://v3b.fal.media/clip.mp4'],
    ['a vendor link we never recorded', 'https://v3b.fal.media/clip.mp4'],
    ['another bucket', 'https://storage.googleapis.com/other-bucket/media-outputs/r/0.mp4'],
  ] as const) {
    const before = sent.length
    for (const r of [await q(link), await submit(uid, model, { prompt: 'x', video_refs: [link] })]) assert.equal(r.status, 400, `${why}: ${JSON.stringify(r.body)}`)
    assert.equal(sent.length, before, `${why}: nothing sent`)
  }

  // A vendor cannot open our upload links: it gets a signed one, at submit.
  const mine = await upload(uid, 5)
  await sql`update public.drama_uploads set generation = '1' where id = ${mine.slice('drama-upload://'.length)}`
  Object.getPrototypeOf(getAdminBucket()).file = () => ({ getMetadata: async () => [{ generation: '1' }], getSignedUrl: async () => ['https://storage.okvevo.test/signed'] })
  assert.equal((await submit(uid, model, { prompt: 'x', video_refs: [mine] })).status, 200)
  assert.equal(sent.at(-1)!.args.video_url, 'https://storage.okvevo.test/signed')
  assert.ok(!JSON.stringify(sent).includes('drama-upload://'), 'no upload link is ever sent to a vendor')

  // A picture link from anywhere works: its price does not hang on its length.
  const pictures = await seedProduct(sql, `pt-links-${stamp}`, [
    { vendor: 'fal', path: `ledger/pt-links-${stamp}`, job: 'picture', properties: { image_url: { type: 'string' } }, required: ['image_url'], lines: [{ meter: 'request', usd: 0.1 }] },
  ])
  assert.equal((await quote(uid, pictures, { prompt: 'x', start_image: 'https://example.com/a.png' })).body.credits, 200)
}

// ---------------------------------------------------------------------------------------------
// 9. Every vendor of a model is failing: temporarily unavailable, nothing charged, admin told.
// ---------------------------------------------------------------------------------------------
{
  const m = perSecond('fal', 'down', 0.1)
  const model = await seedProduct(sql, `pt-down-${stamp}`, [m])
  const uid = await newUser()
  for (let i = 0; i < 3; i++) recordRouteFailure('fal', model)
  for (const r of [await quote(uid, model, five.args), await submit(uid, model, five.args)]) {
    assert.deepEqual([r.status, r.body.error.code, r.body.error.credits_charged], [503, 'model_unavailable', 0], JSON.stringify(r.body))
    assert.match(r.body.error.message, /temporarily unavailable/)
  }
  assert.ok(await alerted('media-no-vendor', model))
  await money(uid, 'every vendor failing', 0)
  resetCircuitBreakers()
}

assert.deepEqual(supplierNamesIn(replies), [], 'no supplier name in any reply')
await sql.end()
console.log(`priceTable.ledgercheck: ok (${sent.length} jobs)`)
