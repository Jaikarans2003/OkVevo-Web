/**
 * Gateway USD→credits math. Lives here, not in types/credits.ts
 * (that file is the opaque integer ledger and must stay FX-free).
 */

import { env } from '@/config/env';

// Really a markup (price ÷ cost) for chat/Tavily; media markup lives in media_pricing_settings.
export const MARGIN = 2.0;
// ponytail: placeholder until Razorpay tiers land (Phase 3.5). Replace then.
export const PLACEHOLDER_CREDITS_PER_USD = 1000;

const MODELS_URL = 'https://openrouter.ai/api/v1/models';
const CACHE_TTL_MS = 60_000;
/** Older than a minute and up to this: good enough to hold credits with, never to charge with. */
const SAVED_MAX_MS = 24 * 60 * 60_000;
/** A model that is not on OpenRouter's list is not looked for again before this. */
const GONE_MS = 60 * 60_000;

/** OpenRouter router slugs — catalog price is $0; bill the routed model instead. */
export const ROUTER_ALIAS_MODELS = new Set([
  'openrouter/auto',
  'openrouter/auto-beta',
  'openrouter/pareto-code',
]);

/** Ceiling when allow-list rates are unavailable (catalog down / empty plugins). */
export const ROUTER_RESERVE_FALLBACK_MODEL = 'anthropic/claude-opus-5';

export type Rates = {
  promptPerToken: number;
  completionPerToken: number;
  /** The longest reply in tokens after this prompt: of any priced model (`max`), and what all of them take (`min`). Missing: not known. */
  reply?: { min: number; max: number };
};

/** One model of the public list. `dearer`: prices from a prompt length on, or at some hours (`from` 0). */
type Listed = Rates & {
  dearer: Array<{ from: number; promptPerToken: number; completionPerToken: number }>;
  longestReply: number;
  context: number;
};

// ponytail: last-resort if even opus-5 lookup fails. Ceiling, not a price quote.
const HARD_RESERVE_RATES: Rates = {
  promptPerToken: 15e-6,
  completionPerToken: 75e-6,
};

/** `listed` null: OpenRouter's list came and this model was not on it. */
const saved = new Map<string, { at: number; listed: Listed | null }>();
const asking = new Map<string, Promise<Listed | null>>();

export function isRouterAliasModel(model: string): boolean {
  return ROUTER_ALIAS_MODELS.has(model.trim());
}

/** Positive per-token rates — catalog 0/0 is not billable. */
export function hasPositiveRates(rates: Rates | null | undefined): rates is Rates {
  return (
    !!rates &&
    Number.isFinite(rates.promptPerToken) &&
    Number.isFinite(rates.completionPerToken) &&
    (rates.promptPerToken > 0 || rates.completionPerToken > 0)
  );
}

/**
 * Concrete model to price a completed turn. Prefer response.model when it is
 * not a router alias; else the request model when that is concrete.
 */
export function settleBillModel(
  requestModel: string,
  responseModel: string | undefined
): string | null {
  const scan = responseModel?.trim() ?? '';
  if (scan && !isRouterAliasModel(scan)) return scan;
  const req = requestModel.trim();
  if (req && !isRouterAliasModel(req)) return req;
  return null;
}

export function creditsFromTokens(opts: {
  promptTokens: number;
  completionTokens: number;
  promptPerToken: number;
  completionPerToken: number;
}): { rawUsd: number; costUsd: number; credits: number } {
  // ponytail: prompt+completion only — cache/reasoning surcharges are a pre-live backlog item.
  const rawUsd =
    opts.promptTokens * opts.promptPerToken +
    opts.completionTokens * opts.completionPerToken;
  return creditsFromUsd(rawUsd);
}

/** Fal / Tavily: ceil(rawUsd × MARGIN × 1000). Chat keeps creditsFromTokens. */
export function creditsFromUsd(rawUsd: number): {
  rawUsd: number;
  costUsd: number;
  credits: number;
} {
  if (!Number.isFinite(rawUsd) || rawUsd <= 0) {
    return { rawUsd: 0, costUsd: 0, credits: 0 };
  }
  const costUsd = rawUsd * MARGIN;
  const credits = Math.ceil(costUsd * PLACEHOLDER_CREDITS_PER_USD);
  return { rawUsd, costUsd, credits };
}

export function clampDebitAmount(computed: number, balanceBefore: number): number {
  if (!Number.isInteger(computed) || computed <= 0) return 0;
  if (!Number.isInteger(balanceBefore) || balanceBefore <= 0) return 0;
  return Math.min(computed, balanceBefore);
}

type CatalogRow = {
  id?: unknown;
  pricing?: unknown;
  context_length?: unknown;
  top_provider?: { max_completion_tokens?: unknown; context_length?: unknown } | null;
};

function parseRates(row: CatalogRow | undefined): Listed | null {
  if (!row?.pricing || typeof row.pricing !== 'object') return null;
  const p = row.pricing as { prompt?: unknown; completion?: unknown; overrides?: unknown };
  const promptPerToken = Number(p.prompt);
  const completionPerToken = Number(p.completion);
  if (!Number.isFinite(promptPerToken) || !Number.isFinite(completionPerToken)) {
    return null;
  }
  const overrides = Array.isArray(p.overrides) ? (p.overrides as Array<Record<string, unknown>>) : [];
  return {
    promptPerToken,
    completionPerToken,
    dearer: overrides
      .map((o) => ({ from: Number(o.min_prompt_tokens) || 0, promptPerToken: Number(o.prompt), completionPerToken: Number(o.completion) }))
      .filter(hasPositiveRates),
    longestReply: Number(row.top_provider?.max_completion_tokens) || Infinity,
    context: Math.min(Number(row.context_length) || Infinity, Number(row.top_provider?.context_length) || Infinity),
  };
}

/** The highest price this prompt can have, and how long the reply after it can get. */
function forPrompt(model: Listed, promptTokens: number): Rates {
  const due = [model, ...model.dearer.filter((d) => d.from <= promptTokens)];
  const room = model.context - promptTokens;
  const longest = Math.min(model.longestReply, room);
  return {
    promptPerToken: Math.max(...due.map((d) => d.promptPerToken)),
    completionPerToken: Math.max(...due.map((d) => d.completionPerToken)),
    // Prompt tokens are an estimate: half the room is asked for at most, so a longer prompt still fits.
    ...(longest > 0 && longest < Infinity ? { reply: { min: Math.min(model.longestReply, Math.ceil(room / 2)), max: longest } } : {}),
  };
}

function splitAuthorSlug(model: string): { author: string; slug: string } | null {
  const i = model.indexOf('/');
  if (i <= 0 || i === model.length - 1) return null;
  return { author: model.slice(0, i), slug: model.slice(i + 1) };
}

function orHeaders(): HeadersInit {
  const key = process.env.OPENROUTER_API_KEY?.trim();
  const headers: Record<string, string> = {
    'HTTP-Referer': env.siteUrl,
    'X-Title': 'OkVevo',
  };
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function fetchOneModel(model: string): Promise<Listed | null> {
  const parts = splitAuthorSlug(model);
  if (!parts) return null;
  const url = `${MODELS_URL}/${encodeURIComponent(parts.author)}/${encodeURIComponent(parts.slug)}`;
  try {
    const res = await fetch(url, { headers: orHeaders(), cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: CatalogRow } & CatalogRow;
    return parseRates(body.data ?? body);
  } catch {
    return null;
  }
}

async function fetchAllModels(): Promise<Map<string, Listed>> {
  const byId = new Map<string, Listed>();
  try {
    const res = await fetch(MODELS_URL, { headers: orHeaders(), cache: 'no-store' });
    if (!res.ok) return byId;
    const body = (await res.json()) as { data?: CatalogRow[] };
    for (const row of body.data ?? []) {
      if (typeof row.id !== 'string') continue;
      const rates = parseRates(row);
      if (rates) byId.set(row.id, rates);
    }
  } catch {
    return byId;
  }
  return byId;
}

/**
 * Catalog rates; with `promptTokens` the highest that a prompt of this length can have.
 * After a quiet time these are the saved ones and OpenRouter is asked in the background. That is for holds;
 * a charge that has no bill to go by passes `fresh` and waits for today's price.
 */
export async function lookupModelRates(model: string, promptTokens?: number, fresh = false): Promise<Rates | null> {
  const listed = await lookupListed(model, fresh);
  return listed && promptTokens !== undefined ? forPrompt(listed, promptTokens) : listed;
}

async function lookupListed(model: string, fresh = false): Promise<Listed | null> {
  const id = model.trim();
  if (!id) return null;
  const hit = saved.get(id);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < (hit.listed || fresh ? CACHE_TTL_MS : GONE_MS)) return hit.listed;
  if (hit && !fresh && age < SAVED_MAX_MS) {
    void askModel(id); // for the next message
    return hit.listed;
  }
  return askModel(id);
}

/** Ask OpenRouter and save the answer; one question per model at a time. No answer: what is saved stays. */
function askModel(id: string): Promise<Listed | null> {
  const open = asking.get(id);
  if (open) return open;
  const answer = (async () => {
    const one = await fetchOneModel(id);
    if (one) {
      saved.set(id, { at: Date.now(), listed: one });
      return one;
    }
    const all = await fetchAllModels();
    for (const [name, listed] of all) saved.set(name, { at: Date.now(), listed });
    if (all.size && !all.has(id)) saved.set(id, { at: Date.now(), listed: null });
    return all.get(id) ?? null;
  })().finally(() => asking.delete(id));
  asking.set(id, answer);
  return answer;
}

/**
 * Component-wise max prompt/completion rates among models (skip aliases + 0/0).
 * Always returns positive rates — falls back to opus-5, then a hard ceiling.
 */
export async function lookupMaxRatesAmongModels(
  modelIds: string[],
  promptTokens?: number
): Promise<Rates> {
  let maxPrompt = 0;
  let maxCompletion = 0;
  const lengths: Array<NonNullable<Rates['reply']>> = [];
  const ids = modelIds.map((raw) => raw.trim()).filter((id) => id && !isRouterAliasModel(id));
  // All at once: a new server has none saved and would ask for them one after the other.
  for (const rates of await Promise.all(ids.map((id) => lookupModelRates(id, promptTokens)))) {
    if (!hasPositiveRates(rates)) continue;
    maxPrompt = Math.max(maxPrompt, rates.promptPerToken);
    maxCompletion = Math.max(maxCompletion, rates.completionPerToken);
    // None: the prompt does not fit this model, so it does not answer.
    if (rates.reply) lengths.push(rates.reply);
  }
  if (maxPrompt > 0 || maxCompletion > 0) {
    return {
      promptPerToken: maxPrompt,
      completionPerToken: maxCompletion,
      ...(lengths.length ? { reply: { min: Math.min(...lengths.map((l) => l.min)), max: Math.max(...lengths.map((l) => l.max)) } } : {}),
    };
  }
  const fallback = await lookupModelRates(ROUTER_RESERVE_FALLBACK_MODEL, promptTokens);
  if (hasPositiveRates(fallback)) return fallback;
  return HARD_RESERVE_RATES;
}

/**
 * Rates used to reserve a chat hold.
 * Router aliases: never catalog 0/0 — max(allowed_models) or opus-5 ceiling.
 * Normal models: catalog rates as-is (0/0 is refused by the chat route), or the
 * highest among it and the fallback models of the request.
 */
export async function resolveChatReserveRates(opts: {
  model: string;
  allowedModels: string[];
  fallbackModels?: string[];
  promptTokens?: number;
}): Promise<Rates | null> {
  const id = opts.model.trim();
  if (!id) return null;
  if (isRouterAliasModel(id)) {
    return lookupMaxRatesAmongModels(opts.allowedModels, opts.promptTokens);
  }
  const own = await lookupModelRates(id, opts.promptTokens);
  const others = (opts.fallbackModels ?? []).map((m) => (isRouterAliasModel(m) ? ROUTER_RESERVE_FALLBACK_MODEL : m));
  return hasPositiveRates(own) && others.length ? lookupMaxRatesAmongModels([id, ...others], opts.promptTokens) : own;
}
