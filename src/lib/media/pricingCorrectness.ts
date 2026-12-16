/**
 * Pricing-correctness gate: OkVevo quote credits must equal
 * vendor estimate USD × MARGIN (via creditsFromUsd).
 */
import { creditsFromUsd, MARGIN } from '@/lib/gateway/pricing'

export type PricingFixture = {
  modelId: string
  vendorEstimateUsd: number
  /** Expected customer credits after MARGIN. */
  expectedCredits: number
}

/** Compute OkVevo credits from a vendor USD estimate. */
export function creditsFromVendorEstimate(vendorEstimateUsd: number): number {
  return creditsFromUsd(vendorEstimateUsd * MARGIN).credits
}

/**
 * Assert fixture: expectedCredits === creditsFromVendorEstimate(vendorEstimateUsd).
 * Throws on mismatch (blocks PR / smoke).
 */
export function assertPricingCorrectness(fixture: PricingFixture): void {
  const got = creditsFromVendorEstimate(fixture.vendorEstimateUsd)
  if (got !== fixture.expectedCredits) {
    throw new Error(
      `pricing-correctness failed for ${fixture.modelId}: ` +
        `vendor $${fixture.vendorEstimateUsd} × MARGIN ${MARGIN} → ${got} credits, ` +
        `expected ${fixture.expectedCredits}`
    )
  }
}
