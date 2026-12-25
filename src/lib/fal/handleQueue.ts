import { NextRequest, NextResponse } from 'next/server';

import { env } from '@/config/env';
import { sql } from '@/lib/db/client';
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
import { isMeterableEndpoint } from '@/lib/media/meterable';
import {
  insertMediaJobRunning,
  legacyMediaCredits,
  resolveModelIdForVendor,
} from '@/lib/media/jobs';
import { mediaQuoteSnapshot, quoteWithin, type MediaQuoteResult } from '@/lib/media/quote';
import { finishJob } from '@/lib/media/finish';
import {
  abandonSubmittedAttempt,
  defaultSubmitters,
  hasMediaAttempts,
  planMediaAttempts,
  resolveAttemptResult,
  runMediaAttempts,
  type VendorSubmitters,
} from '@/lib/media/attempts';
import {
  classifyFalSubmitError,
  estimateUnitPriceCost,
  falQueueCancel,
  falQueueGet,
  falServerKey,
  getEndpointPricing,
  submitFalQueue,
} from '@/lib/fal/client';
import {
  applyAmbiguous,
  applyDefiniteRejection,
  cancelFalJob,
  claimQueuedToDispatching,
  handoffSlot,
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
import {
  indexPayloadMedia,
  MediaResolveError,
  resolveMediaArgs,
  resolveUploadRefs,
} from '@/lib/fal/mediaResolve';
import { persistSoulCharacter, soulCharacterDenied } from '@/lib/media/soulCharacters';
import { isMediaErrorCode, mediaErrorBody, mediaErrorMessage, mediaErrorResponse, type MediaErrorCode } from '@/lib/media/errors';
import { vendorOfSnapshot, vendors, type Vendor } from '@/lib/media/vendors';
import { holdCountsAsAbandoned } from '@/lib/fal/holdSweep';
import { parseFalQueuePath } from '@/lib/fal/queuePath';
import { applyFalSafetyOff } from '@/lib/fal/safety';
import {
  FAILED_STATUS_HTTP,
  RELEASED_STATUS,
  SETTLED_STATUS_BODY,
} from '@/lib/fal/statusContract';
import { adjustedUsd, quantity, QuantityError } from '@/lib/fal/quantity';
import { pickMediaArgs } from '@/lib/fal/mediaInputs';
import { clientRequestHash, pickSubmitArgs } from '@/lib/fal/idempotency';
import {
  falNotAcceptedAlert,
  falOutcome,
  falRejectedMessage,
  falVendorCode,
  FAL_NOT_ACCEPTED_MESSAGE,
  PLAN_INACTIVE_MESSAGE,
  VENDOR_UNAVAILABLE_MESSAGE,
  vendorErrorBody,
  type VendorErrorCode,
} from '@/lib/fal/jobMachine';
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
import { omitUndefined } from '@/lib/gateway/reserve';
import {
  endCustomerRefFromRequest,
  orgPublicIdFromRequest,
} from '@/lib/orgs/orgContext';
import {
  MAX_JOB_CREDITS,
  submitPriceGate,
  type MediaContext,
  type PriceSnapshot,
} from '@/lib/fal/priceGate';
import { alertStore } from '@/lib/ops/alertStore';
import { sendOpsAlert, utcDay, utcHour } from '@/lib/ops/alert';
import {
  SPEECH_ENDPOINT,
  VOICE_CLONE_ENDPOINT,
  extractCustomVoiceId,
  isPresetVoice,
  markVoiceUsedInTts,
  readClonedVoice,
  recordClonedVoice,
  sampleSha256FromAudioUrl,
  speechVoiceId,
  speechVoiceOwnershipDenied,
} from '@/lib/fal/voiceOwnership';
import { falBodyErrors, fieldErrorText, PINNED_SCHEMAS } from '@/lib/fal/falSchema';

/**
 * Singular media keys no wired endpoint accepts (schemas use the *_urls
 * arrays or named slots). Rejected before any hold with the right shape named.
 */
const SINGULAR_MEDIA_KEYS = ['video_url'] as const;
const CONTENT_BLOCKED_MESSAGE = 'Every route refused this prompt (content moderation). Credits returned.';

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status });
}

/** Links stay on the route the submit came in on: v1.0.1 apps poll /fal/queue (longer time limit). */
function proxyUrls(queue: 'fal' | 'media', endpoint: string, requestId: string) {
  const base = `${env.siteUrl}/api/gateway/${queue}/queue/${endpoint}/requests/${requestId}`;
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
 * Live Fal meter only (B2): quantity → estimate API, else unitPrice × qty.
 * Hand rateCard / settleFromSnapshot removed — quote == vendor × media_pricing_settings.markup.
 */
export async function meterRawUsd(opts: {
  endpoint: string;
  unit: string;
  unitPrice: number;
  args: Record<string, unknown>;
  payload?: unknown;
  metrics?: unknown;
  nowMs?: number;
  media?: MediaContext;
  /** When set, prefer stored unitPrice (no re-fetch) with live quantity. */
  snapshot?: PriceSnapshot;
}): Promise<number> {
  const unit = opts.snapshot?.unit || opts.unit;
  const unitPrice =
    opts.snapshot && opts.snapshot.unitPrice > 0 ? opts.snapshot.unitPrice : opts.unitPrice;
  const qty = quantity({
    unit,
    endpoint: opts.endpoint,
    args: opts.args,
    payload: opts.payload,
    metrics: opts.metrics,
  });
  if (!opts.snapshot) {
    const estimated = await estimateUnitPriceCost(opts.endpoint, qty);
    if (estimated != null) return estimated;
  }
  return adjustedUsd({
    endpoint: opts.endpoint,
    args: opts.args,
    unitPrice,
    qty,
  });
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
  metrics?: unknown;
  /** Vendor error text/payload; used to spot content moderation. */
  failureDetail?: unknown;
  userCancel?: boolean;
  /** Vendor cost OkVevo keeps paying for (a stop the vendor did not confirm). */
  absorbed?: Parameters<typeof finishJob>[0]['absorbed'];
}): Promise<'ignored' | 'failed_over' | 'busy' | 'retry' | void> {
  const job = await readGatewayJob(opts.requestId);
  if (!job || job.status !== 'submitted') return;
  const requestId = job.id;
  let contentBlocked = false;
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
      contentBlocked = r.contentBlocked;
    }
  }
  if (!opts.ok) {
    const done = await finishJob({
      holdId: requestId,
      ok: false,
      kind: opts.userCancel ? 'cancel' : 'vendor_failed',
      error: { code: contentBlocked ? 'content_blocked' : opts.userCancel ? 'canceled' : 'vendor_failed' },
      absorbed: opts.absorbed,
      ...(contentBlocked
        ? {
            release: {
              patch: {
                releaseReason: 'fal_not_accepted',
                clientCode: 'content_blocked',
                clientMessage: CONTENT_BLOCKED_MESSAGE,
              },
            },
          }
        : {}),
    });
    if (done !== 'finished') return done;
    await finishSlot(job.uid, job.holdId || requestId);
    return;
  }
  const endpoint = job.endpoint || '';
  const unit = job.unit || '';
  const unitPrice = job.unitPrice ?? 0;
  const args = job.submitArgs ?? {};
  const mediaQuote = (job.priceSnapshot as PriceSnapshot | undefined)?.media;
  let charge: NonNullable<Parameters<typeof finishJob>[0]['charge']>;
  let absorbed: Parameters<typeof finishJob>[0]['absorbed'];
  let overReserve: number | null = null;
  if (mediaQuote) {
    // The producing attempt's quote, capped at the hold. A later fal bill only refunds (capture job).
    charge = {
      actualCredits: Math.min(mediaQuote.priceCredits, job.estimatedCredits),
      provider: 'fal',
      model: endpoint,
      priceUsd: mediaQuote.vendorCostUsd,
      final: vendors[mediaQuote.vendor].quoteIsFinal,
    };
  } else {
    try {
      const rawUsd = await meterRawUsd({
        endpoint,
        unit,
        unitPrice,
        args,
        payload: opts.payload,
        metrics: opts.metrics,
        media: job.media,
        snapshot: job.priceSnapshot as PriceSnapshot | undefined,
      });
      const legacy = await legacyMediaCredits(rawUsd);
      const formula = legacy.credits;
      const actual = Math.min(formula, job.estimatedCredits);
      // Formula above the reserve: the user is never charged more than approved;
      // OkVevo absorbs the difference and flags it.
      if (formula > actual) {
        overReserve = formula;
        absorbed = { credits: formula - actual, usd: (rawUsd * (formula - actual)) / formula, reason: 'over_reserve' };
      }
      charge = {
        actualCredits: actual,
        provider: 'fal',
        model: endpoint,
        costUsd: legacy.priceUsd,
        priceUsd: rawUsd,
        final: false,
        gateway: { settledFalUsd: rawUsd },
      };
    } catch (err) {
      if (!(err instanceof QuantityError)) throw err;
      console.error('fal settle quantity failed, keeping estimate', err);
      charge = { actualCredits: job.estimatedCredits, provider: 'fal', model: endpoint, final: false };
    }
  }
  const done = await finishJob({
    holdId: requestId,
    ok: true,
    kind: 'settle',
    payload: opts.payload,
    charge,
    absorbed,
    requireFile: Boolean(mediaQuote),
  });
  if (done !== 'finished') return done;
  if (overReserve != null) {
    const day = utcDay(Date.now());
    await sendOpsAlert(
      {
        severity: 'HIGH',
        condition: 'fal-over-reserve',
        id: opts.requestId,
        text: `settle formula ${overReserve} credits exceeds reserve ${job.estimatedCredits} on ${endpoint}; absorbed`,
      },
      { nowMs: Date.now(), store: alertStore(sql) }
    );
    await sql`
      insert into spend_daily (day, over_reserve_events) values (${day}, 1)
      on conflict (day) do update set over_reserve_events = spend_daily.over_reserve_events + 1
    `;
  }
  if (opts.payload !== undefined) {
    await indexPayloadMedia(endpoint, opts.payload, args, job.uid, requestId);
  }
  try {
    await persistVoiceOwnership(job.uid, endpoint, args, opts.payload, job);
  } catch (err) {
    console.error('fal voice ownership persist failed', err);
    await sendOpsAlert(
      {
        severity: 'HIGH',
        condition: 'voice-record-failed',
        id: requestId,
        text: `settled ${endpoint} but clonedVoices write failed`,
      },
      { nowMs: Date.now(), store: alertStore(sql) }
    );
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

async function persistVoiceOwnership(
  uid: string,
  endpoint: string,
  args: Record<string, unknown>,
  payload: unknown,
  job: {
    character?: string;
    project?: string;
    consentAt?: string;
    sampleSha256?: string;
  }
): Promise<void> {
  if (endpoint === VOICE_CLONE_ENDPOINT) {
    const customVoiceId = extractCustomVoiceId(payload);
    if (!customVoiceId) return;
    const recorded = await recordClonedVoice({
      uid,
      custom_voice_id: customVoiceId,
      character: job.character ?? '',
      project: job.project ?? '',
      cloned_at: new Date().toISOString(),
      used_in_tts_at: null,
      consent_at: job.consentAt ?? null,
      sample_sha256: job.sampleSha256 ?? null,
    });
    if (recorded === 'tombstoned') {
      throw new Error('custom_voice_id is tombstoned and cannot be registered again');
    }
    return;
  }
  if (endpoint === SPEECH_ENDPOINT) {
    const voiceId = speechVoiceId(args);
    if (!voiceId || isPresetVoice(voiceId)) return;
    await markVoiceUsedInTts(voiceId, uid, new Date().toISOString());
  }
}

function falStatusOf(json: unknown): string {
  const rec = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  return String(rec.status ?? '').toUpperCase();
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

type SubmitOutcome =
  | { ok: true; requestId: string; queued?: boolean }
  | {
      ok: false;
      status: number;
      message: string;
      vendorCode?: VendorErrorCode;
      vendorStatus?: number;
      code?: MediaErrorCode;
    };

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
    return { ok: false, status: 202, message: 'Fal submit already in progress for this run' };
  }
  if (outcome.kind !== 'submitted') {
    const contentBlocked = outcome.kind === 'exhausted' && outcome.contentBlocked;
    const clientMessage = contentBlocked
      ? CONTENT_BLOCKED_MESSAGE
      : outcome.kind === 'rejected'
        ? mediaErrorMessage(outcome.code)
        : FAL_NOT_ACCEPTED_MESSAGE;
    await releaseCredits(holdId, {
      from: ['dispatching'],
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
    return { ok: false, status: contentBlocked ? 422 : 502, message: clientMessage };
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
    return { ok: false, status: 499, message: 'cancelled' };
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
      return { ok: false, status: 499, message: 'cancelled' };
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
      return { ok: false, status: 403, message: PLAN_INACTIVE_MESSAGE };
    }
    if (lost?.status === 'released') return { ok: false, status: 499, message: 'cancelled' };
    return { ok: false, status: 202, message: 'Fal submit already in progress for this run' };
  }
  const claimed = await claimFalSubmit(uid, runId, holdId);
  if (claimed === 'cancelled') {
    const released = await releaseCredits(holdId, {
      from: ['dispatching'],
      patch: { releaseReason: 'cancelled' },
    });
    if (released) {
      await markFalRun(uid, runId, { phase: 'released' });
      if (follow) await finishSlot(uid, holdId);
      else await handoffSlot(uid, holdId);
    }
    return { ok: false, status: 499, message: 'cancelled' };
  }
  if (claimed !== 'claimed') return { ok: false, status: 202, message: 'Fal submit already in progress for this run' };
  const job = await readGatewayJob(holdId);
  const endpoint = job?.endpoint || '';
  const falBody = job?.falBody;
  if (!job || job.status !== 'dispatching' || !endpoint || !falBody) {
    if (job?.status === 'dispatching') {
      await releaseCredits(holdId, {
        from: ['dispatching'],
        patch: { releaseReason: 'fal_not_accepted', clientMessage: 'Fal submit failed' },
      });
      await markFalRun(uid, runId, { phase: 'released' });
      if (follow) await finishSlot(uid, holdId);
      return { ok: false, status: 502, message: 'Fal submit failed' };
    }
    return { ok: false, status: 202, message: 'Fal submit already in progress for this run' };
  }
  if ((job.priceSnapshot as PriceSnapshot | undefined)?.source === 'media_quote') {
    return submitMediaRun(uid, runId, holdId, job.estimatedCredits, follow, submitters);
  }
  try {
    const submitted = await submitFalQueue(endpoint, falBody);
    const committed = await commitFalSubmitted({
      holdId,
      uid,
      runId,
      falRequestId: submitted.request_id,
      falStatusUrl: submitted.status_url,
      falResponseUrl: submitted.response_url,
      falCancelUrl: submitted.cancel_url,
    });
    if (!committed.ok) {
      if (submitted.cancel_url) {
        try {
          await falQueueCancel(submitted.cancel_url);
        } catch (err) {
          console.error('fal cancel after lost claim failed', err);
        }
      }
      return { ok: false, status: 499, message: 'cancelled' };
    }
    try {
      const quote = (job.priceSnapshot as PriceSnapshot | undefined)?.media;
      const modelId = quote?.modelId ?? (await resolveModelIdForVendor('fal', endpoint));
      const jobRow = await getJob(sql, holdId);
      const billingAccountId =
        typeof jobRow?.billingAccountId === 'string' ? jobRow.billingAccountId : null;
      if (modelId && billingAccountId) {
        await insertMediaJobRunning({
          id: holdId,
          runId,
          userId: uid,
          billingAccountId,
          modelId,
          vendor: 'fal',
          vendorRequestId: submitted.request_id,
          approvedCredits:
            typeof job.estimatedCredits === 'number' ? job.estimatedCredits : null,
          heldCredits:
            typeof job.estimatedCredits === 'number' ? job.estimatedCredits : null,
          quote,
          payload: {
            status_url: submitted.status_url,
            cancel_url: submitted.cancel_url,
            endpoint,
          },
        });
      }
    } catch (err) {
      console.error('media_jobs insert after fal submit failed', holdId, err);
    }
    if (committed.cancelRequested && submitted.cancel_url) {
      if (await cancelAtVendor(holdId, 'fal', submitted.cancel_url, submitted.status_url)) {
        return { ok: false, status: 499, message: 'cancelled' };
      }
    }
    return { ok: true, requestId: holdId };
  } catch (err) {
    console.error('fal submit failed', err);
    const failure = classifyFalSubmitError(err);
    if (failure.kind === 'retry' || failure.kind === 'reject') {
      const vendorCode = falVendorCode(failure.status, failure.body);
      if (vendorCode === 'vendor_unavailable') {
        const nowMs = Date.now();
        await alertFal(
          'vendor_unavailable',
          utcHour(nowMs),
          `Fal account locked or out of balance (HTTP ${failure.status}) on ${endpoint}. ` +
            'User credits were returned. Top up at fal.ai/dashboard/billing.'
        );
      } else {
        await alertFal(failure.status === 429 ? 'fal-429' : 'fal-not-accepted', holdId, falNotAcceptedAlert(endpoint, failure.status));
      }
      const outcome = await applyDefiniteRejection({
        uid,
        runId,
        holdId,
        nowMs: Date.now(),
        retryAfterMs: failure.retryAfterMs,
        rand: Math.random(),
        rejectMessage:
          failure.kind !== 'reject'
            ? undefined
            : vendorCode === 'vendor_unavailable'
              ? VENDOR_UNAVAILABLE_MESSAGE
              : falRejectedMessage(failure.status),
        vendorCode,
        vendorStatus: failure.status,
      });
      if (outcome.action === 'requeue') {
        return { ok: true, requestId: holdId, queued: true };
      }
      if (outcome.promoted && follow) await submitPromoted(uid, outcome.promoted);
      if (follow) await dispatchQueued(uid);
      if (outcome.action !== 'giveUp') {
        return {
          ok: false,
          status: outcome.action === 'released' ? 499 : 502,
          message: outcome.message || FAL_NOT_ACCEPTED_MESSAGE,
        };
      }
      return {
        ok: false,
        status: 502,
        message: outcome.message || FAL_NOT_ACCEPTED_MESSAGE,
        vendorCode,
        vendorStatus: failure.status,
      };
    }
    const ambiguous = await applyAmbiguous(uid, runId, holdId);
    await alertFal(
      'fal-submit-unknown',
      holdId,
      `Fal submit to ${endpoint} returned ${failure.status || 'no response'} after send. ` +
        `Hold kept, not resubmitted. ${UNKNOWN_RELEASE_HINT}`
    );
    if (ambiguous.ok && follow) {
      await submitPromoted(uid, ambiguous.promoted);
      await dispatchQueued(uid);
    }
    return { ok: false, status: 502, message: 'Fal submit outcome unknown; hold kept, not resubmitted' };
  }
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

/** Sweep: Fal's status body decides. Success settles; failed or cancelled releases in full. */
export async function sweepSubmittedJob(
  holdId: string,
  statusJson: unknown
): Promise<'success' | 'failed' | 'pending'> {
  const outcome = falOutcome(statusJson);
  if (outcome === 'pending') return outcome;
  if (outcome === 'failed') {
    await settleFalJob({ requestId: holdId, ok: false });
    return outcome;
  }
  // The status reply has no file; the result lives at response_url. No file yet: try again next sweep.
  const url = (await readGatewayJob(holdId))?.falResponseUrl || asRecord(statusJson)?.response_url;
  if (typeof url !== 'string' || !url) return 'pending';
  let got: Awaited<ReturnType<typeof falQueueGet>>;
  try {
    got = await falQueueGet(url);
  } catch (err) {
    console.error('fal result fetch failed; next sweep retries', holdId, err);
    return 'pending';
  }
  if (got.status < 200 || got.status >= 300) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'fal-result-missing', id: holdId, text: `fal says the job finished but its result returns HTTP ${got.status}; credits still held` },
      { nowMs: Date.now(), store: alertStore(sql) }
    );
    return 'pending';
  }
  const settled = await settleFalJob({ requestId: holdId, ok: true, payload: got.json });
  return settled === 'busy' || settled === 'retry' ? 'pending' : outcome;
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
  endpoint: string,
  body: unknown,
  spendCtx: {
    orgPublicId: string | null;
    endCustomerRef: string | null;
  },
  queue: 'fal' | 'media',
  mediaQuote?: MediaQuoteResult
): Promise<Response> {
  if (!mediaQuote && !(await isMeterableEndpoint(endpoint))) {
    return jsonError(400, `Fal endpoint is not meterable on the OkVevo gateway: ${endpoint}`);
  }
  if (!falServerKey()) {
    return jsonError(500, 'FAL_KEY missing');
  }
  const pricing = mediaQuote ? null : await getEndpointPricing(endpoint);
  if (!mediaQuote && !pricing) {
    return jsonError(502, 'Fal pricing unavailable');
  }
  const args = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};

  const nowMs = Date.now();
  const day = utcDay(nowMs);
  const alertUsd = dailySpendAlertUsd(process.env);

  if (!mediaQuote && SINGULAR_MEDIA_KEYS.some((key) => args[key] != null)) {
    return jsonError(400, 'use the *_urls array media keys on a reference-to-video endpoint');
  }
  if (!mediaQuote && args.audio_url != null && endpoint !== VOICE_CLONE_ENDPOINT) {
    return jsonError(
      400,
      endpoint === SPEECH_ENDPOINT
        ? 'clone the voice first with fal-ai/minimax/voice-clone, then pass custom_voice_id as voice_id'
        : 'audio_url is only valid on fal-ai/minimax/voice-clone'
    );
  }

  // Custom voice_id is a capability on OkVevo's Fal account. Refuse before
  // any hold when the requesting uid does not own the clone record.
  if (endpoint === SPEECH_ENDPOINT) {
    const voiceId = speechVoiceId(args);
    if (voiceId && !isPresetVoice(voiceId)) {
      const owned = await readClonedVoice(voiceId);
      if (speechVoiceOwnershipDenied({ voiceId, uid, record: owned })) {
        return jsonError(403, 'custom voice_id is not owned by this account');
      }
    }
  }

  const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
  const approved =
    typeof args.approved_credits === 'number' ? args.approved_credits : null;
  if (!runId) {
    return jsonError(400, 'run_id is required for every metered submit');
  }
  // Hash the client request before any signed URL is minted. audio_url is
  // both a submit key and a media key; media keys stay as drama-upload://
  // or the original Fal media URL.
  const bodyHash = clientRequestHash(endpoint, args);
  const peeked = await peekFalRun(uid, runId, bodyHash);
  if (peeked.action === 'conflict') {
    return jsonError(409, 'idempotency conflict');
  }
  if (peeked.action === 'replay' && peeked.falRequestId) {
    const slot = await slotView(uid, peeked.holdId || peeked.falRequestId);
    return NextResponse.json(
      withSlot({ ...proxyUrls(queue, endpoint, peeked.falRequestId), status: 'IN_PROGRESS', logs: [] }, {
        ...slot,
        state: 'running',
      })
    );
  }
  if (peeked.action === 'replay' && peeked.holdId) {
    const existing = await readGatewayJob(peeked.holdId);
    if (existing?.status === 'queued') {
      const slot = await slotView(uid, existing.holdId || existing.id);
      return NextResponse.json(
        withSlot(
          { ...proxyUrls(queue, endpoint, existing.id), status: 'IN_QUEUE', logs: [] },
          { ...slot, state: 'queued' }
        )
      );
    }
  }
  if (peeked.action === 'replay' || peeked.action === 'unknown') {
    return jsonError(202, 'Fal submit outcome unknown; hold kept, not resubmitted');
  }
  const skipLimits = peeked.action === 'continue';

  // Signed URLs are minted only after the request hash. Replay and conflict
  // returned above, so a retry does not mint a URL or open a hold.
  // Registry media runs send each route its own quoted body (media_job_attempts).
  let resolvedArgs = args;
  let media: MediaContext | undefined;
  let plannedQuote = mediaQuote;
  try {
    if (!mediaQuote) {
      const resolved = await resolveMediaArgs(endpoint, args, uid);
      resolvedArgs = resolved.falArgs;
      media = resolved.media;
    } else {
      if (await soulCharacterDenied(uid, mediaQuote.candidates.map((c) => c.args))) {
        return jsonError(403, 'custom_reference_id is not a Soul character owned by this account');
      }
      const candidates = await Promise.all(
        mediaQuote.candidates.map(async (c) => ({ ...c, args: await resolveUploadRefs(c.args, uid) }))
      );
      plannedQuote = { ...mediaQuote, candidates };
    }
  } catch (err) {
    if (err instanceof MediaResolveError) return jsonError(400, err.message);
    throw err;
  }
  const submitArgs = pickSubmitArgs(resolvedArgs);
  const resolvedMediaArgs = pickMediaArgs(resolvedArgs);
  const falRequest = applyFalSafetyOff(endpoint, { ...submitArgs, ...resolvedMediaArgs });

  // Pinned schema endpoints only (drama / reference jobs). Others rely on Fal 400.
  if (PINNED_SCHEMAS[endpoint]) {
    const fieldErrors = falBodyErrors(endpoint, falRequest);
    if (fieldErrors.length) {
      return NextResponse.json(
        { error: { message: fieldErrorText(endpoint, fieldErrors), fields: fieldErrors } },
        { status: 400 }
      );
    }
  }

  let rawUsd = 0;
  let snapshot: PriceSnapshot | undefined;
  let estimated = 0;
  if (!skipLimits && mediaQuote) {
    snapshot = mediaQuoteSnapshot(mediaQuote);
    rawUsd = snapshot.rawUsd;
    estimated = mediaQuote.holdCredits;
  } else if (!skipLimits && pricing) {
    try {
      rawUsd = await meterRawUsd({
        endpoint,
        unit: pricing.unit,
        unitPrice: pricing.unitPrice,
        args: submitArgs,
        media,
      });
      snapshot = {
        endpoint,
        unit: pricing.unit,
        unitPrice: pricing.unitPrice,
        source: 'live',
        fetchedAt: new Date(nowMs).toISOString(),
        rawUsd,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'cannot meter this request';
      return jsonError(400, msg);
    }
    estimated = (await legacyMediaCredits(rawUsd)).credits;
  }
  if (!skipLimits) {
    if (!(rawUsd > 0) || estimated <= 0) {
      return jsonError(400, 'unpriced Fal request — estimate is not a positive price');
    }
    await alertDailySpend(day, rawUsd, alertUsd, nowMs);
    if (estimated > MAX_JOB_CREDITS) {
      return jsonError(400, `job exceeds MAX_JOB_CREDITS (${MAX_JOB_CREDITS})`);
    }
    // approved_credits required when the client sends a quote (desktop approval).
    const gate = submitPriceGate(estimated, approved, runId, approved != null);
    if (gate === 'price_exceeded') {
      return jsonError(409, 'price is higher than the approved estimate; confirm again');
    }
    if (gate === 'approved_required') {
      return jsonError(400, 'approved_credits is required');
    }
  }
  const extra = skipLimits
    ? undefined
    : omitUndefined({
    endpoint,
    requestedModel: endpoint,
    unit: snapshot?.unit ?? pricing?.unit,
    unitPrice: snapshot?.unitPrice ?? pricing?.unitPrice,
    submitArgs,
    media,
    priceSnapshot: snapshot,
    reservedFalUsd: rawUsd,
    spendDay: day,
    runId,
    falBody: falRequest,
    character: typeof args.character === 'string' ? args.character.trim().slice(0, 80) : undefined,
    project: typeof args.project === 'string' ? args.project.trim().slice(0, 80) : undefined,
    consentAt:
      args.voice_clone_consent === true ? new Date(nowMs).toISOString() : undefined,
    sampleSha256: (await sampleSha256FromAudioUrl(args.audio_url, uid)) ?? undefined,
  });
  let holdId: string;
  try {
    const reserveBase = { uid, runId, bodyHash, orgPublicId: spendCtx.orgPublicId, endCustomerRef: spendCtx.endCustomerRef };
    let reserved: Awaited<ReturnType<typeof reserveFalRun>>;
    if (plannedQuote && extra) {
      ({ reserved, quote: plannedQuote } = await reserveMediaRun({ ...reserveBase, quote: plannedQuote, extra }));
    } else {
      const modelId = skipLimits ? null : await resolveModelIdForVendor('fal', endpoint);
      reserved = await reserveFalRun({
        ...reserveBase,
        estimatedCredits: estimated,
        extra,
        ...(modelId ? { mediaJob: { modelId } } : {}),
      });
    }
    if (reserved.kind === 'replay' && reserved.falRequestId) {
      const slot = await slotView(uid, reserved.holdId);
      return NextResponse.json(
        withSlot({ ...proxyUrls(queue, endpoint, reserved.falRequestId), status: 'IN_PROGRESS', logs: [] }, {
          ...slot,
          state: 'running',
        })
      );
    }
    if (reserved.kind === 'unknown') {
      return jsonError(202, 'Fal submit outcome unknown; hold kept, not resubmitted');
    }
    holdId = reserved.holdId;
    if (plannedQuote) await planMediaAttempts(holdId, runId, plannedQuote);
    if (reserved.placement === 'queued') {
      const slot = await slotView(uid, holdId);
      return NextResponse.json(
        withSlot(
          { ...proxyUrls(queue, endpoint, holdId), status: 'IN_QUEUE', logs: [] },
          { ...slot, state: 'queued', queuePosition: reserved.position ?? slot.queuePosition }
        )
      );
    }
    const outcome = await submitReservedHold(uid, runId, holdId, false, true);
    if (!outcome.ok && outcome.message === 'Fal submit failed') {
      return jsonError(502, 'Fal submit failed');
    }
    if (!outcome.ok && outcome.vendorCode) {
      return NextResponse.json(
        vendorErrorBody(outcome.vendorCode, outcome.vendorStatus ?? 0, outcome.message),
        { status: outcome.status }
      );
    }
    if (!outcome.ok && outcome.code) {
      return NextResponse.json(mediaErrorBody(outcome.code, { message: outcome.message }), { status: outcome.status });
    }
    if (!outcome.ok) return jsonError(outcome.status, outcome.message);
    if (outcome.queued) {
      const slot = await slotView(uid, holdId);
      return NextResponse.json(
        withSlot(
          { ...proxyUrls(queue, endpoint, holdId), status: 'IN_QUEUE', logs: [] },
          { ...slot, state: 'queued' }
        )
      );
    }
    const slot = await slotView(uid, holdId);
    return NextResponse.json(
      withSlot({ ...proxyUrls(queue, endpoint, outcome.requestId), status: 'IN_QUEUE', logs: [] }, {
        ...slot,
        state: 'running',
        queuePosition: 0,
      })
    );
  } catch (err) {
    if (err instanceof OrgAccessDeniedError) {
      return NextResponse.json(
        { error: { message: err.code, code: err.code } },
        { status: 403 }
      );
    }
    if (err instanceof PlanNotActiveError) {
      return jsonError(403, 'plan not active');
    }
    if (err instanceof InsufficientCreditsError) {
      const s = err.shortfall;
      if (!s) return jsonError(402, 'insufficient credits');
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
      return jsonError(409, 'idempotency conflict');
    }
    if (err instanceof QueueFullError) {
      return jsonError(429, `queue is full (${QUEUE_CAP} jobs)`);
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
  const job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, 'unknown Fal job');

  if (job.status === 'released') {
    if (job.releaseReason === 'plan_inactive') return jsonError(403, PLAN_INACTIVE_MESSAGE);
    if (job.releaseReason === 'fal_not_accepted') {
      const message = job.clientMessage || FAL_NOT_ACCEPTED_MESSAGE;
      if (job.clientCode === 'vendor_rejected' || job.clientCode === 'vendor_unavailable') {
        return NextResponse.json(vendorErrorBody(job.clientCode, job.vendorStatus ?? 0, message), {
          status: 502,
        });
      }
      if (isMediaErrorCode(job.clientCode)) {
        return NextResponse.json(mediaErrorBody(job.clientCode, { message }), { status: 502 });
      }
      return jsonError(502, message);
    }
    // See statusContract.ts: cancelled is HTTP 499, never a status JSON.
    return jsonError(RELEASED_STATUS.http, RELEASED_STATUS.message);
  }

  if (job.status === 'unknown') {
    return jsonError(202, 'Fal submit outcome unknown; hold kept, not resubmitted');
  }

  if (job.status === 'queued' || job.status === 'dispatching') {
    if (job.status === 'queued' && !(await payingWalletEligible(uid, requestId))) {
      // Release only this job; the refund follows the wallet that paid for it
      // (releaseCredits → lockBillingForJob), not the caller's personal wallet.
      await releaseCredits(requestId, {
        patch: { releaseReason: 'plan_inactive', clientMessage: PLAN_INACTIVE_MESSAGE },
      });
      return jsonError(403, PLAN_INACTIVE_MESSAGE);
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

  if (job.status === 'settled' && job.payload !== undefined) {
    const slot = await slotView(uid, job.holdId || job.id);
    return NextResponse.json(withSlot({ ...SETTLED_STATUS_BODY }, { ...slot, state: 'done', queuePosition: 0 }));
  }

  const vendor = jobVendor(job);
  if (!vendor.falQueue) {
    const slot = await slotView(uid, job.holdId || job.id);
    // Charged but no result saved: ask the vendor's own status address.
    if (job.status === 'settled' && job.falStatusUrl) {
      if ((await vendor.getResult(job.falStatusUrl)).state === 'success') {
        return NextResponse.json(withSlot({ ...SETTLED_STATUS_BODY }, { ...slot, state: 'done', queuePosition: 0 }));
      }
    }
    return NextResponse.json(
      withSlot({ status: 'IN_PROGRESS', logs: [] }, { ...slot, state: 'running', queuePosition: 0 })
    );
  }
  const url = job.falStatusUrl;
  if (!url) return jsonError(502, 'missing Fal status url');
  const { status, json } = await falQueueGet(url);
  if (status >= 500) {
    console.error('fal status upstream', status, falStatusOf(json));
    return jsonError(502, 'Fal status unavailable');
  }
  const falStatus = falStatusOf(json);
  const outcome = falOutcome(json);
  if (outcome === 'success' && job.status === 'submitted') {
    let payload: unknown = job.payload;
    if (job.falResponseUrl) {
      const got = await falQueueGet(job.falResponseUrl);
      payload = got.json;
    }
    const settled = await settleFalJob({
      requestId,
      ok: true,
      payload,
      metrics: asRecord(json)?.metrics,
    });
    // Not saved and charged yet: keep the client polling.
    if (settled === 'busy' || settled === 'retry') {
      const slot = await slotView(uid, job.holdId || job.id);
      return NextResponse.json(
        withSlot({ status: 'IN_PROGRESS', logs: [] }, { ...slot, state: 'running', queuePosition: 0 })
      );
    }
  }
  if (outcome === 'failed') {
    const settled = await settleFalJob({ requestId, ok: false, failureDetail: json });
    if (settled === 'failed_over' || settled === 'ignored' || settled === 'busy' || settled === 'retry') {
      const slot = await slotView(uid, job.holdId || job.id);
      return NextResponse.json(
        withSlot({ status: 'IN_PROGRESS', logs: [] }, { ...slot, state: 'running', queuePosition: 0 })
      );
    }
    if (status >= 200 && status < 300) {
      // FAILED/ERROR is not a status fal_client._parse_status accepts — never
      // proxy it with a 2xx or the SDK poller dies on ValueError. Surface it
      // as an HTTP error so the tool gets a clean raise (statusContract.ts).
      return jsonError(FAILED_STATUS_HTTP, `Fal job ${falStatus.toLowerCase()}`);
    }
  }
  const slot = await slotView(uid, job.holdId || job.id);
  const body =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : { status: falStatus };
  return NextResponse.json(
    withSlot(body, { ...slot, state: 'running', queuePosition: 0 }),
    { status }
  );
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

export async function handleResponse(uid: string, requestId: string): Promise<Response> {
  const job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, 'unknown Fal job');
  if (job.status === 'released') {
    return jsonError(410, job.clientMessage || 'job released; credits returned');
  }
  if (job.payload !== undefined) {
    return NextResponse.json(job.payload);
  }
  const vendor = jobVendor(job);
  if (!vendor.falQueue) {
    const url = job.falResponseUrl || job.falStatusUrl;
    if (!url) return jsonError(502, 'missing status url');
    const r = await vendor.getResult(url);
    if (r.state !== 'success') return jsonError(400, 'still in progress');
    return NextResponse.json(r.payload);
  }
  if (!job.falResponseUrl) return jsonError(502, 'missing Fal response url');
  const { status, json } = await falQueueGet(job.falResponseUrl);
  if (status >= 200 && status < 300 && job.status === 'submitted') {
    const settled = await settleFalJob({ requestId, ok: true, payload: json });
    if (settled === 'busy' || settled === 'retry') return jsonError(400, 'still in progress');
  }
  return NextResponse.json(json, { status });
}

export async function handleCancel(uid: string, requestId: string): Promise<Response> {
  const job = await readGatewayJob(requestId);
  if (!job || job.uid !== uid) return jsonError(404, 'unknown Fal job');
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
  if (!uid) {
    return jsonError(401, 'invalid_token');
  }

  let parsed;
  try {
    parsed = parseFalQueuePath(path);
  } catch (err) {
    return jsonError(400, err instanceof Error ? err.message : 'bad path');
  }

  try {
    if (parsed.kind === 'submit') {
      if (request.method !== 'POST') return jsonError(405, 'method not allowed');
      let body: unknown = {};
      try {
        const text = await request.text();
        body = text ? JSON.parse(text) : {};
      } catch {
        return jsonError(400, 'invalid json');
      }
      return await handleSubmit(
        uid,
        parsed.endpoint,
        body,
        {
          orgPublicId: orgPublicIdFromRequest(request),
          endCustomerRef: endCustomerRefFromRequest(request),
        },
        request.nextUrl.pathname.startsWith('/api/gateway/media/') ? 'media' : 'fal',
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
