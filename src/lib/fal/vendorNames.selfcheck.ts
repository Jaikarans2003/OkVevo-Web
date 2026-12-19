import assert from 'node:assert/strict'

import {
  canonicalModelIdFromFalEndpoint,
  stripMediaVendorNames,
} from '../media/vendorNames.ts'

assert.equal(stripMediaVendorNames('Queued on fal.ai'), 'Queued on OkVevo')
assert.equal(stripMediaVendorNames('Higgsfield Cinema'), 'OkVevo Cinema')
assert.equal(canonicalModelIdFromFalEndpoint('fal-ai/flux-2/klein/9b'), 'flux-2-klein-9b')
assert.equal(stripMediaVendorNames('Google Imagen'), 'Google Imagen')

console.log('vendorNames.selfcheck: ok')
