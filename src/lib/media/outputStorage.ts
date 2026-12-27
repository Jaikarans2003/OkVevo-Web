/**
 * Copy vendor media outputs into Firebase Storage (Decision 4).
 * Prefix: media-outputs/{runId}/… — private; 15-min signed GET URLs.
 */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'

import { measureFile, type FileFacts } from './measure'

export const MEDIA_OUTPUT_PREFIX = 'media-outputs'
export const MEDIA_SIGNED_URL_TTL_MS = 15 * 60_000

function extFromUrlOrType(url: string, contentType: string | null): string {
  const fromUrl = extname(new URL(url).pathname).toLowerCase()
  if (fromUrl && fromUrl.length <= 5) return fromUrl
  if (contentType?.includes('png')) return '.png'
  if (contentType?.includes('jpeg') || contentType?.includes('jpg')) return '.jpg'
  if (contentType?.includes('webp')) return '.webp'
  if (contentType?.includes('mp4')) return '.mp4'
  if (contentType?.includes('webm')) return '.webm'
  return '.bin'
}

export async function copyVendorOutputToStorage(opts: {
  runId: string
  sourceUrl: string
  index?: number
}): Promise<{ path: string; signedUrl: string; expiresAt: string; bytes: number; facts: FileFacts | null }> {
  const res = await fetch(opts.sourceUrl, {
    signal: AbortSignal.timeout(120_000),
    cache: 'no-store',
  })
  if (!res.ok) {
    throw new Error(`vendor output fetch failed: HTTP ${res.status}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const contentType = res.headers.get('content-type')
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16)
  const ext = extFromUrlOrType(opts.sourceUrl, contentType)
  const idx = opts.index ?? 0
  const path = `${MEDIA_OUTPUT_PREFIX}/${opts.runId}/${idx}-${hash}${ext}`

  const { getAdminBucket } = await import('@/lib/firebase-admin')
  const file = getAdminBucket().file(path)
  await file.save(buf, {
    resumable: false,
    contentType: contentType || undefined,
    metadata: {
      metadata: {
        runId: opts.runId,
        sourceHost: new URL(opts.sourceUrl).host,
      },
    },
  })
  const [meta] = await file.getMetadata()
  if (buf.length === 0 || Number(meta.size) !== buf.length) {
    throw new Error(`media output saved ${meta.size} of ${buf.length} bytes`)
  }

  return { path, ...(await signMediaOutput(path)), bytes: buf.length, facts: await measureFile(buf) }
}

/** A fresh 15-min read link for a saved output. */
export async function signMediaOutput(path: string): Promise<{ signedUrl: string; expiresAt: string }> {
  const { getAdminBucket } = await import('@/lib/firebase-admin')
  const expires = Date.now() + MEDIA_SIGNED_URL_TTL_MS
  const [signedUrl] = await getAdminBucket().file(path).getSignedUrl({
    version: 'v4',
    action: 'read',
    expires,
  })
  return { signedUrl, expiresAt: new Date(expires).toISOString() }
}

/** Keys that hold the result file(s). Each value is a URL, `{ url }`, or a list of either. */
const OUTPUT_KEYS = ['images', 'image', 'videos', 'video', 'video_url', 'audio', 'output', 'outputs']
/** Keys that are never results: inputs, previews, frames, queue links and our own saved copies. */
const NOT_RESULT = /input|preview|thumb|frame|mask|reference|source|prompt|request|status_url|response_url|cancel_url|^image_urls?$|okvevo_/i

const isUrl = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)

function urlsOf(v: unknown): string[] {
  if (isUrl(v)) return [v]
  if (Array.isArray(v)) return v.flatMap((x) => (Array.isArray(x) ? [] : urlsOf(x)))
  if (v && typeof v === 'object') return isUrl((v as { url?: unknown }).url) ? [(v as { url: string }).url] : []
  return []
}

/** Collect the result image/video URLs from a Fal/HF completion payload. */
export function extractOutputUrls(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const p = payload as Record<string, unknown>
  return [...new Set(OUTPUT_KEYS.flatMap((k) => urlsOf(p[k])))]
}

/** Links anywhere else in the payload (outside known results and known non-results). */
export function unknownOutputUrls(payload: unknown): string[] {
  const known = new Set(extractOutputUrls(payload))
  const found: string[] = []
  const walk = (v: unknown, depth: number) => {
    if (isUrl(v)) {
      if (!known.has(v)) found.push(v)
    } else if (v && typeof v === 'object' && depth < 5) {
      for (const [k, x] of Array.isArray(v) ? v.map((x) => ['', x] as const) : Object.entries(v)) {
        if (!NOT_RESULT.test(k)) walk(x, depth + 1)
      }
    }
  }
  walk(payload, 0)
  return [...new Set(found)]
}
