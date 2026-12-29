import { decodeHistoryCursor, listHistoryLines } from '@/lib/billing/historyGroups'
import type { DbHandle } from '@/lib/db/wallet'
import { customerModel } from '@/lib/gateway/modelCatalog'

export type CreditRow = {
  id: string
  createdAt: string
  memberUserId: string | null
  modelLabel: string
  jobType: string
  bucket: string
  /** Net credits for the generation: positive = charged, negative = refunded. */
  credits: number
  requestId: string | null
}

const PAGE = 50

/** Customer credit lines, one per generation. Provider, cost, and price stay in the database. */
export async function listOrgCredits(
  db: DbHandle,
  opts: { orgId: string; userId?: string | null; limit?: number; cursor?: string | null }
): Promise<{ items: CreditRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? PAGE, 1), PAGE)
  const { lines, nextCursor } = await listHistoryLines(db, {
    scope: { orgId: opts.orgId },
    userId: opts.userId ?? null,
    chargesOnly: true,
    cursor: opts.cursor ? decodeHistoryCursor(opts.cursor) : null,
    limit,
  })
  const items = lines.map((l): CreditRow => {
    const shown = customerModel({ requestedModel: l.requestedModel, model: l.model, provider: l.provider, mediaType: l.mediaType })
    return {
      id: l.id,
      createdAt: l.createdAt.toISOString(),
      memberUserId: l.userId,
      modelLabel: shown.label,
      jobType: shown.jobType,
      bucket: l.bucket ?? '',
      credits: l.type === 'refund' ? -l.amount : l.amount,
      requestId: l.requestId,
    }
  })
  return { items, nextCursor }
}
