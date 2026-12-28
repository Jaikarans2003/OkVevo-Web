import { createHash } from 'node:crypto';

import { NextRequest, NextResponse } from 'next/server';

import { env } from '@/config/env';
import { sql } from '@/lib/db/client';
import { updateJob } from '@/lib/db/wallet';
import { auth } from '@/lib/firebase-admin';
import { gatewayIdToken } from '@/lib/gateway/auth';
import { acceptedRequestedModel } from '@/lib/gateway/modelCatalog';
import {
  InFlightBudgetError,
  InsufficientCreditsError,
  OrgAccessDeniedError,
  PlanConcurrencyError,
  PlanNotActiveError,
  releaseCredits,
  releaseResentReplies,
  reserveCredits,
  settleCompletedChat,
} from '@/lib/gateway/debit';
import {
  inFlightBudgetResponse,
  insufficientCreditsResponse,
  invalidTokenResponse,
  planConcurrencyResponse,
} from '@/lib/gateway/httpErrors';
import {
  endCustomerRefFromRequest,
  orgPublicIdFromRequest,
} from '@/lib/orgs/orgContext';
import {
  creditsFromTokens,
  hasPositiveRates,
  resolveChatReserveRates,
} from '@/lib/gateway/pricing';
import {
  absorbJsonBody,
  feedSseBytes,
  finishSse,
  publicReply,
  withoutSupplier,
  type UsageScan,
} from '@/lib/gateway/sse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 800;

const OPENROUTER_CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const PROMPT_PAD_TOKENS = 4096;
const DEFAULT_MAX_TOKENS = 4096;
const MAX_TOKENS_CLAMP = 8192;
/** No model writes more: the longest reply when the model list does not say. */
const UNKNOWN_REPLY_TOKENS = 1_000_000;
/**
 * Held on top for extras: $0.05 of ours, twice the usual web search ($0.02 for 5 results).
 * ponytail: one flat amount; many searches or a long scanned file cost more, and near the end of a balance we absorb that.
 */
const EXTRAS_CREDITS = 100;
const RELEASED_POLL_MS = 2_000;
/** Below this a lowered reply is too short to be useful: refuse with the Section E 402 instead. */
const MIN_REPLY_TOKENS = 256;

let firstOnThisServer = true;

/**
 * One log line per reply: where the time until the first word went, in milliseconds. No text, no user.
 * db_ms is holding the credits and freeing a resent reply; supplier_ms runs until the supplier answers;
 * first_word_ms counts from the arrival of the message.
 */
function chatTimer() {
  const start = performance.now();
  let last = start;
  const line: Record<string, unknown> = { cold: firstOnThisServer };
  firstOnThisServer = false;
  return {
    /** The time since the last mark. */
    mark(name: 'sign_in_ms' | 'read_ms' | 'prices_ms' | 'db_ms' | 'supplier_ms') {
      const now = performance.now();
      line[name] = Math.round(now - last);
      last = now;
    },
    done(facts: { request_id: string; model: string; stream: boolean; started: boolean }) {
      const first_word_ms = facts.started ? Math.round(performance.now() - start) : null;
      console.log(JSON.stringify({ message: 'chat timing', ...facts, ...line, first_word_ms }));
    },
  };
}

function openaiError(status: number, message: string, type: string, code: string) {
  return NextResponse.json({ error: { message, type, code } }, { status });
}

function modelFromBody(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const model = (body as { model?: unknown }).model;
  return typeof model === 'string' ? model : '';
}

function wantsStream(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  return Boolean((body as { stream?: unknown }).stream);
}

/** The reply length the request asks for, if it does; the longer one when both names are given. */
function askedTokens(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const o = body as { max_tokens?: unknown; max_completion_tokens?: unknown };
  const given = [o.max_tokens, o.max_completion_tokens].map((v) => Math.floor(Number(v))).filter((n) => Number.isFinite(n) && n > 0);
  return given.length ? Math.max(...given) : undefined;
}

/** Fallback models OpenRouter may answer with instead (`models`). */
function fallbackModelsFromBody(body: unknown): string[] {
  const models = (body as { models?: unknown } | null)?.models;
  return Array.isArray(models) ? models.filter((m): m is string => typeof m === 'string' && m.trim() !== '') : [];
}

/** Collect plugins[].allowed_models from an OpenRouter chat body. */
function allowedModelsFromBody(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const plugins = (body as { plugins?: unknown }).plugins;
  if (!Array.isArray(plugins)) return [];
  const out: string[] = [];
  for (const plugin of plugins) {
    if (!plugin || typeof plugin !== 'object') continue;
    const allowed = (plugin as { allowed_models?: unknown }).allowed_models;
    if (!Array.isArray(allowed)) continue;
    for (const id of allowed) {
      if (typeof id === 'string' && id.trim()) out.push(id.trim());
    }
  }
  return out;
}

/** Something that costs a flat fee on top of the tokens: web search, reading files. Choosing a model does not. */
function hasExtras(body: unknown): boolean {
  const o = (body ?? {}) as { plugins?: unknown; tools?: unknown; web_search_options?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? (v as Array<{ id?: unknown; type?: unknown } | null>) : []);
  return (
    o.web_search_options != null ||
    list(o.plugins).some((p) => !/router/.test(String(p?.id))) ||
    list(o.tools).some((t) => t?.type !== undefined && t?.type !== 'function')
  );
}

const FILE_PARTS = new Set(['image_url', 'input_audio', 'file', 'video_url']);

/** Prompt tokens from the request's text, about 4 characters a token, at least PROMPT_PAD_TOKENS.
 * Image, audio and file data are not text. */
function promptTokensFromBody(body: unknown): number {
  let chars = 0;
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (!v.startsWith('data:')) chars += v.length;
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) if (!FILE_PARTS.has(k)) walk(x);
    }
  };
  walk(body);
  return Math.max(PROMPT_PAD_TOKENS, Math.ceil(chars / 4));
}

function estimateChatCredits(opts: {
  promptPerToken: number;
  completionPerToken: number;
  promptTokens: number;
  extraCredits: number;
  maxTokens: number;
}): number {
  return (
    opts.extraCredits +
    creditsFromTokens({
      promptTokens: opts.promptTokens,
      completionTokens: opts.maxTokens,
      promptPerToken: opts.promptPerToken,
      completionPerToken: opts.completionPerToken,
    }).credits
  );
}

/** Largest reply length (≤ maxTokens) whose hold fits `available` credits. */
function affordableMaxTokens(rates: Omit<Parameters<typeof estimateChatCredits>[0], 'maxTokens'>, maxTokens: number, available: number): number {
  let lo = 0;
  let hi = maxTokens;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateChatCredits({ ...rates, maxTokens: mid }) <= available) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export async function POST(request: NextRequest) {
  const timer = chatTimer();
  const idToken = gatewayIdToken(request);
  if (!idToken) return invalidTokenResponse();

  let uid: string;
  let email: string | undefined;
  let emailVerified: boolean | undefined;
  try {
    const decoded = await auth.verifyIdToken(idToken);
    uid = decoded.uid;
    email = decoded.email;
    emailVerified = decoded.email_verified === true;
  } catch {
    return invalidTokenResponse();
  }
  timer.mark('sign_in_ms');
  const orgPublicId = orgPublicIdFromRequest(request);
  const endCustomerRef = endCustomerRefFromRequest(request);

  const key = process.env.OPENROUTER_API_KEY?.trim();
  if (!key) {
    console.error('gateway: OPENROUTER_API_KEY missing');
    return openaiError(500, 'Something went wrong on our side. You were not charged.', 'server_error', 'internal_error');
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return openaiError(400, 'invalid body', 'invalid_request_error', 'invalid_request');
  }

  let parsed: unknown = {};
  try {
    parsed = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return openaiError(400, 'invalid json', 'invalid_request_error', 'invalid_request');
  }

  const model = modelFromBody(parsed);
  if (!model) {
    return openaiError(400, 'model is required', 'invalid_request_error', 'invalid_request');
  }
  const stream = wantsStream(parsed);
  const promptTokens = promptTokensFromBody(parsed);
  timer.mark('read_ms');
  const rates = await resolveChatReserveRates({
    model,
    allowedModels: allowedModelsFromBody(parsed),
    fallbackModels: fallbackModelsFromBody(parsed),
    promptTokens,
  });
  timer.mark('prices_ms');

  // Missing catalog row is not a balance failure (402 would bench the key
  // for an hour). No token price is refused too: such a model still bills us, per
  // request or for extras (fallback models, plugins, files), and the picker has none.
  // Router aliases always get a positive ceiling from resolveChatReserveRates.
  if (!hasPositiveRates(rates)) {
    return openaiError(404, 'model not found', 'invalid_request_error', 'model_not_found');
  }

  const asked = askedTokens(parsed);
  const maxTokens = Math.min(asked ?? DEFAULT_MAX_TOKENS, MAX_TOKENS_CLAMP);
  const prices = { ...rates, promptTokens, extraCredits: hasExtras(parsed) ? EXTRAS_CREDITS : 0 };
  let estimated = estimateChatCredits({ ...prices, maxTokens });
  const requestId = crypto.randomUUID();
  // A resend is the exact same streaming request (model, limits, messages); stream_options don't count.
  // Only streaming replies are released by a resend: they stop once released, a non-streaming one can't.
  const { stream_options: _streamOptions, ...sameRequest } = parsed as Record<string, unknown>;
  const requestHash = stream ? createHash('sha256').update(JSON.stringify(sameRequest)).digest('hex') : undefined;

  const reserve = (estimatedCredits: number) =>
    reserveCredits({
      uid,
      requestId,
      provider: 'openrouter',
      estimatedCredits,
      extra: {
        model,
        requestedModel:
          acceptedRequestedModel(request.headers.get('x-okvevo-requested-model'), model) ??
          model,
        requestHash,
      },
      orgPublicId,
      endCustomerRef,
      email,
      emailVerified,
    });
  let left: number;
  try {
    try {
      left = await reserve(estimated);
    } catch (err) {
      // Available credits below the hold (out, or partly held by running jobs): hold what is there, for a shorter reply.
      const available =
        err instanceof InsufficientCreditsError || err instanceof InFlightBudgetError ? (err.shortfall?.available ?? 0) : 0;
      const lowered = available > 0 ? affordableMaxTokens(prices, maxTokens, available) : 0;
      if (lowered < MIN_REPLY_TOKENS) throw err;
      estimated = estimateChatCredits({ ...prices, maxTokens: lowered });
      left = await reserve(estimated);
    }
  } catch (err) {
    if (err instanceof OrgAccessDeniedError) {
      return openaiError(403, err.code, err.code, err.code);
    }
    if (err instanceof PlanNotActiveError) {
      return openaiError(403, 'plan not active', 'plan_not_active', 'plan_not_active');
    }
    if (err instanceof PlanConcurrencyError) return planConcurrencyResponse();
    if (err instanceof InFlightBudgetError) return inFlightBudgetResponse(undefined, err.shortfall?.message);
    if (err instanceof InsufficientCreditsError) return insufficientCreditsResponse(err.shortfall?.message);
    throw err;
  }
  if (requestHash) await releaseResentReplies(uid, requestId, requestHash);

  // The hold covers MAX_TOKENS_CLAMP tokens at most; a longer reply is paid from the balance when it ends.
  // So the reply may not get longer than hold and balance can pay, nor than the model allows.
  // ponytail: replies running side by side count the same balance; what is then missing is absorbed, never below zero. A hold for the whole reply would block every second reply.
  const longest = Math.min(asked ?? Infinity, rates.reply?.max ?? UNKNOWN_REPLY_TOKENS);
  const payable = affordableMaxTokens(prices, longest, estimated + left);
  if (payable < longest) {
    const max_tokens = Math.min(payable, rates.reply?.min ?? MAX_TOKENS_CLAMP);
    rawBody = JSON.stringify({ ...(parsed as object), max_tokens, max_completion_tokens: undefined });
  }

  timer.mark('db_ms');

  let upstream: Response;
  let text = '';
  try {
    upstream = await fetch(OPENROUTER_CHAT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': env.siteUrl,
        'X-Title': 'OkVevo',
      },
      body: rawBody,
      signal: request.signal,
    });
    timer.mark('supplier_ms');
    // Read here: a reply that breaks before it is complete must release its hold too.
    if (!stream || !upstream.body || !upstream.ok) text = await upstream.text();
  } catch (err) {
    console.error('gateway: openrouter fetch failed', err);
    await releaseCredits(requestId);
    return openaiError(502, 'upstream unavailable', 'server_error', 'internal_error');
  }

  if (!stream || !upstream.body || !upstream.ok) {
    timer.done({ request_id: requestId, model, stream, started: upstream.ok });
    if (!upstream.ok) text = withoutSupplier(text);
    const scan: UsageScan = {};
    absorbJsonBody(scan, text);
    await settleCompletedChat({
      uid,
      requestId,
      model,
      scan,
      upstreamOk: upstream.ok,
    });
    return new Response(publicReply(text), {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        'cache-control': 'no-cache, no-store',
      },
    });
  }

  const scan: UsageScan = {};
  const carry = { text: '' };
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = upstream.body.getReader();
  let savedGenerationId = false;

  const out = new ReadableStream<Uint8Array>({
    async start(controller) {
      // ponytail: one status read every 2 s per streaming reply; a resend may release this hold, and then the reply stops (at most ~2 s more is free).
      const released = setInterval(() => {
        void sql<{ status: string }[]>`select status from gateway_jobs where id = ${requestId}`
          .then(([job]) => {
            if (job && job.status !== 'reserved') void reader.cancel();
          })
          .catch((e) => console.error('gateway: release check failed', e));
      }, RELEASED_POLL_MS);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const waiting = !scan.started;
            const lines = feedSseBytes(scan, carry, value, decoder);
            if (lines) controller.enqueue(encoder.encode(lines));
            if (waiting && scan.started) timer.done({ request_id: requestId, model, stream, started: true });
            if (scan.id && !savedGenerationId) {
              savedGenerationId = true;
              // Only needed if the reply stops; a failed write must not cut the reply.
              await updateJob(sql, requestId, { generationId: scan.id }).catch((e) => console.error('gateway: generation id not saved', e));
            }
          }
        }
        const last = finishSse(scan, carry);
        if (last) controller.enqueue(encoder.encode(last));
        await settleCompletedChat({ uid, requestId, model, scan, upstreamOk: true });
      } catch (err) {
        console.error('gateway: stream read failed', err);
        await settleCompletedChat({ uid, requestId, model, scan, upstreamOk: true });
      } finally {
        clearInterval(released);
        if (!scan.started) timer.done({ request_id: requestId, model, stream, started: false });
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      void reader.cancel();
    },
  });

  // ponytail: local next dev is the correctness bar. Firebase Hosting CDN buffering is a pre-live verify.
  return new Response(out, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    },
  });
}
