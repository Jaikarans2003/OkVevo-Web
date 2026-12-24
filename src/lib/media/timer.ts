/**
 * W3b: every-minute timer. Picks open jobs by last_checked_at (never-checked
 * first), claims each one, works a few at a time and stops before the scheduler
 * deadline. Checking never touches updated_at. The wait route runs the same
 * per-job check, so a job finishes whether or not the app is open.
 */
import { sql } from '@/lib/db/client'
import { readGatewayJob } from '@/lib/gateway/debit'
import { resumeStuckMediaSubmit, settleFalJob } from '@/lib/fal/handleQueue'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import { listMediaAttempts } from './attempts'
import { closeSettledMediaJob, returnHold } from './finish'
import { mediaVendor, type VendorResult } from './vendors'

export const UNKNOWN_RELEASE_MS = 30 * 60_000
export const RUNNING_LIMIT_MS = 2 * 60 * 60_000
export const SAVE_GIVE_UP_MS = 10 * 60_000
export const REFUND_ALERT_MS = 45 * 60_000

export type TimerJob = {
  id: string
  state: string
  vendor: string | null
  vendor_request_id: string | null
  created_at: Date
  payload: { status_url?: string; cancel_url?: string } | null
  error: { code?: string } | null
}

export type CheckOutcome = 'closed' | 'finished' | 'pending' | 'released' | 'held' | 'skipped'

const alert = (condition: string, id: string, text: string) =>
  sendOpsAlert({ severity: 'HIGH', condition, id, text }, { nowMs: Date.now(), store: alertStore(sql) })

/** Claim up to `limit` open jobs not checked in the last `everyMs`; a concurrent run skips them. */
export async function claimJobsToCheck(limit: number, everyMs = 50_000): Promise<TimerJob[]> {
  return sql<TimerJob[]>`
    update public.media_jobs m set last_checked_at = now()
     where m.id in (
       select id from public.media_jobs
        where state in ('queued', 'running', 'finalizing')
          and (last_checked_at is null or last_checked_at < now() - ${`${everyMs} milliseconds`}::interval)
        order by last_checked_at asc nulls first
        limit ${limit}
        for update skip locked
     )
    returning m.id, m.state, m.vendor, m.vendor_request_id, m.created_at, m.error,
      case when jsonb_typeof(m.payload) = 'string' then (m.payload #>> '{}')::jsonb else m.payload end as payload
  `
}

export async function readTimerJob(id: string): Promise<TimerJob | null> {
  const [r] = await sql<TimerJob[]>`
    select id, state, vendor, vendor_request_id, created_at, error,
      case when jsonb_typeof(payload) = 'string' then (payload #>> '{}')::jsonb else payload end as payload
      from public.media_jobs where id = ${id}
  `
  return r ?? null
}

/** One job, start to end: resume, ask the vendor (or use the saved webhook result), finish or give up. */
export async function checkJob(job: TimerJob, nowMs = Date.now()): Promise<CheckOutcome> {
  if (await closeSettledMediaJob(job.id)) return 'closed'
  const hold = await readGatewayJob(job.id)
  const age = nowMs - job.created_at.getTime()
  if (hold?.cancelRequested && hold.status !== 'released' && hold.status !== 'settled' && age > REFUND_ALERT_MS) {
    await alert('media-refund-pending', job.id, `stop requested but credits still held after ${Math.round(age / 60_000)} min`)
  }
  if (job.state === 'queued') {
    if (hold?.status === 'dispatching') return (await resumeStuckMediaSubmit(job.id)) ? 'pending' : 'skipped'
    if (hold?.status === 'unknown' && age > UNKNOWN_RELEASE_MS) {
      return (await returnHold(job.id, { reason: 'submit_unknown', why: 'vendor never confirmed the submit in 30 min', from: ['unknown'] })) ? 'released' : 'skipped'
    }
    return 'skipped'
  }
  if (job.error?.code === 'unknown_output') return 'held'

  const attempts = await listMediaAttempts(job.id)
  const live = attempts.find((a) => a.status === 'submitted' || a.status === 'succeeded')
  const vendor = mediaVendor(live?.vendor ?? job.vendor ?? '')
  const statusUrl = live?.status_url ?? job.payload?.status_url
  if (!vendor || !statusUrl) return 'skipped'

  let result: VendorResult
  try {
    // A signed webhook result is used as-is, except on fal's queue: there the result is re-fetched with our key.
    result = live?.result_state && live.result_state !== 'pending' && !vendor.falQueue
      ? { state: live.result_state, payload: live.result }
      : await vendor.getResult(statusUrl)
  } catch (err) {
    console.error('timer vendor check failed', job.id, err)
    return 'pending'
  }
  if (result.state === 'pending') {
    if (age <= RUNNING_LIMIT_MS) return 'pending'
    try {
      await vendor.cancelAndConfirm(live?.cancel_url ?? job.payload?.cancel_url ?? '', statusUrl)
    } catch (err) {
      console.error('timer cancel of a 2 h job failed', job.id, err)
    }
    await settleFalJob({ requestId: job.id, ok: false, userCancel: true })
    return 'released'
  }
  const firstSeen = live
    ? (await sql<{ at: Date }[]>`
        update public.media_job_attempts set result_at = coalesce(result_at, now())
         where hold_id = ${live.hold_id} and attempt_n = ${live.attempt_n}
        returning result_at as at
      `)[0]!.at.getTime()
    : nowMs
  const ok = result.state === 'success'
  const settleId = vendor.settleKey === 'hold' || !job.vendor_request_id ? job.id : job.vendor_request_id
  const settled = await settleFalJob({ requestId: settleId, ok, payload: ok ? result.payload : undefined, failureDetail: ok ? undefined : result.payload })
  if (settled === 'retry' && nowMs - firstSeen > SAVE_GIVE_UP_MS) {
    const q = live?.price_snapshot.media
    const absorbed = { credits: q?.priceCredits ?? 0, usd: q?.vendorCostUsd ?? 0, reason: 'file_not_saved' }
    return (await returnHold(job.id, { reason: 'file_not_saved', why: 'vendor file could not be saved for 10 min', absorbed })) ? 'released' : 'pending'
  }
  return settled === 'busy' || settled === 'retry' || settled === 'failed_over' || settled === 'ignored' ? 'pending' : 'finished'
}

/** The every-minute run: a few jobs at a time, stopping before the deadline. */
export async function runTimer(o: { deadlineMs: number; batch?: number; parallel?: number }): Promise<Record<CheckOutcome, number>> {
  const counts: Record<CheckOutcome, number> = { closed: 0, finished: 0, pending: 0, released: 0, held: 0, skipped: 0 }
  const parallel = o.parallel ?? 4
  while (Date.now() < o.deadlineMs) {
    const jobs = await claimJobsToCheck(o.batch ?? 20)
    if (jobs.length === 0) break
    for (let i = 0; i < jobs.length && Date.now() < o.deadlineMs; i += parallel) {
      const outs = await Promise.all(
        jobs.slice(i, i + parallel).map((j) =>
          checkJob(j).catch((err) => {
            console.error('timer job failed', j.id, err)
            return 'pending' as const
          })
        )
      )
      for (const out of outs) counts[out] += 1
    }
  }
  return counts
}
