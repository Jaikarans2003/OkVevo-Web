import { NextRequest, NextResponse } from 'next/server';

import { env } from '@/config/env';
import { sql } from '@/lib/db/client';
import type { TxSql } from '@/lib/db/tx';
import {
  getBillingById,
  getBillingByOrgId,
  getBillingByUserId,
  getJob,
  updateJob,
  type BillingAccountData,
} from '@/lib/db/wallet';
import { isEntitled } from '@/lib/billing/entitlement';
import { auth } from '@/lib/firebase-admin';
import { insertMediaJobRunning } from '@/lib/media/jobs';
import { mediaQuoteSnapshot, quoteWithin, type MediaQuoteResult } from '@/lib/media/quote';
import { finishJob } from '@/lib/media/finish';
import { checkHold } from '@/lib/media/timer';
import {
  abandonSubmittedAttempt,
  defaultSubmitters,
  hasMediaAttempts,
  planMediaAttempts,
  resolveAttemptResult,
  runMediaAttempts,
  type VendorSubmitters,
} from '@/lib/media/attempts';
import { falServerKey } from '@/lib/fal/client';
import {
  applyAmbiguous,
  cancelFalJob,
  claimQueuedToDispatching,
  handoffSlot,
  handoffSlotOn,
  recoverStaleRunningSlots,
  releaseInactiveQueued,
  takeNextQueued,
  type Promoted,
} from '@/lib/fal/dispatch';
import {
  dailySpendAlertUsd,
  parseQueue,
  PLAN_SLOTS,
  QUEUE_CAP,
  QueueFullError,
  slotWaitMessage,
  slotsForPlan,
  spendAlertCrossed,
  type SlotDecision,
} from '@/lib/fal/falQueue';
import { indexPayloadMedia, MediaResolveError, resolveUploadRefs } from '@/lib/fal/mediaResolve';
import { persistSoulCharacter, soulCharacterDenied } from '@/lib/media/soulCharacters';
import { failedJobError, mediaErrorBody, mediaErrorResponse, type MediaErrorCode } from '@/lib/media/errors';
import { vendorOfSnapshot, vendors, type Vendor } from '@/lib/media/vendors';
import { holdCountsAsAbandoned } from '@/lib/fal/holdSweep';
import { parseFalQueuePath } from '@/lib/fal/queuePath';
import {
  FAILED_STATUS_HTTP,
  RELEASED_STATUS,
  SETTLED_STATUS_BODY,
} from '@/lib/fal/statusContract';
import { clientRequestHash } from '@/lib/fal/idempotency';
import { FAL_NOT_ACCEPTED_MESSAGE, PLAN_INACTIVE_MESSAGE } from '@/lib/fal/jobMachine';
import { gatewayIdToken } from '@/lib/gateway/auth';
import {
  getIdemRow,
  getQueue,
  InsufficientCreditsError,
  OrgAccessDeniedError,
  PlanNotActiveError,
  claimFalSubmit,
  commitFalSubmitted,
  falRunDocId,
  IdempotencyConflictError,
  markFalRun,
  peekFalRun,
  readGatewayJob,
  releaseCredits,
  reserveFalRun,
} from '@/lib/gateway/debit';
import { invalidTokenResponse } from '@/lib/gateway/httpErrors';
import {
  endCustomerRefFromRequest,
  orgPublicIdFromRequest,
} from '@/lib/orgs/orgContext';
import { MAX_JOB_CREDITS, type PriceSnapshot } from '@/lib/fal/priceGate';
import { alertStore } from '@/lib/ops/alertStore';
import { sendOpsAlert, utcDay } from '@/lib/ops/alert';
/** The same run_id again while the first one is being started, or when its answer was lost. */
const ALREADY_SENT = 'This was already sent. Check your jobs before trying again. It is charged only once.';
/** The desktop app looks for the word "idempotency". */
const OTHER_REQUEST = 'This was already sent with other settings or files (idempotency conflict). Check your jobs before trying again.';
const JOB_NOT_FOUND = 'That job was not found.';
const STILL_RUNNING = 'This is still being made.';
const FILE_GONE = 'This file is no longer available.';

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status });
}

function proxyUrls(modelId: string, requestId: string) {
  const base = `${env.siteUrl}/api/gateway/media/queue/${modelId}/requests/${requestId}`;
  return {
    request_id: requestId,
    response_url: base,
    status_url: `${base}/status`,
    cancel_url: `${base}/cancel`,
  };
}

export async function uidFromRequest(request: NextRequest): Promise<string | null> {
  const token = gatewayIdToken(request);
  if (!token) return null;
  try {
    return (await auth.verifyIdToken(token)).uid;
  } catch {
    return null;
  }
}

/**
 * 'ignored' / 'failed_over' mean the run is not finished: callers must not
 * finish its media_jobs row (a late result from an old attempt, or the next
 * route was submitted under the same hold). 'busy': another finisher holds the
 * job. 'retry': the file could not be saved, nothing was charged; deliver again.
 */
export async function settleFalJob(opts: {
  requestId: string;
  ok: boolean;
  payload?: unknown;
  /** Vendor error text/payload; used to spot content moderation. */
  failureDetail?: unknown;
  userCancel?: boolean;
  /** Why it failed, for the user's sentence (failedJobError); default: the vendor's own reason. */
  reason?: string;
  /** Vendor cost OkVevo keeps paying for (a stop the vendor did not confirm). */
  absorbed?: Parameters<typeof finishJob>[0]['absorbed'];
}): Promise<'ignored' | 'failed_over' | 'busy' | 'retry' | void> {
  const job = await readGatewayJob(opts.requestId);
  if (!job || job.status !== 'submitted') return;
  const requestId = job.id;
  let reason = opts.reason ?? (opts.userCancel ? 'canceled' : 'vendor_failed');
  if (await hasMediaAttempts(requestId)) {
    const liveRequestId = job.falRequestId ?? '';
    if (opts.requestId !== requestId && opts.requestId !== liveRequestId) return 'ignored';
    const vendor = (job.priceSnapshot as PriceSnapshot | undefined)?.media?.vendor ?? 'fal';
    if (opts.userCancel) {
      await sql`
        update public.media_job_attempts set status = 'abandoned', failure_reason = 'user_cancel', updated_at = now()
         where hold_id = ${requestId} and status in ('planned', 'submitting', 'submitted')
      `;
    } else {
      const r = await resolveAttemptResult({
        vendor,
        vendorRequestId: liveRequestId,
        ok: opts.ok,
        failureDetail: opts.failureDetail,
      });
      if (r.action !== 'settle') return r.action === 'ignore' ? 'ignored' : 'failed_over';
      reason = r.contentBlocked ? 'content_blocked' : (r.code ?? reason);
    }
  }
  const mediaQuote = (job.priceSnapshot as PriceSnapshot | undefined)?.media;
  // A hold without a quote is from app 1.0.1. That app is gone and nobody can collect its file: credits back.
  if (!opts.ok || !mediaQuote) {
    const done = await finishJob({
      holdId: requestId,
      ok: false,
      kind: opts.userCancel ? 'cancel' : 'vendor_failed',
      reason,
      absorbed: opts.absorbed,
    });
    if (done !== 'finished') return done;
    await finishSlot(job.uid, job.holdId || requestId);
    return;
  }
  const endpoint = job.endpoint || '';
  const args = job.submitArgs ?? {};
  const done = await finishJob({
    holdId: requestId,
    ok: true,
    kind: 'settle',
    payload: opts.payload,
    // The producing attempt's quote, capped at the hold. A later fal bill only refunds (capture job).
    charge: {
      actualCredits: Math.min(mediaQuote.priceCredits, job.estimatedCredits),
      provider: 'fal',
      model: endpoint,
      priceUsd: mediaQuote.vendorCostUsd,
      final: vendors[mediaQuote.vendor].quoteIsFinal,
    },
    requireFile: !mediaQuote.price?.measure.no_file,
    ...(mediaQuote.price
      ? { price: { record: mediaQuote.price, hold: job.estimatedCredits, vendor: mediaQuote.vendor, requestId: job.falRequestId ?? '' } }
      : {}),
  });
  if (done !== 'finished') return done;
  if (opts.payload !== undefined) {
    await indexPayloadMedia(endpoint, opts.payload, args, job.uid, requestId);
  }
  try {
    await persistSoulCharacter(job.uid, endpoint, args, opts.payload);
  } catch (err) {
    console.error('soul character persist failed', err);
    await sendOpsAlert(
      {
        severity: 'HIGH',
        condition: 'soul-character-record-failed',
        id: requestId,
        text: `settled ${endpoint} but media_soul_characters write failed`,
      },
      { nowMs: Date.now(), store: alertStore(sql) }
    );
  }
  await finishSlot(job.uid, job.holdId || requestId);
}

async function slotView(uid: string, holdId: string) {
  const [billing, queue] = await Promise.all([
    getBillingByUserId(sql, uid),
    getQueue(sql, uid),
  ]);
  const decision = slotsForPlan(billing?.plan, billing?.planStatus);
  const parsed = parseQueue(queue);
  const queuedAt = parsed.queued.indexOf(holdId);
  const running = parsed.running.includes(holdId) || queuedAt < 0;
  return {
    jobId: holdId,
    slotsInUse: parsed.running.length,
    slotsLimit: decision.admit ? decision.slots : 0,
    queuePosition: queuedAt >= 0 ? queuedAt + 1 : 0,
    state: (queuedAt >= 0 ? 'queued' : running ? 'running' : 'done') as 'queued' | 'running' | 'done',
  };
}

function withSlot(
  body: Record<string, unknown>,
  slot: { jobId: string; slotsInUse: number; slotsLimit: number; queuePosition: number; state: 'queued' | 'running' | 'done' }
) {
  return {
    ...body,
    // The media job (hold) id for /api/gateway/media/jobs/:id, whatever request_id the vendor path uses.
    job_id: slot.jobId,
    state: slot.state,
    queue_position: slot.queuePosition,
    slots_in_use: slot.slotsInUse,
    slots_limit: slot.slotsLimit,
    ...(slot.state === 'queued'
      ? { message: slotWaitMessage(slot.slotsInUse, slot.slotsLimit) }
      : {}),
  };
}

async function submitPromoted(uid: string, promoted: Promoted | null) {
  if (!promoted) return;
  await submitReservedHold(uid, promoted.runId, promoted.holdId, true, false);
}

async function finishSlot(uid: string, holdId: string) {
  const promoted = await handoffSlot(uid, holdId);
  await submitPromoted(uid, promoted);
  await dispatchQueued(uid);
}

/** For releaseCredits: the place goes to the next waiting job in the same transaction. */
const freesPlace = (uid: string, holdId: string) => async (tx: TxSql) => {
  await handoffSlotOn(tx, uid, holdId);
};

type SubmitOutcome =
  | { ok: true; requestId: string }
  | { ok: false; status: number; message: string; code?: MediaErrorCode };

async function alertFal(condition: string, id: string, text: string) {
  try {
    await sendOpsAlert(
      { severity: 'HIGH', condition, id, text },
      { nowMs: Date.now(), store: alertStore(sql) }
    );
  } catch (err) {
    console.error('ops alert write failed', condition, err);
  }
}

function jobVendor(job: { priceSnapshot?: unknown }) {
  return vendors[vendorOfSnapshot(job.priceSnapshot)];
}

/** A cancel ack only means "requested". Release once the vendor reports a terminal failure. */
async function cancelAtVendor(
  holdId: string,
  vendor: Vendor,
  cancelUrl: string,
  statusUrl: string
): Promise<boolean> {
  if (!(await vendors[vendor].cancelAndConfirm(cancelUrl, statusUrl))) return false;
  await settleFalJob({ requestId: holdId, ok: false, userCancel: true });
  return (await readGatewayJob(holdId))?.status === 'released';
}

/**
 * B5: one hold, many attempts. Tries each planned route in order; releases the
 * hold once only when no route accepted the job.
 */
async function submitMediaRun(
  uid: string,
  runId: string,
  holdId: string,
  heldCredits: number,
  follow: boolean,
  submitters: VendorSubmitters
): Promise<SubmitOutcome> {
  const outcome = (await hasMediaAttempts(holdId))
    ? await runMediaAttempts(holdId, submitters)
    : ({ kind: 'exhausted', contentBlocked: false, message: 'media attempts missing' } as const);
  if (outcome.kind === 'busy') {
    return { ok: false, status: 202, message: ALREADY_SENT };
  }
  if (outcome.kind !== 'submitted') {
    const contentBlocked = outcome.kind === 'exhausted' && outcome.contentBlocked;
    const clientMessage = contentBlocked
      ? failedJobError('content_blocked').message
      : outcome.kind === 'rejected'
        ? failedJobError(outcome.code).message
        : FAL_NOT_ACCEPTED_MESSAGE;
    await releaseCredits(holdId, {
      from: ['dispatching'],
      inTx: freesPlace(uid, holdId),
      patch: {
        releaseReason: 'fal_not_accepted',
        clientMessage,
        ...(contentBlocked
          ? { clientCode: 'content_blocked' }
          : outcome.kind === 'rejected'
            ? { clientCode: outcome.code }
            : {}),
      },
    });
    await markFalRun(uid, runId, { phase: 'released' });
    if (follow) {
      await finishSlot(uid, holdId);
      await dispatchQueued(uid);
    }
    if (outcome.kind === 'rejected') {
      return { ok: false, status: outcome.status, message: clientMessage, code: outcome.code };
    }
    return contentBlocked
      ? { ok: false, status: 422, message: clientMessage, code: 'content_rejected' }
      : { ok: false, status: 502, message: clientMessage, code: 'generation_failed' };
  }
  const a = outcome.attempt;
  await updateJob(sql, holdId, { endpoint: a.vendor_model_id, priceSnapshot: a.price_snapshot });
  const committed = await commitFalSubmitted({
    holdId,
    uid,
    runId,
    falRequestId: a.vendor_request_id!,
    falStatusUrl: a.status_url ?? '',
    falResponseUrl: a.response_url ?? a.status_url ?? '',
    falCancelUrl: a.cancel_url ?? '',
  });
  if (!committed.ok) {
    await abandonSubmittedAttempt(a, submitters);
    return { ok: false, status: RELEASED_STATUS.http, message: RELEASED_STATUS.message };
  }
  const quote = a.price_snapshot.media;
  try {
    const jobRow = await getJob(sql, holdId);
    const billingAccountId =
      typeof jobRow?.billingAccountId === 'string' ? jobRow.billingAccountId : null;
    if (quote && billingAccountId) {
      await insertMediaJobRunning({
        id: holdId,
        runId,
        userId: uid,
        billingAccountId,
        modelId: quote.modelId,
        vendor: a.vendor,
        vendorRequestId: a.vendor_request_id!,
        approvedCredits: heldCredits,
        heldCredits,
        quote,
        payload: { status_url: a.status_url, cancel_url: a.cancel_url, endpoint: a.vendor_model_id },
      });
    }
  } catch (err) {
    console.error('media_jobs insert after media submit failed', holdId, err);
  }
  if (committed.cancelRequested && a.cancel_url) {
    if (await cancelAtVendor(holdId, a.vendor, a.cancel_url, a.status_url ?? '')) {
      return { ok: false, status: RELEASED_STATUS.http, message: RELEASED_STATUS.message };
    }
  }
  return { ok: true, requestId: holdId };
}

const UNKNOWN_RELEASE_HINT =
  'Check the Fal dashboard usage page for its window, then scripts/drama-release-hold.ts.';

export async function submitReservedHold(
  uid: string,
  runId: string,
  holdId: string,
  _keepHoldId: boolean,
  follow: boolean,
  submitters: VendorSubmitters = defaultSubmitters
): Promise<SubmitOutcome> {
  const ready = await claimQueuedToDispatching(uid, runId, holdId);
  if (!ready) {
    const lost = await readGatewayJob(holdId);
    if (lost?.releaseReason === 'plan_inactive') {
      return { ok: false, status: 403, message: PLAN_INACTIVE_MESSAGE, code: 'plan_inactive' };
    }
    if (lost?.status === 'released') return { ok: false, status: RELEASED_STATUS.http, message: RELEASED_STATUS.message };
    return { ok: false, status: 202, message: ALREADY_SENT };
  }
  const claimed = await claimFalSubmit(uid, runId, holdId);
  if (claimed === 'cancelled') {
    const released = await releaseCredits(holdId, {
      from: ['dispatching'],
      inTx: freesPlace(uid, holdId),
      patch: { releaseReason: 'cancelled' },
    });
    if (released) {
      await markFalRun(uid, runId, { phase: 'released' });
      if (follow) await finishSlot(uid, holdId);
    }
    return { ok: false, status: RELEASED_STATUS.http, message: RELEASED_STATUS.message };
  }
  if (claimed !== 'claimed') return { ok: false, status: 202, message: ALREADY_SENT };
  const job = await readGatewayJob(holdId);
  if (!job || job.status !== 'dispatching' || !job.endpoint) {
    if (job?.status === 'dispatching') {
      await releaseCredits(holdId, {
        from: ['dispatching'],
        inTx: freesPlace(uid, holdId),
        patch: { releaseReason: 'fal_not_accepted', clientMessage: FAL_NOT_ACCEPTED_MESSAGE },
      });
      await markFalRun(uid, runId, { phase: 'released' });
      if (follow) await finishSlot(uid, holdId);
      return { ok: false, status: 502, message: FAL_NOT_ACCEPTED_MESSAGE, code: 'generation_failed' };
    }
    return { ok: false, status: 202, message: ALREADY_SENT };
  }
  return submitMediaRun(uid, runId, holdId, job.estimatedCredits, follow, submitters);
}

/**
 * Sweep: submit claimed but never recorded (the request died mid-send). Past the
 * abandoned threshold the outcome is unknown — same handoff as applyAmbiguous.
 */
export async function sweepStuckDispatching(holdId: string, nowMs: number): Promise<boolean> {
  const data = await getJob(sql, holdId);
  const uid = typeof data?.uid === 'string' ? data.uid : '';
  const runId = typeof data?.runId === 'string' ? data.runId : '';
  if (data?.status !== 'dispatching' || !uid || !runId) return false;
  const idem = await getIdemRow(sql, falRunDocId(uid, runId));
  if (idem?.submitStarted !== true) return false;
  const abandoned = holdCountsAsAbandoned({
    status: 'dispatching',
    createdAtMs: (data.createdAt as Date | undefined)?.getTime() ?? nowMs,
    dispatchedAtMs: (data.dispatchedAt as Date | undefined)?.getTime() ?? null,
    nowMs,
    falRequestId: data.falRequestId,
  });
  if (!abandoned) return false;
  const moved = await applyAmbiguous(uid, runId, holdId);
  if (!moved.ok) return false;
  await alertFal(
    'fal-submit-unknown',
    holdId,
    `Fal submit for ${holdId} was claimed but never recorded. Hold kept, not resubmitted. ${UNKNOWN_RELEASE_HINT}`
  );
  await submitPromoted(uid, moved.promoted);
  await dispatchQueued(uid);
  return true;
}

/**
 * A media submit stuck in `submitting` for over 2 minutes (server stopped mid-call):
 * vendors that dedupe by Idempotency-Key get the same body and key again; others wait.
 */
export async function resumeStuckMediaSubmit(
  holdId: string,
  submitters: VendorSubmitters = defaultSubmitters
): Promise<boolean> {
  const job = await readGatewayJob(holdId);
  if (job?.status !== 'dispatching' || typeof job.uid !== 'string' || typeof job.runId !== 'string') return false;
  const safe = Object.values(vendors).filter((v) => v.resendSafe).map((v) => v.name);
  const reset = await sql`
    update public.media_job_attempts set status = 'planned', updated_at = now()
     where hold_id = ${holdId} and status = 'submitting' and vendor_request_id is null
       and vendor = any(${safe}) and updated_at < now() - interval '2 minutes'
    returning 1
  `;
  if (reset.length === 0) return false;
  await submitMediaRun(job.uid, job.runId, holdId, job.estimatedCredits, false, submitters);
  return true;
}

/** Start queued holds up to the live plan limit. Idempotent: takeNextQueued returns each id once. */
export async function dispatchQueued(
  uid: string,
  nowMs = Date.now()
): Promise<{ abandoned: string[] }> {
  await releaseInactiveQueued(uid);
  const stale = await recoverStaleRunningSlots(uid, nowMs);
  for (let n = 0; n < PLAN_SLOTS.max + QUEUE_CAP; n++) {
    const next = await takeNextQueued(uid);
    if (!next) return { abandoned: stale.abandoned };
    const result = await submitReservedHold(uid, next.runId, next.holdId, true, false);
    if (!result.ok && result.status !== 202) continue;
  }
  return { abandoned: stale.abandoned };
}

export async function dispatchQueuedUsers(
  nowMs = Date.now()
): Promise<{ users: number; recovered: number; abandoned: number }> {
  let recovered = 0;
  let abandoned = 0;
  const dispatching = await sql`select id from gateway_jobs where status = 'dispatching'`;
  for (const row of dispatching) {
    if (await sweepStuckDispatching(row.id as string, nowMs)) recovered += 1;
  }
  const [waiting, pending] = await Promise.all([
    sql`select user_id from fal_queues where queued_count > 0`,
    sql`select user_id from fal_queues where needs_submit = true`,
  ]);
  const uids = new Set([...waiting, ...pending].map((row) => row.user_id as string));
  for (const uid of uids) {
    const got = await dispatchQueued(uid, nowMs);
    for (const holdId of got.abandoned) {
      abandoned += 1;
      await alertFal(
        'hold-queued-dead-slots',
        holdId,
        `queued hold ${holdId} abandoned behind terminal running slots. ` +
          `Hold kept, not submitted. ${UNKNOWN_RELEASE_HINT}`
      );
    }
  }
  return { users: uids.size, recovered, abandoned };
}

/** Alert only; never throws. Balance, MAX_JOB_CREDITS, and idempotency gate the submit. */
export async function alertDailySpend(
  day: string,
  rawUsd: number,
  alertUsd: number,
  nowMs: number
): Promise<void> {
  try {
    const spendRows = await sql`select fal_usd, fal_usd_held from spend_daily where day = ${day}`;
    const spend = spendRows[0];
    const spendUsd = Number(spend?.fal_usd ?? 0) + Number(spend?.fal_usd_held ?? 0) + rawUsd;
    if (!spendAlertCrossed(spendUsd, alertUsd)) return;
    await sendOpsAlert(
      {
        severity: 'HIGH',
        condition: 'daily-spend',
        id: day,
        text: `daily Fal spend $${spendUsd.toFixed(2)} passed the $${alertUsd} alert. Submits are not blocked.`,
      },
      { nowMs, store: alertStore(sql) }
    );
  } catch (err) {
    console.error('spend alert failed', err);
  }
}

async function handleSubmit(
  uid: string,
  modelId: string,
  args: Record<string, unknown>,
  payer: { orgPublicId: string | null; endCustomerRef: string | null },
  mediaQuote: MediaQuoteResult
): Promise<Response> {
  if (!falServerKey()) {
    console.error('media submit refused: FAL_KEY missing');
    return mediaErrorResponse('internal_error');
  }
  const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
  const approved = typeof args.approved_credits === 'number' ? args.approved_credits : null;
  if (!runId) return jsonError(400, 'run_id is required for every metered submit');

  const replay = async (holdId: string, state: 'queued' | 'running') =>
    NextResponse.json(
      withSlot(
        { ...proxyUrls(modelId, holdId), status: state === 'queued' ? 'IN_QUEUE' : 'IN_PROGRESS', logs: [] },
        { ...(await slotView(uid, holdId)), state }
      )
    );

  // Hashed before any signed URL is minted: files stay as the refs the app sent.
  const bodyHash = clientRequestHash(modelId, args);
  const peeked = await peekFalRun(uid, runId, bodyHash);
  if (peeked.action === 'conflict') return jsonError(409, OTHER_REQUEST);
  if (peeked.action === 'replay' && peeked.falRequestId) {
    return replay(peeked.holdId || peeked.falRequestId, 'running');
  }
  if (peeked.action === 'replay' && peeked.holdId) {
    const existing = await readGatewayJob(peeked.holdId);
    if (existing?.status === 'queued') return replay(existing.holdId || existing.id, 'queued');
  }
  if (peeked.action === 'replay' || peeked.action === 'unknown') return jsonError(202, ALREADY_SENT);

  if (await soulCharacterDenied(uid, mediaQuote.candidates.map((c) => c.args))) {
    return mediaErrorResponse('invalid_setting', {
      fields: [{ field: 'custom_reference_id', reason: 'not_allowed', ask: 'That character is not in your account. Pick one of your own.' }],
    });
  }
  let quote = mediaQuote;
  try {
    // Each vendor gets its own quoted body (media_job_attempts).
    const candidates = await Promise.all(
      mediaQuote.candidates.map(async (c) => ({ ...c, args: await resolveUploadRefs(c.args, uid) }))
    );
    quote = { ...mediaQuote, candidates };
  } catch (err) {
    if (!(err instanceof MediaResolveError)) throw err;
    console.error('media submit: file not usable', err.message);
    return mediaErrorResponse('unsupported_file', { message: 'One of the files is no longer available. Please add it again.' });
  }

  const nowMs = Date.now();
  const day = utcDay(nowMs);
  const snapshot = mediaQuoteSnapshot(quote);
  // 'continue': the hold is already there and was checked when it was made.
  if (peeked.action !== 'continue') {
    if (!(snapshot.rawUsd > 0) || quote.holdCredits <= 0) {
      console.error('media submit refused: no positive price', modelId);
      return mediaErrorResponse('internal_error');
    }
    await alertDailySpend(day, snapshot.rawUsd, dailySpendAlertUsd(process.env), nowMs);
    if (quote.holdCredits > MAX_JOB_CREDITS) {
      return mediaErrorResponse('invalid_setting', {
        message: `This would need ${quote.holdCredits.toLocaleString('en-US')} credits. One job can use at most ${MAX_JOB_CREDITS.toLocaleString('en-US')}. Choose a shorter length or a lower quality.`,
      });
    }
    if (approved != null && quote.holdCredits > approved) {
      return jsonError(409, 'The price went up since you confirmed it. Nothing was charged. Please confirm the new price.');
    }
  }
  const extra = {
    endpoint: modelId,
    requestedModel: modelId,
    unit: snapshot.unit,
    unitPrice: snapshot.unitPrice,
    submitArgs: args,
    spendDay: day,
    runId,
  };
  try {
    const { reserved, quote: held } = await reserveMediaRun({ uid, runId, bodyHash, ...payer, quote, extra });
    if (reserved.kind === 'replay' && reserved.falRequestId) return replay(reserved.holdId, 'running');
    if (reserved.kind === 'unknown') return jsonError(202, ALREADY_SENT);
    const holdId = reserved.holdId;
    await planMediaAttempts(holdId, runId, held);
    const accepted = async (state: 'queued' | 'running', queuePosition?: number) => {
      const slot = await slotView(uid, holdId);
      return NextResponse.json(
        withSlot(
          { ...proxyUrls(modelId, holdId), status: 'IN_QUEUE', logs: [] },
          { ...slot, state, queuePosition: queuePosition ?? slot.queuePosition }
        )
      );
    };
    if (reserved.placement === 'queued') return accepted('queued', reserved.position);
    const outcome = await submitReservedHold(uid, runId, holdId, false, true);
    if (outcome.ok) return accepted('running', 0);
    return outcome.code
      ? NextResponse.json(mediaErrorBody(outcome.code, { message: outcome.message }), { status: outcome.status })
      : jsonError(outcome.status, outcome.message);
  } catch (err) {
    if (err instanceof OrgAccessDeniedError) {
      return NextResponse.json(
        { error: { message: err.code, code: err.code } },
        { status: 403 }
      );
    }
    if (err instanceof PlanNotActiveError) {
      return mediaErrorResponse('plan_inactive');
    }
    if (err instanceof InsufficientCreditsError) {
      const s = err.shortfall;
      if (!s) return mediaErrorResponse('insufficient_credits');
      const code = s.kind === 'refund_pending' || s.kind === 'credits_held' ? s.kind : 'insufficient_credits';
      return mediaErrorResponse(code, {
        message: s.message,
        credits_needed: s.needed,
        credits_available: s.available,
        credits_held: s.held,
        credits_refunding: s.refund,
      });
    }
    if (err instanceof IdempotencyConflictError) {
      return jsonError(409, OTHER_REQUEST);
    }
    if (err instanceof QueueFullError) {
      return mediaErrorResponse('busy', {
        message: `You already have ${QUEUE_CAP} generations waiting. Let some finish, then try again.`,
      });
    }
    throw err;
  }
}

/**
 * Hold for a media quote, with its job row. When the balance cannot cover the
 * dearest route, that route drops and the hold falls to the dearest one it can pay.
 */
export async function reserveMediaRun(
  o: Omit<Parameters<typeof reserveFalRun>[0], 'estimatedCredits' | 'mediaJob' | 'extra'> & {
    quote: MediaQuoteResult;
    extra: Record<string, unknown>;
  }
): Promise<{ reserved: Awaited<ReturnType<typeof reserveFalRun>>; quote: MediaQuoteResult }> {
  const { quote: first, extra, ...base } = o;
  let quote = first;
  for (;;) {
    const snapshot = mediaQuoteSnapshot(quote);
    try {
      const reserved = await reserveFalRun({
        ...base,
        estimatedCredits: quote.holdCredits,
        extra: { ...extra, priceSnapshot: snapshot, reservedFalUsd: snapshot.rawUsd },
        mediaJob: { modelId: quote.modelId, quote: snapshot.media, clientRef: quote.request.client_ref ?? null },
      });
      return { reserved, quote };
    } catch (err) {
      const cheaper = err instanceof InsufficientCreditsError ? quoteWithin(quote, quote.holdCredits - 1) : null;
      if (!cheaper) throw err;
      quote = cheaper;
    }
  }
}

/** Read-side mirror of debit.ts slotsForPayingWallet: prepaid child orgs ride the super-org's plan. */
export async function slotsForPayingWalletRead(billing: BillingAccountData): Promise<SlotDecision> {
  if (billing.accessMode === 'prepaid' && billing.ownerOrgId) {
    const parentRows = await sql`select parent_id from organizations where id = ${billing.ownerOrgId}`;
    const parentId = parentRows[0]?.parent_id as string | undefined;
    if (parentId) {
      const parentBilling = await getBillingByOrgId(sql, parentId);
      return slotsForPlan(parentBilling?.plan, 'active');
    }
    return slotsForPlan(billing.plan, 'active');
  }
  return slotsForPlan(billing.plan, billing.planStatus);
}

/**
 * W2f: the queued-poll release gate now mirrors the reserve eligibility rule
 * (reserveFalRun: prepaid or entitled, and the paying wallet's plan admits)
 * for the wallet that PAID for the job (billing_account_id) — previously the
 * caller's personal plan gated this, releasing org-paid queued jobs when the
 * caller's own plan lapsed. Legacy rows without a stamped wallet keep the
 * old personal-wallet behavior. Exported for the W2g dispatch-sweep gate
 * (releaseInactiveQueued in dispatch.ts decides per job with the same rule).
 */
export async function payingWalletEligible(uid: string, requestId: string): Promise<boolean> {
  const data = await getJob(sql, requestId);
  const billingAccountId = typeof data?.billingAccountId === 'string' ? data.billingAccountId : '';
  const billing = billingAccountId
    ? await getBillingById(sql, billingAccountId)
    : await getBillingByUserId(sql, uid);
  if (!billing) return false;
  if (billing.accessMode !== 'prepaid' && !isEntitled(billing)) return false;
  return (await slotsForPayingWalletRead(billing)).admit;
}

export async function handleStatus(uid: string, requestId: string): Promise<Response> {
  let job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, JOB_NOT_FOUND);
  // Vendors off fal's queue are asked by the minute timer: a client may poll here several times a second.
  if (job.status === 'submitted' && jobVendor(job).falQueue) {
    await checkHold(job.id);
    job = (await readGatewayJob(job.id)) ?? job;
  }

  if (job.status === 'released') {
    if (job.releaseReason === 'plan_inactive') return NextResponse.json({ error: failedJobError('plan_inactive') }, { status: 403 });
    if (job.releaseReason === 'fal_not_accepted') {
      return NextResponse.json(mediaErrorBody(failedJobError(job.clientCode).code, { message: job.clientMessage || FAL_NOT_ACCEPTED_MESSAGE }), { status: 502 });
    }
    if (job.releaseReason === 'failed') {
      return NextResponse.json({ error: failedJobError(job.clientCode) }, { status: FAILED_STATUS_HTTP });
    }
    // See statusContract.ts: cancelled is HTTP 499, never a status JSON.
    return jsonError(RELEASED_STATUS.http, RELEASED_STATUS.message);
  }

  if (job.status === 'unknown') {
    return jsonError(202, ALREADY_SENT);
  }

  if (job.status === 'queued' || job.status === 'dispatching') {
    if (job.status === 'queued' && !(await payingWalletEligible(uid, requestId))) {
      // Release only this job; the refund follows the wallet that paid for it
      // (releaseCredits → lockBillingForJob), not the caller's personal wallet.
      await releaseCredits(requestId, {
        patch: { releaseReason: 'plan_inactive', clientMessage: PLAN_INACTIVE_MESSAGE },
      });
      return NextResponse.json({ error: failedJobError('plan_inactive') }, { status: 403 });
    }
    const slot = await slotView(uid, job.holdId || job.id);
    const waiting = job.status === 'queued';
    return NextResponse.json(
      withSlot(
        { status: 'IN_QUEUE', logs: [] },
        { ...slot, state: waiting ? 'queued' : 'running', queuePosition: waiting ? slot.queuePosition : 0 }
      )
    );
  }

  const slot = await slotView(uid, job.holdId || job.id);
  const done = job.status === 'settled';
  // Never the vendor's own body: fal_client only needs a status it knows (statusContract.ts).
  return NextResponse.json(
    withSlot(done ? { ...SETTLED_STATUS_BODY } : { status: 'IN_PROGRESS', logs: [] }, {
      ...slot,
      state: done ? 'done' : 'running',
      queuePosition: 0,
    })
  );
}

/**
 * A finished job's own id, which for Soul ID is the trained character. Files are on
 * /media/jobs/<id>, with fresh links. Never the vendor's reply: it carries the vendor's links.
 */
export async function handleResponse(uid: string, requestId: string): Promise<Response> {
  let job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, JOB_NOT_FOUND);
  if (job.status === 'submitted' && job.payload === undefined) {
    await checkHold(job.id);
    job = (await readGatewayJob(job.id)) ?? job;
  }
  if (job.status === 'released') {
    return jsonError(410, job.clientMessage || failedJobError(job.releaseReason).message);
  }
  if (job.status !== 'settled') return jsonError(400, STILL_RUNNING);
  if (job.payload === undefined) return jsonError(410, FILE_GONE);
  return NextResponse.json({ id: (job.payload as { id?: unknown } | null)?.id ?? null });
}

export async function handleCancel(uid: string, requestId: string): Promise<Response> {
  const job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, JOB_NOT_FOUND);
  const result = await cancelFalJob(uid, job.id);
  if (result.kind === 'released') {
    await submitPromoted(job.uid, result.promoted);
    await dispatchQueued(job.uid);
    return NextResponse.json({ ok: true, state: 'done' });
  }
  if (result.kind === 'await_request') {
    return NextResponse.json({ ok: true, state: 'running' });
  }
  if (result.kind === 'cancel_remote') {
    const done = await cancelAtVendor(job.id, jobVendor(job).name, result.cancelUrl, result.statusUrl);
    return NextResponse.json({ ok: true, state: done ? 'done' : 'running' });
  }
  if (job.status === 'released') return jsonError(RELEASED_STATUS.http, RELEASED_STATUS.message);
  return NextResponse.json({ ok: true, state: 'done' });
}

export async function handleFalQueue(
  request: NextRequest,
  path: string[],
  mediaQuote?: MediaQuoteResult
): Promise<Response> {
  const uid = await uidFromRequest(request);
  if (!uid) return invalidTokenResponse();

  let parsed;
  try {
    parsed = parseFalQueuePath(path);
  } catch (err) {
    return jsonError(400, err instanceof Error ? err.message : 'bad path');
  }

  try {
    if (parsed.kind === 'submit') {
      if (!mediaQuote) return jsonError(405, 'method not allowed');
      return await handleSubmit(
        uid,
        parsed.endpoint,
        mediaQuote.request,
        {
          orgPublicId: orgPublicIdFromRequest(request),
          endCustomerRef: endCustomerRefFromRequest(request),
        },
        mediaQuote
      );
    }

    if (parsed.kind === 'status' && request.method === 'GET') {
      return await handleStatus(uid, parsed.requestId);
    }
    if (parsed.kind === 'response' && request.method === 'GET') {
      return await handleResponse(uid, parsed.requestId);
    }
    if (parsed.kind === 'cancel' && (request.method === 'PUT' || request.method === 'POST')) {
      return await handleCancel(uid, parsed.requestId);
    }
    return jsonError(405, 'method not allowed');
  } catch (err) {
    console.error('fal queue failed', parsed.kind, err);
    return NextResponse.json(mediaErrorBody('internal_error'), { status: 502 });
  }
}
