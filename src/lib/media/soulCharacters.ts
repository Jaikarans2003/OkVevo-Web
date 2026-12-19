/**
 * Soul ID characters are trained on OkVevo's Higgsfield account, so the id is
 * a capability: record the owner at settle, and refuse a Soul job whose
 * custom_reference_id belongs to someone else (same rule as cloned voices).
 */
import { sql } from '@/lib/db/client'

import { SOUL_ID_PATH } from './higgsfieldClient'

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export async function persistSoulCharacter(
  uid: string,
  endpoint: string,
  args: Record<string, unknown>,
  payload: unknown
): Promise<void> {
  if (endpoint !== SOUL_ID_PATH) return
  const p = rec(payload)
  if (typeof p.id !== 'string' || !p.id) return
  const name = String(p.name ?? args.name ?? '').slice(0, 120)
  const version = p.model_version ?? args.model_version ?? 'v1'
  await sql`
    insert into public.media_soul_characters (id, user_id, name, model_version)
    values (${p.id}, ${uid}, ${name}, ${typeof version === 'string' ? version : 'v1'})
    on conflict (id) do nothing
  `
}

/** Character ids a vendor body references; checked before any hold. */
function soulCharacterIds(bodies: Record<string, unknown>[]): string[] {
  const ids = bodies.map((b) => b.custom_reference_id).filter((v) => v != null && v !== '')
  return [...new Set(ids.map(String))]
}

export async function soulCharacterDenied(uid: string, bodies: Record<string, unknown>[]): Promise<boolean> {
  const ids = soulCharacterIds(bodies)
  if (!ids.length) return false
  const owned = await sql<{ id: string }[]>`
    select id from public.media_soul_characters where user_id = ${uid} and id in ${sql(ids)}
  `
  return owned.length !== ids.length
}
