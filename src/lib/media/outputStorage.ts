/**
 * Copy vendor media outputs into Firebase Storage (Decision 4).
 * Prefix: media-outputs/{runId}/… — private; 15-min signed GET URLs.
 */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'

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
}): Promise<{ path: string; signedUrl: string; expiresAt: string; bytes: number }> {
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

  const expires = Date.now() + MEDIA_SIGNED_URL_TTL_MS
  const [signedUrl] = await file.getSignedUrl({
    version: 'v4',
    action: 'read',
    expires,
  })
  return { path, signedUrl, expiresAt: new Date(expires).toISOString(), bytes: buf.length }
}

/** Collect image/video URLs from a Fal/HF completion payload. */
export function extractOutputUrls(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return []
  const p = payload as Record<string, unknown>
  const urls: string[] = []

  const push = (u: unknown) => {
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) urls.push(u)
  }

  if (Array.isArray(p.images)) {
    for (const img of p.images) {
      if (img && typeof img === 'object') push((img as { url?: string }).url)
      else push(img)
    }
  }
  if (Array.isArray(p.video)) {
    for (const v of p.video) {
      if (v && typeof v === 'object') push((v as { url?: string }).url)
      else push(v)
    }
  }
  if (p.video && typeof p.video === 'object') push((p.video as { url?: string }).url)
  push(p.video_url)
  push(p.image_url)
  if (Array.isArray(p.output)) {
    for (const o of p.output) {
      if (o && typeof o === 'object') push((o as { url?: string }).url)
      else push(o)
    }
  }
  return [...new Set(urls)]
}
