/**
 * Per-token Fal holds: never below Fal's own estimate, scale with the request, pin limits.
 * Run: npx tsx src/lib/media/tokenHold.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { capTokenArgs, TOKEN_SPECS, tokenAmounts } from './tokenHold'

/** Fal's dollars per million tokens, December 2026. Our own prices are in the price table. */
const nano = [1.764, 1.764, 8.823, 35.294], gptImage = [5, 8, 10, 30]
const RATES: Record<string, number[]> = {
  'google/gemini-omni-flash/reference-to-video': [1.875, 1.875, 21.875, 21.875],
  'openai/gpt-image-2': gptImage,
  'openai/gpt-image-2.5/sunburst/edit': gptImage,
  'openai/gpt-image-2.6/sunburst/edit': gptImage,
  'minimax/h3-image/highspeed/edit': [2.3, 3, 0, 7.6],
  'google/nano-banana-2.1/edit': nano,
  'google/nano-banana-3/upsample': nano,
  'google/nano-banana-lite/edit': [0.3125, 0.3125, 1.875, 37.5],
  'microsoft/mai-image-2.7/flash/edit': [1.75, 2.5, 0, 10],
}
function tokenHoldUsd(endpoint: string, args: Record<string, unknown>): number | null {
  const t = tokenAmounts(endpoint, args)
  if (!t) return null
  const [textIn, imageIn, textOut, imageOut] = RATES[endpoint]!
  return (t.input_text_token! * textIn! + t.input_image_token! * imageIn! + t.output_text_token! * textOut! + t.output_image_token! * imageOut!) / 1e6
}

const img = 'https://x/a.png'

// Fal pricing/estimate cost_total (2026-12-21) for the same inputs; the hold must sit at or above it.
const falEstimates: Array<[string, Record<string, unknown>, number]> = [
  ['google/nano-banana-2.1/edit', { prompt: 'a red square', image_urls: [img] }, 0.048656882],
  ['google/nano-banana-2.1/edit', { prompt: 'a red square', image_urls: [img], resolution: '4K', num_images: 2 }, 0.285077844],
  ['google/nano-banana-2.1/edit', { prompt: 'a red square', image_urls: [img], resolution: '4K', thinking_level: 'high' }, 0.146685732],
  ['google/nano-banana-lite/edit', { prompt: 'a red square', image_urls: [img], num_images: 3, thinking_level: 'high' }, 0.133971563],
  // Fal cannot size input images for gpt-image; its partial estimate covers output + text only.
  ['openai/gpt-image-2.5/sunburst/edit', { prompt: 'x', image_urls: [img], quality: 'max', image_size: 'square_hd' }, 0.210805],
  ['openai/gpt-image-2.5/sunburst/edit', { prompt: 'x', image_urls: [img], quality: 'max', image_size: { width: 2048, height: 2048 } }, 0.428245],
  ['openai/gpt-image-2.6/sunburst/edit', { prompt: 'x', image_urls: [img], quality: 'auto' }, 0.043555],
]
for (const [endpoint, args, fal] of falEstimates) {
  const hold = tokenHoldUsd(endpoint, args)!
  assert.ok(hold >= fal, `${endpoint} ${JSON.stringify(args)}: hold ${hold} < Fal ${fal}`)
}

// MAI's documented example: 1,024 in + 1,024 out image tokens = $0.0128 + text.
assert.ok(tokenHoldUsd('microsoft/mai-image-2.7/flash/edit', { prompt: 'x', image_urls: [img], image_size: 'square_hd' })! >= 0.0128)
// Omni Flash ≈ $0.13 per 720p second.
assert.ok(tokenHoldUsd('google/gemini-omni-flash/reference-to-video', { prompt: 'x', image_urls: [img], duration: 10 })! >= 1.3)

// Hold grows with every billed dimension.
const h = (e: string, a: Record<string, unknown>) => tokenHoldUsd(e, a)!
const gpt = 'openai/gpt-image-2.5/sunburst/edit'
assert.ok(h(gpt, { prompt: 'x'.repeat(5000), image_urls: [img] }) > h(gpt, { prompt: 'x', image_urls: [img] }), 'longer prompt')
assert.ok(h(gpt, { prompt: 'x', image_urls: [img, img] }) > h(gpt, { prompt: 'x', image_urls: [img] }), 'more input images')
assert.ok(h(gpt, { prompt: 'x', image_urls: [img], num_images: 2 }) > h(gpt, { prompt: 'x', image_urls: [img] }), 'more outputs')
assert.ok(h(gpt, { prompt: 'x', quality: 'max' }) > h(gpt, { prompt: 'x', quality: 'low' }), 'quality')
assert.ok(h('google/nano-banana-3/upsample', { image_urls: [img], resolution: '8K' }) > h('google/nano-banana-3/upsample', { image_urls: [img] }), 'resolution')
assert.equal(h(gpt, { prompt: 'x', quality: 'bogus' }), h(gpt, { prompt: 'x', quality: 'max' }), 'unknown enum → worst case')

for (const endpoint of Object.keys(TOKEN_SPECS)) {
  assert.ok(h(endpoint, { prompt: 'a red square', num_images: 1, image_size: 'square_hd', duration: 5 }) > 0, endpoint)
}
assert.equal(tokenHoldUsd('fal-ai/flux/dev', { prompt: 'x' }), null, 'not billed by the token')

assert.equal(capTokenArgs('google/nano-banana-2.1/edit', { limit_generations: false }).limit_generations, true)
assert.deepEqual(capTokenArgs('fal-ai/flux/dev', { prompt: 'x' }), { prompt: 'x' })

console.log('tokenHold.selfcheck: ok')
