/**
 * Higgsfield REST client (docs.higgsfield.ai).
 * Auth: Authorization: Key KEY_ID:KEY_SECRET
 * Estimate: POST /estimate/{rest_model_path} → { usd: "0.094" }
 */
const HF_BASE = 'https://api.higgsfield.ai'

export function higgsfieldAuthHeader(): string | null {
  const id = (process.env.HF_API_KEY_ID ?? '').trim()
  const secret = (process.env.HF_API_KEY_SECRET ?? '').trim()
  if (!id || !secret) return null
  return `Key ${id}:${secret}`
}

export function higgsfieldConfigured(): boolean {
  return Boolean(higgsfieldAuthHeader())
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
  const auth = higgsfieldAuthHeader()
  if (!auth) return { ok: false, status: 0, reason: 'unconfigured' }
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
): Promise<{
  request_id: string
  status_url: string
  cancel_url: string
} | null> {
  const auth = higgsfieldAuthHeader()
  if (!auth) return null
  const path = restModelPath.replace(/^\//, '')
  const res = await fetch(`${HF_BASE}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: auth,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
  })
  if (!res.ok) return null
  const json = (await res.json().catch(() => null)) as {
    request_id?: string
    status_url?: string
    cancel_url?: string
  } | null
  if (!json?.request_id || !json.status_url) return null
  return {
    request_id: json.request_id,
    status_url: json.status_url,
    cancel_url: json.cancel_url ?? `${HF_BASE}/requests/${json.request_id}/cancel`,
  }
}

export async function higgsfieldStatus(statusUrl: string): Promise<{
  status: string
  json: unknown
} | null> {
  const auth = higgsfieldAuthHeader()
  if (!auth) return null
  const res = await fetch(statusUrl, {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(20_000),
    cache: 'no-store',
  })
  const json = await res.json().catch(() => ({}))
  const status = String((json as { status?: string }).status ?? '')
  return { status, json }
}
