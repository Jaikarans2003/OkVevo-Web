import { env } from '@/config/env';
import { classifySubmitResult, retryAfterMs } from '@/lib/fal/jobMachine';
import { parseEndpointPricing, type PricingRow } from '@/lib/fal/pricingParse';

export function falServerKey(): string {
  return (process.env.FAL_KEY || process.env.FAL_API_KEY || '').trim();
}

function falHeaders(key: string): HeadersInit {
  return {
    Authorization: `Key ${key}`,
    'Content-Type': 'application/json',
  };
}

/** Fresh for the charge path. Older rows stay as last-known-good for one hour. */
const CACHE_TTL_MS = 10 * 60 * 1000;
const LAST_KNOWN_GOOD_MS = 60 * 60 * 1000;
const pricingCache = new Map<string, { at: number; row: PricingRow }>();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** `budgetMs`: give up after that long and never fall back to a last-known-good row. */
export async function getEndpointPricing(
  endpoint: string,
  opts: { budgetMs?: number } = {}
): Promise<PricingRow | null> {
  const id = endpoint.trim();
  if (!id) return null;
  const now = Date.now();
  const hit = pricingCache.get(id);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.row;

  const key = falServerKey();
  const deadline = opts.budgetMs ? now + opts.budgetMs : Infinity;
  const stale =
    !opts.budgetMs && hit && now - hit.at <= LAST_KNOWN_GOOD_MS ? hit.row : null;
  if (!key) return stale;
  const url = `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(id)}`;
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await fetch(url, {
        headers: falHeaders(key),
        cache: 'no-store',
        ...(opts.budgetMs ? { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) } : {}),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const wait =
          Number.isFinite(ra) && ra > 0
            ? ra * 1000
            : Math.min(30_000, 500 * 2 ** attempt + Math.random() * 300);
        if (Date.now() + wait >= deadline) return stale;
        await sleep(wait);
        continue;
      }
      if (!res.ok) return stale;
      const body: unknown = await res.json();
      const row = parseEndpointPricing(body, id);
      if (!row) {
        const keys =
          body && typeof body === 'object' ? Object.keys(body as object).join(',') : typeof body;
        console.error('fal pricing parse failed', id, keys);
        return stale;
      }
      pricingCache.set(id, { at: now, row });
      return row;
    }
    return stale;
  } catch {
    return stale;
  }
}

/** POST /models/pricing/estimate unit_price. Null if the call fails. */
export async function estimateUnitPriceCost(
  endpoint: string,
  unitQuantity: number
): Promise<number | null> {
  return estimateCost(endpoint, 'unit_price', { unit_quantity: unitQuantity });
}

/**
 * POST /models/pricing/estimate historical_api_price: what Fal actually
 * charged for the last callQuantity calls of endpoint, total. Null on failure.
 * The deterministic-billing drift tripwire (ADR-001).
 */
export async function estimateHistoricalCost(
  endpoint: string,
  callQuantity: number
): Promise<number | null> {
  return estimateCost(endpoint, 'historical_api_price', { call_quantity: callQuantity });
}

export type FalItemEstimate = {
  /** Public price after any promotion every account gets (cost_total). */
  costUsd: number;
  /** List price before discounts (cost_subtotal). */
  listUsd: number;
  percentDiscount: number;
  confidence: 'exact' | 'approximate';
};

type FalEstimateItem = {
  status?: string;
  confidence?: string;
  error?: { type?: unknown } | string | null;
  cost_subtotal?: string | number | null;
  percent_discount?: string | number | null;
  cost_total?: string | number | null;
  per_request?: { confidence?: string } | null;
};

/**
 * One `items` entry → cost; 'not_supported' when fal says the endpoint has no request
 * estimates yet; null when fal cannot fully price it for any other reason. The
 * top-level confidence goes `unavailable` when any item in the batch is, so
 * the item's own confidence wins.
 */
export function parseFalItemEstimate(
  item: FalEstimateItem | undefined,
  topConfidence?: string
): FalItemEstimate | 'not_supported' | null {
  if (item?.error && typeof item.error === 'object' && item.error.type === 'not_supported') return 'not_supported';
  if (!item || item.status !== 'complete' || item.error) return null;
  const confidence = item.confidence ?? item.per_request?.confidence ?? topConfidence;
  if (confidence !== 'exact' && confidence !== 'approximate') return null;
  const costUsd = Number(item.cost_total);
  if (!Number.isFinite(costUsd) || costUsd <= 0) return null;
  const listUsd = Number(item.cost_subtotal);
  const pct = Number(item.percent_discount);
  return {
    costUsd,
    listUsd: Number.isFinite(listUsd) && listUsd >= costUsd ? listUsd : costUsd,
    percentDiscount: Number.isFinite(pct) ? pct : 0,
    confidence,
  };
}

/**
 * Request-based estimate (`items` form, 1–20 requests per call) at public
 * pricing — no `expand=account_pricing`. Approximate (token-billed) estimates
 * are accepted; not_supported is reported as such; anything else → null for that item.
 */
export async function estimateFalItems(
  items: Array<{ endpoint: string; input: Record<string, unknown> }>
): Promise<Array<FalItemEstimate | 'not_supported' | null>> {
  const empty = items.map(() => null);
  const key = falServerKey();
  if (!key || items.length === 0) return empty;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch('https://api.fal.ai/v1/models/pricing/estimate', {
        method: 'POST',
        headers: falHeaders(key),
        cache: 'no-store',
        signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({
          items: items.map((i) => ({ endpoint_id: i.endpoint, input: i.input })),
        }),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const wait =
          Number.isFinite(ra) && ra > 0
            ? ra * 1000
            : Math.min(20_000, 400 * 2 ** attempt + Math.random() * 300);
        await sleep(wait);
        continue;
      }
      if (!res.ok) return empty;
      const body = (await res.json()) as {
        confidence?: string;
        items?: Array<FalEstimateItem & { index?: number }>;
      };
      return items.map((_, i) =>
        parseFalItemEstimate(body.items?.find((it) => it.index === i) ?? body.items?.[i], body.confidence)
      );
    }
    return empty;
  } catch {
    return empty;
  }
}

async function estimateCost(
  endpoint: string,
  estimateType: 'unit_price' | 'historical_api_price',
  quantity: Record<string, number>
): Promise<number | null> {
  const key = falServerKey();
  if (!key) return null;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch('https://api.fal.ai/v1/models/pricing/estimate', {
        method: 'POST',
        headers: falHeaders(key),
        cache: 'no-store',
        body: JSON.stringify({
          estimate_type: estimateType,
          endpoints: { [endpoint]: quantity },
        }),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const wait =
          Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(20_000, 400 * 2 ** attempt);
        await sleep(wait);
        continue;
      }
      if (!res.ok) return null;
      const body = (await res.json()) as { total_cost?: unknown };
      const n = Number(body.total_cost);
      // 0 is unpriced, not free — a real Fal price is always positive.
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Queue submit returns quickly. Past this, the request may have been accepted.
 * Must stay well under runConfig.timeoutSeconds (60s) in apphosting*.yaml, or the
 * request is killed mid-send and the hold is left in `dispatching`.
 */
const SUBMIT_TIMEOUT_MS = 20_000;

type FailureKind = 'retry' | 'reject' | 'ambiguous';

export class FalSubmitError extends Error {
  readonly kind: FailureKind;
  readonly status: number;
  readonly retryAfterMs: number | null;
  /** Fal's response body (truncated); never sent to the client. */
  readonly body: string;

  constructor(
    kind: FailureKind,
    status: number,
    retryAfter: number | null,
    message: string,
    body = ''
  ) {
    super(message);
    this.name = 'FalSubmitError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfter;
    this.body = body;
  }
}

export function classifyFalSubmitError(err: unknown): {
  kind: FailureKind;
  status: number;
  retryAfterMs: number | null;
  body: string;
} {
  if (err instanceof FalSubmitError) {
    return { kind: err.kind, status: err.status, retryAfterMs: err.retryAfterMs, body: err.body };
  }
  return { kind: 'ambiguous', status: 0, retryAfterMs: null, body: '' };
}

export async function submitFalQueue(
  endpoint: string,
  args: Record<string, unknown>,
  attemptKey?: string
): Promise<{
  request_id: string;
  response_url: string;
  status_url: string;
  cancel_url: string;
}> {
  const key = falServerKey();
  if (!key) throw new Error('FAL_KEY missing');
  const webhook = `${env.siteUrl}/api/webhooks/fal${attemptKey ? `?attempt=${encodeURIComponent(attemptKey)}` : ''}`;
  const url = `https://queue.fal.run/${endpoint}?fal_webhook=${encodeURIComponent(webhook)}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: falHeaders(key),
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'fal submit failed';
    throw new FalSubmitError('ambiguous', 0, null, message);
  }
  const text = await res.text();
  if (!res.ok) {
    const retryAfter = retryAfterMs(res.headers.get('retry-after'), Date.now());
    const kind = classifySubmitResult({
      threw: false,
      httpStatus: res.status,
      hasRequestId: false,
      hasRetryAfter: retryAfter != null,
    });
    throw new FalSubmitError(
      kind === 'retry' || kind === 'reject' ? kind : 'ambiguous',
      res.status,
      retryAfter,
      `fal submit ${res.status}: ${text.slice(0, 400)}`,
      text.slice(0, 400)
    );
  }
  const data = JSON.parse(text) as {
    request_id?: unknown;
    response_url?: unknown;
    status_url?: unknown;
    cancel_url?: unknown;
  };
  if (typeof data.request_id !== 'string' || !data.request_id) {
    throw new FalSubmitError('ambiguous', res.status, null, 'fal submit missing request_id');
  }
  return {
    request_id: data.request_id,
    response_url: typeof data.response_url === 'string' ? data.response_url : '',
    status_url: typeof data.status_url === 'string' ? data.status_url : '',
    cancel_url: typeof data.cancel_url === 'string' ? data.cancel_url : '',
  };
}

/** Fal's key goes only to fal.run / fal.ai or their subdomains (parsed hostname). */
function assertFalHost(url: string): void {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    host = '';
  }
  if (!['fal.run', 'fal.ai'].some((d) => host === d || host.endsWith(`.${d}`))) {
    throw new Error('refusing to send the fal key to a non-fal address');
  }
}

export async function falQueueGet(url: string): Promise<{ status: number; json: unknown }> {
  assertFalHost(url);
  const key = falServerKey();
  if (!key) throw new Error('FAL_KEY missing');
  const res = await fetch(url, { headers: falHeaders(key), cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

export async function falQueueCancel(url: string): Promise<number> {
  assertFalHost(url);
  const key = falServerKey();
  if (!key) throw new Error('FAL_KEY missing');
  const res = await fetch(url, { method: 'PUT', headers: falHeaders(key), signal: AbortSignal.timeout(20_000) });
  return res.status;
}
