import {
  classifyFalSubmitError,
  estimateFalItems,
  falQueueCancel,
  falQueueGet,
  getEndpointPricing,
  submitFalQueue,
} from '@/lib/fal/client'
import { falOutcome } from '@/lib/fal/jobMachine'
import { adjustedUsd, FAL_PAGES, pageRatio, quantity, QuantityError } from '@/lib/fal/quantity'
import { applyFalSafetyOff } from '@/lib/fal/safety'
import { verifyFalWebhook } from '@/lib/fal/verifyWebhook'

import { BOOTSTRAP_FAL_ENDPOINTS } from '../bootstrapFalEndpoints'
import { errorJson, vendorError } from '../errors'
import { listFalCommercialCatalog, type FalDiscoveredEndpoint, type FalOtherEndpoint } from '../falDiscover'
import { TOKEN_SPECS, tokenHoldUsd } from '../tokenHold'

import type { MediaVendor, VendorCost } from './index'

export type FalListing = { visual: FalDiscoveredEndpoint[]; other: FalOtherEndpoint[] }

const FAL_FILE_ERRORS = /^(image_load_error|file_download_error|file_too_large|unsupported_\w+_format)$/
/** pydantic `ctx` keys that carry a limit: `expected`, `ge`, `le`, `max_duration`, `max_width`, ... */
const FAL_LIMIT_KEYS = /^(expected|ge|gt|le|lt|min_\w+|max_\w+)$/
/** The quote's whole unit-price wait; the app gives up on a quote after 20 s. */
const UNIT_PRICE_BUDGET_MS = 4_000

/**
 * For endpoints fal can't estimate yet: live unit price × billed quantity × the page rate for
 * these settings. Null unless the page was checked, every quantity is in the request and no
 * video is attached (no page says how attached seconds are billed).
 */
async function unitPriced(model: string, args: Record<string, unknown>): Promise<VendorCost | null> {
  const page = FAL_PAGES[model]
  if (!page || pageRatio(page, args) == null) return null
  if (Object.entries(args).some(([k, v]) => /video_urls?$/i.test(k) && v != null && v !== '' && !(Array.isArray(v) && v.length === 0))) {
    return null
  }
  const pricing = await getEndpointPricing(model, { budgetMs: UNIT_PRICE_BUDGET_MS })
  if (!pricing) return null
  const priced = page.oneImage && !('num_images' in args) ? { ...args, num_images: 1 } : args
  let qty: number
  try {
    qty = quantity({ unit: pricing.unit, endpoint: model, args: priced, strict: true })
  } catch (err) {
    if (err instanceof QuantityError) return null
    throw err
  }
  const usd = adjustedUsd({ endpoint: model, args: priced, unitPrice: pricing.unitPrice, qty })
  return usd > 0 ? { costUsd: usd, listUsd: usd, percentDiscount: 0, upTo: true } : null
}

/** Why fal failed a job, without the echoed `input`: the user's own words must not read as a refusal reason. */
function failureReason(body: unknown, error?: string): Record<string, unknown> {
  const b = errorJson(body)
  const detail = Array.isArray(b.detail)
    ? b.detail.map((d) => (d && typeof d === 'object' ? { ...d, input: undefined } : d))
    : b.detail
  return JSON.parse(JSON.stringify({ ...b, error: error ?? b.error, detail }))
}

const keyRefused = (status: number) => status === 401 || status === 403

export const fal: MediaVendor<FalListing> = {
  name: 'fal',
  estimates: { perCall: 20, pauseMs: 4_000 },
  async basePrice(model) {
    const p = await getEndpointPricing(model, { budgetMs: UNIT_PRICE_BUDGET_MS })
    return p && { usd: p.unitPrice, unit: p.unit }
  },
  resendSafe: false,
  quoteIsFinal: false,
  billsSourceClip: false,
  falQueue: true,
  settleKey: 'vendorRequest',

  async listModels() {
    const listed = await listFalCommercialCatalog()
    if (listed.visual.length > 0) return listed
    // Fallback seed if discovery fails (rate limit / key).
    return {
      visual: BOOTSTRAP_FAL_ENDPOINTS.map((endpointId) => ({
        endpointId,
        category: '',
        type: /video|veo|pixverse|kling|seedance|ltx/i.test(endpointId)
          ? ('video' as const)
          : ('image' as const),
        displayName: endpointId,
        description: '',
        releasedAt: null,
        groupKey: null,
        groupLabel: null,
        tags: [],
        highlighted: false,
        deprecated: false,
        licenseType: 'commercial',
      })),
      other: [],
    }
  },

  async estimateCost(items) {
    const exact = await estimateFalItems(items.map((i) => ({ endpoint: i.model, input: i.args })))
    return Promise.all(exact.map((e, i) => (e === 'not_supported' ? unitPriced(items[i]!.model, items[i]!.args) : e)))
  },

  holdUsd: tokenHoldUsd,

  chargesUpTo(model) {
    return model in TOKEN_SPECS
  },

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
