/** Finished files in a vendor's answer. Pure; database and storage IO lives in mediaResolve.ts. */

/** sha256 of a Fal media URL = falMediaIndex doc id (settle writes, submits read). */
export type FalMediaIndexEntry = {
  url: string;
  kind: 'video' | 'audio' | 'image';
  seconds?: number;
  width?: number;
  height?: number;
};

/** Firestore rejects `undefined` field values — omit optional dims/seconds when absent. */
export function falMediaIndexFields(entry: FalMediaIndexEntry): Record<string, string | number> {
  const out: Record<string, string | number> = { url: entry.url, kind: entry.kind };
  if (entry.seconds != null) out.seconds = entry.seconds;
  if (entry.width != null) out.width = entry.width;
  if (entry.height != null) out.height = entry.height;
  return out;
}

/**
 * Extract output media from a result payload for the falMediaIndex.
 * Shapes: video → payload.video.url (+duration), gpt → payload.images[],
 * music/speech → payload.audio.url (+duration / duration_ms).
 */
export function payloadMediaEntries(
  endpoint: string,
  payload: unknown,
  submitArgs: Record<string, unknown>
): FalMediaIndexEntry[] {
  const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const out: FalMediaIndexEntry[] = [];
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  const video = rec.video && typeof rec.video === 'object' ? (rec.video as Record<string, unknown>) : null;
  if (video && typeof video.url === 'string') {
    out.push({
      url: video.url,
      kind: 'video',
      seconds: num(video.duration) ?? num(rec.duration) ?? num(submitArgs.duration),
      width: num(video.width) ?? num(rec.width),
      height: num(video.height) ?? num(rec.height),
    });
  }
  const images = Array.isArray(rec.images) ? rec.images : [];
  for (const img of images) {
    const r = img && typeof img === 'object' ? (img as Record<string, unknown>) : {};
    if (typeof r.url === 'string') {
      out.push({ url: r.url, kind: 'image', width: num(r.width), height: num(r.height) });
    }
  }
  const audio = rec.audio && typeof rec.audio === 'object' ? (rec.audio as Record<string, unknown>) : null;
  if (audio && typeof audio.url === 'string') {
    out.push({
      url: audio.url,
      kind: 'audio',
      seconds: num(rec.duration) ?? (num(rec.duration_ms) ? num(rec.duration_ms)! / 1000 : undefined),
    });
  }
  return out;
}
