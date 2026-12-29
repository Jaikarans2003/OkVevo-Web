/**
 * OkVevo request → each vendor's own format, from the vendor's schema (addendum 3 B/C).
 * Fixtures are trimmed copies of the real vendor schemas (fal OpenAPI 24 Dec 2026,
 * higgsfield-map.json); nothing is sent anywhere.
 * Run: npx tsx src/lib/media/translate.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { checkEverySetting, mapCanonicalArgs, modelSettings, type CanonicalMapResult } from './canonical.ts'
import higgsfieldMap from './higgsfield-map.json' with { type: 'json' }
import { higgsfieldRouteSchema, loadHiggsfieldMap } from './higgsfieldMap.ts'

type Schema = Parameters<typeof mapCanonicalArgs>[1]
const js = (json_schema: Record<string, unknown>): Schema => ({ json_schema })
const hf = (path: string): Schema => {
  const e = (higgsfieldMap as Array<{ rest_model_path: string | null; input_schema: Record<string, unknown> | null }>).find(
    (x) => x.rest_model_path === path
  )
  assert.ok(e?.input_schema, `map has ${path}`)
  return { json_schema: e.input_schema }
}
const body = (r: CanonicalMapResult) => {
  assert.ok('body' in r, `expected a body: ${JSON.stringify(r)}`)
  return r.body
}
const problems = (r: CanonicalMapResult) => {
  assert.ok('fields' in r, `expected problems: ${JSON.stringify(r)}`)
  return r.fields
}

const veo31 = js({
  type: 'object',
  required: ['prompt'],
  properties: {
    prompt: { type: 'string' },
    aspect_ratio: { type: 'string', enum: ['16:9', '9:16'], default: '16:9' },
    duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
    resolution: { type: 'string', enum: ['720p', '1080p', '4k'], default: '720p' },
    generate_audio: { type: 'boolean', default: true },
    seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  },
})
const veo31Flf = js({
  type: 'object',
  required: ['prompt', 'first_frame_url', 'last_frame_url'],
  properties: {
    prompt: { type: 'string' },
    first_frame_url: { type: 'string' },
    last_frame_url: { type: 'string' },
    duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
  },
})
const kling30Fal = js({
  type: 'object',
  properties: {
    prompt: { anyOf: [{ type: 'string', maxLength: 2500 }, { type: 'null' }] },
    duration: { type: 'string', enum: ['3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15'], default: '5' },
    aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '16:9' },
    generate_audio: { type: 'boolean', default: true },
  },
})
const seedance25Fal = js({
  type: 'object',
  required: ['prompt'],
  properties: {
    prompt: { type: 'string' },
    duration: { type: 'string', enum: ['auto', '4', '5', '6', '7', '8', '9', '10', '11', '12'], default: 'auto' },
    resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k'], default: '720p' },
    aspect_ratio: { type: 'string', enum: ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'], default: 'auto' },
    generate_audio: { type: 'boolean', default: true },
  },
})
const imageSize = {
  type: 'object',
  properties: {
    width: { type: 'integer', exclusiveMinimum: 0, maximum: 14142 },
    height: { type: 'integer', exclusiveMinimum: 0, maximum: 14142 },
  },
}
const gptImage2 = js({
  type: 'object',
  required: ['prompt'],
  properties: {
    prompt: { type: 'string' },
    num_images: { type: 'integer', default: 1, minimum: 1, maximum: 4 },
    image_size: {
      default: 'landscape_4_3',
      anyOf: [
        imageSize,
        { type: 'string', enum: ['square_hd', 'square', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9', 'auto'] },
      ],
    },
    quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], default: 'high' },
  },
})
const presetsOnly = js({
  type: 'object',
  required: ['prompt'],
  properties: {
    prompt: { type: 'string' },
    image_size: { type: 'string', enum: ['square_hd', 'landscape_16_9', 'portrait_16_9'], default: 'square_hd' },
  },
})

// Length 8 in each vendor's own type and spelling.
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: 8 }, veo31)).duration, '8s', 'Veo 3.1 wants "8s"')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: 8 }, kling30Fal)).duration, '8', 'Kling 3.0 on fal wants "8"')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: 8 }, seedance25Fal)).duration, '8', 'Seedance 2.5 wants "8"')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: 8 }, hf('alibaba/happy-wan/text-to-video'))).duration, 8, 'Happy Wan wants 8')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: 'auto' }, seedance25Fal)).duration, 'auto')
const veoLen = problems(mapCanonicalArgs({ prompt: 'p', duration: 5 }, veo31))
assert.deepEqual(veoLen[0], {
  field: 'duration',
  reason: 'not_allowed',
  got: 5,
  allowed: [4, 6, 8],
  suggested: 4,
  ask: 'How long should it be?',
  type: 'integer',
})
assert.ok('fields' in mapCanonicalArgs({ prompt: 'p', duration: 50 }, hf('alibaba/happy-wan/text-to-video')), 'over max')

// Settings used, defaults included, always in OkVevo format.
const veoDefaults = mapCanonicalArgs({ prompt: 'p' }, veo31)
assert.ok('settings' in veoDefaults)
assert.deepEqual(veoDefaults.settings, { prompt: 'p', aspect_ratio: '16:9', duration: 8, resolution: '720p', generate_audio: true })

// GPT Image 2: shapes without a preset are sent as width/height, never ignored.
for (const [aspect, w, h] of [
  ['2:3', 688, 1024],
  ['4:5', 816, 1024],
  ['21:9', 1024, 432],
] as const) {
  assert.deepEqual(body(mapCanonicalArgs({ prompt: 'p', aspect_ratio: aspect }, gptImage2)).image_size, { width: w, height: h }, aspect)
}
assert.equal(body(mapCanonicalArgs({ prompt: 'p', aspect_ratio: '16:9' }, gptImage2)).image_size, 'landscape_16_9', 'preset when it matches')
assert.deepEqual(body(mapCanonicalArgs({ prompt: 'p', aspect_ratio: '16:9', resolution: '2k' }, gptImage2)).image_size, {
  width: 2048,
  height: 1152,
})
assert.equal(body(mapCanonicalArgs({ prompt: 'p', resolution: 'high' }, gptImage2)).quality, 'high', 'quality is the model\u2019s resolution list')
const noPreset = problems(mapCanonicalArgs({ prompt: 'p', aspect_ratio: '4:5' }, presetsOnly))
assert.equal(noPreset[0]?.field, 'aspect_ratio')
assert.deepEqual(noPreset[0]?.allowed, ['1:1', '16:9', '9:16'])
assert.equal(noPreset[0]?.suggested, '1:1')

// Seedream 4:5 + 1080p: both reported in one reply with allowed values and a suggestion.
const seedream = problems(
  mapCanonicalArgs({ prompt: 'p', aspect_ratio: '4:5', resolution: '1080p' }, hf('bytedance/seedream/v5.0/pro/text-to-image'))
)
assert.deepEqual(
  seedream.map((f) => [f.field, f.reason, f.suggested]),
  [
    ['aspect_ratio', 'not_allowed', '3:4'],
    ['resolution', 'not_allowed', '1k'],
  ]
)
assert.deepEqual(seedream[1]?.allowed, ['1k', '1.5k', '2k'])

// Sound off is really off on Higgsfield Kling; on fal it is a boolean.
assert.equal(body(mapCanonicalArgs({ prompt: 'p', generate_audio: false }, hf('kling-video/v3.0/pro/text-to-video'))).sound, 'off')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', generate_audio: false }, kling30Fal)).generate_audio, false)

// Start and end frame on each vendor's own field names.
assert.deepEqual(body(mapCanonicalArgs({ prompt: 'p', start_image: 'https://x/s', end_image: 'https://x/e' }, veo31Flf)), {
  prompt: 'p',
  first_frame_url: 'https://x/s',
  last_frame_url: 'https://x/e',
  duration: '8s',
})
const hfKlingI2v = body(
  mapCanonicalArgs({ prompt: 'p', start_image: 'https://x/s', end_image: 'https://x/e' }, hf('kling-video/v3.0/pro/image-to-video'))
)
assert.equal(hfKlingI2v.image_url, 'https://x/s')
assert.equal(hfKlingI2v.last_image_url, 'https://x/e')

// Three problems in one reply; nothing is dropped silently.
const three = problems(mapCanonicalArgs({ prompt: 'p', duration: 5, aspect_ratio: '4:3', seed: 1, num_outputs: 2 }, kling30Fal))
assert.deepEqual(three.map((f) => [f.field, f.reason]), [
  ['aspect_ratio', 'not_allowed'],
  ['seed', 'not_supported'],
  ['num_outputs', 'not_supported'],
])

// "Video from my photo" with no photo: one question, in OkVevo names.
const noPhoto = problems(mapCanonicalArgs({ prompt: 'p' }, hf('kling-video/v3.0/pro/image-to-video'), { type: 'video' }))
assert.deepEqual(noPhoto, [{ field: 'start_image', reason: 'missing', type: 'image', ask: 'Which photo should it start from?' }])

// Settings that only work together (Happy Wan Prime: UHD needs 4k).
const uhd = problems(mapCanonicalArgs({ prompt: 'p', aspect_ratio: 'uhd', resolution: '1080p' }, hf('alibaba/happy-wan-prime/text-to-video')))
assert.equal(uhd[0]?.field, 'resolution')
assert.equal(uhd[0]?.reason, 'needs_other')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', aspect_ratio: 'uhd', resolution: '4k' }, hf('alibaba/happy-wan-prime/text-to-video'))).aspect_ratio, 'UHD')

// extra must name the model's own inputs; a suggestion sent back unchanged works.
assert.equal(problems(mapCanonicalArgs({ prompt: 'p', extra: { fps: 24 } }, veo31))[0]?.field, 'extra.fps')
assert.equal(body(mapCanonicalArgs({ prompt: 'p', duration: veoLen[0]!.suggested }, veo31)).duration, '4s')

// A picture size with one side is refused, never filled in; the suggestion sent back unchanged works.
for (const [size, side] of [[{ width: 1000 }, 992], [{ height: 1920 }, 1920], [{ width: 9000, height: null }, 2048], [{ width: 100 }, 832], [{}, 1024]] as const) {
  const [half] = problems(mapCanonicalArgs({ prompt: 'p', extra: { image_size: size } }, gptImage2))
  assert.deepEqual([half?.field, half?.reason, half?.got, half?.suggested], ['extra.image_size', 'not_allowed', size, { width: side, height: side }], JSON.stringify(size))
  assert.match(half!.ask!, new RegExp(`width and a height.*${side} × ${side}`))
  assert.deepEqual(body(mapCanonicalArgs({ prompt: 'p', extra: { image_size: half!.suggested } }, gptImage2)).image_size, half!.suggested)
}

// Sound named `audio` / `generate_audio_switch` (16 fal models); an audio file field is not sound.
assert.equal(body(mapCanonicalArgs({ prompt: 'p', generate_audio: false }, js({ properties: { prompt: {}, audio: { type: 'boolean' } } }))).audio, false)
assert.equal(
  body(mapCanonicalArgs({ prompt: 'p', generate_audio: true }, js({ properties: { prompt: {}, generate_audio_switch: { type: 'boolean' } } })))
    .generate_audio_switch,
  true
)
assert.deepEqual(
  problems(mapCanonicalArgs({ prompt: 'p', generate_audio: true }, js({ properties: { prompt: {}, audio: { type: 'string', format: 'uri' } } }))).map(
    (f) => [f.field, f.reason]
  ),
  [['generate_audio', 'not_supported']]
)

// Every-setting check: each allowed value of each setting translates and passes the schema.
assert.deepEqual(checkEverySetting(veo31, 'video'), [])
assert.deepEqual(checkEverySetting(gptImage2, 'image'), [])
assert.deepEqual(checkEverySetting(hf('kling-video/v3.0/pro/image-to-video'), 'video'), [])
assert.deepEqual(checkEverySetting(hf('alibaba/happy-wan-prime/text-to-video'), 'video'), [], 'linked rules are questions, not failures')
assert.deepEqual(
  checkEverySetting(js({ properties: { prompt: { type: 'string' }, elements: { type: 'array' } }, required: ['prompt', 'elements'] }), 'video'),
  ['extra.elements: missing'],
  'a required input we cannot name fails'
)
assert.deepEqual(
  checkEverySetting(js({ properties: { prompt: { type: 'string' }, duration: { enum: ['5', '10'], type: 'integer' } } }), 'video'),
  ['duration=5: not_allowed', 'duration=10: not_allowed'],
  'a value we would send in the wrong type fails'
)

// Model detail: settings in OkVevo names, merged across vendors; no prices.
assert.deepEqual(modelSettings([veo31], 'video'), {
  prompt: { required: true },
  duration: { allowed: [4, 6, 8], default: 8 },
  aspect_ratio: { allowed: ['16:9', '9:16'], default: '16:9' },
  resolution: { allowed: ['720p', '1080p', '4k'], default: '720p' },
  generate_audio: { allowed: [true, false], default: true },
  seed: {},
})
assert.deepEqual(modelSettings([veo31Flf], 'video'), {
  prompt: { required: true },
  start_image: { required: true },
  end_image: { required: true },
  duration: { allowed: [4, 6, 8], default: 8 },
})
assert.deepEqual(
  modelSettings([veo31Flf, hf('kling-video/v3.0/pro/image-to-video')], 'video').duration,
  { allowed: [4, 6, 8], default: 8, min: 3, max: 15 },
  'two vendors: every value either one takes'
)
assert.equal(modelSettings([veo31Flf, hf('kling-video/v3.0/pro/image-to-video')], 'video').end_image?.required, undefined, 'required only when every vendor needs it')

// 100% of Higgsfield map entries pass every setting, or are on this hidden list (no input we can supply).
const failing = loadHiggsfieldMap().flatMap((e) => {
  if (!e.rest_model_path || e.hidden_reason) return []
  const s = higgsfieldRouteSchema(e)
  return !s || checkEverySetting(s, e.type).length ? [e.rest_model_path] : []
})
assert.deepEqual(failing.sort(), [
  'bytedance/seedance-2.5/finalize-draft',
  'higgsfield/ai-influencer',
  'higgsfield/genjutsu/restyle/v1.0',
  'kling-image/v4.0/edit/series',
  'kling-image/v4.0/text-to-image/series',
  'kling-video/v4.0-flash/reference-to-video',
  'kling-video/v4.0/reference-to-video',
  'kling-video/v4.5-preview/finalize-draft',
  'soul-id',
])
const seedreamEdit = higgsfieldRouteSchema(loadHiggsfieldMap().find((e) => e.rest_model_path === 'bytedance/seedream/v5.0/pro/edit')!)!
assert.deepEqual(
  body(mapCanonicalArgs({ prompt: 'p', image_refs: ['https://x/1', 'https://x/2'] }, seedreamEdit)).image_urls,
  ['https://x/1', 'https://x/2'],
  'estimate_probe gap filled from the docs types'
)

console.log('translate.selfcheck: ok')
