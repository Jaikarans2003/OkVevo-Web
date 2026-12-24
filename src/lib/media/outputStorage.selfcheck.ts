/**
 * Output URL extraction + path shape (no network).
 * Run: npx tsx src/lib/media/outputStorage.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { extractOutputUrls, MEDIA_OUTPUT_PREFIX, MEDIA_SIGNED_URL_TTL_MS, unknownOutputUrls } from './outputStorage.ts'

assert.equal(MEDIA_SIGNED_URL_TTL_MS, 15 * 60_000)
assert.equal(MEDIA_OUTPUT_PREFIX, 'media-outputs')

assert.deepEqual(
  extractOutputUrls({
    images: [{ url: 'https://cdn.example/a.png' }, { url: 'https://cdn.example/b.png' }],
  }),
  ['https://cdn.example/a.png', 'https://cdn.example/b.png']
)
assert.deepEqual(extractOutputUrls({ video: { url: 'https://cdn.example/v.mp4' } }), [
  'https://cdn.example/v.mp4',
])
assert.deepEqual(extractOutputUrls({ video_url: 'https://cdn.example/v2.mp4' }), [
  'https://cdn.example/v2.mp4',
])
assert.deepEqual(extractOutputUrls(null), [])

// Every result shape vendors use: upscalers ({ image: { url } }), video lists, single output objects.
assert.deepEqual(extractOutputUrls({ image: { url: 'https://cdn.example/up.png' } }), ['https://cdn.example/up.png'])
assert.deepEqual(extractOutputUrls({ videos: [{ url: 'https://cdn.example/a.mp4' }, 'https://cdn.example/b.mp4'] }), [
  'https://cdn.example/a.mp4',
  'https://cdn.example/b.mp4',
])
assert.deepEqual(extractOutputUrls({ output: { url: 'https://cdn.example/o.mp4' } }), ['https://cdn.example/o.mp4'])

// Inputs, previews and last frames are never results; neither are our own signed links.
const mixed = {
  video: { url: 'https://cdn.example/v.mp4' },
  thumbnail: { url: 'https://cdn.example/t.jpg' },
  last_frame: { url: 'https://cdn.example/last.png' },
  preview_image: 'https://cdn.example/p.png',
  input_image: { url: 'https://cdn.example/in.png' },
  image_url: 'https://cdn.example/echoed-input.png',
  okvevo_media_outputs: [{ signedUrl: 'https://signed.example/x' }],
}
assert.deepEqual(extractOutputUrls(mixed), ['https://cdn.example/v.mp4'])
assert.deepEqual(unknownOutputUrls(mixed), [])

// A link in a place we don't know is reported, so the job is held for a person rather than refunded.
assert.deepEqual(unknownOutputUrls({ result_file: { url: 'https://cdn.example/r.glb' } }), ['https://cdn.example/r.glb'])
assert.deepEqual(unknownOutputUrls({ images: [{ url: 'https://cdn.example/a.png' }] }), [])

const src = readFileSync(path.join(import.meta.dirname, 'outputStorage.ts'), 'utf8')
assert.ok(src.includes("action: 'read'"))
assert.ok(src.includes('MEDIA_SIGNED_URL_TTL_MS'))

console.log('outputStorage.selfcheck: ok')
