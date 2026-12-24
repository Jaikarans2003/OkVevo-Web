/**
 * Tier, reference scale, and Fal items-estimate parsing (r6 Decisions 2, 17).
 * Run: npx tsx src/lib/media/mediaPrice.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { parseFalItemEstimate } from '@/lib/fal/client'

import { manualScale, tierKeyFor } from './mediaPrice'

assert.equal(tierKeyFor({ resolution: '1080P' }), 'resolution=1080p')
assert.equal(tierKeyFor({ resolution: '' }), 'default')
assert.equal(tierKeyFor({}), 'default')
assert.equal(
  tierKeyFor({ resolution: '720p', generate_audio: true, quality: 'High', prompt: 'x' }),
  'generate_audio=true,quality=high,resolution=720p'
)
assert.equal(tierKeyFor({ audio: 'https://x/a.mp3' }), 'default', 'audio URLs are inputs, not tiers')
// Every price-affecting switch is in the key, so one manual row never prices two settings.
assert.notEqual(tierKeyFor({ resolution: '720p', sound: 'on' }), tierKeyFor({ resolution: '720p', sound: 'off' }), 'Higgsfield sound on/off')
assert.equal(tierKeyFor({ sound: 'ON', mode: 'Pro' }), 'mode=pro,sound=on')
assert.equal(tierKeyFor({ generate_audio_switch: false }), 'generate_audio_switch=false')
assert.equal(tierKeyFor({ audio: true }), 'audio=true', 'audio as a switch is a tier')
assert.equal(tierKeyFor({ image_size: 'Square_HD' }), 'image_size=square_hd')
assert.equal(tierKeyFor({ image_size: { width: 512, height: 512 } }), 'image_size=512x512')

// Manual prices: the unit decides the scale; a length or count must be a real number.
assert.equal(manualScale('second', { duration: '10' }), 2)
assert.equal(manualScale('second', { duration: '5s' }), 1)
assert.equal(manualScale('second', { duration: 2 }), 0.4)
assert.equal(manualScale('second', {}), null, 'no length is never 5 s')
assert.equal(manualScale('second', { duration: 'auto' }), null, '"auto" is not a length')
assert.equal(manualScale('second', { duration: 5, num_frames: 481 }), null, 'a length the unit does not cover')
assert.equal(manualScale('image', { num_images: 4 }), 4)
assert.equal(manualScale('image', { num_images: 0 }), null)
assert.equal(manualScale('image', {}), null, 'no count is never 1 output')
assert.equal(manualScale('image', { num_images: 1, max_images: 4 }), null, 'a count through extra')
assert.equal(manualScale('layer', { num_layers: 2 }), 2, 'priced per requested layer')
assert.equal(manualScale('layer', {}), null, 'no layer default is assumed')
assert.equal(manualScale('request', { duration: 2 }), 1, 'flat price is never scaled')
assert.equal(manualScale('request', { duration: 10 }), 1)
assert.equal(manualScale(null, { duration: 5 }), null, 'a row with no unit is not a price')

assert.deepEqual(
  parseFalItemEstimate({
    status: 'complete',
    confidence: 'exact',
    cost_subtotal: '0.50',
    percent_discount: '50',
    cost_total: '0.25',
  }),
  { costUsd: 0.25, listUsd: 0.5, percentDiscount: 50, confidence: 'exact' }
)
assert.equal(
  parseFalItemEstimate({ status: 'complete', confidence: 'approximate', cost_total: 0.1 })?.listUsd,
  0.1,
  'approximate accepted; list falls back to cost'
)
assert.equal(parseFalItemEstimate({ status: 'partial', confidence: 'exact', cost_total: 1 }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', confidence: 'unavailable', cost_total: 1 }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', confidence: 'exact', cost_total: '0' }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', error: 'not_supported', cost_total: 1 }, 'exact'), null)
assert.equal(parseFalItemEstimate(undefined), null)
assert.equal(
  parseFalItemEstimate(
    { status: 'complete', cost_total: '0.25', per_request: { confidence: 'exact' } },
    'unavailable'
  )?.costUsd,
  0.25,
  'one unpriceable item in the batch must not blank the others'
)

console.log('mediaPrice.selfcheck: ok')
