/**
 * media_sync_runs lease — survives Supavisor transaction pooler (Decision 6).
 * Claim with UPDATE … WHERE locked_until < now() RETURNING.
 */
import { sql } from '@/lib/db/client'
import { withTx, type TxSql } from '@/lib/db/tx'

export const MEDIA_SYNC_LEASE_ID = 'global'
/** Default lease hold while a sync chunk runs. */
export const MEDIA_SYNC_LEASE_MS = 5 * 60 * 1000

export type SyncLeaseRow = {
  id: string
  locked_until: Date
  cursor_checkpoint: unknown
}

/** Try to claim the global sync lease. Null if another runner holds it. */
export async function claimMediaSyncLease(
  holdMs: number = MEDIA_SYNC_LEASE_MS,
  db: TxSql | typeof sql = sql
): Promise<SyncLeaseRow | null> {
  const rows = await db<SyncLeaseRow[]>`
    update public.media_sync_runs
       set locked_until = now() + (${holdMs}::bigint * interval '1 millisecond'),
           updated_at = now()
     where id = ${MEDIA_SYNC_LEASE_ID}
       and locked_until < now()
     returning id, locked_until, cursor_checkpoint
  `
  return rows[0] ?? null
}

/** Extend the lease mid-run (same holder assumed). */
export async function extendMediaSyncLease(
  holdMs: number = MEDIA_SYNC_LEASE_MS,
  db: TxSql | typeof sql = sql
): Promise<void> {
  await db`
    update public.media_sync_runs
       set locked_until = now() + (${holdMs}::bigint * interval '1 millisecond'),
           updated_at = now()
     where id = ${MEDIA_SYNC_LEASE_ID}
  `
}

export async function saveMediaSyncCheckpoint(
  checkpoint: unknown,
  db: TxSql | typeof sql = sql
): Promise<void> {
  // Pass a JS object — JSON.stringify + ::jsonb double-encodes a string scalar
  // and breaks resume (parseCheckpoint then always sees phase=fal,i=0).
  await db`
    update public.media_sync_runs
       set cursor_checkpoint = ${db.json(checkpoint ?? {})},
           updated_at = now()
     where id = ${MEDIA_SYNC_LEASE_ID}
  `
}

/** Release immediately so the next cron can run. */
export async function releaseMediaSyncLease(
  db: TxSql | typeof sql = sql
): Promise<void> {
  await db`
    update public.media_sync_runs
       set locked_until = 'epoch'::timestamptz,
           updated_at = now()
     where id = ${MEDIA_SYNC_LEASE_ID}
  `
}

/** Claim inside a short transaction (for tests / callers that want atomicity). */
export async function claimMediaSyncLeaseTx(
  holdMs: number = MEDIA_SYNC_LEASE_MS
): Promise<SyncLeaseRow | null> {
  return withTx((tx) => claimMediaSyncLease(holdMs, tx))
}
