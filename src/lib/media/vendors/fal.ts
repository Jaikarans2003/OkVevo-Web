import {
  classifyFalSubmitError,
  estimateFalItems,
  falQueueCancel,
  falQueueGet,
  getEndpointPricing,
  submitFalQueue,
} from '@/lib/fal/client'
import { falOutcome } from '@/lib/fal/jobMachine'
import { applyFalSafetyOff } from '@/lib/fal/safety'
import { verifyFalWebhook } from '@/lib/fal/verifyWebhook'

import { errorJson, vendorError } from '../errors'

import type { MediaVendor } from './index'

const FAL_FILE_ERRORS = /^(image_load_error|file_download_error|file_too_large|unsupported_\w+_format)$/
/** pydantic `ctx` keys that carry a limit: `expected`, `ge`, `le`, `max_duration`, `max_width`, ... */
const FAL_LIMIT_KEYS = /^(expected|ge|gt|le|lt|min_\w+|max_\w+)$/
/** The whole wait for a unit price. */
const UNIT_PRICE_BUDGET_MS = 4_000

/** Why fal failed a job, without the echoed `input`: the user's own words must not read as a refusal reason. */
function failureReason(body: unknown, error?: string): Record<string, unknown> {
  const b = errorJson(body)
  const detail = Array.isArray(b.detail)
    ? b.detail.map((d) => (d && typeof d === 'object' ? { ...d, input: undefined } : d))
    : b.detail
  return JSON.parse(JSON.stringify({ ...b, error: error ?? b.error, detail }))
}

const keyRefused = (status: number) => status === 401 || status === 403

export const fal: MediaVendor = {
  name: 'fal',
  page: (model) => `https://fal.ai/models/${model}`,
  estimates: { perCall: 20, pauseMs: 4_000 },
  async basePrice(model) {
    const p = await getEndpointPricing(model, { budgetMs: UNIT_PRICE_BUDGET_MS })
    return p && { usd: p.unitPrice, unit: p.unit }
  },
  resendSafe: false,
  quoteIsFinal: false,
  falQueue: true,
  settleKey: 'vendorRequest',

  estimateCost: (items) => estimateFalItems(items.map((i) => ({ endpoint: i.model, input: i.args }))),

  prepareArgs: applyFalSafetyOff,

  async submit(model, args, attemptKey) {
    try {
      const r = await submitFalQueue(model, args, attemptKey)
      return {
        ok: true,
        requestId: r.request_id,
        statusUrl: r.status_url,
        responseUrl: r.response_url,
        cancelUrl: r.cancel_url,
      }
    } catch (err) {
      const f = classifyFalSubmitError(err)
      return {
        ok: false,
        status: f.status || null,
        ambiguous: f.kind === 'ambiguous',
        message: err instanceof Error ? err.message : 'fal submit failed',
        body: f.body,
      }
    }
  },

  async getResult(statusUrl) {
    const res = await falQueueGet(statusUrl)
    if (keyRefused(res.status)) return { state: 'pending', payload: res.json, trouble: 'key_refused' }
    if (res.status < 200 || res.status >= 300) return { state: 'pending', payload: res.json }
    const outcome = falOutcome(res.json)
    if (outcome === 'failed') return { state: 'failed', payload: failureReason(res.json) }
    if (outcome === 'pending') return { state: 'pending', payload: res.json }
    // A refused job is COMPLETED too: only its result address, next to the status, says so.
    const st = res.json as { response_url?: string; metrics?: unknown }
    const got = await falQueueGet(st.response_url || statusUrl.replace(/\/status$/, ''))
    if (got.unreadable) return { state: 'pending', payload: got.json, trouble: 'result_unreadable' }
    if (got.status >= 200 && got.status < 300) return { state: 'success', payload: got.json, ...(st.metrics !== undefined && { metrics: st.metrics }) }
    if (keyRefused(got.status)) return { state: 'pending', payload: got.json, trouble: 'key_refused' }
    if (got.status === 408 || got.status === 429) return { state: 'pending', payload: got.json }
    if (got.status >= 500) return { state: 'pending', payload: failureReason(got.json), trouble: 'result_error' }
    return { state: 'failed', payload: failureReason(got.json) }
  },

  async cancel(cancelUrl) {
    if (cancelUrl) await falQueueCancel(cancelUrl)
  },

  async cancelAndConfirm(cancelUrl, statusUrl) {
    await falQueueCancel(cancelUrl)
    return statusUrl ? (await fal.getResult(statusUrl)).state === 'failed' : false
  },

  async readWebhook(headers, rawBody) {
    const auth = await verifyFalWebhook(
      {
        requestId: headers.get('x-fal-webhook-request-id'),
        userId: headers.get('x-fal-webhook-user-id'),
        timestamp: headers.get('x-fal-webhook-timestamp'),
        signature: headers.get('x-fal-webhook-signature'),
      },
      rawBody
    )
    if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
    let event: { request_id?: string; status?: string; error?: string; payload?: unknown; metrics?: unknown }
    try {
      event = JSON.parse(rawBody.toString('utf8'))
    } catch {
      return { ok: false, status: 400, error: 'invalid json' }
    }
    const status = (event.status ?? '').toUpperCase()
    return {
      ok: true,
      requestId: event.request_id || headers.get('x-fal-webhook-request-id') || '',
      state: status === 'OK' || status === 'COMPLETED' ? 'success' : status === 'ERROR' || status === 'FAILED' ? 'failed' : 'pending',
      payload: event.payload,
      failureDetail: failureReason(event.payload, event.error),
      metrics: event.metrics,
    }
  },

  readError(status, body) {
    const b = errorJson(body)
    const details = Array.isArray(b.detail) ? (b.detail as Array<Record<string, unknown> | null>) : []
    const types = [b.error_type, ...details.map((d) => d?.type)].filter((t): t is string => typeof t === 'string')
    if (status === 429) return vendorError('busy', { next: true })
    if (status === 401 || status === 403) return vendorError('model_unavailable', { next: true, admin: true })
    if (status === 404) return vendorError('model_unavailable', { next: true })
    if (types.includes('content_policy_violation')) return vendorError('content_rejected', { next: true })
    if (types.some((t) => FAL_FILE_ERRORS.test(t))) return vendorError('unsupported_file')
    // A finished job's reason comes without its HTTP status; only a refusal carries a detail list.
    if (status === 422 || (status == null && details.length > 0)) {
      const limited = details.some((d) => d?.ctx && typeof d.ctx === 'object' && Object.keys(d.ctx).some((k) => FAL_LIMIT_KEYS.test(k)))
      return limited ? vendorError('invalid_setting') : vendorError('generation_failed', { retryable: false })
    }
    if (status == null || status >= 500) return vendorError('generation_failed', { next: true })
    return vendorError('invalid_setting')
  },
}
