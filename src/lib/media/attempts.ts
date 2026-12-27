/**
 * B5 failover: one run, many attempts.
 * The run holds credits once (gateway_jobs hold). Each vendor submit is a
 * media_job_attempts row keyed run_id:attempt_n, tried in quote order. Only the
 * live attempt can settle; results from failed/abandoned attempts are ignored.
 */
import { sql } from '@/lib/db/client'
import { withTx } from '@/lib/db/tx'
import { insertJob, lockJob, updateJob } from '@/lib/db/wallet'
import type { PriceSnapshot } from '@/lib/fal/priceGate'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import type { MediaErrorCode } from './errors'
import { classifyVendorFailure } from './fallback'
import { mediaQuoteSnapshot, type MediaQuoteResult } from './quote'
import { recordRouteFailure, recordRouteSuccess } from './router'
import { vendors, type Vendor, type VendorSubmitFail, type VendorSubmitOk } from './vendors'

export type VendorSubmitters = {
  submit(
    vendor: Vendor,
    vendorModelId: string,
    args: Record<string, unknown>,
    idempotencyKey: string
  ): Promise<VendorSubmitOk | VendorSubmitFail>
  cancel(vendor: Vendor, cancelUrl: string): Promise<void>
}

export const defaultSubmitters: VendorSubmitters = {
  submit: (vendor, vendorModelId, args, key) => vendors[vendor].submit(vendorModelId, args, key),
  cancel: (vendor, cancelUrl) => vendors[vendor].cancel(cancelUrl),
}

export type AttemptRow = {
  hold_id: string
  attempt_n: number
  run_id: string
  idempotency_key: string
  vendor: Vendor
  vendor_model_id: string
  args: Record<string, unknown>
  price_snapshot: PriceSnapshot
  status: 'planned' | 'submitting' | 'submitted' | 'succeeded' | 'failed' | 'abandoned'
  vendor_request_id: string | null
  status_url: string | null
  response_url: string | null
  cancel_url: string | null
  failure_reason: string | null
  result: unknown
  result_state: 'success' | 'failed' | 'pending' | null
  result_at: Date | null
}

// ponytail: keyword match on vendor error text; upgrade to per-vendor error codes when documented.
const MODERATION_RE = /nsfw|moderat|safety|content[ _-]?(policy|filter|violation)|prohibited/i

// ponytail: keyword match on the vendor's refusal text; upgrade when vendors document a minors category.
const MINORS_RE = /\b(minors?|child|children|underage|csam)\b/i
const REFUSAL_ALERT_COUNT = 10

export function isModerationFailure(detail: unknown): boolean {
  if (detail == null) return false
  return MODERATION_RE.test(typeof detail === 'string' ? detail : JSON.stringify(detail))
}

/** After a refusal: a minors refusal stops the run (true); 10 refusals for one user in 24 h alert. */
async function refusalStopsRun(a: AttemptRow, detail: unknown): Promise<boolean> {
  const minors = detail != null && MINORS_RE.test(typeof detail === 'string' ? detail : JSON.stringify(detail))
  const [u] = await sql<{ user_id: string; n: number }[]>`
    select m.user_id, (
      select count(*)::int from public.media_job_attempts x join public.media_jobs j on j.id = x.hold_id
       where j.user_id = m.user_id and x.failure_reason = 'content_moderation' and x.updated_at > now() - interval '24 hours'
    ) as n
      from public.media_jobs m where m.id = ${a.hold_id}
  `
  const store = alertStore(sql)
  if (minors) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-minors-refusal', id: a.hold_id, text: `vendor refused a request as involving minors (user ${u?.user_id ?? 'unknown'}); run stopped` },
      { nowMs: Date.now(), store }
    )
  }
  if (u && u.n >= REFUSAL_ALERT_COUNT) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-refusals', id: u.user_id, text: `${u.n} refused media requests in 24 h` },
      { nowMs: Date.now(), store }
    )
  }
  return minors
}

/** One planned attempt per quote candidate, in attempt order. Idempotent per hold. */
export async function planMediaAttempts(holdId: string, runId: string, quote: MediaQuoteResult): Promise<void> {
  for (const [i, c] of quote.candidates.entries()) {
    const n = i + 1
    // A retry after a refusal keeps the vendor's default safety.
    const args = n === 1 ? vendors[c.vendor].prepareArgs(c.vendorModelId, c.args) : c.args
    await sql`
      insert into public.media_job_attempts (
        hold_id, attempt_n, run_id, idempotency_key, vendor, vendor_model_id, args, price_snapshot
      ) values (
        ${holdId}, ${n}, ${runId}, ${`${runId}:${n}`}, ${c.vendor}, ${c.vendorModelId},
        ${sql.json(args as never)}, ${sql.json(mediaQuoteSnapshot(quote, c) as never)}
      )
      on conflict (hold_id, attempt_n) do nothing
    `
  }
}

export async function hasMediaAttempts(holdId: string): Promise<boolean> {
  const [r] = await sql`select 1 from public.media_job_attempts where hold_id = ${holdId} limit 1`
  return r != null
}

export async function listMediaAttempts(holdId: string): Promise<AttemptRow[]> {
  return sql<AttemptRow[]>`
    select * from public.media_job_attempts where hold_id = ${holdId} order by attempt_n
  `
}

export async function findAttemptByVendorRequest(
  vendor: Vendor,
  vendorRequestId: string
): Promise<AttemptRow | null> {
  const [r] = await sql<AttemptRow[]>`
    select * from public.media_job_attempts
     where vendor = ${vendor} and vendor_request_id = ${vendorRequestId}
  `
  return r ?? null
}

/** planned → submitting for the lowest planned attempt; the one-live index blocks a second. */
async function claimNextAttempt(holdId: string): Promise<AttemptRow | null> {
  try {
    const [r] = await sql<AttemptRow[]>`
      update public.media_job_attempts
         set status = 'submitting', updated_at = now()
       where hold_id = ${holdId}
         and attempt_n = (
           select min(attempt_n) from public.media_job_attempts
            where hold_id = ${holdId} and status = 'planned'
         )
         and status = 'planned'
      returning *
    `
    return r ?? null
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return null
    throw err
  }
}

async function markAttempt(
  a: AttemptRow,
  from: AttemptRow['status'],
  patch: {
    status: AttemptRow['status']
    failureReason?: string | null
    httpStatus?: number | null
    message?: string | null
    latencyMs?: number
  }
): Promise<boolean> {
  const rows = await sql`
    update public.media_job_attempts
       set status = ${patch.status},
           failure_reason = coalesce(${patch.failureReason ?? null}, failure_reason),
           http_status = coalesce(${patch.httpStatus ?? null}, http_status),
           error_message = coalesce(${patch.message?.slice(0, 500) ?? null}, error_message),
           latency_ms = coalesce(${patch.latencyMs ?? null}, latency_ms),
           updated_at = now()
     where hold_id = ${a.hold_id} and attempt_n = ${a.attempt_n} and status = ${from}
    returning 1
  `
  return rows.length === 1
}

function breakerModelId(a: AttemptRow): string {
  return a.price_snapshot.media?.modelId ?? a.vendor_model_id
}

export type AttemptsOutcome =
  | { kind: 'submitted'; attempt: AttemptRow }
  | { kind: 'rejected'; status: number; code: MediaErrorCode }
  | { kind: 'exhausted'; contentBlocked: boolean; message: string }
  | { kind: 'busy' }

/**
 * Submit planned attempts in order until one is accepted. Fallback-eligible
 * failures (Decision 3) move to the next route; input errors stop the run.
 * The caller owns the hold: release it on rejected/exhausted.
 */
export async function runMediaAttempts(
  holdId: string,
  submitters: VendorSubmitters = defaultSubmitters
): Promise<AttemptsOutcome> {
  for (;;) {
    const a = await claimNextAttempt(holdId)
    if (!a) break
    const t0 = Date.now()
    const res = await submitters.submit(a.vendor, a.vendor_model_id, a.args, a.idempotency_key)
    const latencyMs = Date.now() - t0
    if (res.ok) {
      const [row] = await sql<AttemptRow[]>`
        update public.media_job_attempts
           set status = 'submitted', vendor_request_id = ${res.requestId},
               status_url = ${res.statusUrl}, response_url = ${res.responseUrl},
               cancel_url = ${res.cancelUrl}, latency_ms = ${latencyMs}, updated_at = now()
         where hold_id = ${holdId} and attempt_n = ${a.attempt_n} and status = 'submitting'
        returning *
      `
      recordRouteSuccess(a.vendor, breakerModelId(a))
      return { kind: 'submitted', attempt: row! }
    }
    const vendorErr = vendors[a.vendor].readError(res.status, res.body ?? res.message)
    const moderation = vendorErr.code === 'content_rejected' || isModerationFailure(res.message)
    const c = classifyVendorFailure({
      status: res.status,
      network: res.ambiguous === true,
      contentModeration: moderation,
    })
    await markAttempt(a, 'submitting', {
      status: res.ambiguous ? 'abandoned' : 'failed',
      failureReason: c.reason,
      httpStatus: res.status,
      message: res.message,
      latencyMs,
    })
    if (moderation && (await refusalStopsRun(a, res.body ?? res.message))) {
      await abandonPlanned(holdId)
      return { kind: 'rejected', status: res.status ?? 422, code: 'content_rejected' }
    }
    if (!c.fallback) {
      await abandonPlanned(holdId)
      return { kind: 'rejected', status: res.status ?? 400, code: vendorErr.code }
    }
    if (!moderation) recordRouteFailure(a.vendor, breakerModelId(a))
  }
  const all = await listMediaAttempts(holdId)
  if (all.some((r) => r.status === 'submitting' || r.status === 'submitted' || r.status === 'succeeded')) {
    return { kind: 'busy' }
  }
  const tried = all.filter((r) => r.status === 'failed' || r.status === 'abandoned')
  return {
    kind: 'exhausted',
    contentBlocked: tried.length > 0 && tried.every((r) => r.failure_reason === 'content_moderation'),
    message: 'all media routes failed',
  }
}

async function abandonPlanned(holdId: string): Promise<void> {
  await sql`
    update public.media_job_attempts set status = 'abandoned', updated_at = now()
     where hold_id = ${holdId} and status = 'planned'
  `
}

/** Point the hold and its media_jobs row at a newly submitted attempt. */
async function adoptAttempt(a: AttemptRow): Promise<void> {
  await withTx(async (tx) => {
    const job = await lockJob(tx, a.hold_id)
    await updateJob(tx, a.hold_id, {
      endpoint: a.vendor_model_id,
      priceSnapshot: a.price_snapshot,
      falRequestId: a.vendor_request_id,
      falStatusUrl: a.status_url ?? '',
      falResponseUrl: a.response_url ?? a.status_url ?? '',
      falCancelUrl: a.cancel_url ?? '',
      // A new vendor accepted the job: its own full time limit starts now.
      dispatchedAt: new Date(),
      resultErrorAt: null,
    })
    const billingAccountId = typeof job?.billingAccountId === 'string' ? job.billingAccountId : null
    if (billingAccountId && a.vendor_request_id && !(await lockJob(tx, a.vendor_request_id))) {
      await insertJob(tx, a.vendor_request_id, String(job?.uid ?? ''), billingAccountId, {
        aliasOf: a.hold_id,
      })
    }
  })
  const q = a.price_snapshot.media
  await sql`
    update public.media_jobs
       set state = 'running', vendor = ${a.vendor}, vendor_request_id = ${a.vendor_request_id},
           payload = coalesce(payload, '{}'::jsonb) || ${sql.json({
             status_url: a.status_url,
             cancel_url: a.cancel_url,
             endpoint: a.vendor_model_id,
             ...(q ? { tier_key: q.tierKey } : {}),
           } as never)},
           quoted_cost_usd = ${q?.vendorCostUsd ?? null},
           quoted_price_credits = ${q?.priceCredits ?? null},
           cost_row_id = ${q?.costRowId ?? null}::uuid,
           settings_row_id = ${q?.settingsRowId ?? null}::uuid,
           promotion_id = ${q?.promotionId ?? null}::uuid,
           percent_off_applied = ${q?.percentOffApplied ?? 0},
           price_lines = ${q?.price ? sql.json(q.price as never) : null},
           updated_at = now()
     where id = ${a.hold_id}
  `
}

export type AttemptResultAction =
  /** `code`: why the last attempt failed. */
  | { action: 'settle'; contentBlocked: boolean; code?: MediaErrorCode }
  | { action: 'ignore' }
  | { action: 'failed_over'; attempt: AttemptRow }

/**
 * Gate every vendor result (webhook or sweeper) before it settles.
 * - No attempt row (non-media hold): settle as before.
 * - Not the live attempt, or already decided: ignore; never charged.
 * - Live attempt succeeded: it wins (once) and settles.
 * - Live attempt failed: try the next route under the same hold; settle the
 *   failure only when none is left.
 */
export async function resolveAttemptResult(
  opts: { vendor: Vendor; vendorRequestId: string; ok: boolean; failureDetail?: unknown },
  submitters: VendorSubmitters = defaultSubmitters
): Promise<AttemptResultAction> {
  const a = await findAttemptByVendorRequest(opts.vendor, opts.vendorRequestId)
  if (!a) return { action: 'settle', contentBlocked: false }
  // A succeeded attempt is the producer: finishing it again is safe (one charge), and needed after a failed save.
  if (opts.ok && a.status === 'succeeded') return { action: 'settle', contentBlocked: false }
  // Already marked failed but the job is still open: the server stopped in between, so finish it.
  const again = !opts.ok && a.status === 'failed'
  if (a.status !== 'submitted' && !again) return { action: 'ignore' }
  if (opts.ok) {
    return (await markAttempt(a, 'submitted', { status: 'succeeded' }))
      ? { action: 'settle', contentBlocked: false }
      : { action: 'ignore' }
  }
  const { code } = vendors[opts.vendor].readError(null, opts.failureDetail)
  const moderation = code === 'content_rejected' || isModerationFailure(opts.failureDetail)
  const reason = classifyVendorFailure({ terminalFailed: true, contentModeration: moderation }).reason
  if (!again && !(await markAttempt(a, 'submitted', { status: 'failed', failureReason: reason }))) {
    return { action: 'ignore' }
  }
  if (!moderation && !again) recordRouteFailure(a.vendor, breakerModelId(a))
  if (moderation && (await refusalStopsRun(a, opts.failureDetail))) {
    await abandonPlanned(a.hold_id)
    return { action: 'settle', contentBlocked: true }
  }
  const next = await runMediaAttempts(a.hold_id, submitters)
  if (next.kind === 'submitted') {
    await adoptAttempt(next.attempt)
    return { action: 'failed_over', attempt: next.attempt }
  }
  // Another check is already sending the next try.
  if (next.kind === 'busy') return { action: 'ignore' }
  return { action: 'settle', contentBlocked: next.kind === 'exhausted' && next.contentBlocked, code: next.kind === 'rejected' ? next.code : code }
}

/** Commit lost after the vendor accepted: stop that attempt at the vendor. */
export async function abandonSubmittedAttempt(
  a: AttemptRow,
  submitters: VendorSubmitters = defaultSubmitters
): Promise<void> {
  if (!(await markAttempt(a, 'submitted', { status: 'abandoned', failureReason: 'commit_lost' }))) return
  try {
    await submitters.cancel(a.vendor, a.cancel_url ?? '')
  } catch (err) {
    console.error('vendor cancel of abandoned attempt failed', a.idempotency_key, err)
  }
}
