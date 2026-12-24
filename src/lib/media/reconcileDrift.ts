/**
 * Daily Fal usage vs ledger drift (Decision 9).
 * Pure helper — cron + selfcheck share this.
 */
export function driftPct(ledgerUsd: number, falUsageUsd: number): number | null {
  if (!(falUsageUsd > 0) || !Number.isFinite(falUsageUsd) || !Number.isFinite(ledgerUsd)) {
    return null
  }
  return Math.abs(falUsageUsd - ledgerUsd) / falUsageUsd
}

export type ManualCostRow = {
  vendor: string
  model_path: string
  tier_key: string
  cost_usd: number
  source: 'manual' | 'manual_estimate'
  valid_from: Date
}

const STALE_MANUAL_MS = 30 * 86_400_000

/** Active manual costs older than 30 days, and every manual_estimate row (r6 Decision 20). */
export function manualCostReport(rows: ManualCostRow[], nowMs: number) {
  const label = (r: ManualCostRow) => `${r.vendor} ${r.model_path} [${r.tier_key}] $${r.cost_usd}`
  return {
    stale: rows.filter((r) => nowMs - r.valid_from.getTime() > STALE_MANUAL_MS).map(label),
    estimates: rows.filter((r) => r.source === 'manual_estimate').map(label),
  }
}

/** Daily admin line listing every model hidden as needs_price. */
export function needsPriceAlert(ids: string[]): string | null {
  if (ids.length === 0) return null
  const waits = ids.length === 1 ? 'model waits' : 'models wait'
  return `${ids.length} ${waits} for an approved price (hidden as needs_price): ${ids.join(', ')}.`
}

export function driftExceedsThreshold(
  ledgerUsd: number,
  falUsageUsd: number,
  threshold = 0.05
): boolean {
  const pct = driftPct(ledgerUsd, falUsageUsd)
  return pct != null && pct > threshold
}
