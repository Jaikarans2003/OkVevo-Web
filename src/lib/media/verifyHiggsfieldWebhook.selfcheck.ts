/**
 * Standard Webhooks verify vectors (no network).
 * Run: npx tsx src/lib/media/verifyHiggsfieldWebhook.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { verifyHiggsfieldWebhook } from './verifyHiggsfieldWebhook.ts'

const key = Buffer.from('test-hmac-key-bytes-here!!!!')
const whsec = `whsec_${key.toString('base64')}`
process.env.HF_WEBHOOK_SECRET = whsec

const id = 'msg_test_1'
const ts = String(Math.floor(Date.now() / 1000))
const body = Buffer.from('{"request_id":"r1","status":"completed"}', 'utf8')
const signed = `${id}.${ts}.${body.toString('utf8')}`
const sig = createHmac('sha256', key).update(signed, 'utf8').digest('base64')

const ok = verifyHiggsfieldWebhook(
  { id, timestamp: ts, signature: `v1,${sig}` },
  body
)
assert.equal(ok.ok, true)

const bad = verifyHiggsfieldWebhook(
  { id, timestamp: ts, signature: 'v1,AAAAAAAAAAAAAAAAAAAAAA==' },
  body
)
assert.equal(bad.ok, false)
if (!bad.ok) assert.equal(bad.status, 401)

const missing = verifyHiggsfieldWebhook(
  { id: null, timestamp: ts, signature: `v1,${sig}` },
  body
)
assert.equal(missing.ok, false)
if (!missing.ok) assert.equal(missing.status, 400)

const unsigned = verifyHiggsfieldWebhook(
  { id, timestamp: ts, signature: null },
  body
)
assert.equal(unsigned.ok, false)
if (!unsigned.ok) assert.equal(unsigned.status, 400)

delete process.env.HF_WEBHOOK_SECRET
const noSecret = verifyHiggsfieldWebhook(
  { id, timestamp: ts, signature: `v1,${sig}` },
  body
)
assert.equal(noSecret.ok, false)
if (!noSecret.ok) assert.equal(noSecret.status, 503)

console.log('verifyHiggsfieldWebhook.selfcheck: ok')
