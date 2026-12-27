/**
 * Fal queue job status. Every writer checks `canTransition` inside a
 * Firestore transaction. `released` has no outgoing edge, so a refunded
 * job cannot be submitted or settled.
 *
 * A refusal tries the next vendor under the same hold, or returns the hold
 * in full (attempts.ts). An unclear answer (5xx, timeout, network error after
 * send): `unknown`, slot freed, hold kept and never sent again, returned by the
 * minute timer after 30 minutes or by an operator (scripts/drama-release-hold.ts).
 */

import { failedJobError } from '@/lib/media/errors';

export const FAL_JOB_STATES = [
  'queued',
  'dispatching',
  'submitted',
  'settled',
  'released',
  'unknown',
] as const;

export type FalJobState = (typeof FAL_JOB_STATES)[number];

const EDGES: Record<FalJobState, readonly FalJobState[]> = {
  // unknown: waiter abandoned behind terminal (settled/released) slots that
  // never handed off — never submitted to Fal; operator releases later.
  queued: ['dispatching', 'released', 'unknown'],
  dispatching: ['submitted', 'queued', 'unknown', 'released'],
  submitted: ['settled', 'released'],
  settled: [],
  released: [],
  unknown: ['released'],
};

export const FAL_NOT_ACCEPTED_MESSAGE =
  'This generation could not be started. Your credits were returned. Please try again.';

export const PLAN_INACTIVE_MESSAGE = failedJobError('plan_inactive').message;

export function canTransition(from: string, to: string): boolean {
  const edges = EDGES[from as FalJobState];
  return Array.isArray(edges) && edges.includes(to as FalJobState);
}

export function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

export type SubmitClass = 'accepted' | 'retry' | 'reject' | 'ambiguous';

/**
 * Only a definite refusal is retried: 429, or 503 with Retry-After.
 * 408 and other 5xx may have been accepted, so they are ambiguous.
 */
export function classifySubmitResult(input: {
  threw: boolean;
  httpStatus?: number;
  hasRequestId?: boolean;
  hasRetryAfter?: boolean;
}): SubmitClass {
  const s = input.httpStatus;
  if (input.threw || s === undefined) return 'ambiguous';
  if (s >= 200 && s < 300) return input.hasRequestId ? 'accepted' : 'ambiguous';
  if (s === 429 || (s === 503 && input.hasRetryAfter)) return 'retry';
  if (s >= 400 && s < 500 && s !== 408) return 'reject';
  return 'ambiguous';
}

/**
 * Fal queue status body. A cancelled or failed request is COMPLETED with an
 * `error` / `error_type` field; anything else not COMPLETED is still pending.
 */
export function falOutcome(json: unknown): 'success' | 'failed' | 'pending' {
  const rec = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  const status = String(rec.status ?? '').toUpperCase();
  if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') return 'failed';
  if (status !== 'COMPLETED') return 'pending';
  return rec.error != null || rec.error_type != null ? 'failed' : 'success';
}
