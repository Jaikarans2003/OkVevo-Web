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

/** Resolve canonical model_id from a Fal vendor endpoint id (null if not in registry). */
export async function resolveModelIdForVendor(
  vendor: 'fal' | 'higgsfield',
  vendorModelId: string
): Promise<string | null> {
  const rows = await sql<{ model_id: string }[]>`
    select model_id
    from public.media_model_routes
    where vendor = ${vendor}
      and vendor_model_id = ${vendorModelId}
    limit 1
  `
  return rows[0]?.model_id ?? null
}

/**
 * Stamp a running media_jobs row after vendor accept.
 * No-op (returns false) when model_id is unknown or the run_id already exists.
 */
export async function insertMediaJobRunning(opts: {
  id: string
  runId: string
  userId: string
  billingAccountId: string
  modelId: string
  vendor: 'fal' | 'higgsfield'
  vendorRequestId: string
  approvedCredits?: number | null
  heldCredits?: number | null
  payload?: Record<string, unknown> | null
}): Promise<boolean> {
  const inserted = await sql`
    insert into public.media_jobs (
      id, run_id, user_id, billing_account_id, model_id, state,
      approved_credits, held_credits, vendor, vendor_request_id, payload
    ) values (
      ${opts.id},
      ${opts.runId},
      ${opts.userId},
      ${opts.billingAccountId}::uuid,
      ${opts.modelId},
      'running',
      ${opts.approvedCredits ?? null},
      ${opts.heldCredits ?? null},
      ${opts.vendor},
      ${opts.vendorRequestId},
      ${opts.payload ? JSON.stringify(opts.payload) : null}::jsonb
    )
    on conflict (run_id) do nothing
    returning id
  `
  return inserted.length > 0
}

/** Lookup open/any media job by vendor request id (webhook path). */
export async function findMediaJobByVendorRequestId(
  vendor: 'fal' | 'higgsfield',
  vendorRequestId: string
): Promise<MediaJobRow | null> {
  const rows = await sql<MediaJobRow[]>`
    select
      id, run_id, user_id, billing_account_id, model_id, state,
      approved_credits, held_credits, settled_credits, vendor, vendor_request_id
    from public.media_jobs
    where vendor = ${vendor} and vendor_request_id = ${vendorRequestId}
    limit 1
  `
  return rows[0] ?? null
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
