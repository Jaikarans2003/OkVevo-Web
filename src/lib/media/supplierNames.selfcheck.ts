/**
 * Supplier-name scan for API replies. Run: npx tsx src/lib/media/supplierNames.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { supplierNamesIn } from './supplierNames'

assert.deepEqual(supplierNamesIn({ url: 'https://v3.fal.media/a.png' }), ['fal'])
assert.deepEqual(supplierNamesIn({ fal_request_id: 'x' }), ['fal'])
assert.deepEqual(supplierNamesIn('Error from fal-ai/flux'), ['fal'])
assert.deepEqual(supplierNamesIn({ model: 'Higgsfield DoP' }), ['Higgsfield'])
assert.deepEqual(supplierNamesIn({ id: 'hf:soul' }), ['hf:'])
assert.deepEqual(supplierNamesIn('https://d1.cloudfront.net/x.mp4'), ['cloudfront'])
assert.deepEqual(supplierNamesIn('https://b.s3.amazonaws.com/x'), ['amazonaws'])
assert.deepEqual(supplierNamesIn({ ok: false, mode: 'default', final: true, refusal: 'no' }), [], 'ordinary words are not supplier names')
assert.deepEqual(supplierNamesIn({ url: 'https://storage.okvevo.test/media-outputs/r/0.mp4' }), [])

console.log('supplierNames.selfcheck ok')
