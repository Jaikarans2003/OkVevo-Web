/**
 * Keepers extracted from rateCard.ts before B2 delete (Decision 2 cutover).
 * Live Fal pricing is the only meter source — see meterRawUsd in handleQueue.
 */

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

export type PriceSnapshot = {
  endpoint: string
  unit: string
  unitPrice: number
  source: 'live'
  fetchedAt: string
  rawUsd: number
}
