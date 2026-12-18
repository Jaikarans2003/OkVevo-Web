/**
 * media_sync_runs lease — survives Supavisor transaction pooler (Decision 6).
 * Claim with UPDATE … WHERE locked_until < now() RETURNING.
 */
import type { JSONValue } from 'postgres'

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
  db: TxSql | typeof sql = sql,
  id: string = MEDIA_SYNC_LEASE_ID
): Promise<SyncLeaseRow | null> {
  const rows = await db<SyncLeaseRow[]>`
    update public.media_sync_runs
       set locked_until = now() + (${holdMs}::bigint * interval '1 millisecond'),
           updated_at = now()
     where id = ${id}
       and locked_until < now()
     returning id, locked_until, cursor_checkpoint
  `
  return rows[0] ?? null
}

/** Extend the lease mid-run (same holder assumed). */
export async function extendMediaSyncLease(
  holdMs: number = MEDIA_SYNC_LEASE_MS,
  db: TxSql | typeof sql = sql,
  id: string = MEDIA_SYNC_LEASE_ID
): Promise<void> {
  await db`
    update public.media_sync_runs
       set locked_until = now() + (${holdMs}::bigint * interval '1 millisecond'),
           updated_at = now()
     where id = ${id}
  `
}

export async function saveMediaSyncCheckpoint(
  checkpoint: JSONValue,
  db: TxSql | typeof sql = sql,
  id: string = MEDIA_SYNC_LEASE_ID
): Promise<void> {
  // Pass a JS object — JSON.stringify + ::jsonb double-encodes a string scalar
  // and breaks resume (parseCheckpoint then always sees phase=fal,i=0).
  await db`
    update public.media_sync_runs
       set cursor_checkpoint = ${db.json(checkpoint ?? {})},
           updated_at = now()
     where id = ${id}
  `
}

/** Release immediately so the next cron can run. */
export async function releaseMediaSyncLease(
  db: TxSql | typeof sql = sql,
  id: string = MEDIA_SYNC_LEASE_ID
): Promise<void> {
  await db`
    update public.media_sync_runs
       set locked_until = 'epoch'::timestamptz,
           updated_at = now()
     where id = ${id}
  `
}

/** Claim inside a short transaction (for tests / callers that want atomicity). */
export async function claimMediaSyncLeaseTx(
  holdMs: number = MEDIA_SYNC_LEASE_MS
): Promise<SyncLeaseRow | null> {
  return withTx((tx) => claimMediaSyncLease(holdMs, tx))
}
