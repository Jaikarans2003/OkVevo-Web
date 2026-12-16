/**
 * Higgsfield client auth shape + combined-key guard (no live network).
 * Run: npx tsx src/lib/media/higgsfieldClient.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { higgsfieldAuthHeader, higgsfieldConfigured, HiggsfieldConfigError } from './higgsfieldClient.ts'

const src = readFileSync(path.join(import.meta.dirname, 'higgsfieldClient.ts'), 'utf8')
assert.ok(src.includes('Authorization: auth') || src.includes('Authorization: `Key'))
assert.ok(src.includes('/estimate/'))
assert.ok(!src.includes('hf-api-key'), 'legacy hf-api-key fallback must be removed')
assert.ok(!src.includes('hf-secret'), 'legacy hf-secret fallback must be removed')
assert.ok(src.includes('combined id:secret') || src.includes("secret.includes(':')"))

const map = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'higgsfield-map.json'), 'utf8')
) as Array<{ rest_model_path: string | null; kind: string }>
assert.ok(Array.isArray(map) && map.length > 0)

const prevId = process.env.HF_API_KEY_ID
const prevSecret = process.env.HF_API_KEY_SECRET
delete process.env.HF_API_KEY_ID
delete process.env.HF_API_KEY_SECRET
assert.equal(higgsfieldConfigured(), false)

process.env.HF_API_KEY_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
process.env.HF_API_KEY_SECRET = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:not-a-real-secret'
assert.equal(higgsfieldConfigured(), false)
let threw = false
try {
  higgsfieldAuthHeader()
} catch (err) {
  threw = true
  assert.ok(err instanceof HiggsfieldConfigError)
  assert.match(String(err.message), /combined/i)
}
assert.equal(threw, true, 'combined secret must throw HiggsfieldConfigError')

process.env.HF_API_KEY_SECRET = 'only-the-secret-part'
assert.equal(higgsfieldConfigured(), true)
assert.match(higgsfieldAuthHeader(), /^Key [^:]+:only-the-secret-part$/)

if (prevId !== undefined) process.env.HF_API_KEY_ID = prevId
else delete process.env.HF_API_KEY_ID
if (prevSecret !== undefined) process.env.HF_API_KEY_SECRET = prevSecret
else delete process.env.HF_API_KEY_SECRET

console.log('higgsfieldClient.selfcheck: ok')
