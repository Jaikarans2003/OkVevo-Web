/**
 * W3a: save the vendor's files first, then charge once, in one transaction with
 * the job row. The lease (finalizing_until) keeps two finishers off the same job;
 * the charge itself is idempotent, so a lapsed lease never charges twice.
 */
import { sql } from '@/lib/db/client'
import { withTx, type TxSql } from '@/lib/db/tx'
import { updateJob } from '@/lib/db/wallet'
import { eventCostUsd, mediaCaptureOutcome, pickEvent, type BillingEvent } from '@/lib/fal/capture'
import { handoffSlotOn } from '@/lib/fal/dispatch'
import { captureCreditsOn } from '@/lib/gateway/captureCredits'
import { reconcileCredits, releaseCredits } from '@/lib/gateway/debit'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import { failedJobError } from './errors'
import { finalizeMediaCapture, mediaCaptureInputs } from './jobs'
import { copyVendorOutputToStorage, extractOutputUrls, unknownOutputUrls } from './outputStorage'

export type MediaOutput = { path: string; signedUrl: string; expiresAt: string; bytes: number }
export type SaveOutput = (o: { runId: string; sourceUrl: string; index: number }) => Promise<MediaOutput>
export type FinishResult = 'finished' | 'busy' | 'retry'
type Absorbed = { credits: number; usd: number; reason: string }

/** Test seams: storage, and a hook at each step (claimed, saved, charge, charged). */
export const finishDeps: { save: SaveOutput; step: (name: string) => Promise<void> } = {
  save: copyVendorOutputToStorage,
  step: async () => {},
}

const LEASE = '2 minutes'

/** Lease token, 'none' when the run has no job row (or it is already closed), null when another finisher holds it. */
async function claimLease(holdId: string): Promise<string | 'none' | null> {
  const [won] = await sql<{ until: string }[]>`
    update public.media_jobs
       set state = 'finalizing', finalizing_until = now() + ${LEASE}::interval
     where id = ${holdId}
       and (state in ('queued', 'running')
            or (state = 'finalizing' and (finalizing_until is null or finalizing_until < now())))
    returning finalizing_until::text as until
  `
  if (won) return won.until
  const [row] = await sql<{ state: string }[]>`select state from public.media_jobs where id = ${holdId}`
  return row?.state === 'finalizing' ? null : 'none'
}

async function renewLease(holdId: string, token: string): Promise<string | null> {
  const [r] = await sql<{ until: string }[]>`
    update public.media_jobs set finalizing_until = now() + ${LEASE}::interval
     where id = ${holdId} and finalizing_until::text = ${token}
    returning finalizing_until::text as until
  `
  return r?.until ?? null
}

async function releaseLease(holdId: string, token: string): Promise<void> {
  await sql`
    update public.media_jobs set state = 'running', finalizing_until = null
     where id = ${holdId} and finalizing_until::text = ${token}
  `
}

/** Close the job row; the settlement row is written once the charge is final. */
async function closeJob(
  tx: TxSql,
  o: { holdId: string; ok: boolean; credits: number; final: boolean; kind: string; outputs?: MediaOutput[] | null; error?: Record<string, unknown>; absorbed?: Absorbed }
): Promise<void> {
  const [row] = await tx<{ run_id: string }[]>`
    update public.media_jobs set
      state = ${o.ok ? 'completed' : 'failed'},
      outputs = ${o.outputs ? tx.json(o.outputs as never) : null},
      error = ${o.error ? tx.json(o.error as never) : null},
      settled_price_credits = ${o.credits},
      settle_state = ${o.final ? 'final' : 'provisional'},
      settled_at = case when ${o.ok} then now() else settled_at end,
      finalizing_until = null,
      absorbed_credits = case when ${o.absorbed != null} then coalesce(absorbed_credits, 0) + ${o.absorbed?.credits ?? 0} else absorbed_credits end,
      absorbed_usd = case when ${o.absorbed != null} then coalesce(absorbed_usd, 0) + ${o.absorbed?.usd ?? 0} else absorbed_usd end,
      absorbed_reason = coalesce(absorbed_reason, ${o.absorbed?.reason ?? null}),
      updated_at = now()
     where id = ${o.holdId} and state not in ('completed', 'failed')
    returning run_id
  `
  if (row && o.final) {
    await tx`
      insert into public.media_settlements (run_id, job_id, credits, kind)
      values (${row.run_id}, ${o.holdId}, ${o.credits}, ${o.kind})
      on conflict (run_id) do nothing
    `
  }
}

/**
 * A failed job, in one transaction: every credit back, the job row closed with its reason, the
 * place free and the next waiting job promoted (the caller's dispatchQueued sends it).
 * `reason` is what the user is told (failedJobError); 'canceled' is the user's own stop.
 */
async function failJob(
  holdId: string,
  o: { reason: string; kind: string; from?: NonNullable<Parameters<typeof releaseCredits>[1]>['from']; absorbed?: Absorbed }
): Promise<boolean> {
  return releaseCredits(holdId, {
    from: o.from ?? ['submitted'],
    patch: o.reason === 'canceled' ? { releaseReason: 'cancelled' } : { releaseReason: 'failed', clientCode: o.reason, clientMessage: failedJobError(o.reason).message },
    inTx: async (tx) => {
      await closeJob(tx, { holdId, ok: false, credits: 0, final: true, kind: o.kind, error: { code: o.reason }, absorbed: o.absorbed })
      const [g] = await tx<{ user_id: string; slot: string }[]>`select user_id, coalesce(hold_id, id) as slot from public.gateway_jobs where id = ${holdId}`
      await handoffSlotOn(tx, g!.user_id, g!.slot)
    },
  })
}

/** The user gets nothing: fail the job, record any vendor cost as absorbed, alert admin. */
export async function returnHold(
  holdId: string,
  o: { reason: string; why: string; from?: NonNullable<Parameters<typeof releaseCredits>[1]>['from']; absorbed?: Absorbed }
): Promise<boolean> {
  const released = await failJob(holdId, { ...o, kind: o.reason })
  if (released) await sendOpsAlert(
    { severity: 'HIGH', condition: `media-${o.reason.replaceAll('_', '-')}`, id: holdId, text: `${o.why}; hold returned${o.absorbed ? `, ${o.absorbed.credits} credits absorbed` : ''}` },
    { nowMs: Date.now(), store: alertStore(sql) }
  )
  return released
}

/**
 * Finish a submitted run. Success: save every output (lease renewed per file),
 * then one transaction charges the producing attempt, releases the rest of the
 * hold, closes the job row and stores the reply. A failed save charges nothing
 * and leaves the job open ('retry'). Failure: `reason` says why (failJob).
 */
export async function finishJob(o: {
  holdId: string
  ok: boolean
  kind: string
  payload?: unknown
  charge?: Omit<Parameters<typeof reconcileCredits>[0], 'requestId' | 'inTx'> & { final: boolean; gateway?: Record<string, unknown> }
  absorbed?: Absorbed
  reason?: string
  /** Media runs must deliver a file: success with none releases the hold and absorbs the vendor cost. */
  requireFile?: boolean
}): Promise<FinishResult> {
  let lease = await claimLease(o.holdId)
  if (lease === null) return 'busy'
  await finishDeps.step('claimed')

  if (!o.ok) {
    await failJob(o.holdId, { reason: o.reason ?? 'vendor_failed', kind: o.kind, absorbed: o.absorbed })
    return 'finished'
  }

  const outputs: MediaOutput[] = []
  const urls = o.payload === undefined ? [] : extractOutputUrls(o.payload)
  const unknown = o.requireFile && urls.length === 0 ? unknownOutputUrls(o.payload) : []
  if (unknown.length > 0) {
    if (lease !== 'none') await releaseLease(o.holdId, lease)
    await sql`update public.media_jobs set error = ${sql.json({ code: 'unknown_output' })} where id = ${o.holdId}`
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-unknown-output', id: o.holdId, text: `vendor reported success with ${unknown.length} file link(s) in an unknown place; job held, nothing charged or refunded` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
    return 'retry'
  }
  if (o.requireFile && urls.length === 0) {
    const absorbed = { credits: o.charge?.actualCredits ?? 0, usd: o.charge?.priceUsd ?? 0, reason: 'no_output' }
    await returnHold(o.holdId, { reason: 'no_output', why: 'vendor reported success with no file', absorbed })
    return 'finished'
  }
  try {
    for (const [index, sourceUrl] of urls.entries()) {
      if (lease !== 'none') {
        lease = await renewLease(o.holdId, lease)
        if (!lease) return 'busy'
      }
      const saved = await finishDeps.save({ runId: o.holdId, sourceUrl, index })
      if (!(saved.bytes > 0)) throw new Error(`output ${index} saved empty`)
      outputs.push(saved)
    }
  } catch (err) {
    console.error('media output save failed; not charged', o.holdId, err)
    if (lease && lease !== 'none') await releaseLease(o.holdId, lease)
    return 'retry'
  }
  if (urls.length > 0) await finishDeps.step('saved')

  const { final, gateway, ...charge } = o.charge!
  const reply =
    outputs.length > 0 && o.payload && typeof o.payload === 'object' && !Array.isArray(o.payload)
      ? { ...(o.payload as Record<string, unknown>), okvevo_media_outputs: outputs.map(({ path, signedUrl, expiresAt }) => ({ path, signedUrl, expiresAt })) }
      : o.payload
  await finishDeps.step('charge')
  await reconcileCredits({
    ...charge,
    requestId: o.holdId,
    inTx: async (tx, debit) => {
      await closeJob(tx, { holdId: o.holdId, ok: true, credits: debit, final, kind: o.kind, outputs, absorbed: o.absorbed })
      await updateJob(tx, o.holdId, {
        settledAt: new Date(),
        settledCredits: debit,
        ...(final ? { captured: true, capturedAt: new Date() } : {}),
        ...gateway,
        ...(reply !== undefined ? { payload: reply } : {}),
      })
    },
  })
  await finishDeps.step('charged')
  return 'finished'
}

/**
 * Changeover: a run the gateway already charged or released (older code, or a
 * crash after the charge) closes its job row with no ledger write.
 */
export async function closeSettledMediaJob(holdId: string): Promise<boolean> {
  const [g] = await sql<{ status: string; code: string | null; credits: number; captured: boolean | null; outputs: MediaOutput[] | null }[]>`
    select status, coalesce(client_code, release_reason) as code, coalesce(settled_credits, actual_credits, estimated_credits) as credits, captured,
           payload->'okvevo_media_outputs' as outputs
      from public.gateway_jobs where id = ${holdId}
  `
  if (!g || (g.status !== 'settled' && g.status !== 'released')) return false
  const ok = g.status === 'settled'
  const outputs = ok ? g.outputs : null
  await withTx((tx) =>
    closeJob(tx, {
      holdId,
      ok,
      credits: ok ? g.credits : 0,
      final: !ok || g.captured === true,
      kind: 'changeover',
      outputs,
      error: !ok && g.code ? { code: g.code } : undefined,
    })
  )
  return true
}

/**
 * Fal's late bill for a media run: refund down to it (one row per bucket), or,
 * when it prices above what was charged, absorb the rest on the job row.
 */
export async function captureLateBill(o: { jobId: string; costUsd: number }): Promise<{ skipped: boolean; kind: string; absorbedCredits: number } | null> {
  const media = await mediaCaptureInputs(o.jobId, o.costUsd)
  const [g] = await sql<{ charged: number; run_id: string }[]>`
    select coalesce(g.settled_credits, g.estimated_credits) as charged, m.run_id
      from public.gateway_jobs g join public.media_jobs m on m.id = g.id
     where g.id = ${o.jobId}
  `
  if (!media || !g) return null
  // A $0 bill (or free credits on our vendor account) never makes the user's job free: final at the charge.
  if (!(o.costUsd > 0)) {
    await captureCreditsOn({ requestId: o.jobId, falUsd: 0, falCredits: g.charged })
    await finalizeMediaCapture({ jobId: o.jobId, runId: g.run_id, credits: g.charged, costUsd: null, kind: 'capture_zero_event' })
    return { skipped: true, kind: 'capture_zero_event', absorbedCredits: 0 }
  }
  const outcome = mediaCaptureOutcome({ ...media, holdCredits: g.charged })
  const wanted = Math.max(media.formulaCredits, media.floorCredits)
  const absorbedCredits = Math.max(0, wanted - outcome.finalCredits)
  const result = await captureCreditsOn({ requestId: o.jobId, falUsd: o.costUsd, falCredits: outcome.finalCredits })
  await finalizeMediaCapture({
    jobId: o.jobId,
    runId: g.run_id,
    credits: outcome.finalCredits,
    costUsd: o.costUsd,
    kind: outcome.kind,
    absorbed: absorbedCredits > 0 ? { credits: absorbedCredits, usd: (o.costUsd * absorbedCredits) / wanted, reason: outcome.kind } : undefined,
  })
  return { skipped: result.skipped, kind: outcome.kind, absorbedCredits }
}

type BillReader = (requestId: string, startIso: string) => Promise<{ status: number; events: BillingEvent[] }>

/**
 * A fal attempt that never delivered (an unclear submit, a replaced or failed vendor)
 * but was billed later: the bill is recorded on the attempt once and added to the
 * job's absorbed columns with an admin alert. The user is never charged for it.
 */
export async function absorbStrayFalBills(readBills: BillReader, limit = 500): Promise<number> {
  // ponytail: re-reads every unbilled attempt for 7 days (one bill lookup each); add a checked-at column if these pile up.
  const rows = await sql<{ hold_id: string; attempt_n: number; vendor_request_id: string; created_at: Date }[]>`
    select hold_id, attempt_n, vendor_request_id, created_at from public.media_job_attempts
     where vendor = 'fal' and status in ('abandoned', 'failed') and vendor_request_id is not null
       and billed_usd is null and created_at > now() - interval '7 days'
     order by created_at desc
     limit ${limit}
  `
  let absorbed = 0
  for (const r of rows) {
    const { events } = await readBills(r.vendor_request_id, new Date(r.created_at.getTime() - 15 * 60_000).toISOString())
    const ev = pickEvent(events, r.vendor_request_id)
    if (!ev) continue
    const usd = eventCostUsd(ev)
    const recorded = await withTx(async (tx) => {
      const [hit] = await tx`
        update public.media_job_attempts set billed_usd = ${usd}
         where hold_id = ${r.hold_id} and attempt_n = ${r.attempt_n} and billed_usd is null
        returning 1
      `
      if (!hit || !(usd > 0)) return false
      await tx`
        update public.media_jobs
           set absorbed_usd = coalesce(absorbed_usd, 0) + ${usd}, absorbed_reason = coalesce(absorbed_reason, 'stray_vendor_bill')
         where id = ${r.hold_id}
      `
      return true
    })
    if (!recorded) continue
    absorbed += 1
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-stray-bill', id: `${r.hold_id}-${r.attempt_n}`, text: `vendor billed an attempt that delivered nothing; absorbed, user not charged` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
  }
  return absorbed
}
