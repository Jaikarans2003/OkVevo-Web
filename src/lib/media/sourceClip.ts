/**
 * Billed seconds of the source clip for video models whose output length
 * follows an uploaded clip (no `duration` input). Price order: live vendor
 * estimate → this measured length × stored per-5 s cost → refuse.
 *
 * Only clips uploaded through the OkVevo portal (`drama-upload://<id>`) are
 * priced: /api/fal/uploads/complete measured them from the bytes. Remote links
 * are never fetched. Ownership is checked again at submit (resolveUpload).
 */
import { sql } from '@/lib/db/client'
import { uploadExpired } from '@/lib/fal/uploads'

import { mediaVendor } from './vendors'

const UPLOAD_REF = /^drama-upload:\/\/([0-9a-f-]{36})$/

/** Vendor-documented trims (Higgsfield docs: genjutsu trims sources to 30 s). */
const CLIP_TRIM: [prefix: string, trimSeconds: number][] = [['higgsfield/genjutsu/', 30]]

export const UNREADABLE_CLIP_ERROR =
  'Upload your video clip through OkVevo first (MP4, MOV or WebM). Links to videos elsewhere cannot be priced.'

type Schema = { fields?: Record<string, unknown> } | null | undefined

/**
 * Routes billed by the attached clip's length whose free estimate ignores it (24 Dec probe:
 * same estimate for a 5 s and a 15 s clip; the vendor page bills per minute of video).
 */
const ESTIMATE_IGNORES_CLIP = new Set(['fal-ai/sync-lipsync', 'fal-ai/sync-lipsync/v3'])

/** Video routes that take a source clip and no `duration` on vendors billing the clip: output length = clip length. */
export function isClipPriced(vendor: string, schema: Schema, vendorModelId = ''): boolean {
  const fields = schema?.fields ?? {}
  const billsClip = mediaVendor(vendor)?.billsSourceClip === true || ESTIMATE_IGNORES_CLIP.has(vendorModelId)
  return billsClip && 'video_url' in fields && !('duration' in fields)
}

/** Whole seconds the vendor bills: measured length rounded up, cut at a documented trim. */
export function billedSeconds(measuredSeconds: number, vendorModelId: string): number {
  const trim = CLIP_TRIM.find(([prefix]) => vendorModelId.startsWith(prefix))?.[1]
  const seconds = Math.ceil(measuredSeconds)
  return trim ? Math.min(seconds, trim) : seconds
}

export type UploadedClip = { kind: string; duration_seconds: number | null; created_at: Date }

async function readUpload(id: string): Promise<UploadedClip | null> {
  const [row] = await sql<UploadedClip[]>`
    select kind, duration_seconds, created_at from drama_uploads where id = ${id}
  `
  return row ?? null
}

/** Null = not a measured portal upload; the caller refuses the job. */
export async function sourceClipBilledSeconds(
  ref: unknown,
  vendorModelId: string,
  lookup: (id: string) => Promise<UploadedClip | null> = readUpload
): Promise<number | null> {
  const id = typeof ref === 'string' ? UPLOAD_REF.exec(ref.trim())?.[1] : undefined
  if (!id) return null
  const row = await lookup(id)
  if (!row || row.kind !== 'video' || uploadExpired(row.created_at.getTime(), Date.now())) return null
  const seconds = Number(row.duration_seconds)
  return seconds > 0 ? billedSeconds(seconds, vendorModelId) : null
}
