/** Job price limits and the price kept with a hold. */

import type { PriceRecord } from '@/lib/media/usage'
import type { Vendor } from '@/lib/media/vendors'

export const MAX_JOB_CREDITS = 70_000
export const QUOTE_TTL_MS = 15 * 60 * 1000

/** Media route quote fields carried from submit to media_jobs and capture. */
export type MediaQuoteSnapshot = {
  modelId: string
  vendor: Vendor
  tierKey: string
  vendorCostUsd: number
  costSource: string
  costRowId: string | null
  settingsRowId: string
  promotionId: string | null
  percentOffApplied: number
  priceCredits: number
  holdCredits: number
  price?: PriceRecord
}

export type PriceSnapshot = {
  endpoint: string
  unit: string
  unitPrice: number
  source: 'live' | 'media_quote'
  fetchedAt: string
  rawUsd: number
  media?: MediaQuoteSnapshot
}

/** Notional margin from credits charged (1000 credits = $1) vs Fal USD. */
export function realizedMargin(falBilledUsd: number, creditsCharged: number): number | null {
  if (!(creditsCharged > 0) || !Number.isFinite(falBilledUsd)) return null
  const notionalRevenue = creditsCharged / 1000
  if (!(notionalRevenue > 0)) return null
  return 1 - falBilledUsd / notionalRevenue
}
