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

export const fal: MediaVendor<FalListing> = {
  name: 'fal',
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
    const st = res.json as { status?: string; response_url?: string } | null
    const status = String(st?.status ?? '').toUpperCase()
    if (falOutcome(res.json) === 'failed') return { state: 'failed', payload: res.json }
    if (status !== 'COMPLETED' && status !== 'OK') return { state: 'pending', payload: res.json }
    // The status reply has no file; the result lives at response_url.
    if (!st?.response_url) throw new Error('fal status has no response_url')
    const got = await falQueueGet(st.response_url)
    if (got.status < 200 || got.status >= 300) throw new Error(`fal response ${got.status}`)
    return { state: 'success', payload: got.json }
  },

  async cancel(cancelUrl) {
    if (cancelUrl) await falQueueCancel(cancelUrl)
  },

  async cancelAndConfirm(cancelUrl, statusUrl) {
    await falQueueCancel(cancelUrl)
    if (!statusUrl) return false
    const { json } = await falQueueGet(statusUrl)
    return falOutcome(json) === 'failed'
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
      failureDetail: event.error ?? event.payload,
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
    if (status === 422) {
      const limited = details.some((d) => d?.ctx && typeof d.ctx === 'object' && Object.keys(d.ctx).some((k) => FAL_LIMIT_KEYS.test(k)))
      return limited ? vendorError('invalid_setting') : vendorError('generation_failed', { retryable: false })
    }
    if (status == null || status >= 500) return vendorError('generation_failed', { next: true })
    return vendorError('invalid_setting')
  },
}
