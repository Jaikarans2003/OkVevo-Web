/**
 * Cursor page for GET /api/billing/transactions: one line per generation
 * (see historyGroups.ts). Caller supplies the resolved paying wallet id.
 * Customer-safe: provider and raw model never leave the server.
 */
import { sql } from '@/lib/db/client'
import { decodeHistoryCursor, listHistoryLines } from '@/lib/billing/historyGroups'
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

export async function listBillingTransactions(
  billingAccountId: string,
  cursor: string | null,
  /** Force rows to one member (org-wallet member reads / ?mine=1). */
  userId: string | null = null
): Promise<LedgerPage> {
  const decoded = cursor ? decodeHistoryCursor(cursor) : null
  if (cursor && !decoded) {
    throw new Error('invalid_cursor')
  }
  const { lines, nextCursor } = await listHistoryLines(sql, {
    scope: { billingAccountId },
    userId,
    cursor: decoded,
    limit: PAGE_SIZE,
  })
  const items = lines.map((l): LedgerItem => {
    const shown = customerModel({ requestedModel: l.requestedModel, model: l.model, provider: l.provider, mediaType: l.mediaType })
    return {
      id: l.id,
      type: l.type,
      amount: l.amount,
      bucket: l.bucket,
      absorbed: l.absorbed,
      reason: l.reason,
      requestId: l.requestId,
      modelLabel: shown.label,
      jobType: shown.jobType,
      createdAt: l.createdAt.toISOString(),
      counterpartyName: l.counterpartyName,
    }
  })
  return { items, nextCursor }
}
