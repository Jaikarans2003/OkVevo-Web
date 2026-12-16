/**
 * Route price source order (plan r5). First source that works wins.
 * 1 estimate (exact input) → 2 unambiguous unit × quantity → 3 historical
 * → 4 manual → 5 needs_price.
 * "units" and the literal unit "1" are never treated as one image.
 */

export type PriceSourceName = 'estimate' | 'unit_quantity' | 'historical' | 'manual'
export type PriceCertainty = 'exact' | 'historical' | 'manual'

export type ManualPrice = {
  unit: string
  unitPrice: number
  currency?: string
  source?: string
  setBy?: string
  setAt?: string
  notes?: string
}

export type PriceAttempt = {
  estimateUsd?: number | null
  unit?: string | null
  unitPrice?: number | null
  /** From quantity.ts. Only consulted when the unit is unambiguous. */
  quantity?: number | null
  historicalUsd?: number | null
  manual?: ManualPrice | null
}

export type ResolvedPrice = {
  source: PriceSourceName
  certainty: PriceCertainty
  /** Vendor USD for the reference or live request. Historical/manual variable quotes use this as `low`. */
  usd: number
  variable: boolean
  unit: string
}

const UNAMBIGUOUS = new Set([
  'image',
  'images',
  'megapixel',
  'megapixels',
  'processed megapixel',
  'processed megapixels',
  'second',
  'seconds',
  'minute',
  'minutes',
  'video',
  'videos',
  'frame',
  'frames',
  'input seconds',
])

export function unitIsUnambiguous(unit: string | null | undefined): boolean {
  if (!unit) return false
  const u = unit.trim().toLowerCase()
  if (UNAMBIGUOUS.has(u)) return true
  return /^\d+\s*frames$/.test(u)
}

export function referenceArgs(type: 'image' | 'video'): Record<string, unknown> {
  if (type === 'video') {
    return { prompt: 'a red square', duration: 5, num_frames: 121 }
  }
  return { prompt: 'a red square', num_images: 1, image_size: 'square_hd' }
}

/** Ours vs Fal historical. True when more than 3× above or below. */
export function priceMismatch(ours: number, historical: number): boolean {
  if (!(ours > 0) || !(historical > 0)) return false
  const ratio = ours / historical
  return ratio > 3 || ratio < 1 / 3
}

export function manualPriceNeedsReview(setAtIso: string, now = new Date()): boolean {
  const t = Date.parse(setAtIso)
  if (!Number.isFinite(t)) return true
  return now.getTime() - t > 30 * 24 * 60 * 60 * 1000
}

export function resolveRoutePrice(attempt: PriceAttempt): ResolvedPrice | null {
  if (attempt.estimateUsd != null && attempt.estimateUsd > 0) {
    return {
      source: 'estimate',
      certainty: 'exact',
      usd: attempt.estimateUsd,
      variable: false,
      unit: 'request',
    }
  }

  const unit = attempt.unit?.trim() ?? ''
  if (
    unit &&
    unitIsUnambiguous(unit) &&
    attempt.unitPrice != null &&
    attempt.unitPrice > 0 &&
    attempt.quantity != null &&
    attempt.quantity > 0
  ) {
    return {
      source: 'unit_quantity',
      certainty: 'exact',
      usd: attempt.unitPrice * attempt.quantity,
      variable: false,
      unit,
    }
  }

  if (attempt.historicalUsd != null && attempt.historicalUsd > 0) {
    return {
      source: 'historical',
      certainty: 'historical',
      usd: attempt.historicalUsd,
      variable: true,
      unit: unit || 'call',
    }
  }

  const manual = attempt.manual
  if (manual && manual.unitPrice > 0 && manual.unit.trim()) {
    const qty =
      unitIsUnambiguous(manual.unit) && attempt.quantity != null && attempt.quantity > 0
        ? attempt.quantity
        : 1
    return {
      source: 'manual',
      certainty: 'manual',
      usd: manual.unitPrice * qty,
      variable: !unitIsUnambiguous(manual.unit),
      unit: manual.unit,
    }
  }

  return null
}
