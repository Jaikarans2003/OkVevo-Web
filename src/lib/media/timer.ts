/**
 * W3b: every-minute timer. Picks open jobs by last_checked_at (never-checked
 * first), claims each one, works a few at a time and stops before the scheduler
 * deadline. Checking never touches updated_at. `checkJob` is the only reader of a
 * running job's vendor answer: the wait route, the queue's status and result
 * calls and the 12-hour sweep all run it, so no path can leave a job stuck.
 */
import { sql } from '@/lib/db/client'
import { readGatewayJob } from '@/lib/gateway/debit'
import { dispatchQueued, resumeStuckMediaSubmit, settleFalJob } from '@/lib/fal/handleQueue'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import { listMediaAttempts, type AttemptRow } from './attempts'
import { closeSettledMediaJob, finishDeps, returnHold } from './finish'
import { extractOutputUrls } from './outputStorage'
import { mediaVendor, vendorOfSnapshot, type VendorResult } from './vendors'

export const UNKNOWN_RELEASE_MS = 30 * 60_000
/** From the vendor's acceptance; then the job is stopped and every credit returned. */
export const PICTURE_LIMIT_MS = 15 * 60_000
export const RUNNING_LIMIT_MS = 60 * 60_000
/** A finished job whose result answers HTTP 5xx is tried this long. */
export const RESULT_ERROR_MS = 2 * 60_000
export const SAVE_GIVE_UP_MS = 10 * 60_000
export const REFUND_ALERT_MS = 45 * 60_000

export type TimerJob = {
  id: string
  state: string
  type: string | null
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
      (select type from public.media_models where id = m.model_id) as type,
      case when jsonb_typeof(m.payload) = 'string' then (m.payload #>> '{}')::jsonb else m.payload end as payload
  `
}

export async function readTimerJob(id: string): Promise<TimerJob | null> {
  const [r] = await sql<TimerJob[]>`
    select m.id, m.state, m.vendor, m.vendor_request_id, m.created_at, m.error, t.type,
      case when jsonb_typeof(m.payload) = 'string' then (m.payload #>> '{}')::jsonb else m.payload end as payload
      from public.media_jobs m left join public.media_models t on t.id = m.model_id where m.id = ${id}
  `
  if (r) return r
  // A hold an old app (1.0.1) left open, outside our model list: only the hold exists.
  const hold = await readGatewayJob(id)
  if (!hold || (hold.status !== 'submitted' && hold.status !== 'unknown')) return null
  return {
    id: hold.id,
    state: hold.status === 'submitted' ? 'running' : 'queued',
    type: null,
    vendor: null,
    vendor_request_id: hold.falRequestId ?? null,
    created_at: hold.createdAt ?? new Date(),
    payload: null,
    error: null,
  }
}

/** Check one job by its hold id, now. */
export async function checkHold(id: string): Promise<CheckOutcome> {
  const job = await readTimerJob(id)
  return job ? checkJob(job) : 'skipped'
}

/** Return the hold, then send the job that took its place. */
async function returnAndDispatch(id: string, uid: string, o: Parameters<typeof returnHold>[1]): Promise<boolean> {
  const released = await returnHold(id, o)
  if (released) await dispatchQueued(uid)
  return released
}

/** When this job's result first answered HTTP 5xx. */
async function resultErrorSince(id: string): Promise<number> {
  const [r] = await sql<{ at: Date }[]>`
    update public.gateway_jobs set result_error_at = coalesce(result_error_at, now()) where id = ${id} returning result_error_at as at
  `
  return r!.at.getTime()
}

/**
 * Past its limit with nothing left that can finish it (still running, unreachable, or a
 * vendor switch cut off mid-call): stop what can be stopped, return the hold, alert admin.
 * A file that comes later is delivered free (deliverLateFiles).
 * Higgsfield's quote is its final price, so a stop it did not confirm is absorbed;
 * a fal bill for it is absorbed later by absorbStrayFalBills.
 */
async function giveUp(job: TimerJob, hold: Hold, attempts: AttemptRow[], why: string): Promise<CheckOutcome> {
  const open = attempts.length
    ? attempts.filter((a) => (a.status === 'submitting' || a.status === 'submitted' || a.status === 'succeeded') && a.status_url)
    : [{ vendor: vendorOfSnapshot(hold.priceSnapshot), status_url: hold.falStatusUrl ?? null, cancel_url: hold.falCancelUrl ?? null, price_snapshot: null }]
  let absorbed: { credits: number; usd: number; reason: string } | undefined
  for (const a of open) {
    const vendor = mediaVendor(a.vendor)
    if (!vendor || !a.status_url) continue
    const stopped = await vendor.cancelAndConfirm(a.cancel_url ?? '', a.status_url).catch((err) => {
      console.error('timer cancel at the limit failed', job.id, err)
      return false
    })
    const q = a.price_snapshot?.media
    if (!stopped && vendor.quoteIsFinal && q) absorbed ??= { credits: q.priceCredits, usd: q.vendorCostUsd, reason: 'vendor_stop_unconfirmed' }
  }
  const reason = job.error?.code === 'unknown_output' ? 'unknown_output' : 'timed_out'
  const out = await settleFalJob({ requestId: job.id, ok: false, userCancel: true, reason, absorbed })
  if (out) return 'pending'
  await alert('media-stuck-released', job.id, `${why}; hold returned${absorbed ? `, ${absorbed.credits} credits absorbed` : ''}`)
  return 'released'
}

type Hold = NonNullable<Awaited<ReturnType<typeof readGatewayJob>>>

/** One job, start to end: resume, ask the vendor (or use the saved webhook result), finish or give up. */
export async function checkJob(job: TimerJob, nowMs = Date.now()): Promise<CheckOutcome> {
  if (await closeSettledMediaJob(job.id)) return 'closed'
  const hold = await readGatewayJob(job.id)
  const age = nowMs - job.created_at.getTime()
  if (hold?.cancelRequested && hold.status !== 'released' && hold.status !== 'settled' && age > REFUND_ALERT_MS) {
    await alert('media-refund-pending', job.id, `stop requested but credits still held after ${Math.round(age / 60_000)} min`)
  }
  if (job.state === 'queued' && hold?.status !== 'submitted') {
    if (hold?.status === 'dispatching') return (await resumeStuckMediaSubmit(job.id)) ? 'pending' : 'skipped'
    if (hold?.status === 'unknown' && age > UNKNOWN_RELEASE_MS) {
      return (await returnAndDispatch(job.id, hold.uid, { reason: 'submit_unknown', why: 'vendor never confirmed the submit in 30 min', from: ['unknown'] })) ? 'released' : 'skipped'
    }
    return 'skipped'
  }
  if (hold?.status !== 'submitted') return 'skipped'

  const running = nowMs - (hold.dispatchedAt ?? job.created_at).getTime()
  const late = running > (job.type === 'image' ? PICTURE_LIMIT_MS : RUNNING_LIMIT_MS)
  const minutes = `${Math.round(running / 60_000)} min`
  const attempts = await listMediaAttempts(job.id)
  if (job.error?.code === 'unknown_output') return late ? giveUp(job, hold, attempts, `unknown file link not resolved after ${minutes}`) : 'held'
  const live =
    attempts.find((a) => a.status === 'submitted' || a.status === 'succeeded') ??
    // Server stopped between marking the try failed and closing the job: finish that now.
    (attempts.some((a) => a.status === 'submitting') ? undefined : attempts.find((a) => a.status === 'failed' && a.vendor_request_id === hold.falRequestId))
  if (attempts.length > 0 && !live) return late ? giveUp(job, hold, attempts, `no vendor attempt left running after ${minutes}`) : 'pending'
  const vendor = mediaVendor(live?.vendor ?? job.vendor ?? vendorOfSnapshot(hold.priceSnapshot))
  const statusUrl = live?.status_url ?? job.payload?.status_url ?? hold.falStatusUrl
  if (!vendor || !statusUrl) return late ? giveUp(job, hold, attempts, `no vendor address after ${minutes}`) : 'skipped'

  let result: VendorResult
  try {
    // A signed webhook result is used as-is, except a success on fal's queue: that file is re-fetched with our key.
    result = live?.result_state === 'failed' || (live?.result_state === 'success' && !vendor.falQueue)
      ? { state: live.result_state, payload: live.result }
      : await vendor.getResult(statusUrl)
  } catch (err) {
    console.error('timer vendor check failed', job.id, err)
    result = { state: 'pending', payload: null }
  }
  if (result.trouble === 'key_refused') await alert('media-key-refused', vendor.name, `${vendor.name} refuses our key; its jobs wait until their time limit, then credits go back`)
  if (result.trouble === 'result_error' && nowMs - (await resultErrorSince(job.id)) > RESULT_ERROR_MS) result = { state: 'failed', payload: result.payload }
  // The file exists. Remembered as a success, so deliverLateFiles goes on asking after the limit.
  if (result.trouble === 'result_unreadable' && live) {
    await sql`
      update public.media_job_attempts set result_state = 'success', result_at = coalesce(result_at, now())
       where hold_id = ${live.hold_id} and attempt_n = ${live.attempt_n} and result_state is distinct from 'success'
    `
  }
  if (result.state === 'pending') return late ? giveUp(job, hold, attempts, `not finished after ${minutes}`) : 'pending'
  const firstSeen = live
    ? (await sql<{ at: Date }[]>`
        update public.media_job_attempts set result_at = coalesce(result_at, now())
         where hold_id = ${live.hold_id} and attempt_n = ${live.attempt_n}
        returning result_at as at
      `)[0]!.at.getTime()
    : null
  const ok = result.state === 'success'
  const settleId = vendor.settleKey === 'hold' || !job.vendor_request_id ? job.id : job.vendor_request_id
  const settled = await settleFalJob({
    requestId: settleId,
    ok,
    payload: ok ? result.payload : undefined,
    failureDetail: ok ? undefined : result.payload,
    // The user stopped it: never try another vendor.
    userCancel: !ok && hold.cancelRequested,
  })
  if (settled === 'retry' && (firstSeen === null ? late : nowMs - firstSeen > SAVE_GIVE_UP_MS)) {
    if ((await readTimerJob(job.id))?.error?.code === 'unknown_output') return 'held'
    // Another finisher holding the lease may be about to save and charge: wait for it.
    const [leased] = await sql`select 1 from public.media_jobs where id = ${job.id} and state = 'finalizing' and finalizing_until > now()`
    if (leased) return 'pending'
    const q = live?.price_snapshot.media
    const absorbed = { credits: q?.priceCredits ?? 0, usd: q?.vendorCostUsd ?? 0, reason: 'file_not_saved' }
    return (await returnAndDispatch(job.id, hold.uid, { reason: 'file_not_saved', why: 'vendor file could not be saved for 10 min', absorbed })) ? 'released' : 'pending'
  }
  if (settled === 'ignored' && late) return giveUp(job, hold, attempts, `vendor result can no longer settle after ${minutes}`)
  return settled === 'busy' || settled === 'retry' || settled === 'failed_over' || settled === 'ignored' ? 'pending' : 'finished'
}

/**
 * A file that arrives after every credit was returned is delivered free: saved and
 * shown, never charged. Results from a vendor that was replaced stay ignored
 * because the job they belong to completed with the other vendor's file.
 */
export async function deliverLateFiles(limit = 10, deadlineMs = Infinity): Promise<number> {
  const rows = await sql<{ hold_id: string; attempt_n: number }[]>`
    select a.hold_id, a.attempt_n
      from public.media_job_attempts a join public.media_jobs m on m.id = a.hold_id
     where m.state = 'failed' and m.outputs is null and a.result_state = 'success'
       and a.result_at > now() - interval '7 days'
       and coalesce(m.error->>'code', '') not in ('no_output', 'unknown_output')
       and (a.vendor <> 'fal' or a.status_url is not null)
     order by a.updated_at
     limit ${limit}
  `
  let delivered = 0
  for (const r of rows) {
    if (Date.now() >= deadlineMs) break
    const a = (await listMediaAttempts(r.hold_id)).find((x) => x.attempt_n === r.attempt_n)
    const vendor = a && mediaVendor(a.vendor)
    if (!a || !vendor) continue
    try {
      const result = vendor.falQueue ? await vendor.getResult(a.status_url ?? '') : { state: 'success', payload: a.result }
      const urls = result.state === 'success' ? extractOutputUrls(result.payload) : []
      if (urls.length === 0) throw new Error(`no deliverable file (${result.state})`)
      const outputs = []
      for (const [index, sourceUrl] of urls.entries()) outputs.push(await finishDeps.save({ runId: r.hold_id, sourceUrl, index }))
      const done = await sql`
        update public.media_jobs
           set state = 'completed', outputs = ${sql.json(outputs as never)}, settled_price_credits = 0,
               settled_at = now(), updated_at = now()
         where id = ${r.hold_id} and state = 'failed' and outputs is null
        returning 1
      `
      delivered += done.length
    } catch (err) {
      console.error('late file not delivered yet', r.hold_id, err)
      // To the back of the line, so a row that keeps failing never blocks newer files.
      await sql`update public.media_job_attempts set updated_at = now() where hold_id = ${r.hold_id} and attempt_n = ${r.attempt_n}`
    }
  }
  return delivered
}

/**
 * Old-app jobs that have a hold but no job row, oldest first.
 * ponytail: 20 a minute and no claim (finishing twice is safe); the 60-minute limit empties the list. Can go once no such hold is open.
 */
async function jobsWithoutRow(): Promise<TimerJob[]> {
  const rows = await sql<{ id: string }[]>`
    select g.id from public.gateway_jobs g
     where g.status in ('submitted', 'unknown') and g.provider = 'fal' and g.alias_of is null
       and not exists (select 1 from public.media_jobs m where m.id = g.id)
     order by g.dispatched_at nulls first
     limit 20
  `
  return (await Promise.all(rows.map((r) => readTimerJob(r.id)))).filter((j) => j !== null)
}

/** The every-minute run: a few jobs at a time, stopping before the deadline. */
export async function runTimer(o: { deadlineMs: number; batch?: number; parallel?: number }): Promise<Record<CheckOutcome, number>> {
  const counts: Record<CheckOutcome, number> = { closed: 0, finished: 0, pending: 0, released: 0, held: 0, skipped: 0 }
  const parallel = o.parallel ?? 4
  counts.finished += await deliverLateFiles(10, o.deadlineMs - 20_000)
  const run = async (jobs: TimerJob[]) => {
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
  while (Date.now() < o.deadlineMs) {
    const jobs = await claimJobsToCheck(o.batch ?? 20)
    if (jobs.length === 0) break
    await run(jobs)
  }
  await run(await jobsWithoutRow())
  return counts
}
