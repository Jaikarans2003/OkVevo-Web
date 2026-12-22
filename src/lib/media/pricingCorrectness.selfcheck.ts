/**
 * Run: npx tsx src/lib/media/pricingCorrectness.selfcheck.ts
 * CI picks up via drama-selfchecks glob? Path is src/lib/media/ — plan says
 * src/lib/fal/*.selfcheck.ts OR ledgercheck. Put a twin under fal/ that re-exports
 * OR rely on ledgercheck. Prefer fal path for CI glob without workflow edits.
 */
import assert from 'node:assert/strict'

import { creditsFromUsd, MARGIN } from '@/lib/gateway/pricing'

import {
  assertPricingCorrectness,
  creditsFromVendorEstimate,
} from './pricingCorrectness.ts'

assert.equal(MARGIN, 2.0)

const vendorUsd = 0.04
const expected = creditsFromUsd(vendorUsd * MARGIN).credits
assert.equal(creditsFromVendorEstimate(vendorUsd), expected)

assertPricingCorrectness({
  modelId: 'fixture-image',
  vendorEstimateUsd: vendorUsd,
  expectedCredits: expected,
})

assert.throws(
  () =>
    assertPricingCorrectness({
      modelId: 'fixture-bad',
      vendorEstimateUsd: 0.04,
      expectedCredits: expected + 1,
    }),
  /pricing-correctness failed/
)

console.log('pricingCorrectness.selfcheck: ok')
