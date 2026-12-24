/**
 * media_jobs state machine helpers (Decision 5).
 * Claim finalizing is idempotent — webhook + sweeper race → one winner.
 */
import { sql } from '@/lib/db/client'
import type { MediaQuoteSnapshot } from '@/lib/fal/priceGate'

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
  settled_price_credits: number | null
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
  quote?: MediaQuoteSnapshot | null
  payload?: Record<string, unknown> | null
}): Promise<boolean> {
  const q = opts.quote ?? null
  const payload = q ? { ...opts.payload, tier_key: q.tierKey } : opts.payload
  const inserted = await sql`
    insert into public.media_jobs (
      id, run_id, user_id, billing_account_id, model_id, state,
      approved_credits, held_credits, vendor, vendor_request_id, payload,
      quoted_cost_usd, quoted_price_credits, cost_row_id, settings_row_id,
      promotion_id, percent_off_applied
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
      ${payload ? sql.json(payload as never) : null},
      ${q?.vendorCostUsd ?? null},
      ${q?.priceCredits ?? null},
      ${q?.costRowId ?? null}::uuid,
      ${q?.settingsRowId ?? null}::uuid,
      ${q?.promotionId ?? null}::uuid,
      ${q?.percentOffApplied ?? 0}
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
      approved_credits, held_credits, settled_price_credits, vendor, vendor_request_id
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
       approved_credits, held_credits, settled_price_credits, vendor, vendor_request_id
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
  settledCredits: number | null,
  settleState: 'provisional' | 'final'
): Promise<void> {
  await sql`
    update public.media_jobs
       set state = ${state},
           settled_price_credits = case when settle_state = 'final' then settled_price_credits
                                        else coalesce(${settledCredits}, settled_price_credits) end,
           settle_state = case when settle_state = 'final' then 'final' else ${settleState} end,
           settled_at = case when ${state} = 'completed' then now() else settled_at end,
           updated_at = now()
     where id = ${jobId}
       and state = 'finalizing'
  `
}

/**
 * Terminal step after the gateway settle (fix 1). Completed = output copied
 * and the gateway charge booked. Final (settlement row now) when that charge
 * is captured, the job failed, or no gateway hold exists; otherwise
 * provisional at the hold until the capture job books the final.
 */
export async function finishMediaJob(
  job: Pick<MediaJobRow, 'id' | 'run_id' | 'held_credits' | 'approved_credits'>,
  ok: boolean,
  kind: string
): Promise<void> {
  const [g] = await sql<{ settled_credits: number | null; captured: boolean | null }[]>`
    select settled_credits, captured from public.gateway_jobs where id = ${job.id}
  `
  const credits = ok ? (g?.settled_credits ?? job.held_credits ?? job.approved_credits ?? 0) : 0
  const final = !ok || !g || g.captured === true
  if (final) await insertMediaSettlement({ runId: job.run_id, jobId: job.id, credits, kind })
  await markMediaJobTerminal(job.id, ok ? 'completed' : 'failed', credits, final ? 'final' : 'provisional')
}

/**
 * Credits for a billed media job, in SQL numeric (no float drift):
 * formula = ceil(cost × markup × (1 − percent_off/100) × credits_per_usd),
 * floor = ceil(cost × credits_per_usd) unless the promotion allows below cost.
 * Null when the job has no quote (pre-r6 row).
 */
export async function mediaCaptureInputs(
  jobId: string,
  costUsd: number
): Promise<{ formulaCredits: number; floorCredits: number; honoured: boolean; quotedUsd: number | null } | null> {
  const rows = await sql<{ formula: number; floor: number; honoured: boolean; quoted: string | null }[]>`
    select
      m.quoted_cost_usd as quoted,
      ceil(${String(costUsd)}::numeric * s.markup * (1 - m.percent_off_applied / 100.0)
           * s.credits_per_usd)::int as formula,
      case when coalesce(p.allow_below_cost, false) then 0
           else ceil(${String(costUsd)}::numeric * s.credits_per_usd)::int end as floor,
      exists (
        select 1 from public.media_vendor_cost_history h
         where h.vendor = m.vendor
           and h.model_path = m.payload->>'endpoint'
           and h.honour_vendor_sale_end
           and h.valid_from <= m.created_at
           and h.vendor_sale_ends_at > m.created_at
      ) as honoured
    from public.media_jobs m
    join public.media_pricing_settings s on s.id = m.settings_row_id
    left join public.media_price_promotions p on p.id = m.promotion_id
    where m.id = ${jobId}
  `
  const r = rows[0]
  return r
    ? { formulaCredits: r.formula, floorCredits: r.floor, honoured: r.honoured, quotedUsd: r.quoted == null ? null : Number(r.quoted) }
    : null
}

/** Capture booked the final charge: stamp the job final and write its settlement row. */
export async function finalizeMediaCapture(o: {
  jobId: string
  runId: string
  credits: number
  costUsd: number | null
  kind: string
}): Promise<void> {
  await sql`
    update public.media_jobs
       set settle_state = 'final',
           settled_price_credits = ${o.credits},
           settled_cost_usd = ${o.costUsd},
           updated_at = now()
     where id = ${o.jobId}
  `
  await insertMediaSettlement({
    runId: o.runId,
    jobId: o.jobId,
    credits: o.credits,
    falUsd: o.costUsd,
    kind: o.kind,
  })
}

export async function listStaleOpenMediaJobs(olderThanMs: number): Promise<MediaJobRow[]> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString()
  return sql<MediaJobRow[]>`
    select
      id, run_id, user_id, billing_account_id, model_id, state,
      approved_credits, held_credits, settled_price_credits, vendor, vendor_request_id
    from public.media_jobs
    where state in ('queued', 'running')
      and updated_at < ${cutoff}::timestamptz
    order by updated_at asc
    limit 50
  `
}
