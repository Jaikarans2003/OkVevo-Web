/**
 * Vendor interface: shape, resend safety, result mapping, and the vendor-name guard.
 * Run: npx tsx src/lib/media/vendors/vendors.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { vendorBranchLines } from '../../../../scripts/check-vendor-names.mjs'

import { mediaVendor, vendorOfSnapshot, vendors } from './index'

process.env.FAL_KEY ??= 'selfcheck-key'
process.env.HF_API_KEY_ID ??= 'selfcheck-id'
process.env.HF_API_KEY_SECRET ??= 'selfcheck-secret'

const METHODS = ['listModels', 'estimateCost', 'submit', 'getResult', 'cancel', 'cancelAndConfirm', 'readWebhook'] as const
for (const [name, v] of Object.entries(vendors)) {
  assert.equal(v.name, name)
  for (const m of METHODS) assert.equal(typeof v[m], 'function', `${name}.${m}`)
}
assert.equal(vendors.higgsfield.resendSafe, true)
assert.equal(vendors.fal.resendSafe, false)
assert.equal(vendors.higgsfield.quoteIsFinal, true)
assert.equal(vendors.fal.quoteIsFinal, false)
assert.equal(vendors.higgsfield.settleKey, 'hold')
assert.equal(vendors.fal.settleKey, 'vendorRequest')
assert.equal(mediaVendor('fal'), vendors.fal)
assert.equal(mediaVendor('replicate'), undefined)
assert.equal(vendorOfSnapshot({ media: { vendor: 'higgsfield' } }), 'higgsfield')
assert.equal(vendorOfSnapshot(undefined), 'fal')

// Fetch stub: url → reply. Records every call.
const calls: string[] = []
let replies: Record<string, { status?: number; json: unknown }> = {}
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input)
  calls.push(`${init?.method ?? 'GET'} ${url}`)
  const r = replies[url]
  if (!r) throw new Error(`unexpected fetch ${url}`)
  return new Response(JSON.stringify(r.json), { status: r.status ?? 200 })
}) as typeof fetch

const FAL_STATUS = 'https://queue.fal.run/x/requests/1/status'
const FAL_RESPONSE = 'https://queue.fal.run/x/requests/1'
const FAL_CANCEL = 'https://queue.fal.run/x/requests/1/cancel'
const HF_STATUS = 'https://platform.higgsfield.ai/requests/1/status'
const HF_CANCEL = 'https://platform.higgsfield.ai/requests/1/cancel'

// fal: COMPLETED → file comes from response_url.
replies = {
  [FAL_STATUS]: { json: { status: 'COMPLETED', response_url: FAL_RESPONSE } },
  [FAL_RESPONSE]: { json: { images: [{ url: 'https://v3.fal.media/a.png' }] } },
}
assert.deepEqual(await vendors.fal.getResult(FAL_STATUS), {
  state: 'success',
  payload: { images: [{ url: 'https://v3.fal.media/a.png' }] },
})
// fal: a finished job's result address decides (checkJob in timer.ts applies the times).
for (const [status, state, trouble] of [
  [503, 'pending', 'result_error'],
  [401, 'pending', 'key_refused'],
  [403, 'pending', 'key_refused'],
  [408, 'pending', undefined],
  [429, 'pending', undefined],
  [400, 'failed', undefined],
  [404, 'failed', undefined],
  [410, 'failed', undefined],
  [422, 'failed', undefined],
] as const) {
  replies[FAL_RESPONSE] = { status, json: { detail: [{ type: 'x', msg: 'why', input: 'the user words' }] } }
  const r = await vendors.fal.getResult(FAL_STATUS)
  assert.deepEqual([r.state, r.trouble], [state, trouble], `result ${status}`)
  if (state === 'failed') assert.deepEqual(r.payload, { detail: [{ type: 'x', msg: 'why' }] }, 'the echoed input is dropped')
}
// Trouble on the status address decides nothing.
for (const v of [vendors.fal, vendors.higgsfield]) {
  const at = v === vendors.fal ? FAL_STATUS : HF_STATUS
  for (const [status, trouble] of [[401, 'key_refused'], [403, 'key_refused'], [408, undefined], [429, undefined], [500, undefined]] as const) {
    replies = { [at]: { status, json: { detail: 'no' } } }
    const r = await v.getResult(at)
    assert.deepEqual([r.state, r.trouble], ['pending', trouble], `${v.name} status ${status}`)
  }
}
replies = { [HF_STATUS]: { status: 404, json: { detail: 'Request not found' } } }
assert.equal((await vendors.higgsfield.getResult(HF_STATUS)).state, 'failed', 'Higgsfield no longer knows the job')
replies = { [FAL_STATUS]: { json: { status: 'ERROR', error: 'boom' } } }
assert.deepEqual(await vendors.fal.getResult(FAL_STATUS), { state: 'failed', payload: { status: 'ERROR', error: 'boom' } })
replies = { [FAL_STATUS]: { json: { status: 'IN_PROGRESS' } } }
assert.equal((await vendors.fal.getResult(FAL_STATUS)).state, 'pending')

// Higgsfield: nsfw is a failure, queued is pending.
replies = { [HF_STATUS]: { json: { status: 'nsfw' } } }
assert.equal((await vendors.higgsfield.getResult(HF_STATUS)).state, 'failed')
replies = { [HF_STATUS]: { json: { status: 'queued' } } }
assert.equal((await vendors.higgsfield.getResult(HF_STATUS)).state, 'pending')
replies = { [HF_STATUS]: { json: { status: 'completed', video: { url: 'v' } } } }
assert.deepEqual(await vendors.higgsfield.getResult(HF_STATUS), {
  state: 'success',
  payload: { status: 'completed', video: { url: 'v' } },
})

// cancelAndConfirm: true only once the vendor reports the job failed.
calls.length = 0
replies = { [HF_CANCEL]: { json: {} }, [HF_STATUS]: { json: { status: 'canceled' } } }
assert.equal(await vendors.higgsfield.cancelAndConfirm(HF_CANCEL, HF_STATUS), true)
assert.deepEqual(calls, [`POST ${HF_CANCEL}`, `GET ${HF_STATUS}`])
replies[HF_STATUS] = { json: { status: 'in_progress' } }
assert.equal(await vendors.higgsfield.cancelAndConfirm(HF_CANCEL, HF_STATUS), false)
calls.length = 0
replies = { [FAL_CANCEL]: { json: {} }, [FAL_STATUS]: { json: { status: 'CANCELLED' } } }
assert.equal(await vendors.fal.cancelAndConfirm(FAL_CANCEL, FAL_STATUS), true)
assert.deepEqual(calls, [`PUT ${FAL_CANCEL}`, `GET ${FAL_STATUS}`])
assert.equal(await vendors.fal.cancelAndConfirm(FAL_CANCEL, ''), false)

// Higgsfield webhook: signed delivery → state; bad signature refused; bad JSON 400.
process.env.HF_WEBHOOK_SECRET = `whsec_${Buffer.from('selfcheck-webhook').toString('base64')}`
const hfHook = (body: string, sign = true) => {
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', Buffer.from('selfcheck-webhook'))
    .update(`msg_1.${ts}.${body}`)
    .digest('base64')
  const headers = new Headers({ 'webhook-id': 'msg_1', 'webhook-timestamp': ts, 'webhook-signature': `v1,${sign ? sig : 'AAAA'}` })
  return vendors.higgsfield.readWebhook(headers, Buffer.from(body))
}
assert.deepEqual(await hfHook(JSON.stringify({ request_id: ' r1 ', status: 'NSFW' })), {
  ok: true,
  requestId: 'r1',
  state: 'failed',
  payload: undefined,
  failureDetail: 'nsfw',
})
assert.equal(((await hfHook(JSON.stringify({ request_id: 'r1', status: 'completed', payload: 1 }))) as { state: string }).state, 'success')
assert.equal(((await hfHook(JSON.stringify({ request_id: 'r1', status: 'in_progress' }))) as { state: string }).state, 'pending')
assert.deepEqual(await hfHook('{}', false), { ok: false, status: 401, error: 'invalid webhook signature' })
assert.deepEqual(await hfHook('not json'), { ok: false, status: 400, error: 'invalid json' })

// Vendor-name guard: branches outside vendors/ fail, job categories and SQL do not.
assert.deepEqual(
  vendorBranchLines(
    [
      "if (vendor === 'fal') x()",
      "const hf = job.vendor !== 'higgsfield'",
      "if (snap?.media?.vendor === 'higgsfield') y()",
      "if (jobVendor(job) === 'higgsfield') w()",
      "provider: 'fal',",
      "if (cp.phase === 'hf') z()",
      "where vendor = 'higgsfield'",
    ].join('\n')
  ),
  [1, 2, 3, 4]
)

console.log('vendors.selfcheck ok')
