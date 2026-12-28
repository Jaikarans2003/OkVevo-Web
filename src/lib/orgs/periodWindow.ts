import { addMonthsClamped } from '@/lib/billing/allocation'
import { toBillingPeriod } from '@/lib/billing/planChange'

/**
 * Usage / dashboard period window (2b-c).
 * Subscription wallets: the credit month, counted back from current_period_end. A yearly
 * plan also gets its credits every month, so its period is the month that runs now.
 * Prepaid child wallets: calendar month UTC (matches 1.5% window).
 */

export type PeriodWindow = { from: Date; to: Date }

/**
 * Inclusive-start exclusive-end window for usage queries.
 * `to` is "now" capped at period end when the cycle is still open.
 */
export function usagePeriodWindow(opts: {
  accessMode: string
  billingCycle: string | null
  currentPeriodEnd: Date | null
  now?: Date
}): PeriodWindow {
  const now = opts.now ?? new Date()
  if (opts.accessMode === 'prepaid') {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0))
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0))
    return { from, to }
  }

  const end = opts.currentPeriodEnd
  if (!(end instanceof Date) || Number.isNaN(end.getTime())) {
    const from = new Date(now.getTime() - 30 * 864e5)
    return { from, to: now }
  }

  const to = end.getTime() > now.getTime() ? now : end
  let back = 1
  if (toBillingPeriod(opts.billingCycle) === 'annual') {
    while (back < 12 && addMonthsClamped(end, -back).getTime() > now.getTime()) back++
  }
  const from = addMonthsClamped(end, -back)
  return { from, to }
}
