/**
 * Higgsfield map: entries typed by real output, workflows flagged, reference
 * bodies priced as 1 image / 5 s video. Offline (no vendor calls).
 * Run: npx tsx src/lib/media/higgsfieldMap.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { canonicalId, isWorkflow, modesFor, probeRequired, propertyFromDetail } from '../../../scripts/build-higgsfield-map'
import { listedRequest } from './canonical'
import { findHiggsfieldEntry, higgsfieldReferenceBody, higgsfieldRouteSchema, loadHiggsfieldMap } from './higgsfieldMap'

const map = loadHiggsfieldMap()
const byId = new Map(map.map((e) => [e.mcp_id, e]))
assert.equal(byId.size, map.length, 'mcp_id is unique')
for (const e of map) {
  assert.ok(e.type === 'image' || e.type === 'video', `${e.mcp_id} type`)
  assert.ok(e.modes.length > 0, `${e.mcp_id} modes`)
}

for (const id of ['genjutsu-light-motion-transfer-v1-0', 'cinema-studio-4-0']) {
  const e = map.find((m) => m.mcp_id.startsWith(id.split('-v1')[0]!) && m.kind === 'workflow')
  assert.ok(e, `${id} present as workflow`)
  assert.equal(e.type, 'video', `${id} is video, not image`)
}
for (const family of ['kling-video', 'seedance']) {
  const entries = map.filter((e) => e.mcp_id.includes(family))
  assert.ok(entries.length > 0 && entries.every((e) => e.type === 'video'), `${family} under video`)
}
assert.equal(byId.get('soul-id')?.kind, 'workflow')
assert.ok(map.filter((e) => e.hidden_reason).every((e) => e.hidden_reason!.startsWith('vendor_rejects')))

assert.equal(isWorkflow('higgsfield/genjutsu/restyle/v1.0', false), true)
assert.equal(isWorkflow('marketing-studio/video', false), true)
assert.equal(isWorkflow('soul-id', false), true)
assert.equal(isWorkflow('kling-video/v3.0/pro/text-to-video', false), false)
assert.equal(isWorkflow('anything', true), true)
assert.equal(canonicalId('higgsfield-ai/soul/v2/standard'), 'soul-v2-standard')
assert.equal(canonicalId('higgsfield/genjutsu-light/motion-transfer/v1.0'), 'genjutsu-light-motion-transfer-v1-0')
assert.ok(modesFor('kling-video/v3.0/pro/image-to-video', 'video').includes('image_to_video'))

assert.deepEqual(propertyFromDetail('resolution', "resolution: '__probe__' is not one of ['720p', '480p', '1080p']"), {
  type: 'string',
  enum: ['720p', '480p', '1080p'],
})
assert.deepEqual(propertyFromDetail('duration', "duration: '__probe__' is not one of [5, 10]"), { type: 'integer', enum: [5, 10] })
assert.deepEqual(propertyFromDetail('prompt', "prompt: 12345 is not of type 'string'"), { type: 'string' })
assert.deepEqual(propertyFromDetail('batch_size', "batch_size: '__probe__' is not of type 'integer'"), { type: 'integer' })
assert.equal(propertyFromDetail('resolution', "image_urls: 'x' is a required property"), null, 'error about another field')
const genjutsuLight = byId.get('genjutsu-light-motion-transfer-v1-0')!
assert.ok(genjutsuLight.input_schema?.properties?.resolution?.enum?.includes('480p'), 'genjutsu-light resolution is routed, not dropped')

const video = higgsfieldReferenceBody({
  type: 'video',
  input_schema: { required: ['prompt'], properties: { prompt: { type: 'string' }, duration: { type: 'integer', enum: [4, 8, 12] } } },
})
assert.deepEqual(video, { body: { prompt: 'a red square', duration: 4 }, toReference: 5 / 4 })

const ranged = higgsfieldReferenceBody({
  type: 'video',
  input_schema: { required: ['image_url'], properties: { image_url: { type: 'string' }, duration: { type: 'string', minimum: 3, maximum: 10 } } },
})
assert.equal(ranged?.body.duration, '5')
assert.equal(ranged?.toReference, 1)
assert.equal(typeof ranged?.body.image_url, 'string')

const clip = higgsfieldReferenceBody({
  type: 'video',
  input_schema: { required: ['video_url'], properties: { video_url: { type: 'string' }, resolution: { type: 'string' } } },
})
assert.equal(clip, null, 'clip-priced video has no 5 s reference body')

const image = higgsfieldReferenceBody({
  type: 'image',
  input_schema: { required: ['prompt'], properties: { prompt: { type: 'string' }, batch_size: { type: 'integer' } } },
})
assert.deepEqual(image, { body: { prompt: 'a red square', batch_size: 1 }, toReference: 1 })

assert.equal(
  higgsfieldReferenceBody({ type: 'image', input_schema: { required: ['draft_id'], properties: { draft_id: { type: 'string' } } } }),
  null,
  'unsampleable required field'
)

// Undocumented endpoint that needs "any one of" its media inputs (minimax H3 image-to-video).
const anyOf = await probeRequired('minimax/h3-lite/image-to-video', async (body) =>
  !('prompt' in body)
    ? { status: 400, json: { detail: "'prompt' is a required property" } }
    : 'image_url' in body
      ? { status: 200, json: { type: 'estimate', usd: '0.1' } }
      : { status: 400, json: { detail: ": {'prompt': 'a red square'} is not valid under any of the given schemas" } }
)
assert.deepEqual(anyOf, { required: ['prompt', 'image_url'], rejected: null })

for (const path of ['minimax/h3-lite/image-to-video', 'minimax/h3-highspeed/image-to-video']) {
  const route = higgsfieldRouteSchema(findHiggsfieldEntry(path)!)!
  const listed = listedRequest(route, 'video')
  assert.ok('body' in listed && typeof listed.body.image_url === 'string', `${path} list price asks with a photo`)
}

console.log('higgsfieldMap.selfcheck: ok')
