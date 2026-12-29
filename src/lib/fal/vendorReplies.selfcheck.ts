/**
 * How fal's estimate answer and our queue address are read.
 * Run: npx tsx src/lib/fal/vendorReplies.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { parseFalItemEstimate } from './estimate'
import { parseFalQueuePath } from './queuePath'
import { vendors } from '@/lib/media/vendors'

process.env.FAL_KEY ??= 'selfcheck-key'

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
assert.deepEqual(
  parseFalItemEstimate({ status: 'complete', confidence: 'exact', cost_subtotal: '0.32', percent_discount: null, cost_total: null }),
  { costUsd: null, listUsd: 0.32, percentDiscount: null, confidence: 'exact' },
  'discount_unavailable: the full price still counts'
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

// fal cannot estimate this one, or its estimate fails: no answer, never a guess.
const ask = () => vendors.fal.estimateCost([{ model: 'x/y', args: { prompt: 'p' } }])
globalThis.fetch = async () => Response.json({ items: [{ index: 0, status: 'unavailable', error: { type: 'not_supported' }, cost_total: null }] })
assert.deepEqual(await ask(), [null])
globalThis.fetch = async () => new Response('down', { status: 503 })
assert.deepEqual(await ask(), [null])
// A unit price that never comes stops after its few seconds.
globalThis.fetch = ((_: unknown, init?: RequestInit) => new Promise((_ok, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch
const keepAlive = setInterval(() => {}, 1_000) // the timeout alone does not keep the process up
const t0 = Date.now()
assert.equal(await vendors.fal.basePrice!('x/y'), null)
assert.ok(Date.now() - t0 < 6_000, 'bounded')
clearInterval(keepAlive)

console.log('vendorReplies.selfcheck: ok')
