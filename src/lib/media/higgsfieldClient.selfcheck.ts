/**
 * Higgsfield client URL/auth shape (no live network).
 * Run: npx tsx src/lib/media/higgsfieldClient.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { higgsfieldConfigured } from './higgsfieldClient.ts'

const src = readFileSync(path.join(import.meta.dirname, 'higgsfieldClient.ts'), 'utf8')
assert.ok(src.includes('Authorization: auth'), 'must send Authorization header')
assert.ok(src.includes('/estimate/'), 'must call /estimate/{path}')
assert.ok(src.includes('Key ${id}:${secret}') || src.includes('Key ${'), 'Key ID:SECRET shape')

const map = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'higgsfield-map.json'), 'utf8')
) as Array<{ rest_model_path: string | null; kind: string }>
assert.ok(Array.isArray(map) && map.length > 0, 'higgsfield-map must list candidates')
for (const row of map) {
  if (row.rest_model_path == null) continue
  assert.ok(!row.rest_model_path.startsWith('/'), 'paths are relative to api root')
  assert.ok(row.kind === 'model' || row.kind === 'workflow')
}

// Without secrets, configured is false (fail-closed for HF routes).
const prevId = process.env.HF_API_KEY_ID
const prevSecret = process.env.HF_API_KEY_SECRET
delete process.env.HF_API_KEY_ID
delete process.env.HF_API_KEY_SECRET
assert.equal(higgsfieldConfigured(), false)
if (prevId !== undefined) process.env.HF_API_KEY_ID = prevId
if (prevSecret !== undefined) process.env.HF_API_KEY_SECRET = prevSecret

console.log('higgsfieldClient.selfcheck: ok')
