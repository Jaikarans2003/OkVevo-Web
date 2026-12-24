/**
 * fal price order: exact estimate, else (only when fal says the endpoint has no estimates)
 * live unit price × billed quantity × page rate for the settings. Never a guessed quantity.
 * Run: npx tsx src/lib/media/vendors/falUnitPrice.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { vendors } from './index'

process.env.FAL_KEY ??= 'selfcheck-key'

const ESTIMATE = 'https://api.fal.ai/v1/models/pricing/estimate'
// fal's reply for fal-ai/veo3.1, 24 Dec 2026 (POST /v1/models/pricing/estimate, items form).
const notSupported = (endpoint: string, index: number) => ({
  index,
  endpoint_id: endpoint,
  count: 1,
  basis: 'input',
  status: 'unavailable',
  warnings: [],
  error: { type: 'not_supported', message: 'The endpoint does not support request estimates yet.', errors: [] },
  cost_subtotal: null,
  percent_discount: null,
  cost_discount: null,
  cost_total: null,
  per_request: null,
  priced_as: null,
  rated_amount: null,
})

let unit = 'seconds'
let unitPrice = 1
let estimateReply: (body: { items: Array<{ endpoint_id: string }> }) => Response = (body) =>
  Response.json({ status: 'partial', confidence: 'unavailable', items: body.items.map((i, n) => notSupported(i.endpoint_id, n)) })
let pricingReply: (signal?: AbortSignal | null) => Promise<Response> = async () =>
  Response.json({ prices: [{ endpoint_id: 'x', unit_price: unitPrice, unit, currency: 'USD' }], has_more: false })
let pricingCalls = 0
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input)
  if (url === ESTIMATE) return estimateReply(JSON.parse(String(init?.body)))
  if (url.startsWith('https://api.fal.ai/v1/models/pricing?')) {
    pricingCalls++
    return pricingReply(init?.signal)
  }
  throw new Error(`unexpected fetch ${url}`)
}) as typeof fetch

// The unit price is cached 10 min per endpoint: each case starts past it.
const realNow = Date.now
let clock = 0
Date.now = () => realNow() + clock
async function price(model: string, args: Record<string, unknown>) {
  clock += 11 * 60_000
  const [r] = await vendors.fal.estimateCost([{ model, args }])
  return r
}
const near = (a: number | undefined, b: number, msg: string) => assert.ok(a != null && Math.abs(a - b) < 1e-9, `${msg}: ${a} ≠ ${b}`)

// No estimate → live unit price × seconds; shown as "up to".
{
  const r = await price('fal-ai/veo3.1', { prompt: 'p', duration: '8s', resolution: '720p', generate_audio: true })
  near(r?.costUsd, 8, 'veo3.1 8 s with sound')
  assert.equal(r?.listUsd, r?.costUsd)
  assert.equal(r?.upTo, true, 'unit-priced is an upper bound')
}

// Veo 3.1 page rates per second (Standard 0.20/0.40, 4K 0.40/0.60; Fast 0.10/0.15, 4K 0.30/0.35)
// against the live unit price, which is the with-sound 720p/1080p rate.
for (const [model, rates] of [
  ['fal-ai/veo3.1', { quiet: 0.2, sound: 0.4, quiet4k: 0.4, sound4k: 0.6 }],
  ['fal-ai/veo3.1/fast', { quiet: 0.1, sound: 0.15, quiet4k: 0.3, sound4k: 0.35 }],
] as const) {
  unitPrice = rates.sound
  for (const [resolution, audio, rate] of [
    ['1080p', false, rates.quiet],
    ['1080p', true, rates.sound],
    ['4k', false, rates.quiet4k],
    ['4k', true, rates.sound4k],
  ] as const) {
    const r = await price(model, { prompt: 'p', duration: '8s', resolution, generate_audio: audio })
    near(r?.costUsd, rate * 8, `${model} ${resolution} sound=${audio}`)
  }
}
unitPrice = 1

// A rate the page doesn't give blocks that setting only.
assert.equal(await price('fal-ai/veo3.1', { prompt: 'p', duration: '8s', resolution: '2k', generate_audio: true }), null)
assert.ok(await price('fal-ai/veo3.1', { prompt: 'p', duration: '8s', resolution: '1080p', generate_audio: true }))

// Missing or "auto" length: refused, never 5 s.
assert.equal(await price('fal-ai/veo3.1', { prompt: 'p', resolution: '720p', generate_audio: true }), null, 'no length')
assert.equal(await price('fal-ai/veo3.1', { prompt: 'p', duration: 'auto', resolution: '720p', generate_audio: true }), null, 'auto')

// An attached video is refused: no page says how its seconds are billed.
assert.equal(
  await price('fal-ai/veo3.1', { prompt: 'p', duration: '8s', resolution: '720p', generate_audio: true, video_url: 'https://v3b.fal.media/files/a.mp4' }),
  null
)

// Endpoints whose page rates weren't checked are never unit-priced.
assert.equal(await price('fal-ai/some-new-model', { prompt: 'p', duration: '8s' }), null)

// Images: megapixels per image rounded up (1024×1024 px each), size and count from the body.
unit = 'megapixels'
near((await price('fal-ai/qwen-image', { prompt: 'p', image_size: 'landscape_4_3', num_images: 2 }))?.costUsd, 2, 'qwen 2 × 0.75 MP')
near((await price('fal-ai/qwen-image', { prompt: 'p', image_size: { width: 1500, height: 1000 }, num_images: 1 }))?.costUsd, 2, 'qwen 1.43 MP')
assert.equal(await price('fal-ai/qwen-image', { prompt: 'p', num_images: 1 }), null, 'no size: refused, never 1024×1024')
assert.equal(await price('fal-ai/qwen-image', { prompt: 'p', image_size: 'square_hd' }), null, 'no count: refused')
// LTX video megapixels: width × height × frames, rounded up; presets have no stated pixel size.
near(
  (await price('fal-ai/ltx-2.3-22b/text-to-video', { prompt: 'p', video_size: { width: 1280, height: 720 }, num_frames: 121 }))?.costUsd,
  112,
  'ltx 1280×720×121'
)
assert.equal(await price('fal-ai/ltx-2.3-22b/text-to-video', { prompt: 'p', video_size: 'landscape_16_9', num_frames: 121 }), null)
assert.equal(await price('fal-ai/ltx-2.3-22b/text-to-video', { prompt: 'p', video_size: { width: 1280, height: 720 } }), null, 'no frames')
unit = 'images'
near((await price('fal-ai/recraft/v4.1/text-to-image', { prompt: 'p', image_size: 'square_hd' }))?.costUsd, 1, 'recraft: one image per request')

// Units that don't say what is billed are never unit-priced.
for (const u of ['units', 'compute seconds', '1', 'credits']) {
  unit = u
  assert.equal(await price('fal-ai/qwen-image', { prompt: 'p', image_size: 'square_hd', num_images: 1 }), null, u)
}
unit = 'seconds'

// The estimate itself failing (5xx, timeout, 429) never falls back to the unit price.
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout
for (const fail of [
  () => new Response('busy', { status: 503 }),
  () => new Response('slow down', { status: 429 }),
  () => {
    throw new DOMException('timed out', 'TimeoutError')
  },
]) {
  estimateReply = fail
  pricingCalls = 0
  assert.equal(await price('fal-ai/veo3.1', { prompt: 'p', duration: '8s', resolution: '720p', generate_audio: true }), null)
  assert.equal(pricingCalls, 0, 'no unit-price call after a failed estimate')
}
globalThis.setTimeout = realSetTimeout
estimateReply = (body) =>
  Response.json({ status: 'partial', confidence: 'unavailable', items: body.items.map((i, k) => notSupported(i.endpoint_id, k)) })

// A slow or rate-limited unit-price service can't hold the quote past its budget.
pricingReply = (signal) =>
  new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
const keepAlive = setInterval(() => {}, 1_000) // AbortSignal.timeout alone doesn't keep the process up
const t0 = realNow()
assert.equal(await price('fal-ai/veo3.1/lite', { prompt: 'p', duration: '8s', resolution: '720p', generate_audio: true }), null)
assert.ok(realNow() - t0 < 6_000, `unit-price wait bounded: ${realNow() - t0} ms`)
clearInterval(keepAlive)

console.log('falUnitPrice.selfcheck: ok')
