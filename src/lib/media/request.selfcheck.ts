/**
 * One OkVevo request for quote and submit (addendum 4 A): common spellings with one
 * meaning become one request; anything else is reported, never dropped.
 * Run: npx tsx src/lib/media/request.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { nearestModels, normalizeRequest } from './request.ts'

const ok = (input: Record<string, unknown>) => {
  const r = normalizeRequest(input)
  assert.ok('request' in r, `expected a request for ${JSON.stringify(input)}: ${JSON.stringify(r)}`)
  return r.request
}

// Every spelling of the same thing gives the same request.
const lengths = [8, '8', '8s', '8 s', '8 seconds', '8 sec', ' 8S ']
for (const duration of lengths) assert.deepEqual(ok({ prompt: 'p', duration }), { prompt: 'p', duration: 8 }, String(duration))
assert.deepEqual(ok({ prompt: 'p', duration: 'auto' }), { prompt: 'p', duration: 'auto' })
for (const aspect_ratio of ['16:9', '16x9', '16 : 9', '16X9', 'landscape', 'Landscape']) {
  assert.deepEqual(ok({ prompt: 'p', aspect_ratio }), { prompt: 'p', aspect_ratio: '16:9' }, aspect_ratio)
}
assert.equal(ok({ aspect_ratio: 'portrait' }).aspect_ratio, '9:16')
assert.equal(ok({ aspect_ratio: 'square' }).aspect_ratio, '1:1')
assert.equal(ok({ resolution: '1080P' }).resolution, '1080p')
assert.equal(ok({ resolution: '2K' }).resolution, '2k')
for (const v of [true, 'on', 'yes', 'true', 'ON']) assert.equal(ok({ generate_audio: v }).generate_audio, true, String(v))
for (const v of [false, 'off', 'no', 'false']) assert.equal(ok({ generate_audio: v }).generate_audio, false, String(v))
assert.equal(ok({ num_outputs: '2' }).num_outputs, 2)
assert.deepEqual(ok({ image_refs: 'https://x/a.png' }).image_refs, ['https://x/a.png'], 'one ref → list')
assert.equal(ok({ start_image: ['https://x/s.png'] }).start_image, 'https://x/s.png', 'one-item list → the file')

// Control keys pass through untouched; `model` is not a setting.
assert.deepEqual(
  ok({ model: 'm', prompt: 'p', run_id: 'r1', approved_credits: 40, client_ref: { session: 's' }, extra: { fps: 24 } }),
  { prompt: 'p', run_id: 'r1', approved_credits: 40, client_ref: { session: 's' }, extra: { fps: 24 } }
)

// Problems are reported together, in OkVevo names, never dropped.
const bad = normalizeRequest({ prompt: 'p', duration: '8 minutes', aspect_ratio: 'tall', colour: 'red', num_outputs: 0 })
assert.ok('fields' in bad)
assert.deepEqual(
  bad.fields.map((f) => [f.field, f.reason]).sort(),
  [
    ['aspect_ratio', 'not_allowed'],
    ['colour', 'not_supported'],
    ['duration', 'not_allowed'],
    ['num_outputs', 'not_allowed'],
  ]
)
assert.ok(bad.fields.every((f) => f.ask), 'each problem carries a question for the user')
const fractional = normalizeRequest({ duration: 7.5 })
assert.ok('fields' in fractional && fractional.fields[0]?.field === 'duration', 'length is whole seconds')
const extra = normalizeRequest({ extra: 'x' })
assert.ok('fields' in extra && extra.fields[0]?.field === 'extra')

// Nearest models for model_not_found.
const models = [
  { id: 'seedream-v4-5', display_name: 'Seedream 4.5' },
  { id: 'seedream-v5-lite', display_name: 'Seedream 5 Lite' },
  { id: 'veo-3-1', display_name: 'Veo 3.1' },
  { id: 'kling-3-0-pro', display_name: 'Kling 3.0 Pro' },
  { id: 'kling-2-6-pro', display_name: 'Kling 2.6 Pro' },
  { id: 'gpt-image-2', display_name: 'GPT Image 2' },
  { id: 'flux-2-pro', display_name: 'FLUX 2 Pro' },
]
const near = nearestModels('seedream 4.5 pro', models)
assert.equal(near.length, 5, 'nearest 5')
assert.equal(near[0], 'seedream-v4-5')
assert.equal(nearestModels('veo3.1', models)[0], 'veo-3-1')

console.log('request.selfcheck: ok')
