/**
 * Capture math over Fal billing-events. Pure: no secret, no I/O.
 * GET /v1/models/billing-events?request_id=… (BILLING-preset key only).
 * Docs: https://fal.ai/docs/platform-apis/v1/models/billing-events
 */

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
  /** USD; may arrive as a decimal string. */
  cost_total?: number | string | null;
  cost_estimate_nano_usd?: number | string | null;
};

/** Billed USD for one event: cost_total, else cost_estimate_nano_usd / 1e9; 0 when absent. */
export function eventCostUsd(e: BillingEvent): number {
  const total = Number(e.cost_total);
  if (e.cost_total != null && Number.isFinite(total) && total > 0) return total;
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

/** Media job with no positive billing event this long after settle → final at the hold.
 * 60 min ≈ 2× the measured lag p95 (25 min) so nearly every job gets its real-cost refund. */
export const MEDIA_CAPTURE_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Media final (r6): uncapped = max(formula, floor) from SQL; final never
 * above the hold. Over the hold → honoured_vendor_sale when an honoured sale
 * row was active at quote time, else absorbed_cost_overage.
 */
export function mediaCaptureOutcome(o: {
  formulaCredits: number;
  floorCredits: number;
  holdCredits: number;
  honoured: boolean;
}): { finalCredits: number; kind: 'capture' | 'honoured_vendor_sale' | 'absorbed_cost_overage' } {
  const uncapped = Math.max(o.formulaCredits, o.floorCredits);
  if (uncapped <= o.holdCredits) return { finalCredits: uncapped, kind: 'capture' };
  return {
    finalCredits: o.holdCredits,
    kind: o.honoured ? 'honoured_vendor_sale' : 'absorbed_cost_overage',
  };
}

/** final credits = min(creditsFromUsd(cost_total), reserve). Never above reserve. */
export function captureCharge(costTotalUsd: number, reserveCredits: number): {
  falCredits: number;
  finalCredits: number;
  overReserve: boolean;
} {
  const falCredits = falCreditsFromUsd(costTotalUsd);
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
