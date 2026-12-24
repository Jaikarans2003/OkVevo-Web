/**
 * Source-clip billed seconds: rounding, documented trim, portal uploads only.
 * Run: npx tsx src/lib/media/sourceClip.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { billedSeconds, isClipPriced, sourceClipBilledSeconds, type UploadedClip } from './sourceClip'

assert.equal(billedSeconds(14.2, 'higgsfield/genjutsu/motion-transfer/v1.0'), 15)
assert.equal(billedSeconds(45, 'higgsfield/genjutsu/restyle/v1.0'), 30)
assert.equal(billedSeconds(45, 'higgsfield/genjutsu-light/motion-transfer/v1.0'), 45)

const clipSchema = { fields: { video_url: 'scalar', image_urls: 'array', resolution: 'scalar' } }
assert.equal(isClipPriced('higgsfield', clipSchema), true)
assert.equal(isClipPriced('higgsfield', { fields: { video_url: 'scalar', duration: 'scalar' } }), false)
assert.equal(isClipPriced('fal', clipSchema), false)
// fal routes whose free estimate ignores the attached clip's length (24 Dec probe, vendor page bills per minute of video).
assert.equal(isClipPriced('fal', clipSchema, 'fal-ai/sync-lipsync'), true)
assert.equal(isClipPriced('fal', clipSchema, 'fal-ai/sync-lipsync/v3'), true)
assert.equal(isClipPriced('fal', clipSchema, 'fal-ai/kling-video/o1/video-to-video/edit'), false, 'its estimate counts the clip')
assert.equal(isClipPriced('higgsfield', { fields: { prompt: 'scalar' } }), false)
assert.equal(isClipPriced('higgsfield', null), false)

const id = '0b6f9a52-1c1e-4d3a-9b9a-2f7a0c5e8d11'
const now = new Date()
const uploads: Record<string, UploadedClip> = {
  [id]: { kind: 'video', duration_seconds: 4.2, created_at: now },
  '11111111-1111-4111-8111-111111111111': { kind: 'image', duration_seconds: null, created_at: now },
  '22222222-2222-4222-8222-222222222222': { kind: 'video', duration_seconds: 9, created_at: new Date(Date.now() - 8 * 86_400_000) },
}
const lookup = async (k: string) => uploads[k] ?? null
const model = 'higgsfield/genjutsu-light/motion-transfer/v1.0'

assert.equal(await sourceClipBilledSeconds(`drama-upload://${id}`, model, lookup), 5)
assert.equal(await sourceClipBilledSeconds('drama-upload://11111111-1111-4111-8111-111111111111', model, lookup), null, 'image upload')
assert.equal(await sourceClipBilledSeconds('drama-upload://22222222-2222-4222-8222-222222222222', model, lookup), null, 'expired')
assert.equal(await sourceClipBilledSeconds('drama-upload://33333333-3333-4333-8333-333333333333', model, lookup), null, 'unknown')

let fetched = false
const spy = async () => {
  fetched = true
  return null
}
for (const ref of ['https://example.com/a.mp4', 'http://example.com/a.mp4', 'data:video/mp4;base64,AAAA', 'file:///etc/passwd', '/a.mp4', 42]) {
  assert.equal(await sourceClipBilledSeconds(ref, model, spy), null, String(ref))
}
assert.equal(fetched, false, 'remote links are refused without any lookup or fetch')

console.log('sourceClip.selfcheck: ok')
