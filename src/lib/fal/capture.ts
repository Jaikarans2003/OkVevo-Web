/**
 * Capture math over Fal billing-events. Pure: no secret, no I/O.
 * GET /v1/models/billing-events?request_id=… (BILLING-preset key only).
 * Docs: https://fal.ai/docs/platform-apis/v1/models/billing-events
 */

import type { FalItemEstimate } from './estimate';

/** Same as creditsFromUsd in pricing.ts. Inlined so the capture job never
 * loads App Hosting env. Selfcheck asserts equality with the shared helper. */
export function falCreditsFromUsd(rawUsd: number): number {
  if (!Number.isFinite(rawUsd) || rawUsd <= 0) return 0;
  return Math.ceil(rawUsd * 2 * 1000);
}

export type BillingEvent = {
  request_id?: string;
  timestamp?: string;
  endpoint?: string;
  /** USD, may arrive as a decimal string. Meant to be before the vendor's discount, but in a sale it is the sale price too. */
  cost_subtotal?: number | string | null;
  /** USD that we pay. */
  cost_total?: number | string | null;
  cost_estimate_nano_usd?: number | string | null;
  /** What was billed: these name the price line that is wrong. */
  quantity?: number | null;
  unit?: string | null;
  unit_price?: number | null;
};

/** What we pay for one event: cost_total, else cost_subtotal, else cost_estimate_nano_usd / 1e9; 0 when absent. */
export function eventCostUsd(e: BillingEvent): number {
  for (const v of [e.cost_total, e.cost_subtotal]) {
    const usd = Number(v);
    if (v != null && Number.isFinite(usd) && usd > 0) return usd;
  }
  const nano = Number(e.cost_estimate_nano_usd);
  return e.cost_estimate_nano_usd != null && Number.isFinite(nano) && nano > 0 ? nano / 1e9 : 0;
}

/** Response body: { billing_events: [...], next_cursor, has_more }. */
export function billingEventsFrom(json: unknown): BillingEvent[] {
  const events = (json as { billing_events?: unknown } | null)?.billing_events;
  return Array.isArray(events) ? (events as BillingEvent[]) : [];
}

export function pickEvent(events: BillingEvent[], requestId: string): BillingEvent | null {
  // cost_total 0 is not a final bill — treating it as captured would lock
  // the charge at 0 and ignore a later real event.
  return events.find((e) => e.request_id === requestId && eventCostUsd(e) > 0) ?? null;
}

/**
 * The whole bill of one request: a model with several price parts can send one event per part.
 * ponytail: takes the events there are; if parts ever arrive minutes apart, wait one more poll before the first total counts.
 */
export function billFor(events: BillingEvent[], requestId: string): { costUsd: number; listUsd: number; events: BillingEvent[] } {
  const own = events.filter((e) => e.request_id === requestId && eventCostUsd(e) > 0);
  const total = (of: (e: BillingEvent) => number) => own.reduce((sum, e) => sum + of(e), 0);
  return { costUsd: total(eventCostUsd), listUsd: total((e) => Math.max(eventCostUsd(e), Number(e.cost_subtotal) || 0)), events: own };
}

/**
 * The full price of a finished job, before the vendor's sale: the bill names only what we pay, the
 * free estimate names the sale. Two ways to it: the bill with the discount taken out (right for
 * tokens and part deliveries), and the estimate itself when the request alone sets the price (right
 * when a sale began or ended since the job). They differ only then, and our own cost picks. Null: unknown.
 * ponytail: for a job with an approximate estimate, a sale that ends before the bill is read counts as real; keep the discount with the job if that shows up.
 */
export function fullPriceUsd(o: { paidUsd: number; ours: number; estimate: FalItemEstimate | null }): number | null {
  const e = o.estimate;
  if (!e) return null;
  const off = e.percentDiscount;
  const found = off !== null && off < 100 ? [o.paidUsd / (1 - off / 100)] : [];
  if (e.confidence === 'exact') found.push(Math.max(e.listUsd, o.paidUsd));
  return found.sort((a, b) => Math.abs(a - o.ours) - Math.abs(b - o.ours))[0] ?? null;
}

/** Media job with no positive billing event this long after settle → final at the hold.
 * 60 min ≈ 2× the measured lag p95 (25 min) so nearly every job gets its real-cost refund. */
export const MEDIA_CAPTURE_TIMEOUT_MS = 60 * 60 * 1000;

/** final credits = min(credits for cost_total, reserve). Never above reserve. */
export function captureCharge(
  costTotalUsd: number,
  reserveCredits: number,
  falCredits = falCreditsFromUsd(costTotalUsd)
): {
  falCredits: number;
  finalCredits: number;
  overReserve: boolean;
} {
  const finalCredits = Math.min(falCredits, reserveCredits);
  return { falCredits, finalCredits, overReserve: falCredits > reserveCredits };
}

/**
 * Lag from job settle to the billing-event timestamp, milliseconds.
 * Used after G3 to set the Cloud Scheduler interval.
 */
export function captureLagMs(settledAtMs: number, eventTimestamp: string): number | null {
  const ev = Date.parse(eventTimestamp);
  if (!Number.isFinite(ev) || !Number.isFinite(settledAtMs)) return null;
  return Math.max(0, ev - settledAtMs);
}

/**
 * One-time backfill predicate. Only settled Fal jobs that never wrote
 * `captured` should become `captured: false` so the capture query can see them.
 * A set boolean (true or false) is already decided — skip it.
 */
export function shouldSetCapturedFalse(
  data: { provider?: unknown; status?: unknown; captured?: unknown } | undefined
): boolean {
  if (!data) return false;
  if (data.provider !== 'fal') return false;
  if (data.status !== 'settled') return false;
  return data.captured !== true && data.captured !== false;
}

/** Poll every 10 min: billing events land 11 s–27 min after settle (G3), so refunds post within ~10 min of the bill. */
export const CAPTURE_INTERVAL_CRON = '*/10 * * * *';
export const CAPTURE_INTERVAL_NOTE =
  '10 min poll; give up at 60 min (G3 billing-events lag p95 ≈ 25 min; samples 11s/46s/177s/1641s)';
