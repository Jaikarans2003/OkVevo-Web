/**
 * Cloned-voice ownership. Postgres `cloned_voices` row id =
 * `base64url(custom_voice_id)` is the SoT; the skill's metadata/voices file
 * is a cache.
 *
 * Fal/MiniMax voice-clone (llms.txt 2026-10-10) has no delete-voice API.
 * Unused provider clones auto-delete after 7 days; used clones persist.
 * DELETE /api/fal/voices tombstones the row (`status: 'deleted'`). The row
 * is never removed, so no other uid can register or use that voice_id again.
 * Fal still has no delete-voice API (`provider_deleted: false`).
 */

import { sql } from '@/lib/db/client';
import { withTx, type TxSql } from '@/lib/db/tx';

/** Fal retains unused clones for 7 days (voice-clone llms.txt 2026-10-10). */
export const VOICE_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
export const VOICE_EXPIRE_WARN_MS = 24 * 60 * 60 * 1000;

export type VoiceStatus = 'active' | 'deleted';

export type ClonedVoiceRecord = {
  uid: string;
  custom_voice_id: string;
  character: string;
  project: string;
  cloned_at: string;
  used_in_tts_at: string | null;
  consent_at: string | null;
  sample_sha256: string | null;
  status: VoiceStatus;
  deleted_at: string | null;
};

export function isVoiceTombstoned(
  record: { status?: string; deleted?: boolean } | null | undefined
): boolean {
  if (!record) return false;
  return record.status === 'deleted' || record.deleted === true;
}

export function voiceDocId(customVoiceId: string): string {
  return Buffer.from(customVoiceId, 'utf8').toString('base64url');
}

/** Unused clone whose Fal 7-day window ends within 24h. Already-expired rows are not counted. */
export function expiresWithin1Day(
  row: Pick<ClonedVoiceRecord, 'cloned_at' | 'used_in_tts_at'> & { status?: string },
  nowMs: number
): boolean {
  if (isVoiceTombstoned(row) || row.used_in_tts_at) return false;
  const cloned = Date.parse(row.cloned_at);
  if (!Number.isFinite(cloned)) return false;
  const left = cloned + VOICE_RETAIN_MS - nowMs;
  return left > 0 && left <= VOICE_EXPIRE_WARN_MS;
}

export function countVoiceStats(
  rows: Iterable<Pick<ClonedVoiceRecord, 'cloned_at' | 'used_in_tts_at'> & { status?: string }>,
  nowMs: number
) {
  let cloned = 0;
  let expiringWithin1Day = 0;
  for (const row of rows) {
    if (isVoiceTombstoned(row)) continue;
    cloned += 1;
    if (expiresWithin1Day(row, nowMs)) expiringWithin1Day += 1;
  }
  return { cloned, expiringWithin1Day };
}

export function parseClonedVoice(data: unknown): ClonedVoiceRecord | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.uid !== 'string' || typeof rec.custom_voice_id !== 'string') return null;
  return {
    uid: rec.uid,
    custom_voice_id: rec.custom_voice_id,
    character: typeof rec.character === 'string' ? rec.character : '',
    project: typeof rec.project === 'string' ? rec.project : '',
    cloned_at: typeof rec.cloned_at === 'string' ? rec.cloned_at : '',
    used_in_tts_at: typeof rec.used_in_tts_at === 'string' ? rec.used_in_tts_at : null,
    consent_at: typeof rec.consent_at === 'string' ? rec.consent_at : null,
    sample_sha256: typeof rec.sample_sha256 === 'string' ? rec.sample_sha256 : null,
    status: rec.status === 'deleted' || rec.deleted === true ? 'deleted' : 'active',
    deleted_at: typeof rec.deleted_at === 'string' ? rec.deleted_at : null,
  };
}

/** cloned_voices row -> the doc shape parseClonedVoice reads (uid, not user_id). */
function voiceRowToDoc(row: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!row) return undefined;
  return { ...row, uid: row.user_id };
}

export async function listClonedVoicesForUid(uid: string): Promise<ClonedVoiceRecord[]> {
  const rows = await sql`select * from cloned_voices where user_id = ${uid}`;
  return rows
    .map((r) => parseClonedVoice(voiceRowToDoc(r as Record<string, unknown>)))
    .filter((r): r is ClonedVoiceRecord => r != null && !isVoiceTombstoned(r));
}

/**
 * ponytail: admin counts scan the table. Ceiling ~10k rows; upgrade to
 * count() + unused+cloned_at range index when that is too slow.
 */
export async function listAllClonedVoices(): Promise<ClonedVoiceRecord[]> {
  const rows = await sql`select * from cloned_voices`;
  return rows
    .map((r) => parseClonedVoice(voiceRowToDoc(r as Record<string, unknown>)))
    .filter((r): r is ClonedVoiceRecord => r != null);
}

export async function deleteClonedVoiceRecord(
  uid: string,
  customVoiceId: string
): Promise<'ok' | 'missing' | 'forbidden'> {
  const id = voiceDocId(customVoiceId);
  return withTx(async (tx: TxSql) => {
    const rows = await tx`select * from cloned_voices where id = ${id} for update`;
    if (rows.length === 0) return 'missing' as const;
    const row = parseClonedVoice(voiceRowToDoc(rows[0] as Record<string, unknown>));
    if (!row || row.uid !== uid) return 'forbidden' as const;
    if (isVoiceTombstoned(row)) return 'ok' as const;
    await tx`update cloned_voices set status = 'deleted', deleted_at = ${new Date().toISOString()} where id = ${id}`;
    return 'ok' as const;
  });
}
