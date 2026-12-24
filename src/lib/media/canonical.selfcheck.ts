/**
 * B4 canonical → vendor mapping.
 * Run: npx tsx src/lib/media/canonical.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { inputSchemaFromOpenApi } from '../fal/catalogEligibility.ts'
import { listedRequest, mapCanonicalArgs } from './canonical.ts'

const video = {
  fields: { prompt: 'scalar', image_url: 'scalar', duration: 'scalar', resolution: 'scalar', generate_audio: 'scalar' },
  required: ['prompt', 'image_url'],
} as const

const body = (r: ReturnType<typeof mapCanonicalArgs>) => ('body' in r ? r.body : r)
const fields = (r: ReturnType<typeof mapCanonicalArgs>) =>
  'fields' in r ? r.fields.map((f) => [f.field, f.reason]) : r

assert.deepEqual(
  body(mapCanonicalArgs({ prompt: 'a cat', image_refs: ['https://x/a.png'], duration: 5, run_id: 'r1' }, video)),
  { prompt: 'a cat', duration: 5, image_url: 'https://x/a.png' },
  'single ref → single field; run_id stays out of the vendor body (estimate and submit see the quoted request)'
)
assert.deepEqual(
  fields(mapCanonicalArgs({ prompt: 'a cat', image_refs: ['https://x/a.png'], seed: 1 }, video)),
  [['seed', 'not_supported']],
  'a setting the model lacks is a problem, never dropped'
)
assert.deepEqual(
  body(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/a.png'], approved_credits: 40 }, video)),
  { prompt: 'a', image_url: 'https://x/a.png' },
  'approved_credits is a control key, never sent to the vendor'
)
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a cat' }, video)), [['image_refs', 'missing']])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a cat' }, video, { type: 'video' })), [['start_image', 'missing']])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1', 'https://x/2'] }, video)), [
  ['image_refs', 'not_allowed'],
])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], video_refs: ['https://x/v'] }, video)), [
  ['video_refs', 'not_supported'],
])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], image_url: 'x' }, video)), [
  ['image_url', 'not_supported'],
])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], extra: { fps: 24 } }, video)), [
  ['extra.fps', 'not_supported'],
])
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'a', image_refs: ['https://x/1'], extra: { prompt: 'b' } }, video)), [
  ['extra.prompt', 'not_supported'],
])

const image = { fields: { prompt: 'scalar', image_size: 'scalar', num_images: 'scalar', image_urls: 'array' }, required: ['prompt'] } as const
assert.deepEqual(
  body(mapCanonicalArgs({ prompt: 'p', aspect_ratio: '16:9', num_outputs: 2, image_refs: ['https://x/1'] }, image)),
  { prompt: 'p', num_images: 2, image_size: 'landscape_16_9', image_urls: ['https://x/1'] },
  'aspect → image_size preset; num_outputs synonym; list field takes one ref'
)

assert.deepEqual(
  body(mapCanonicalArgs({ prompt: 'p', image_refs: ['https://x/1'], extra: { style: 'v' } }, {})),
  { prompt: 'p', image_url: 'https://x/1', style: 'v' },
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
  json_schema: doc.components.schemas.In,
})
const nested = {
  paths: { '/m/y': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/In' } } } } } } },
  components: {
    schemas: {
      In: { properties: { image_size: { anyOf: [{ $ref: '#/components/schemas/Size' }, { enum: ['square'] }] }, loop: { $ref: '#/components/schemas/In' } } },
      Size: { properties: { width: { type: 'integer', maximum: 14142 } } },
    },
  },
}
assert.deepEqual(
  inputSchemaFromOpenApi(nested, 'm/y')?.json_schema,
  { properties: { image_size: { anyOf: [{ properties: { width: { type: 'integer', maximum: 14142 } } }, { enum: ['square'] }] }, loop: {} } },
  'refs inlined; a cycle becomes {}'
)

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
assert.deepEqual(body(mapCanonicalArgs({ prompt: 'p', image_refs: ['https://x/1'], video_refs: ['https://x/v'] }, nano)), {
  prompt: 'p',
  image_urls: ['https://x/1'],
  video_url: 'https://x/v',
})

const minimax = {
  fields: { prompt: 'scalar', resolution: 'scalar' },
  required: ['prompt'],
  json_schema: { properties: { resolution: { enum: ['480P', '768P'] } } },
} as Parameters<typeof mapCanonicalArgs>[1]
assert.deepEqual(body(mapCanonicalArgs({ prompt: 'x', resolution: '768p' }, minimax)), { prompt: 'x', resolution: '768P' })
assert.deepEqual(fields(mapCanonicalArgs({ prompt: 'x', resolution: '1080p' }, minimax)), [['resolution', 'not_allowed']])

// Routes that need "at least one" photo (fal says so only on submit): the list price asks with a sample.
{
  const schema = (props: Record<string, unknown>) => ({ json_schema: { properties: { prompt: { type: 'string' }, ...props } } }) as Parameters<typeof mapCanonicalArgs>[1]
  const startOrEnd = schema({ start_image_url: { type: 'string' }, end_image_url: { type: 'string' } })
  const refs = schema({ reference_image_urls: { type: 'array', items: { type: 'string' } } })
  const edit = schema({ image_urls: { type: 'array', items: { type: 'string' } }, num_images: { type: 'integer', default: 1 } })
  const listed = (s: typeof refs, type: 'image' | 'video', path?: string) => body(listedRequest(s, type, path))
  assert.equal(typeof listed(startOrEnd, 'video', 'alibaba/happy-wan/image-to-video').start_image_url, 'string', 'image-to-video: sample start photo')
  assert.equal((listed(refs, 'video', 'alibaba/happy-wan/reference-to-video').reference_image_urls as unknown[]).length, 1, 'reference: one sample photo')
  assert.equal((listed(edit, 'image', 'xai/grok-imagine-image/v2.0/edit').image_urls as unknown[]).length, 1, 'edit: one sample photo')
  assert.deepEqual(listed(startOrEnd, 'video', 'alibaba/happy-wan/text-to-video'), { prompt: 'a red square' }, 'text-to-video: no photo added')
  assert.deepEqual(listed(startOrEnd, 'video'), { prompt: 'a red square' }, 'no path: unchanged')
  assert.deepEqual(listed(schema({}), 'video', 'x/image-to-video'), { prompt: 'a red square' }, 'no photo input on the route: nothing added')
}

console.log('canonical.selfcheck: ok')
