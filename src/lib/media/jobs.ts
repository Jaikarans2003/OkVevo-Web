/**
 * media_jobs state machine helpers (Decision 5).
 * Claim finalizing is idempotent — webhook + sweeper race → one winner.
 */
import { sql } from '@/lib/db/client'

export type MediaJobState = 'queued' | 'running' | 'finalizing' | 'completed' | 'failed'

export type MediaJobRow = {
  id: string
  run_id: string
  user_id: string
  billing_account_id: string
  model_id: string
  state: MediaJobState
  approved_credits: number | null
  held_credits: number | null
  settled_credits: number | null
  vendor: 'fal' | 'higgsfield' | null
  vendor_request_id: string | null
}

/** CAS: running → finalizing. Returns the row only for the caller that won. */
export async function claimMediaJobFinalizing(jobId: string): Promise<MediaJobRow | null> {
  const rows = await sql<MediaJobRow[]>`
    update public.media_jobs
       set state = 'finalizing', updated_at = now()
     where id = ${jobId} and state = 'running'
     returning
       id, run_id, user_id, billing_account_id, model_id, state,
       approved_credits, held_credits, settled_credits, vendor, vendor_request_id
  `
  return rows[0] ?? null
}

/** Unique settlement per run_id — second insert is a no-op (returns false). */
export async function insertMediaSettlement(opts: {
  runId: string
  jobId: string
  credits: number
  falUsd?: number | null
  kind?: string | null
  meta?: Record<string, unknown>
}): Promise<boolean> {
  const inserted = await sql`
    insert into public.media_settlements (run_id, job_id, credits, fal_usd, kind, meta)
    values (
      ${opts.runId},
      ${opts.jobId},
      ${opts.credits},
      ${opts.falUsd ?? null},
      ${opts.kind ?? null},
      ${JSON.stringify(opts.meta ?? {})}::jsonb
    )
    on conflict (run_id) do nothing
    returning run_id
  `
  return inserted.length > 0
}

export async function markMediaJobTerminal(
  jobId: string,
  state: 'completed' | 'failed',
  settledCredits?: number | null
): Promise<void> {
  await sql`
    update public.media_jobs
       set state = ${state},
           settled_credits = coalesce(${settledCredits ?? null}, settled_credits),
           settled_at = case when ${state} = 'completed' then now() else settled_at end,
           updated_at = now()
     where id = ${jobId}
       and state = 'finalizing'
  `
}

export async function listStaleOpenMediaJobs(olderThanMs: number): Promise<MediaJobRow[]> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString()
  return sql<MediaJobRow[]>`
    select
      id, run_id, user_id, billing_account_id, model_id, state,
      approved_credits, held_credits, settled_credits, vendor, vendor_request_id
    from public.media_jobs
    where state in ('queued', 'running')
      and updated_at < ${cutoff}::timestamptz
    order by updated_at asc
    limit 50
  `
}
