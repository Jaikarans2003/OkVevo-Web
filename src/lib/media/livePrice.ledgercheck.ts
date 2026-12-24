/**
 * W2 prices: the quote is the vendor's live estimate for the exact translated request × our
 * markup. A failed estimate is retried once, then that vendor leaves the quote; never a
 * default, average or other setting's price. Approved `manual` prices (with the vendor page)
 * are the only stand-in, for models that never price live. Vendors are mocked.
 * Run: npx tsx src/lib/media/livePrice.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ??= 'ledger-bucket'

const { sql } = await import('@/lib/db/client')
const { vendors } = await import('./vendors')
const { quoteMediaModel } = await import('./quote')
const { resolveMediaPrice } = await import('./mediaPrice')
const { listMediaModels } = await import('./catalogApi')
const { lastGoodPricing, listedPricing, recheckUnmeterableFalRoutes } = await import('./catalogSync')
type RouteSchema = import('./canonical').RouteSchema
const { indexPayloadMedia } = await import('@/lib/fal/mediaResolve')

type Estimate = { costUsd: number; listUsd: number; percentDiscount: number } | null
const plans: Record<string, Estimate[]> = {}
const calls: Array<{ vendor: string; model: string; args: Record<string, unknown> }> = []
for (const vendor of ['fal', 'higgsfield'] as const) {
  vendors[vendor].estimateCost = async (items) =>
    items.map((i) => {
      calls.push({ vendor, model: i.model, args: i.args })
      const plan = plans[i.model] ?? []
      return (plan.length > 1 ? plan.shift() : plan[0]) ?? null
    })
}
const live = (costUsd: number): Estimate => ({ costUsd, listUsd: costUsd, percentDiscount: 0 })

const [settings] = await sql<{ markup: string; credits_per_usd: number }[]>`
  select markup, credits_per_usd from public.media_pricing_settings
   where valid_from <= now() and (valid_to is null or valid_to > now())
   order by valid_from desc limit 1
`
const credits = (usd: number) => Math.ceil(usd * Number(settings!.markup) * settings!.credits_per_usd)

const stamp = Date.now().toString(16)
let n = 0
async function model() {
  const id = `ledger-live-${stamp}-${n++}`
  const fal = `ledger/fal-live-${id}`
  const hf = `ledger/hf-live-${id}`
  await sql`
    insert into public.media_models (id, display_name, type, kind, status)
    values (${id}, ${`Ledger live ${id}`}, 'video', 'model', 'active')
  `
  const resolution = { type: 'string', enum: ['720p', '1080p'], default: '720p' }
  await sql`
    insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
    values
      (${id}, 'fal', ${fal}, true, ${sql.json({
        json_schema: { properties: { prompt: { type: 'string' }, duration: { type: 'string', enum: ['5', '8', '10'], default: '5' }, resolution, video_url: { type: 'string' }, image_url: { type: 'string' } } },
      })}),
      (${id}, 'higgsfield', ${hf}, true, ${sql.json({
        json_schema: { properties: { prompt: { type: 'string' }, duration: { type: 'integer', minimum: 1, maximum: 15, default: 5 }, resolution } },
      })})
  `
  return { id, fal, hf }
}
const quote = (id: string, args: Record<string, unknown>) =>
  quoteMediaModel({ modelOrEndpoint: id, args, runId: `run-${stamp}-${n}`, uid: 'ledger-user', canonical: true })

// --- Quote = live estimate × markup; range lowest to highest; exact translated body. ---
{
  const m = await model()
  plans[m.fal] = [live(0.4)]
  plans[m.hf] = [live(0.3)]
  const spellings = [
    { prompt: 'p', duration: 8, resolution: '1080p' },
    { prompt: 'p', duration: '8s', resolution: '1080P' },
    { prompt: 'p', duration: '8 seconds', resolution: '1080p' },
  ]
  for (const args of spellings) {
    const q = await quote(m.id, args)
    assert.ok(!('error' in q), JSON.stringify(q))
    assert.equal(q.holdCredits, credits(0.4), 'hold = highest live quote')
    assert.equal(q.creditsMin, credits(0.3))
    assert.equal(q.creditsMax, credits(0.4))
    assert.deepEqual(q.settings, { prompt: 'p', duration: 8, resolution: '1080p' }, 'settings in OkVevo names')
    assert.ok(q.candidates.every((c) => c.costSource === 'live'))
  }
  const falArgs = calls.filter((c) => c.model === m.fal).map((c) => JSON.stringify(c.args))
  assert.deepEqual([...new Set(falArgs)], [JSON.stringify({ prompt: 'p', duration: '8', resolution: '1080p' })], 'every spelling, one vendor body')
}

// --- An uploaded clip is resolved for the caller before any estimate: vendors can't read upload links. ---
{
  const m = await model()
  plans[m.fal] = [live(0.4)]
  plans[m.hf] = [live(0.3)]
  const before = calls.length
  const q = await quote(m.id, { prompt: 'p', video_refs: ['drama-upload://00000000-0000-4000-8000-000000000000'] })
  assert.ok('error' in q && q.status === 400 && /upload the file first/.test(q.error), JSON.stringify(q))
  assert.ok(calls.slice(before).every((c) => !JSON.stringify(c.args).includes('drama-upload://')), 'no upload link sent to a vendor')
}

// --- Video/audio is priced by length, so only links whose bytes can't change before submit: uploads, earlier outputs. ---
{
  const m = await model()
  plans[m.fal] = [live(0.4)]
  plans[m.hf] = [live(0.3)]
  const bucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET
  const refused = ['https://example.com/clip.mp4', ' https://example.com/clip.mp4', '//example.com/clip.mp4', 'https://', 'http://v3b.fal.media/clip.mp4', 'https://storage.googleapis.com/other-bucket/media-outputs/r/0.mp4']
  for (const link of refused) {
    const before = calls.length
    const q = await quote(m.id, { prompt: 'p', video_refs: [link] })
    assert.ok('error' in q && q.status === 400, `${link} refused: ${JSON.stringify(q).slice(0, 200)}`)
    assert.equal(calls.length, before, `${link} never reaches a vendor estimate`)
  }
  const earlier = `https://cdn.example/out-${stamp}.mp4`
  await sql`insert into users (id) values ('ledger-user') on conflict (id) do nothing`
  await indexPayloadMedia('ledger/earlier', { video: { url: earlier } }, {}, 'ledger-user', `req-${stamp}`)
  for (const link of ['https://v3b.fal.media/files/clip.mp4', `https://storage.googleapis.com/${bucket}/media-outputs/r/0.mp4?X-Goog-Signature=x`, earlier]) {
    const q = await quote(m.id, { prompt: 'p', video_refs: [link] })
    assert.ok(!('error' in q), `${link} priced: ${JSON.stringify(q).slice(0, 200)}`)
  }
  const image = await quote(m.id, { prompt: 'p', start_image: 'https://example.com/a.png' })
  assert.ok(!('error' in image), `an image link still works: ${JSON.stringify(image).slice(0, 200)}`)
}

// --- Defaults are part of the settings used and of the priced body. ---
{
  const m = await model()
  plans[m.fal] = [live(0.2)]
  plans[m.hf] = [live(0.2)]
  const q = await quote(m.id, { prompt: 'p' })
  assert.ok(!('error' in q))
  assert.deepEqual(q.settings, { prompt: 'p', duration: 5, resolution: '720p' })
  assert.deepEqual(calls.at(-1)!.args, { prompt: 'p', duration: 5, resolution: '720p' })
}

// --- A failed estimate is retried once and never cached. ---
{
  const m = await model()
  plans[m.fal] = [null, live(0.4)]
  plans[m.hf] = [live(0.3)]
  const q = await quote(m.id, { prompt: 'p', duration: 8 })
  assert.ok(!('error' in q))
  assert.equal(calls.filter((c) => c.model === m.fal).length, 2, 'one retry')
  assert.equal(q.creditsMax, credits(0.4))
}

// --- Still failing after the retry: that vendor leaves; stale and unapproved rows are ignored. ---
{
  const m = await model()
  plans[m.fal] = [null]
  plans[m.hf] = [live(0.3)]
  await sql`
    insert into public.media_vendor_cost_history (vendor, model_path, tier_key, cost_usd, source)
    values ('fal', ${m.fal}, 'resolution=720p', 0.01, 'api')
  `
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note)
    values ('fal', ${m.fal}, 'default', 0.01, 'manual', 'ledgercheck'),
           ('fal', ${m.fal}, 'resolution=720p', 0.01, 'manual_estimate', 'ledgercheck')
  `
  const q = await quote(m.id, { prompt: 'p' })
  assert.ok(!('error' in q))
  assert.deepEqual(q.candidates.map((c) => c.vendor), ['higgsfield'])
  assert.equal(q.creditsMin, q.creditsMax)
  assert.equal(calls.filter((c) => c.model === m.fal).length, 2)

  // --- No vendor left: temporarily unavailable, 0 credits, one admin alert. ---
  plans[m.hf] = [null]
  const none = await quote(m.id, { prompt: 'p', duration: 10 })
  assert.ok('error' in none)
  assert.equal(none.status, 503)
  assert.equal(none.body?.error.code, 'model_unavailable')
  assert.equal(none.body?.error.credits_charged, 0)
  assert.match(none.body?.error.message ?? '', /temporarily unavailable/)
  const [alert] = await sql`select 1 from public.ops_alerts where id like ${`%media-no-vendor%${m.id}%`}`
  assert.ok(alert, 'admin alert sent')

  // The failure was not cached: the vendor answers again → priced again.
  plans[m.fal] = [live(0.5)]
  const back = await quote(m.id, { prompt: 'p', duration: 10 })
  assert.ok(!('error' in back))
  assert.deepEqual(back.candidates.map((c) => c.vendor), ['fal'])
}

// --- Never prices live: only an approved `manual` price (with the vendor page) for those exact settings. ---
{
  const m = await model()
  plans[m.fal] = [null]
  plans[m.hf] = [null]
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values ('fal', ${m.fal}, 'resolution=1080p', 0.10, 'manual', 'ledgercheck', 'https://fal.ai/models/x', 'second'),
           ('higgsfield', ${m.hf}, 'resolution=1080p', 0.10, 'manual', 'ledgercheck', null, 'second')
  `
  const q = await quote(m.id, { prompt: 'p', duration: 10, resolution: '1080p' })
  assert.ok(!('error' in q))
  assert.deepEqual(q.candidates.map((c) => [c.vendor, c.costSource]), [['fal', 'manual']], 'unapproved row (no page) is not a price')
  assert.equal(q.holdCredits, credits(0.1 * 2), 'exact rate × real length (10 s ÷ 5 s)')

  // An output-seconds rate ignores attached video seconds the vendor may bill: no price with a video.
  const withVideo = await quote(m.id, { prompt: 'p', duration: 10, resolution: '1080p', video_refs: ['https://v3b.fal.media/files/in.mp4'] })
  assert.ok('error' in withVideo && withVideo.body?.error.code === 'model_unavailable', 'manual rate never prices an attached video')

  const other = await quote(m.id, { prompt: 'p', duration: 10, resolution: '720p' })
  assert.ok('error' in other && other.body?.error.code === 'model_unavailable', 'no approved price for 720p → never the 1080p one')

  assert.equal(
    await resolveMediaPrice({ vendor: 'fal', vendorModelId: m.fal, tierKey: 'resolution=720p', live: null, body: { duration: '10' } }),
    null,
    'no default fallback'
  )
}

// --- Manual prices: the row's unit decides the scale; a length or count must be a real number. ---
{
  const approve = (path: string, cost: number, unit: string | null) => sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values ('higgsfield', ${path}, 'resolution=1080p', ${cost}, 'manual', 'ledgercheck', 'https://higgsfield.ai/x', ${unit})
  `
  const hfSchema = (path: string, props: Record<string, unknown>) => sql`
    update public.media_model_routes
       set vendor_input_schema = ${sql.json({ json_schema: { properties: { prompt: { type: 'string' }, resolution: { type: 'string', enum: ['720p', '1080p'] }, ...props } } } as never)}
     where vendor_model_id = ${path}
  `
  const unavailable = (q: Awaited<ReturnType<typeof quote>>, why: string) =>
    assert.ok('error' in q && q.body?.error.code === 'model_unavailable', why)
  const fresh = async () => {
    const m = await model()
    plans[m.fal] = [null]
    plans[m.hf] = [null]
    return m
  }

  // Per second (stored per 5 s reference): the real length scales it.
  const perSecond = await fresh()
  await approve(perSecond.hf, 0.1, 'second')
  for (const [duration, usd] of [[2, 0.04], [10, 0.2]] as const) {
    const q = await quote(perSecond.id, { prompt: 'p', duration, resolution: '1080p' })
    assert.ok(!('error' in q), JSON.stringify(q))
    assert.equal(q.holdCredits, credits(usd), `per-second price at ${duration} s`)
  }

  // Flat per request: never scaled by duration.
  const flat = await fresh()
  await approve(flat.hf, 0.3, 'request')
  for (const duration of [2, 10]) {
    const q = await quote(flat.id, { prompt: 'p', duration, resolution: '1080p' })
    assert.ok(!('error' in q), JSON.stringify(q))
    assert.equal(q.holdCredits, credits(0.3), `flat price at ${duration} s`)
  }

  // A row with no unit is not a price.
  const noUnit = await fresh()
  await approve(noUnit.hf, 0.1, null)
  unavailable(await quote(noUnit.id, { prompt: 'p', duration: 5, resolution: '1080p' }), 'row with no unit')

  // No length in the vendor body (no default): never assumed to be 5 s.
  const noLength = await fresh()
  await approve(noLength.hf, 0.1, 'second')
  await hfSchema(noLength.hf, { duration: { type: 'integer', minimum: 1, maximum: 15 } })
  unavailable(await quote(noLength.id, { prompt: 'p', resolution: '1080p' }), 'no length')

  // "auto" length: not a real number.
  const auto = await fresh()
  await approve(auto.hf, 0.1, 'second')
  await hfSchema(auto.hf, { duration: { type: 'string', enum: ['auto', '5', '10'], default: 'auto' } })
  unavailable(await quote(auto.id, { prompt: 'p', resolution: '1080p' }), '"auto" length')

  // A length or count sent through extra that the rate doesn't cover.
  const viaExtra = await fresh()
  await approve(viaExtra.hf, 0.1, 'second')
  await hfSchema(viaExtra.hf, { duration: { type: 'integer', minimum: 1, maximum: 15, default: 5 }, num_frames: { type: 'integer' } })
  unavailable(await quote(viaExtra.id, { prompt: 'p', duration: 5, resolution: '1080p', extra: { num_frames: 481 } }), 'count through extra')
  const ok = await quote(viaExtra.id, { prompt: 'p', duration: 5, resolution: '1080p' })
  assert.ok(!('error' in ok), 'same route without the extra count is priced')
}

// --- Model list: each route's price at its own default settings, lowest to highest; no default-tier price. ---
{
  const m = await model()
  const pricing = (usd: number, settings: Record<string, unknown>) =>
    sql.json({ reference_cost_usd: usd, reference_price_credits: credits(usd), tier_key: 'resolution=720p', settings } as never)
  await sql`update public.media_model_routes set pricing = ${pricing(0.45, { duration: 8, resolution: '720p' })} where vendor_model_id = ${m.fal}`
  await sql`update public.media_model_routes set pricing = ${pricing(0.3, { duration: 5, resolution: '720p' })} where vendor_model_id = ${m.hf}`
  const { models } = await listMediaModels({ q: m.id })
  const row = models.find((x) => x.id === m.id)
  assert.ok(row, 'listed from stored default-settings prices')
  assert.equal(row.credits, credits(0.45), 'credits = the highest (v1.0.1 reads it)')
  assert.equal(row.credits_min, credits(0.3))
  assert.equal(row.credits_max, credits(0.45))
  assert.deepEqual(row.prices, [
    { credits: credits(0.3), settings: { duration: 5, resolution: '720p' } },
    { credits: credits(0.45), settings: { duration: 8, resolution: '720p' } },
  ])

  const unpriced = await model()
  const { models: none } = await listMediaModels({ q: unpriced.id })
  assert.ok(!none.some((x) => x.id === unpriced.id), 'a route with no stored price is not listed')

  // A failed estimate during catalog sync keeps the route's last live list price (it had settings);
  // a price stored before W2 (no settings) or an unavailable route is not kept.
  assert.deepEqual(await lastGoodPricing('fal', m.fal), {
    reference_cost_usd: 0.45,
    reference_price_credits: credits(0.45),
    tier_key: 'resolution=720p',
    settings: { duration: 8, resolution: '720p' },
  })
  await sql`update public.media_model_routes set pricing = ${sql.json({ reference_price_credits: 5 } as never)} where vendor_model_id = ${unpriced.fal}`
  assert.equal(await lastGoodPricing('fal', unpriced.fal), null, 'pre-W2 price is not a live price')
  await sql`update public.media_model_routes set available = false where vendor_model_id = ${m.hf}`
  assert.equal(await lastGoodPricing('higgsfield', m.hf), null, 'hidden route stays hidden')
}

// --- The hourly sync itself: a failed estimate keeps the last live list price; a pre-W2 price does not. ---
{
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('offline: the sync uses the stored schema')
  }
  const route = async (path: string) =>
    (await sql<{ available: boolean; pricing: Record<string, unknown> | null; last_error: string | null }[]>`
      select available, pricing, last_error from public.media_model_routes where vendor_model_id = ${path}
    `)[0]!
  const lastLive = { reference_price_credits: 777, tier_key: 'resolution=720p', settings: { duration: 5, resolution: '720p' } }

  const kept = await model()
  const old = await model()
  await sql`update public.media_model_routes set last_error = 'unit_not_meterable', pricing = ${sql.json(lastLive as never)} where vendor_model_id = ${kept.fal}`
  await sql`update public.media_model_routes set last_error = 'unit_not_meterable', pricing = ${sql.json({ reference_price_credits: 5 } as never)} where vendor_model_id = ${old.fal}`
  plans[kept.fal] = [null]
  plans[old.fal] = [null]
  await recheckUnmeterableFalRoutes()
  const k = await route(kept.fal)
  assert.equal(k.available, true, 'one failed estimate does not hide a working route')
  assert.deepEqual(k.pricing, lastLive, 'last live list price kept')
  const o = await route(old.fal)
  assert.equal(o.available, false, 'a price stored before W2 is not a live price')
  assert.equal(o.last_error, 'needs_price')

  // The estimate answers again: the sync stores the new live price.
  await sql`update public.media_model_routes set last_error = 'unit_not_meterable' where vendor_model_id = ${kept.fal}`
  plans[kept.fal] = [live(0.5)]
  await recheckUnmeterableFalRoutes()
  const back = await route(kept.fal)
  assert.equal(back.available, true)
  assert.equal(back.pricing?.reference_price_credits, credits(0.5), 'fresh live price replaces the kept one')
  globalThis.fetch = realFetch
}

// --- Manual price on an honoured vendor sale: the list price equals the quote at the same settings. ---
{
  const m = await model()
  plans[m.fal] = [null]
  plans[m.hf] = [null]
  await sql`
    insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, note, screenshot_url, unit)
    values ('higgsfield', ${m.hf}, 'resolution=720p', 0.05, 'manual', 'ledgercheck', 'https://higgsfield.ai/x', 'second')
  `
  await sql`
    insert into public.media_vendor_cost_history
      (vendor, model_path, tier_key, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source, vendor_sale_ends_at, honour_vendor_sale_end)
    values ('higgsfield', ${m.hf}, 'resolution=720p', 0.10, 0.05, 50, true, 'manual', now() + interval '20 days', true)
  `
  const q = await quote(m.id, { prompt: 'p' })
  assert.ok(!('error' in q), JSON.stringify(q))
  const [r] = await sql<{ vendor_input_schema: RouteSchema }[]>`select vendor_input_schema from public.media_model_routes where vendor_model_id = ${m.hf}`
  const pricing = await listedPricing('higgsfield', m.hf, 'video', r!.vendor_input_schema)
  assert.ok(pricing, 'listed from the approved manual price')
  await sql`update public.media_model_routes set pricing = ${sql.json(pricing as never)} where vendor_model_id = ${m.hf}`
  const row = (await listMediaModels({ q: m.id })).models.find((x) => x.id === m.id)
  assert.equal(row?.credits, q.holdCredits, 'list price = quote for the same settings')
}

console.log('livePrice.ledgercheck: ok')
await sql.end({ timeout: 1 })
