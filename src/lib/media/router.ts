/**
 * Route selection for media jobs (B5).
 * Preference while FAL_TAGGED_BILLING_ENABLED=false: exact quote (HF) over Fal estimate.
 * Tie within 1% → RNG seeded by run_id.
 */
import { createHash } from 'node:crypto'

export type PriceCertainty = 'exact' | 'historical' | 'manual'

export type MediaRouteCandidate = {
  vendor: 'fal' | 'higgsfield'
  vendorModelId: string
  /** Vendor raw USD for this request (before margin). */
  rawUsd: number
  /** True when quote is exact (fixed unit or Higgsfield /estimate). */
  exactQuote: boolean
  /** exact > historical > manual, then cheapest. */
  certainty: PriceCertainty
}

const BREAKER_FAIL_LIMIT = 3
const BREAKER_WINDOW_MS = 5 * 60_000
const BREAKER_HALF_OPEN_MS = 60_000

type BreakerState = {
  fails: number[]
  openUntil: number
}

const breakers = new Map<string, BreakerState>()

function breakerKey(vendor: string, modelId: string): string {
  return `${vendor}:${modelId}`
}

export function circuitIsOpen(vendor: string, modelId: string, nowMs = Date.now()): boolean {
  const b = breakers.get(breakerKey(vendor, modelId))
  if (!b) return false
  if (b.openUntil > nowMs) return true
  return false
}

export function recordRouteFailure(vendor: string, modelId: string, nowMs = Date.now()): void {
  const key = breakerKey(vendor, modelId)
  const b = breakers.get(key) ?? { fails: [], openUntil: 0 }
  b.fails = b.fails.filter((t) => nowMs - t < BREAKER_WINDOW_MS)
  b.fails.push(nowMs)
  if (b.fails.length >= BREAKER_FAIL_LIMIT) {
    b.openUntil = nowMs + BREAKER_HALF_OPEN_MS
    b.fails = []
  }
  breakers.set(key, b)
}

export function recordRouteSuccess(vendor: string, modelId: string): void {
  breakers.delete(breakerKey(vendor, modelId))
}

/** Test-only reset. */
export function resetCircuitBreakers(): void {
  breakers.clear()
}

function seededUnit(runId: string): number {
  const h = createHash('sha256').update(runId).digest()
  return h.readUInt32BE(0) / 0xffffffff
}

/**
 * Order candidates for attempt. Filters open breakers.
 * Returns empty when none available.
 */
export function orderRoutes(
  candidates: MediaRouteCandidate[],
  opts: { runId: string; modelId: string; taggedBilling?: boolean; nowMs?: number }
): MediaRouteCandidate[] {
  const nowMs = opts.nowMs ?? Date.now()
  const open = candidates.filter((c) => !circuitIsOpen(c.vendor, opts.modelId, nowMs))
  if (open.length === 0) return []

  const certaintyRank: Record<PriceCertainty, number> = { exact: 0, historical: 1, manual: 2 }
  const sorted = [...open].sort((a, b) => {
    const byCertainty = certaintyRank[a.certainty] - certaintyRank[b.certainty]
    if (byCertainty !== 0) return byCertainty
    const diff = a.rawUsd - b.rawUsd
    if (Math.abs(diff) / Math.max(a.rawUsd, b.rawUsd, 1e-9) <= 0.01) {
      return seededUnit(opts.runId) < 0.5 ? -1 : 1
    }
    return diff
  })
  return sorted
}
