/**
 * Server side of media inputs: an upload ref → a signed URL a vendor can fetch, and the index of
 * finished files. A file that cannot be used throws MediaResolveError before any credit hold.
 */

import { createHash } from 'node:crypto';

import { sql } from '@/lib/db/client';
import { getAdminBucket } from '@/lib/firebase-admin';
import { payloadMediaEntries } from '@/lib/fal/mediaInputs';
import { SIGNED_GET_TTL_MS, uploadExpired } from '@/lib/fal/uploads';

export class MediaResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaResolveError';
  }
}

function falIndexId(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

async function resolveUpload(id: string, uid: string): Promise<string> {
  const rows = await sql`select * from drama_uploads where id = ${id}`;
  const data = rows[0] as Record<string, unknown> | undefined;
  if (!data) throw new MediaResolveError('unknown upload — upload the file first');
  if (data.user_id !== uid) throw new MediaResolveError('upload belongs to another user');
  const createdAtMs = (data.created_at as Date | undefined)?.getTime();
  if (typeof createdAtMs !== 'number' || uploadExpired(createdAtMs, Date.now())) {
    throw new MediaResolveError('upload expired (7-day retention) — upload it again');
  }
  // Overwrite check: a replaced object has a new generation; never meter or
  // ship bytes that were swapped in after measurement.
  const file = getAdminBucket().file(data.path as string);
  const [meta] = await file.getMetadata().catch(() => [null] as const);
  if (!meta || String(meta.generation) !== String(data.generation)) {
    throw new MediaResolveError('upload was replaced after measurement — upload it again');
  }
  const [url] = await file.getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + SIGNED_GET_TTL_MS,
  });
  return url;
}

/** True when the URL is a recorded output of this gateway (written at settle). */
export async function isGatewayOutput(url: string): Promise<boolean> {
  const rows = await sql`select 1 from fal_media_index where id = ${falIndexId(url)}`;
  return rows.length > 0;
}

const UPLOAD_REF = /^drama-upload:\/\/([0-9a-f-]{36})$/;

/** Every drama-upload:// ref in a vendor body → owner-checked signed GET URL. */
export async function resolveUploadRefs<T>(value: T, uid: string): Promise<T> {
  if (typeof value === 'string') {
    const id = UPLOAD_REF.exec(value.trim())?.[1];
    return (id ? await resolveUpload(id, uid) : value) as T;
  }
  if (Array.isArray(value)) {
    return (await Promise.all(value.map((v) => resolveUploadRefs(v, uid)))) as T;
  }
  if (value && typeof value === 'object') {
    const entries = await Promise.all(
      Object.entries(value).map(async ([k, v]) => [k, await resolveUploadRefs(v, uid)] as const)
    );
    return Object.fromEntries(entries) as T;
  }
  return value;
}

/** Record a settled job's output media so later jobs can reference it by URL. */
export async function indexPayloadMedia(
  endpoint: string,
  payload: unknown,
  submitArgs: Record<string, unknown>,
  uid: string,
  requestId: string
): Promise<void> {
  for (const entry of payloadMediaEntries(endpoint, payload, submitArgs)) {
    await sql`
      insert into fal_media_index ${sql({
        id: falIndexId(entry.url),
        url: entry.url,
        kind: entry.kind,
        seconds: entry.seconds ?? null,
        width: entry.width ?? null,
        height: entry.height ?? null,
        endpoint,
        uid,
        request_id: requestId,
      })}
      on conflict (id) do update set
        url = excluded.url,
        kind = excluded.kind,
        seconds = excluded.seconds,
        width = excluded.width,
        height = excluded.height,
        endpoint = excluded.endpoint,
        uid = excluded.uid,
        request_id = excluded.request_id
    `;
  }
}
