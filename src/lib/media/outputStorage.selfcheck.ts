/**
 * Output URL extraction + path shape (no network).
 * Run: npx tsx src/lib/media/outputStorage.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { extractOutputUrls, MEDIA_OUTPUT_PREFIX, MEDIA_SIGNED_URL_TTL_MS } from './outputStorage.ts'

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

const src = readFileSync(path.join(import.meta.dirname, 'outputStorage.ts'), 'utf8')
assert.ok(src.includes("action: 'read'"))
assert.ok(src.includes('MEDIA_SIGNED_URL_TTL_MS'))

console.log('outputStorage.selfcheck: ok')
