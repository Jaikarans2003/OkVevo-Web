/**
 * One interface per media vendor. Vendor-specific calls live only under this
 * folder; `scripts/check-vendor-names.mjs` fails CI on vendor-name branches elsewhere.
 */
import type { VendorError } from '../errors'

import { fal } from './fal'
import { higgsfield } from './higgsfield'

export type Vendor = 'fal' | 'higgsfield'

export type VendorSubmitOk = {
  ok: true
  requestId: string
  statusUrl: string
  responseUrl: string
  cancelUrl: string
}

export type VendorSubmitFail = {
  ok: false
  status: number | null
  /** Sent but no clear answer: the vendor may still run it. */
  ambiguous?: boolean
  /** Raw vendor text: logs and attempt rows only, never a client reply. */
  message: string
  /** The vendor's error body, for `readError`. */
  body?: unknown
}

/** `listUsd`: the full price. `percentDiscount`: its sale now, with `costUsd` left; null when the vendor does not say. */
export type VendorCost = { costUsd: number | null; listUsd: number; percentDiscount: number | null }

export type VendorResult = {
  state: 'success' | 'failed' | 'pending'
  /** The file on success; on failure the vendor's reason, for `readError(null, payload)`. */
  payload: unknown
  metrics?: unknown
  /**
   * Why it is still pending: our key was refused (alert), it finished but the result answers HTTP 5xx (2 minutes),
   * or it finished well and the reply with the file arrived damaged (asked again until the job's limit, then as a late file).
   */
  trouble?: 'key_refused' | 'result_error' | 'result_unreadable'
}

export type VendorWebhook =
  | { ok: false; status: number; error: string }
  | {
      ok: true
      /** Empty when the event names no job; the receiver acks and ignores it. */
      requestId: string
      state: VendorResult['state']
      payload: unknown
      failureDetail: unknown
      metrics?: unknown
    }

export type MediaVendor = {
  name: Vendor
  /** The vendor's own page of a model, for /admin only. */
  page(model: string): string
  /** Requests per free-estimate call, and the pause the vendor needs between calls. */
  estimates: { perCall: number; pauseMs: number }
  /** What it charges per unit of its own, for models that have no free estimate. */
  basePrice?(model: string): Promise<{ usd: number; unit: string } | null>
  /** Resubmitting the same job is safe (no double charge at the vendor). */
  resendSafe: boolean
  /** The live quote is the final charge. False: the real bill arrives later. */
  quoteIsFinal: boolean
  /** Status/response URLs speak fal's queue protocol: proxied as-is to the desktop and polled by fal-drift. */
  falQueue: boolean
  /** Settlement key: the gateway hold id, or the vendor request id (an alias of the hold). */
  settleKey: 'hold' | 'vendorRequest'
  /** One public-price estimate per item, in order; null = vendor gave no price. */
  estimateCost(items: Array<{ model: string; args: Record<string, unknown> }>): Promise<Array<VendorCost | null>>
  /** Vendor-specific request fixes applied before planning attempts. */
  prepareArgs(model: string, args: Record<string, unknown>): Record<string, unknown>
  /** `attemptKey` (run_id:attempt_n) rides on the webhook URL and is the vendor idempotency key where supported. */
  submit(model: string, args: Record<string, unknown>, attemptKey?: string): Promise<VendorSubmitOk | VendorSubmitFail>
  /**
   * The one place that decides what a vendor's answer means for a job:
   * finished with a file = success; failed, refused or gone = failed; our key refused, busy or
   * down = pending. Throws only on network trouble, which callers treat as pending.
   */
  getResult(statusUrl: string): Promise<VendorResult>
  cancel(cancelUrl: string): Promise<void>
  /** Cancel, then true only once the vendor reports the job failed or cancelled. */
  cancelAndConfirm(cancelUrl: string, statusUrl: string): Promise<boolean>
  readWebhook(headers: Headers, rawBody: Buffer): Promise<VendorWebhook>
  /** The vendor's HTTP status (null for a finished-job failure) and body → our error code. */
  readError(status: number | null, body: unknown): VendorError
}

export const vendors = { fal, higgsfield }

export function mediaVendor(name: string): MediaVendor | undefined {
  return Object.hasOwn(vendors, name) ? vendors[name as Vendor] : undefined
}

/** Vendor recorded on a gateway hold's price snapshot; holds without one are fal. */
export function vendorOfSnapshot(snapshot: unknown): Vendor {
  const v = (snapshot as { media?: { vendor?: string } } | undefined)?.media?.vendor
  return v && Object.hasOwn(vendors, v) ? (v as Vendor) : 'fal'
}
