/**
 * B5 fallback matrix (CI: pick up via media path; also mirrored under fal/).
 * Run: npx tsx src/lib/media/fallback.selfcheck.ts
 */
import assert from 'node:assert/strict'

import {
  classifyVendorFailure,
  contentBlockedResult,
  isFallbackEligibleHttp,
} from './fallback.ts'

assert.equal(isFallbackEligibleHttp(429), true)
assert.equal(isFallbackEligibleHttp(500), true)
assert.equal(isFallbackEligibleHttp(401), true)
assert.equal(isFallbackEligibleHttp(400), false)
assert.equal(isFallbackEligibleHttp(422), false)

assert.equal(classifyVendorFailure({ status: 400 }).fallback, false)
assert.equal(classifyVendorFailure({ status: 422 }).fallback, false)
assert.equal(classifyVendorFailure({ userCancel: true }).fallback, false)
assert.equal(classifyVendorFailure({ okvevoLimit: 'credits' }).fallback, false)
assert.equal(classifyVendorFailure({ status: 429 }).fallback, true)
assert.equal(classifyVendorFailure({ contentModeration: true }).reason, 'content_moderation')
assert.equal(classifyVendorFailure({ terminalFailed: true }).fallback, true)

assert.equal(contentBlockedResult(true), 'content_blocked')
assert.equal(contentBlockedResult(false), null)

console.log('fallback.selfcheck: ok')
