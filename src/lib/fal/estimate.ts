/**
 * fal's free price estimate, the only place where it names a price before a sale.
 * No App Hosting env in here: the bill job asks with its own key.
 * Docs: https://fal.ai/docs/platform-apis/v1/models/pricing/estimate
 */
export type FalItemEstimate = {
  /** After any promotion every account gets (cost_total); null when fal cannot work the discount out. */
  costUsd: number | null;
  /** The full price (cost_subtotal). */
  listUsd: number;
  /** null: unknown (discount_unavailable). */
  percentDiscount: number | null;
  /** exact: the request alone sets the price. approximate: real use can differ, for example tokens. */
  confidence: 'exact' | 'approximate';
};

type FalEstimateItem = {
  status?: string;
  confidence?: string;
  error?: unknown;
  cost_subtotal?: string | number | null;
  percent_discount?: string | number | null;
  cost_total?: string | number | null;
  per_request?: { confidence?: string } | null;
};

/**
 * One `items` entry → cost; null when fal cannot fully price it. The
 * top-level confidence goes `unavailable` when any item in the batch is, so
 * the item's own confidence wins.
 */
export function parseFalItemEstimate(
  item: FalEstimateItem | undefined,
  topConfidence?: string
): FalItemEstimate | null {
  if (!item || item.status !== 'complete' || item.error) return null;
  const confidence = item.confidence ?? item.per_request?.confidence ?? topConfidence;
  if (confidence !== 'exact' && confidence !== 'approximate') return null;
  const listUsd = Number(item.cost_subtotal);
  if (item.cost_total == null) return listUsd > 0 ? { costUsd: null, listUsd, percentDiscount: null, confidence } : null;
  const costUsd = Number(item.cost_total);
  if (!Number.isFinite(costUsd) || costUsd <= 0) return null;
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
 * are accepted; anything else → null for that item. Throws when fal gives no
 * answer at all (network, busy, down, key refused): ask again later.
 */
export async function askFalEstimates(
  key: string,
  items: Array<{ endpoint: string; input: Record<string, unknown> }>
): Promise<Array<FalItemEstimate | null>> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch('https://api.fal.ai/v1/models/pricing/estimate', {
      method: 'POST',
      headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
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
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (res.status === 400 || res.status === 404 || res.status === 422) return items.map(() => null);
    if (!res.ok) throw new Error(`fal estimate ${res.status}`);
    const body = (await res.json()) as {
      confidence?: string;
      items?: Array<FalEstimateItem & { index?: number }>;
    };
    return items.map((_, i) =>
      parseFalItemEstimate(body.items?.find((it) => it.index === i) ?? body.items?.[i], body.confidence)
    );
  }
  throw new Error('fal estimate busy');
}
