/**
 * History lines: every charge and refund row of one request is one line with the
 * net amount (a generation charged on several lots, then partly refunded, is one
 * line); a line that nets to 0 is hidden. Grants, transfers, expiries and rows
 * with no request stay their own line. Pages by line, newest first, so a
 * generation is never split across pages.
 */
import { mediaTypeSql } from '@/lib/analytics/jobTypeSql'
import type { DbHandle } from '@/lib/db/wallet'

export type HistoryLine = {
  id: string
  type: string
  amount: number
  bucket: string | null
  absorbed: number
  reason: string | null
  requestId: string | null
  userId: string | null
  requestedModel: string | null
  provider: string | null
  model: string | null
  mediaType: string | null
  counterpartyName: string | null
  createdAt: Date
}

export type HistoryScope = { billingAccountId: string } | { orgId: string }

// The cursor keeps the database's own timestamp text (sent as text): a JS Date drops microseconds.
const encode = (at: string, id: string) => Buffer.from(`${at}|${id}`, 'utf8').toString('base64url')
export function decodeHistoryCursor(cursor: string): { at: string; id: string } | null {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8')
  const pipe = raw.indexOf('|')
  const at = raw.slice(0, pipe)
  const id = raw.slice(pipe + 1)
  return pipe > 0 && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null
}

// ponytail: groups the whole wallet's rows on every page; add an index on (billing_account_id, request_id) if history gets slow.
export async function listHistoryLines(
  db: DbHandle,
  o: { scope: HistoryScope; userId?: string | null; chargesOnly?: boolean; cursor: { at: string; id: string } | null; limit: number }
): Promise<{ lines: HistoryLine[]; nextCursor: string | null }> {
  const byOrg = 'orgId' in o.scope
  const scopeId = 'orgId' in o.scope ? o.scope.orgId : o.scope.billingAccountId
  const rows = await db<(Record<string, unknown> & { gid: string; first_at: string })[]>`
    with g as (
      select coalesce(case when t.type in ('debit', 'refund') then t.request_id end, t.id) as gid,
             min(t.created_at) as created_at,
             min(t.created_at)::text as first_at,
             bool_or(t.type in ('debit', 'refund')) as charge,
             sum(case when t.type = 'refund' then -t.amount else t.amount end)::int as net,
             case when count(distinct t.bucket) = 1 then min(t.bucket) end as bucket,
             max(t.absorbed)::int as absorbed,
             (array_agg(t.id order by t.created_at, t.id))[1] as first_id
        from public.credit_transactions t
       where ${byOrg ? db`t.org_id = ${scopeId}` : db`t.billing_account_id = ${scopeId}`}
         ${o.userId ? db`and t.user_id = ${o.userId}` : db``}
         ${o.chargesOnly ? db`and t.type in ('debit', 'refund')` : db``}
       group by 1
    )
    select g.gid, g.first_at, g.created_at, g.charge, g.net, g.bucket, g.absorbed,
           f.type, f.amount, f.reason, f.request_id, f.user_id, f.requested_model, f.provider, f.model,
           ${mediaTypeSql(db, db`f.request_id`)} as media_type,
           o.name as counterparty_name
      from g
      join public.credit_transactions f on f.id = g.first_id
      left join public.billing_accounts cb on cb.id = f.counterparty_billing_account_id
      left join public.organizations o on o.id = cb.owner_org_id
     where not (g.charge and g.net = 0)
       ${o.cursor ? db`and (g.created_at, g.gid) < (${o.cursor.at}::text::timestamptz, ${o.cursor.id})` : db``}
     order by g.created_at desc, g.gid desc
     limit ${o.limit + 1}
  `
  const page = rows.slice(0, o.limit)
  const lines = page.map((r): HistoryLine => {
    const net = Number(r.net)
    return {
      id: r.gid,
      type: r.charge ? (net > 0 ? 'debit' : 'refund') : String(r.type),
      amount: r.charge ? Math.abs(net) : Number(r.amount) || 0,
      bucket: (r.bucket as string | null) ?? null,
      absorbed: Number(r.absorbed) || 0,
      reason: (r.reason as string | null) ?? null,
      requestId: (r.request_id as string | null) ?? null,
      userId: (r.user_id as string | null) ?? null,
      requestedModel: (r.requested_model as string | null) ?? null,
      provider: (r.provider as string | null) ?? null,
      model: (r.model as string | null) ?? null,
      mediaType: (r.media_type as string | null) ?? null,
      counterpartyName: (r.counterparty_name as string | null)?.trim() || null,
      createdAt: r.created_at as Date,
    }
  })
  const last = page.at(-1)
  return { lines, nextCursor: rows.length > o.limit && last ? encode(last.first_at, last.gid) : null }
}
