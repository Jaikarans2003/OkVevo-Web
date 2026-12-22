/**
 * Cursor page for GET /api/billing/transactions.
 * Caller supplies the resolved paying wallet id.
 * Customer-safe: provider and raw model never leave the server.
 */
import { sql } from '@/lib/db/client'
import { customerModel } from '@/lib/gateway/modelCatalog'

export type LedgerItem = {
  id: string
  type: string
  amount: number
  bucket: string | null
  absorbed: number
  reason: string | null
  requestId: string | null
  modelLabel: string
  jobType: string
  createdAt: string
  /** Org name for transfer counterparties; null when missing or non-org. */
  counterpartyName: string | null
}

export type LedgerPage = {
  items: LedgerItem[]
  nextCursor: string | null
}

const PAGE_SIZE = 50

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const pipe = raw.indexOf('|')
    if (pipe < 0) return null
    const createdAt = new Date(raw.slice(0, pipe))
    const id = raw.slice(pipe + 1)
    if (Number.isNaN(createdAt.getTime()) || !id) return null
    return { createdAt, id }
  } catch {
    return null
  }
}

export async function listBillingTransactions(
  billingAccountId: string,
  cursor: string | null,
  /** Force rows to one member (org-wallet member reads / ?mine=1). */
  userId: string | null = null
): Promise<LedgerPage> {
  const decoded = cursor ? decodeCursor(cursor) : null
  if (cursor && !decoded) {
    throw new Error('invalid_cursor')
  }

  const rows = decoded
    ? await sql`
        select t.id, t.type, t.amount, t.bucket, t.absorbed, t.reason, t.request_id,
               t.requested_model, t.provider, t.model, t.created_at,
               o.name as counterparty_name
        from credit_transactions t
        left join billing_accounts cb on cb.id = t.counterparty_billing_account_id
        left join organizations o on o.id = cb.owner_org_id
        where t.billing_account_id = ${billingAccountId}
          ${userId ? sql`and t.user_id = ${userId}` : sql``}
          and (t.created_at, t.id) < (${decoded.createdAt}, ${decoded.id})
        order by t.created_at desc, t.id desc
        limit ${PAGE_SIZE + 1}
      `
    : await sql`
        select t.id, t.type, t.amount, t.bucket, t.absorbed, t.reason, t.request_id,
               t.requested_model, t.provider, t.model, t.created_at,
               o.name as counterparty_name
        from credit_transactions t
        left join billing_accounts cb on cb.id = t.counterparty_billing_account_id
        left join organizations o on o.id = cb.owner_org_id
        where t.billing_account_id = ${billingAccountId}
        ${userId ? sql`and t.user_id = ${userId}` : sql``}
        order by t.created_at desc, t.id desc
        limit ${PAGE_SIZE + 1}
      `

  const page = rows.slice(0, PAGE_SIZE)
  const items: LedgerItem[] = page.map((r) => {
    const row = r as Record<string, unknown>
    const createdAt = row.created_at as Date
    const shown = customerModel({
      requestedModel: (row.requested_model as string | null) ?? null,
      model: (row.model as string | null) ?? null,
      provider: (row.provider as string | null) ?? null,
    })
    const counterparty = (row.counterparty_name as string | null) ?? null
    return {
      id: String(row.id),
      type: String(row.type),
      amount: Number(row.amount) || 0,
      bucket: (row.bucket as string | null) ?? null,
      absorbed: Number(row.absorbed) || 0,
      reason: (row.reason as string | null) ?? null,
      requestId: (row.request_id as string | null) ?? null,
      modelLabel: shown.label,
      jobType: shown.jobType,
      createdAt: createdAt.toISOString(),
      counterpartyName: counterparty?.trim() || null,
    }
  })

  let nextCursor: string | null = null
  if (rows.length > PAGE_SIZE && page.length > 0) {
    const last = page[page.length - 1] as Record<string, unknown>
    nextCursor = encodeCursor(last.created_at as Date, String(last.id))
  }
  return { items, nextCursor }
}
