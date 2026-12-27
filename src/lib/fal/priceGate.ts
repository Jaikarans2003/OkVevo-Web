/**
 * Keepers extracted from rateCard.ts before B2 delete (Decision 2 cutover).
 * Live Fal pricing is the only meter source — see meterRawUsd in handleQueue.
 */

import type { PriceRecord } from '@/lib/media/usage'
import type { Vendor } from '@/lib/media/vendors'

export const MAX_JOB_CREDITS = 70_000
export const QUOTE_TTL_MS = 15 * 60 * 1000

export type SubmitPriceGate = 'ok' | 'price_exceeded' | 'approved_required'

/**
 * Pure approval gate for submit, evaluated BEFORE any reserve so a refusal
 * can never leave a hold.
 */
export function submitPriceGate(
  estimated: number,
  approved: number | null,
  runId: string,
  requireApproved = true
): SubmitPriceGate {
  if (!runId) return 'approved_required'
  if (requireApproved && approved == null) return 'approved_required'
  if (approved != null && estimated > approved) return 'price_exceeded'
  return 'ok'
}

export type MediaContext = {
  videos: Array<{ seconds?: number }>
  audios: Array<{ seconds?: number }>
  images: Array<{ width?: number; height?: number }>
}

export const EMPTY_MEDIA: MediaContext = { videos: [], audios: [], images: [] }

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
