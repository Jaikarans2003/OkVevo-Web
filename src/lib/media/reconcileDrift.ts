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

export function driftExceedsThreshold(
  ledgerUsd: number,
  falUsageUsd: number,
  threshold = 0.05
): boolean {
  const pct = driftPct(ledgerUsd, falUsageUsd)
  return pct != null && pct > threshold
}
