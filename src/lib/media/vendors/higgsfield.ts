import { cancelHiggsfield, estimateHiggsfield, higgsfieldStatus, submitHiggsfield } from '../higgsfieldClient'
import { loadHiggsfieldMap, type HiggsfieldMapEntry } from '../higgsfieldMap'
import { errorJson, vendorError } from '../errors'
import { verifyHiggsfieldWebhook } from '../verifyHiggsfieldWebhook'

import type { MediaVendor, VendorCost, VendorResult } from './index'

const FAILED = new Set(['failed', 'nsfw', 'canceled'])

function stateOf(status: unknown): VendorResult['state'] {
  const s = String(status ?? '').toLowerCase()
  return s === 'completed' ? 'success' : FAILED.has(s) ? 'failed' : 'pending'
}

export const higgsfield: MediaVendor<HiggsfieldMapEntry[]> = {
  name: 'higgsfield',
  estimates: { perCall: 1, pauseMs: 0 },
  resendSafe: true,
  quoteIsFinal: true,
  billsSourceClip: true,
  falQueue: false,
  settleKey: 'hold',

  async listModels() {
    return loadHiggsfieldMap()
  },

  async estimateCost(items) {
    const out: Array<VendorCost | null> = []
    for (const i of items) {
      const est = await estimateHiggsfield(i.model, i.args)
      out.push(est && est.usd > 0 ? { costUsd: est.usd, listUsd: est.listUsd, percentDiscount: est.percentDiscount } : null)
    }
    return out
  },

  holdUsd: () => null,
  chargesUpTo: () => false,
  prepareArgs: (_model, args) => args,
  submit: submitHiggsfield,

  async getResult(statusUrl) {
    const { http, status, json } = await higgsfieldStatus(statusUrl)
    if (http === 401 || http === 403) return { state: 'pending', payload: json, trouble: 'key_refused' }
    if (http === 404) return { state: 'failed', payload: json }
    if (http < 200 || http >= 300) return { state: 'pending', payload: json }
    return { state: stateOf(status), payload: json }
  },

  cancel: cancelHiggsfield,

  async cancelAndConfirm(cancelUrl, statusUrl) {
    await cancelHiggsfield(cancelUrl)
    return statusUrl ? (await higgsfield.getResult(statusUrl)).state === 'failed' : false
  },

  async readWebhook(headers, rawBody) {
    const auth = verifyHiggsfieldWebhook(
      {
        id: headers.get('webhook-id'),
        timestamp: headers.get('webhook-timestamp'),
        signature: headers.get('webhook-signature'),
      },
      rawBody
    )
    if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
    let event: { request_id?: string; status?: string; payload?: unknown }
    try {
      event = JSON.parse(rawBody.toString('utf8'))
    } catch {
      return { ok: false, status: 400, error: 'invalid json' }
    }
    const status = String(event.status ?? '').toLowerCase()
    return {
      ok: true,
      requestId: event.request_id?.trim() || '',
      state: stateOf(status),
      payload: event.payload,
      failureDetail: status,
    }
  },

  readError(status, body) {
    const state = String((typeof body === 'string' ? body : errorJson(body).status) ?? '').toLowerCase()
    if (state === 'nsfw') return vendorError('content_rejected', { next: true })
    if (status === 429) return vendorError('busy', { next: true })
    if (status === 401 || status === 403) return vendorError('model_unavailable', { next: true, admin: true })
    if (status === 404 || status === 423 || status === 503) return vendorError('model_unavailable', { next: true })
    if (status === 400 || status === 422) return vendorError('invalid_setting')
    if (status == null || status >= 500) return vendorError('generation_failed', { next: true })
    return vendorError('invalid_setting')
  },
}
