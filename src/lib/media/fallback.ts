/**
 * B5 fallback eligibility (Decision 3 matrix).
 * Input errors / cancel / OkVevo limits are NOT fallback-eligible.
 */
export type FallbackReason =
  | 'network'
  | 'timeout'
  | 'http_429'
  | 'http_5xx'
  | 'vendor_balance'
  | 'vendor_404'
  | 'vendor_423'
  | 'vendor_503'
  | 'vendor_401'
  | 'terminal_failed'
  | 'content_moderation'

export type NotFallbackReason =
  | 'input_400'
  | 'input_422'
  | 'user_cancel'
  | 'okvevo_credits'
  | 'okvevo_plan'
  | 'okvevo_concurrency'

export function isFallbackEligibleHttp(status: number): boolean {
  if (status === 429) return true
  if (status >= 500 && status <= 599) return true
  if (status === 401 || status === 403 || status === 404 || status === 423 || status === 503) {
    return true
  }
  return false
}

export function classifyVendorFailure(opts: {
  status?: number | null
  network?: boolean
  timeout?: boolean
  terminalFailed?: boolean
  contentModeration?: boolean
  userCancel?: boolean
  okvevoLimit?: 'credits' | 'plan' | 'concurrency'
}): { fallback: true; reason: FallbackReason } | { fallback: false; reason: NotFallbackReason } {
  if (opts.userCancel) return { fallback: false, reason: 'user_cancel' }
  if (opts.okvevoLimit === 'credits') return { fallback: false, reason: 'okvevo_credits' }
  if (opts.okvevoLimit === 'plan') return { fallback: false, reason: 'okvevo_plan' }
  if (opts.okvevoLimit === 'concurrency') return { fallback: false, reason: 'okvevo_concurrency' }
  if (opts.contentModeration) return { fallback: true, reason: 'content_moderation' }
  if (opts.terminalFailed) return { fallback: true, reason: 'terminal_failed' }
  if (opts.timeout) return { fallback: true, reason: 'timeout' }
  if (opts.network) return { fallback: true, reason: 'network' }
  const status = opts.status ?? 0
  if (status === 400) return { fallback: false, reason: 'input_400' }
  if (status === 422) return { fallback: false, reason: 'input_422' }
  if (status === 429) return { fallback: true, reason: 'http_429' }
  if (status >= 500) return { fallback: true, reason: 'http_5xx' }
  if (status === 401) return { fallback: true, reason: 'vendor_401' }
  if (status === 403) return { fallback: true, reason: 'vendor_balance' }
  if (status === 404) return { fallback: true, reason: 'vendor_404' }
  if (status === 423) return { fallback: true, reason: 'vendor_423' }
  if (status === 503) return { fallback: true, reason: 'vendor_503' }
  return { fallback: false, reason: 'input_400' }
}

/** All routes rejected for content → content_blocked (never rewrite prompt). */
export function contentBlockedResult(allRoutesRejectedForModeration: boolean): 'content_blocked' | null {
  return allRoutesRejectedForModeration ? 'content_blocked' : null
}
