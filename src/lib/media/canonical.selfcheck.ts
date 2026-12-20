/**
 * B4 canonical → vendor mapping.
 * Run: npx tsx src/lib/media/canonical.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { inputSchemaFromOpenApi } from '../fal/catalogEligibility.ts'
import { mapCanonicalArgs } from './canonical.ts'

const video = {
  fields: { prompt: 'scalar', image_url: 'scalar', duration: 'scalar', resolution: 'scalar', generate_audio: 'scalar' },
  required: ['prompt', 'image_url'],
} as const

assert.deepEqual(
  mapCanonicalArgs(
    { prompt: 'a cat', image_refs: ['https://x/a.png'], duration: 5, seed: 1, run_id: 'r1' },
    video
  ),
  { body: { prompt: 'a cat', duration: 5, image_url: 'https://x/a.png', run_id: 'r1' } },
  'single ref → single field; unsupported seed dropped; run_id kept'
)
assert.deepEqual(
  mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/a.png'], approved_credits: 40 }, video),
  { body: { prompt: 'a', image_url: 'https://x/a.png' } },
  'approved_credits is a control key, never sent to the vendor'
)
assert.deepEqual(mapCanonicalArgs({ prompt: 'a cat' }, video), { error: 'missing required input: image_url' })
assert.deepEqual(
  mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1', 'https://x/2'] }, video),
  { error: 'this model accepts only 1 item in image_refs' }
)
assert.deepEqual(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], video_refs: 'https://x/v' }, video), {
  error: 'this model does not accept video_refs',
})
assert.deepEqual(mapCanonicalArgs({ prompt: 'a', image_url: 'x' }, video), {
  error: 'unknown parameter: image_url (put model-specific options in extra)',
})
assert.deepEqual(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], extra: { fps: 24 } }, video), {
  error: 'extra.fps is not an input of this model',
})
assert.deepEqual(
  mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], extra: { prompt: 'b' } }, video),
  { error: 'extra.prompt duplicates a canonical parameter' }
)

const image = { fields: { prompt: 'scalar', image_size: 'scalar', num_images: 'scalar', image_urls: 'array' }, required: ['prompt'] } as const
assert.deepEqual(
  mapCanonicalArgs({ prompt: 'p', aspect_ratio: '16:9', num_outputs: 2, image_refs: ['https://x/1'] }, image),
  { body: { prompt: 'p', num_images: 2, image_size: 'landscape_16_9', image_urls: ['https://x/1'] } },
  'aspect → image_size preset; num_outputs synonym; list field takes one ref'
)

assert.deepEqual(
  mapCanonicalArgs({ prompt: 'p', image_refs: ['https://x/1'], extra: { style: 'v' } }, {}),
  { body: { prompt: 'p', image_url: 'https://x/1', style: 'v' } },
  'unknown schema → default names, extra passes'
)

const doc = {
  paths: { '/m/x': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/In' } } } } } } },
  components: {
    schemas: {
      In: { required: ['prompt'], properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, n: { anyOf: [{ type: 'integer' }] } } },
    },
  },
}
assert.deepEqual(inputSchemaFromOpenApi(doc, 'm/x'), {
  fields: { prompt: 'scalar', image_urls: 'array', n: 'scalar' },
  required: ['prompt'],
})

// nano-banana-2.1/edit: anyOf alternatives (image_urls | video_url | pdf_url) are not all required.
const nano = inputSchemaFromOpenApi(
  {
    paths: { '/g/nb': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Nb' } } } } } } },
    components: {
      schemas: {
        Nb: {
          required: ['prompt'],
          properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, video_url: { type: 'string' }, pdf_url: { type: 'string' } },
          anyOf: [{ required: ['image_urls'] }, { required: ['video_url'] }, { required: ['pdf_url'] }],
        },
      },
    },
  },
  'g/nb'
)
assert.deepEqual(nano?.required, ['prompt'])
assert.deepEqual(mapCanonicalArgs({ prompt: 'p', image_refs: ['https://x/1'], video_refs: ['https://x/v'] }, nano), {
  body: { prompt: 'p', image_urls: ['https://x/1'], video_url: 'https://x/v' },
})

const minimax = {
  fields: { prompt: 'scalar', resolution: 'scalar' },
  required: ['prompt'],
  json_schema: { properties: { resolution: { enum: ['480P', '768P'] } } },
} as Parameters<typeof mapCanonicalArgs>[1]
assert.deepEqual(mapCanonicalArgs({ prompt: 'x', resolution: '768p' }, minimax), { body: { prompt: 'x', resolution: '768P' } })
assert.deepEqual(mapCanonicalArgs({ prompt: 'x', resolution: '1080p' }, minimax), { body: { prompt: 'x', resolution: '1080p' } })

console.log('canonical.selfcheck: ok')
