/**
 * Media error codes and the sentences users see (addendum 1 D; content row per addendum 2).
 * Vendors map their own replies with `readError`; raw vendor text goes to logs only.
 * Shape stays `{ error: { code, message } }` because v1.0.1 reads it.
 */
export const MEDIA_ERROR_CODES = [
  'invalid_setting',
  'unsupported_file',
  'content_rejected',
  'generation_failed',
  'model_unavailable',
  'busy',
  'model_not_found',
  'insufficient_credits',
  'credits_held',
  'refund_pending',
  'plan_inactive',
  'internal_error',
] as const

export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number]

export type FieldProblem = {
  field: string
  reason: 'missing' | 'not_allowed' | 'not_supported' | 'needs_other'
  ask?: string
  type?: string
  got?: unknown
  allowed?: unknown[]
  suggested?: unknown
  suggested_credits?: number
}

/** One vendor reply, decided by status / type / error_type, never by message text. */
export type VendorError = {
  code: MediaErrorCode
  retryable: boolean
  /** Try the next vendor before giving up. */
  nextVendor: boolean
  /** Our vendor account is the problem, not the user's request. */
  alertAdmin: boolean
}

const RULES: Record<MediaErrorCode, { status: number; retryable: boolean; message: string }> = {
  invalid_setting: { status: 400, retryable: false, message: 'Some settings are not available for this model.' },
  unsupported_file: {
    status: 400,
    retryable: false,
    message: 'One of the files could not be used. Check its format and size, then try again.',
  },
  content_rejected: {
    status: 422,
    retryable: false,
    message: 'This request was declined by the content rules. Try a different prompt or file.',
  },
  generation_failed: { status: 502, retryable: true, message: 'The generation failed. Your credits were returned.' },
  model_unavailable: {
    status: 503,
    retryable: true,
    message: 'This model is temporarily unavailable. Your credits were returned.',
  },
  busy: { status: 429, retryable: true, message: 'This model is busy right now. Please try again shortly.' },
  model_not_found: { status: 400, retryable: false, message: 'That model was not found.' },
  insufficient_credits: {
    status: 402,
    retryable: false,
    message: "You're out of credits. Top up or upgrade to continue.",
  },
  credits_held: {
    status: 429,
    retryable: true,
    message: 'Credits are reserved for generations still running. Please try again shortly.',
  },
  refund_pending: {
    status: 429,
    retryable: true,
    message: 'Your refund is being processed. Please check back in a few minutes.',
  },
  plan_inactive: { status: 403, retryable: false, message: 'Your plan is not active.' },
  internal_error: { status: 500, retryable: true, message: 'Something went wrong on our side. You were not charged.' },
}

export function isMediaErrorCode(v: unknown): v is MediaErrorCode {
  return typeof v === 'string' && Object.hasOwn(RULES, v)
}

export function mediaErrorStatus(code: MediaErrorCode): number {
  return RULES[code].status
}

export function mediaErrorBody(
  code: MediaErrorCode,
  extra: { message?: string; job_id?: string; retry_after_s?: number; fields?: FieldProblem[]; [k: string]: unknown } = {}
) {
  const { message, ...rest } = extra
  return {
    error: {
      code,
      message: message ?? RULES[code].message,
      retryable: RULES[code].retryable,
      credits_charged: 0,
      ...rest,
    },
  }
}

/**
 * Why a job failed → what its user reads. Every sentence says the credits are back and what to do
 * next, and never names a vendor. Reasons not listed read as the default.
 */
const FAILED_JOB: Record<string, [MediaErrorCode, string]> = {
  content_rejected: ['content_rejected', 'This request was declined by the content rules. Your credits were returned. Try a different prompt or file.'],
  invalid_setting: ['invalid_setting', 'This model could not use one of the settings. Your credits were returned. Change the settings and try again.'],
  unsupported_file: ['unsupported_file', 'One of the files could not be used. Your credits were returned. Check its format and size, then try again.'],
  model_unavailable: ['model_unavailable', 'This model is temporarily unavailable. Your credits were returned. Try again later or pick another model.'],
  plan_inactive: ['plan_inactive', 'Your plan is not active, so this did not start. Your credits were returned. Renew your plan, then try again.'],
  canceled: ['generation_failed', 'This generation was stopped. Your credits were returned.'],
  timed_out: ['generation_failed', 'This took too long and was stopped. Your credits were returned. Please try again.'],
  file_not_saved: ['generation_failed', 'The finished file could not be saved. Your credits were returned. Please try again.'],
  no_output: ['generation_failed', 'The model finished without a file. Your credits were returned. Try again or change your prompt.'],
}
const SAME_AS: Record<string, string> = { content_blocked: 'content_rejected', cancelled: 'canceled', unknown_output: 'file_not_saved' }

export function failedJobError(reason: string | null | undefined) {
  const [code, message] = FAILED_JOB[SAME_AS[reason ?? ''] ?? reason ?? ''] ?? [
    'generation_failed' as const,
    'The generation failed. Your credits were returned. Please try again.',
  ]
  return mediaErrorBody(code, { message }).error
}

export function mediaErrorResponse(code: MediaErrorCode, extra?: Parameters<typeof mediaErrorBody>[1]): Response {
  return Response.json(mediaErrorBody(code, extra), { status: mediaErrorStatus(code) })
}

/** A vendor error body as an object; JSON text is parsed, anything else is `{}`. */
export function errorJson(body: unknown): Record<string, unknown> {
  let v = body
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return {}
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export const vendorError = (
  code: MediaErrorCode,
  o: { next?: boolean; admin?: boolean; retryable?: boolean } = {}
): VendorError => ({
  code,
  retryable: o.retryable ?? RULES[code].retryable,
  nextVendor: o.next ?? false,
  alertAdmin: o.admin ?? false,
})
