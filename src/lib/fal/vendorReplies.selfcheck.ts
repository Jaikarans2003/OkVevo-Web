/**
 * How fal's estimate answer and our queue address are read.
 * Run: npx tsx src/lib/fal/vendorReplies.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { parseFalItemEstimate } from './client'
import { parseFalQueuePath } from './queuePath'

assert.deepEqual(
  parseFalItemEstimate({
    status: 'complete',
    confidence: 'exact',
    cost_subtotal: '0.50',
    percent_discount: '50',
    cost_total: '0.25',
  }),
  { costUsd: 0.25, listUsd: 0.5, percentDiscount: 50, confidence: 'exact' }
)
assert.equal(
  parseFalItemEstimate({ status: 'complete', confidence: 'approximate', cost_total: 0.1 })?.listUsd,
  0.1,
  'approximate accepted; list falls back to cost'
)
assert.equal(parseFalItemEstimate({ status: 'partial', confidence: 'exact', cost_total: 1 }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', confidence: 'unavailable', cost_total: 1 }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', confidence: 'exact', cost_total: '0' }), null)
assert.equal(parseFalItemEstimate({ status: 'complete', error: 'not_supported', cost_total: 1 }, 'exact'), null)
assert.equal(parseFalItemEstimate(undefined), null)
assert.equal(
  parseFalItemEstimate(
    { status: 'complete', cost_total: '0.25', per_request: { confidence: 'exact' } },
    'unavailable'
  )?.costUsd,
  0.25,
  'one unpriceable item in the batch must not blank the others'
)

const submit = parseFalQueuePath(['fal-ai', 'flux-2', 'klein', '9b'])
assert.deepEqual(submit, { kind: 'submit', endpoint: 'fal-ai/flux-2/klein/9b' })
const status = parseFalQueuePath([
  'fal-ai',
  'flux-2',
  'klein',
  '9b',
  'requests',
  'req-1',
  'status',
])
assert.equal(status.kind, 'status')
assert.equal(status.requestId, 'req-1')
assert.equal(status.endpoint, 'fal-ai/flux-2/klein/9b')

assert.equal(parseFalQueuePath(['a', 'b', 'requests', 'r']).kind, 'response')
assert.equal(parseFalQueuePath(['a', 'b', 'requests', 'r', 'cancel']).kind, 'cancel')
for (const bad of [[], ['a', 'requests'], ['a', 'requests', 'r', 'other']]) assert.throws(() => parseFalQueuePath(bad))

console.log('vendorReplies.selfcheck: ok')
