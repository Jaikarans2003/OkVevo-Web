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

export type HiggsfieldEstimate = { usd: number }

export type HiggsfieldEstimateResult =
  | { ok: true; usd: number }
  | { ok: false; status: number; reason: string }

/** Live estimate in USD. Never returns credential material. */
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
  const json = (await res.json().catch(() => null)) as { usd?: string | number } | null
  const usd = Number(json?.usd)
  if (!(usd > 0) || !Number.isFinite(usd)) {
    return { ok: false, status: res.status, reason: 'bad_usd' }
  }
  return { ok: true, usd }
}

/** Live estimate in USD. null when unconfigured or vendor error. */
export async function estimateHiggsfield(
  restModelPath: string,
  body: Record<string, unknown> = { prompt: 'estimate' }
): Promise<HiggsfieldEstimate | null> {
  const r = await estimateHiggsfieldDetailed(restModelPath, body)
  return r.ok ? { usd: r.usd } : null
}

export async function submitHiggsfield(
  restModelPath: string,
  body: Record<string, unknown>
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
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? '').trim().replace(/\/$/, '')
  const webhook =
    siteUrl.length > 0
      ? `?hf_webhook=${encodeURIComponent(`${siteUrl}/api/webhooks/higgsfield`)}`
      : ''
  let res: Response
  try {
    res = await fetch(`${HF_BASE}/${path}${webhook}`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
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

export async function cancelHiggsfield(cancelUrl: string): Promise<void> {
  await fetch(cancelUrl, {
    method: 'POST',
    headers: { Authorization: higgsfieldAuthHeader() },
    signal: AbortSignal.timeout(20_000),
    cache: 'no-store',
  })
}

export async function higgsfieldStatus(statusUrl: string): Promise<{
  status: string
  json: unknown
} | null> {
  let auth: string
  try {
    auth = higgsfieldAuthHeader()
  } catch {
    return null
  }
  const res = await fetch(statusUrl, {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(20_000),
    cache: 'no-store',
  })
  const json = await res.json().catch(() => ({}))
  const status = String((json as { status?: string }).status ?? '')
  return { status, json }
}
