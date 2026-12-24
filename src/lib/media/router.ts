/**
 * Route selection for media jobs (B5, r6 Decision 3).
 * Price certainty first (live estimate > manual > manual_estimate), then
 * cheapest credits. Tie within 1% → RNG seeded by run_id.
 */
import { createHash } from 'node:crypto'

import type { Vendor } from './vendors'

export type PriceCertainty = 'live' | 'manual' | 'manual_estimate'

export type MediaRouteCandidate = {
  vendor: Vendor
  vendorModelId: string
  /** Credits this route would charge (resolve_media_price). */
  priceCredits: number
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
  opts: { runId: string; modelId: string; nowMs?: number }
): MediaRouteCandidate[] {
  const nowMs = opts.nowMs ?? Date.now()
  const open = candidates.filter((c) => !circuitIsOpen(c.vendor, opts.modelId, nowMs))
  if (open.length === 0) return []

  const certaintyRank: Record<PriceCertainty, number> = { live: 0, manual: 1, manual_estimate: 2 }
  const sorted = [...open].sort((a, b) => {
    const byCertainty = certaintyRank[a.certainty] - certaintyRank[b.certainty]
    if (byCertainty !== 0) return byCertainty
    const diff = a.priceCredits - b.priceCredits
    if (Math.abs(diff) / Math.max(a.priceCredits, b.priceCredits, 1e-9) <= 0.01) {
      return seededUnit(opts.runId) < 0.5 ? -1 : 1
    }
    return diff
  })
  return sorted
}
