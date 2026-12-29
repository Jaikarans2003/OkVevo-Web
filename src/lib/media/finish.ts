/**
 * W3a: save the vendor's files first, then charge once, in one transaction with
 * the job row. The lease (finalizing_until) keeps two finishers off the same job;
 * the charge itself is idempotent, so a lapsed lease never charges twice.
 */
import { sql } from '@/lib/db/client'
import { withTx, type TxSql } from '@/lib/db/tx'
import { updateJob } from '@/lib/db/wallet'
import { billFor, fullPriceUsd, type BillingEvent } from '@/lib/fal/capture'
import { handoffSlotOn } from '@/lib/fal/dispatch'
import type { FalItemEstimate } from '@/lib/fal/estimate'
import { captureCreditsOn } from '@/lib/gateway/captureCredits'
import { reconcileCredits, releaseCredits } from '@/lib/gateway/debit'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import { failedJobError } from './errors'
import { finalizeMediaCapture, legacyMediaCredits } from './jobs'
import type { FileFacts } from './measure'
import { copyVendorOutputToStorage, extractOutputUrls, unknownOutputUrls } from './outputStorage'
import { priceJob, type Usage } from './priceJob'
import { costOfBilledUse, openMeters, usageAfter, type PriceRecord } from './usage'
import type { Vendor } from './vendors'

export type MediaOutput = { path: string; signedUrl: string; expiresAt: string; bytes: number; facts?: FileFacts | null }
export type SaveOutput = (o: { runId: string; sourceUrl: string; index: number }) => Promise<MediaOutput>
export type FinishResult = 'finished' | 'busy' | 'retry'
type Absorbed = { credits: number; usd: number; reason: string }
type FinalPrice = { usage: Usage; costUsd: number; credits: number }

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

/** The job priced again with its own saved lines, from the files that arrived. Null when they cannot be measured. */
function priceAfter(p: PriceRecord, outputs: MediaOutput[], reply: unknown): FinalPrice | null {
  const usage = usageAfter({ before: p.usage, fixed: p.fixed, measure: p.measure, outputs: outputs.map((o) => o.facts ?? { kind: 'image' }), reply })
  if (!usage) return null
  try {
    const r = priceJob(p.lines, usage, p.settings)
    return r.credits > 0 ? { usage, ...r } : null
  } catch {
    return null
  }
}

/**
 * What we pay a vendor that sends no bill: its full price less its sale, as it said when we last
 * asked (every 6 hours). Null when it gives no estimate, or not one answer for all prices of this job.
 */
async function paidNow(vendor: Vendor, model: string, after: FinalPrice): Promise<number | null> {
  const [r] = await sql<{ usd: number | null }[]>`
    select (${after.costUsd}::numeric * avg(l.vendor_cost_now_usd / nullif(l.cost_usd, 0)) * (1 - max(l.vendor_discount_percent) / 100))::float8 as usd
      from public.media_prices l
      join public.media_vendor_models v on v.vendor = l.vendor and v.vendor_model_id = l.vendor_model_id
     where l.vendor = ${vendor} and l.vendor_model_id = ${model} and l.valid_to is null and l.when_settings <@ ${sql.json(after.usage.settings)}
       and (v.cost_check ->> 'estimated')::boolean and l.vendor_checked_at > now() - interval '1 day'
    having count(distinct l.vendor_discount_percent) = 1 and count(*) = count(l.vendor_discount_percent)
  `
  return r?.usd ?? null
}

/** A finished draft, kept on its job so its owner can have the same vendor complete it. */
function draftMark(p: PriceRecord | undefined, by: { vendor: Vendor; requestId: string }, reply: unknown) {
  if (!p?.draft) return null
  const { id: from, days, ...facts } = p.draft
  const id = from === 'request_id' ? by.requestId : (reply as { draft_id?: unknown } | null)?.draft_id
  return typeof id === 'string' && id ? { ...facts, id, vendor: by.vendor, until: new Date(Date.now() + days * 864e5).toISOString() } : null
}

/** Close the job row; the settlement row is written once the charge is final. */
async function closeJob(
  tx: TxSql,
  o: {
    holdId: string
    ok: boolean
    credits: number
    final: boolean
    kind: string
    outputs?: MediaOutput[] | null
    error?: Record<string, unknown>
    absorbed?: Absorbed
    price?: FinalPrice | null
    draft?: ReturnType<typeof draftMark>
  }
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
      price_lines = price_lines || ${o.price ? tx.json({ final: o.price } as never) : tx.json({})},
      payload = case when ${o.draft != null} then coalesce(payload, '{}'::jsonb) || ${tx.json({ draft: o.draft ?? null } as never)} else payload end,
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
  /** Priced from the price table: charged again from the files that arrived, never above `hold`. */
  price?: { record: PriceRecord; hold: number; vendor: Vendor; requestId: string }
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
  let absorbed = o.absorbed
  const after = o.price ? priceAfter(o.price.record, outputs, o.payload) : null
  if (o.price && after) {
    const { hold, record } = o.price
    charge.actualCredits = Math.min(after.credits, hold)
    charge.priceUsd = after.costUsd
    const over = after.credits - charge.actualCredits
    if (over > 0) absorbed = { credits: over, usd: over / (record.settings.creditsPerUsd * record.settings.markup), reason: 'over_hold' }
  }
  const reply =
    outputs.length > 0 && o.payload && typeof o.payload === 'object' && !Array.isArray(o.payload)
      ? { ...(o.payload as Record<string, unknown>), okvevo_media_outputs: outputs.map(({ path, signedUrl, expiresAt }) => ({ path, signedUrl, expiresAt })) }
      : o.payload
  const paid = final && o.price && after ? await paidNow(o.price.vendor, charge.model ?? '', after) : null
  await finishDeps.step('charge')
  await reconcileCredits({
    ...charge,
    requestId: o.holdId,
    inTx: async (tx, debit) => {
      await closeJob(tx, { holdId: o.holdId, ok: true, credits: debit, final, kind: o.kind, outputs, absorbed, price: after, draft: o.price && draftMark(o.price.record, o.price, o.payload) })
      await updateJob(tx, o.holdId, {
        settledAt: new Date(),
        settledCredits: debit,
        ...(final ? { captured: true, capturedAt: new Date(), ...(paid != null ? { capturedFalUsd: paid } : {}) } : {}),
        ...gateway,
        ...(reply !== undefined ? { payload: reply } : {}),
      })
    },
  })
  await finishDeps.step('charged')
  if (o.price && !after) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-not-measured', id: o.holdId, text: 'the finished files could not be measured; charged the price shown before the run' },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
  }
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

type LateBill = { skipped: boolean; kind: string; absorbedCredits: number }

/** The two costs mean the same: within 1%, or a rounding step on a very small job. */
const sameCost = (a: number, b: number) => Math.abs(a - b) <= Math.max(b * 0.01, 0.0001)

type Bill = {
  jobId: string
  /** What we pay. */
  costUsd: number
  /** The price before a sale, when the bill itself names one. */
  listUsd?: number
  events?: BillingEvent[]
  /** The vendor's free estimate for the request as it was sent. Throws when there is no answer now: nothing is settled, ask again later. */
  estimate?: (model: string, args: Record<string, unknown>) => Promise<FalItemEstimate | null>
}

/**
 * The vendor's bill for a job priced from the price table. Its full price counts, before any sale.
 * The same as ours: done. Lower: the difference goes back, in proportion when a campaign price
 * applied. Higher: OkVevo pays it, and the vendor model is marked, because its price or formula is wrong.
 * Full price unknown: a lower bill alone gives nothing back, the model is marked for /admin. Use that
 * only the bill can count is charged at our saved price, never the most that was held.
 */
async function settleTableBill(
  o: Bill,
  j: { charged: number; run_id: string; quoted: number; model: string | null; args: Record<string, unknown> | null; price: PriceRecord & { final?: FinalPrice } }
): Promise<LateBill> {
  const paid = o.costUsd
  const final = j.price.final?.usage
  const ours = j.price.final?.costUsd ?? j.quoted
  const asBilled = sameCost(paid, ours)
  const estimate = asBilled || !o.estimate || !j.model || !j.args ? null : await o.estimate(j.model, j.args)
  const known = o.listUsd && o.listUsd > paid ? o.listUsd : asBilled ? paid : fullPriceUsd({ paidUsd: paid, ours, estimate })
  const full = known ?? (paid > ours ? paid : openMeters(j.price, final).length ? (costOfBilledUse(j.price, final, o.events ?? [], [paid, ours]) ?? paid) : ours)

  const perUsd = j.price.settings.creditsPerUsd * j.price.settings.markup
  const campaign = j.price.lines.some((l) => l.campaignCredits != null)
  const same = sameCost(full, ours)
  const atFull = Math.ceil((campaign ? (j.charged * full) / ours : full * perUsd) - 1e-6)
  const credits = same || full > ours ? j.charged : Math.min(j.charged, atFull)
  const over = same ? 0 : Math.max(0, full - ours)
  const kind = over > 0 ? 'price_too_low' : 'capture'
  const absorbedCredits = over > 0 ? Math.ceil(over * perUsd - 1e-6) : 0
  const result = await captureCreditsOn({ requestId: o.jobId, falUsd: paid, falCredits: credits })
  await finalizeMediaCapture({
    jobId: o.jobId, runId: j.run_id, credits, costUsd: full, paidUsd: paid, kind,
    absorbed: over > 0 ? { credits: absorbedCredits, usd: over, reason: kind } : undefined,
  })
  const unclear = known === null && over === 0 && !sameCost(paid, full)
  if (over > 0 || unclear) {
    const parts = (o.events ?? []).map(({ quantity, unit, unit_price }) => ({ quantity, unit, unit_price }))
    await sql`
      update public.media_vendor_models v
         set price_problem = ${sql.json({ job: o.jobId, at: new Date().toISOString(), billed_usd: unclear ? paid : full, our_usd: unclear ? full : ours, parts } as never)}, updated_at = now()
        from public.media_jobs m
       where m.id = ${o.jobId} and v.vendor = m.vendor and v.vendor_model_id = m.payload ->> 'endpoint' and (${over > 0} or v.price_problem is null)
    `
  } else if (asBilled) {
    await sql`
      update public.media_vendor_models v set price_problem = null, updated_at = now()
        from public.media_jobs m
       where m.id = ${o.jobId} and v.vendor = m.vendor and v.vendor_model_id = m.payload ->> 'endpoint'
         and (v.price_problem ->> 'billed_usd')::numeric < (v.price_problem ->> 'our_usd')::numeric
    `
  }
  if (over > 0) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-price-too-low', id: o.jobId, text: `vendor billed more than our price table says; price or formula is wrong, ${absorbedCredits} credits absorbed, user not charged` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
  }
  return { skipped: result.skipped, kind, absorbedCredits }
}

/**
 * Fal's late bill for a media run: refund down to the full price (one row per bucket), or, when it
 * is above what was charged, the user keeps the price shown. Null when it is no media run.
 */
export async function captureLateBill(o: Bill): Promise<LateBill | null> {
  const [g] = await sql<{ charged: number; run_id: string; quoted: number; model: string | null; args: Record<string, unknown> | null; price: (PriceRecord & { final?: FinalPrice }) | null }[]>`
    select coalesce(g.settled_credits, g.estimated_credits) as charged, m.run_id, m.quoted_cost_usd::float8 as quoted, m.price_lines as price,
           a.vendor_model_id as model, a.args
      from public.gateway_jobs g join public.media_jobs m on m.id = g.id
      left join public.media_job_attempts a on a.hold_id = g.id and a.vendor_request_id = g.fal_request_id
     where g.id = ${o.jobId}
  `
  if (!g) return null
  // A $0 bill (or free credits on our vendor account) never makes the user's job free: final at the charge.
  if (!(o.costUsd > 0)) {
    await captureCreditsOn({ requestId: o.jobId, falUsd: 0, falCredits: g.charged })
    await finalizeMediaCapture({ jobId: o.jobId, runId: g.run_id, credits: g.charged, costUsd: null, kind: 'capture_zero_event' })
    return { skipped: true, kind: 'capture_zero_event', absorbedCredits: 0 }
  }
  if (g.price) return settleTableBill(o, { ...g, price: g.price })
  // A job from before the price table: its bill at our markup, never above what was charged; OkVevo pays the rest.
  const wanted = (await legacyMediaCredits(o.costUsd)).credits
  const credits = Math.min(g.charged, wanted)
  const absorbedCredits = wanted - credits
  const kind = absorbedCredits > 0 ? 'absorbed_cost_overage' : 'capture'
  const result = await captureCreditsOn({ requestId: o.jobId, falUsd: o.costUsd, falCredits: credits })
  await finalizeMediaCapture({
    jobId: o.jobId, runId: g.run_id, credits, costUsd: o.costUsd, kind,
    absorbed: absorbedCredits > 0 ? { credits: absorbedCredits, usd: (o.costUsd * absorbedCredits) / wanted, reason: kind } : undefined,
  })
  return { skipped: result.skipped, kind, absorbedCredits }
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
    const { costUsd: usd } = billFor(events, r.vendor_request_id)
    if (!(usd > 0)) continue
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
