/** The shape of a quote (made in priceQuote.ts), what a hold keeps of it, and its errors. */
import type { PriceSnapshot } from '@/lib/fal/priceGate'

import { mediaErrorBody, mediaErrorStatus, type MediaErrorCode } from './errors'
import type { PriceRecord } from './usage'
import type { Vendor } from './vendors'

export type CostSource = 'live' | 'api' | 'manual' | 'manual_estimate' | 'price_table'

export type RoutePrice = {
  vendor: Vendor
  vendorModelId: string
  tierKey: string
  vendorCostUsd: number
  /** Vendor price before any vendor sale, for the same settings (the list re-prices from it). */
  listUsd: number
  costSource: CostSource
  costRowId: string | null
  settingsRowId: string
  promotionId: string | null
  percentOffApplied: number
  priceCredits: number
  floorApplied: boolean
  /** Priced from media_prices: the lines and units, for the charge after the run. */
  price?: PriceRecord
}

/** A priced route plus the body that route receives and the settings it uses, in OkVevo names. */
export type QuoteCandidate = RoutePrice & { args: Record<string, unknown>; settings: Record<string, unknown>; upTo?: true }

export type MediaQuoteResult = {
  modelId: string
  /** Approval number = hold = highest candidate-route quote. */
  holdCredits: number
  creditsMin: number
  creditsMax: number
  /** Settings the first vendor uses, defaults included (OkVevo names). */
  settings: Record<string, unknown>
  message: string
  chosen: QuoteCandidate
  /** Cheapest first (attempt order). */
  candidates: QuoteCandidate[]
  /** Body for the chosen route. */
  vendorArgs: Record<string, unknown>
  /** The client's request after normalization: one hash for every spelling. */
  request: Record<string, unknown>
  /** The user is asked in every mode (a trained character). */
  alwaysAsk?: boolean
}

export function mediaQuoteSnapshot(q: MediaQuoteResult, c: RoutePrice = q.chosen): PriceSnapshot {
  return {
    endpoint: c.vendorModelId,
    unit: 'request',
    unitPrice: c.vendorCostUsd,
    source: 'media_quote',
    fetchedAt: new Date().toISOString(),
    rawUsd: c.vendorCostUsd,
    media: {
      modelId: q.modelId,
      vendor: c.vendor,
      tierKey: c.tierKey,
      vendorCostUsd: c.vendorCostUsd,
      costSource: c.costSource,
      costRowId: c.costRowId,
      settingsRowId: c.settingsRowId,
      promotionId: c.promotionId,
      percentOffApplied: c.percentOffApplied,
      priceCredits: c.priceCredits,
      holdCredits: q.holdCredits,
      ...(c.price ? { price: c.price } : {}),
    },
  }
}

/** The routes that cost at most `credits`; the hold drops to the dearest of them. Null when none does. */
export function quoteWithin(q: MediaQuoteResult, credits: number): MediaQuoteResult | null {
  const candidates = q.candidates.filter((c) => c.priceCredits <= credits)
  const chosen = candidates[0]
  if (!chosen) return null
  const all = candidates.map((c) => c.priceCredits)
  return {
    ...q,
    holdCredits: Math.max(...all),
    creditsMin: Math.min(...all),
    creditsMax: Math.max(...all),
    settings: chosen.settings,
    chosen,
    candidates,
    vendorArgs: chosen.args,
  }
}

export type MediaQuoteError = { error: string; status: number; body?: ReturnType<typeof mediaErrorBody> }

export const UNPINNED_LINK_ERROR =
  'Videos and audio must be files uploaded through OkVevo or earlier OkVevo results. Upload other files first.'

export function coded(code: MediaErrorCode, extra?: Parameters<typeof mediaErrorBody>[1]): MediaQuoteError {
  const body = mediaErrorBody(code, extra)
  return { error: body.error.message, status: mediaErrorStatus(code), body }
}
