/**
 * Higgsfield REST client (docs.higgsfield.ai).
 * Auth: Authorization: Key KEY_ID:KEY_SECRET
 * Estimate: POST /estimate/{rest_model_path} → { usd: "0.094" }
 *
 * Store ID and Secret as separate Secret Manager values. Never paste the
 * combined "id:secret" string into HF_API_KEY_SECRET (that doubles the ID).
 */
const HF_BASE = 'https://api.higgsfield.ai'

export class HiggsfieldConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HiggsfieldConfigError'
  }
}

function stripQuotes(v: string): string {
  return v.trim().replace(/^["']|["']$/g, '')
}

function higgsfieldCreds(): { id: string; secret: string } {
  const id = stripQuotes(process.env.HF_API_KEY_ID ?? '')
  const secret = stripQuotes(process.env.HF_API_KEY_SECRET ?? '')
  if (!id || !secret) {
    throw new HiggsfieldConfigError(
      'HF_API_KEY_ID and HF_API_KEY_SECRET must both be set (separate Secret Manager values)'
    )
  }
  if (secret.includes(':')) {
    throw new HiggsfieldConfigError(
      'HF_API_KEY_SECRET looks like a combined id:secret key — store only the secret part (after the colon). HF_API_KEY_ID holds the id.'
    )
  }
  if (id.includes(':')) {
    throw new HiggsfieldConfigError(
      'HF_API_KEY_ID must be the key id only — not the combined id:secret string'
    )
  }
  return { id, secret }
}

export function higgsfieldAuthHeader(): string {
  const c = higgsfieldCreds()
  return `Key ${c.id}:${c.secret}`
}

export function higgsfieldConfigured(): boolean {
  try {
    higgsfieldCreds()
    return true
  } catch {
    return false
  }
}

/** `usd` is after the vendor's own sale, `listUsd` before it. */
export type HiggsfieldEstimate = { usd: number; listUsd: number; percentDiscount: number }

export type HiggsfieldEstimateResult =
  | ({ ok: true } & HiggsfieldEstimate)
  | { ok: false; status: number; reason: string }

/** Live estimate in USD. Never returns credential material. */
const USD_PER_CREDIT = 0.0625

export async function estimateHiggsfieldDetailed(
  restModelPath: string,
  body: Record<string, unknown> = { prompt: 'estimate' }
): Promise<HiggsfieldEstimateResult> {
  let auth: string
  try {
    auth = higgsfieldAuthHeader()
  } catch (err) {
    if (err instanceof HiggsfieldConfigError) {
      return { ok: false, status: 0, reason: err.message }
    }
    throw err
  }
  const path = restModelPath.replace(/^\//, '')
  let res: Response
  try {
    res = await fetch(`${HF_BASE}/estimate/${path}`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
      cache: 'no-store',
    })
  } catch {
    return { ok: false, status: 0, reason: 'network' }
  }
  if (!res.ok) {
    return { ok: false, status: res.status, reason: 'http' }
  }
  const json = (await res.json().catch(() => null)) as { usd?: string | number; credits?: string | number; discount?: { usd?: string | number; credits?: string | number; percentage?: string | number } | null } | null
  const usd = Number(json?.usd)
  if (!(usd > 0) || !Number.isFinite(usd)) {
    return { ok: false, status: res.status, reason: 'bad_usd' }
  }
  // Its dollars are rounded to a tenth of a cent; its credits, when it sends them, are exact.
  const credits = Number(json?.credits) + (Number(json?.discount?.credits) || 0)
  const rounded = usd + (Number(json?.discount?.usd) || 0)
  const exact = credits * USD_PER_CREDIT
  const listUsd = Math.abs(exact - rounded) <= 0.0011 ? exact : rounded
  return { ok: true, usd, listUsd: Number(listUsd.toFixed(6)), percentDiscount: Number(json?.discount?.percentage) || 0 }
}

/** Live estimate in USD. null when unconfigured or vendor error. */
export async function estimateHiggsfield(
  restModelPath: string,
  body: Record<string, unknown> = { prompt: 'estimate' }
): Promise<HiggsfieldEstimate | null> {
  const r = await estimateHiggsfieldDetailed(restModelPath, body)
  return r.ok ? { usd: r.usd, listUsd: r.listUsd, percentDiscount: r.percentDiscount } : null
}

export async function submitHiggsfield(
  restModelPath: string,
  body: Record<string, unknown>,
  attemptKey?: string
): Promise<
  | { ok: true; requestId: string; statusUrl: string; responseUrl: string; cancelUrl: string }
  | { ok: false; status: number | null; ambiguous?: boolean; message: string }
> {
  let auth: string
  try {
    auth = higgsfieldAuthHeader()
  } catch {
    return { ok: false, status: 401, message: 'Higgsfield key missing' }
  }
  const path = restModelPath.replace(/^\//, '')
  if (path === SOUL_ID_PATH) return submitSoulId(auth, body)
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? '').trim().replace(/\/$/, '')
  const webhook =
    siteUrl.length > 0
      ? `?hf_webhook=${encodeURIComponent(`${siteUrl}/api/webhooks/higgsfield${attemptKey ? `?attempt=${encodeURIComponent(attemptKey)}` : ''}`)}`
      : ''
  let res: Response
  try {
    res = await fetch(`${HF_BASE}/${path}${webhook}`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
        ...(attemptKey ? { 'Idempotency-Key': attemptKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      cache: 'no-store',
    })
  } catch (err) {
    return { ok: false, status: null, ambiguous: true, message: err instanceof Error ? err.message : 'higgsfield submit failed' }
  }
  const text = await res.text()
  if (!res.ok) {
    return { ok: false, status: res.status, message: `higgsfield submit ${res.status}: ${text.slice(0, 400)}` }
  }
  let json: { request_id?: string; status_url?: string; cancel_url?: string } | null = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  if (!json?.request_id || !json.status_url) {
    return { ok: false, status: res.status, ambiguous: true, message: 'higgsfield submit missing request_id' }
  }
  return {
    ok: true,
    requestId: json.request_id,
    statusUrl: json.status_url,
    responseUrl: json.status_url,
    cancelUrl: json.cancel_url ?? `${HF_BASE}/requests/${json.request_id}/cancel`,
  }
}

export const SOUL_ID_PATH = 'soul-id'

/**
 * Soul ID trains a character: POST /v1/custom-references. No request_id, no
 * webhook and no cancel — the media sweeper polls the reference until
 * completed/failed; the returned id is the character for later Soul jobs.
 */
async function submitSoulId(
  auth: string,
  body: Record<string, unknown>
): Promise<Awaited<ReturnType<typeof submitHiggsfield>>> {
  const urls = Array.isArray(body.image_urls) ? body.image_urls.filter((u): u is string => typeof u === 'string') : []
  let res: Response
  try {
    res = await fetch(`${HF_BASE}/v1/custom-references`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: body.name,
        model_version: body.model_version ?? 'v1',
        input_images: urls.map((image_url) => ({ type: 'image_url', image_url })),
      }),
      signal: AbortSignal.timeout(30_000),
      cache: 'no-store',
    })
  } catch (err) {
    return { ok: false, status: null, ambiguous: true, message: err instanceof Error ? err.message : 'soul id submit failed' }
  }
  const text = await res.text()
  if (!res.ok) return { ok: false, status: res.status, message: `soul id submit ${res.status}: ${text.slice(0, 400)}` }
  let id: string | undefined
  try {
    id = (JSON.parse(text) as { id?: string }).id
  } catch {
    id = undefined
  }
  if (!id) return { ok: false, status: res.status, ambiguous: true, message: 'soul id submit missing id' }
  const statusUrl = `${HF_BASE}/v1/custom-references/${id}`
  return { ok: true, requestId: id, statusUrl, responseUrl: statusUrl, cancelUrl: '' }
}

export async function cancelHiggsfield(cancelUrl: string): Promise<void> {
  if (!cancelUrl) return
  await fetch(cancelUrl, {
    method: 'POST',
    headers: { Authorization: higgsfieldAuthHeader() },
    signal: AbortSignal.timeout(20_000),
    cache: 'no-store',
  })
}

export async function higgsfieldStatus(statusUrl: string): Promise<{ http: number; status: string; json: unknown }> {
  let auth: string
  try {
    auth = higgsfieldAuthHeader()
  } catch {
    // No key set reads as a refused key.
    return { http: 401, status: '', json: null }
  }
  const res = await fetch(statusUrl, {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(20_000),
    cache: 'no-store',
  })
  const json = await res.json().catch(() => ({}))
  const status = String((json as { status?: string } | null)?.status ?? '')
  return { http: res.status, status, json }
}
