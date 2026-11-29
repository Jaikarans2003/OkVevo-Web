'use client'

/**
 * Usage tab: shared credit ledger (no explore filters or charts).
 * Owner / member / super differ only in counterparty column labels.
 */
import UsageLedger, { type LedgerVariant } from '../UsageLedger'

import { useOrgInfiniteQuery } from './dashboard-hooks'
import type { LedgerItem, Paged } from './dashboard-types'

const VARIANT_MAP: Record<'owner' | 'member' | 'super', LedgerVariant> = {
  owner: 'org',
  member: 'member',
  super: 'super',
}

export default function UsageView({
  variant,
}: {
  publicId: string
  variant: 'owner' | 'member' | 'super'
  members?: unknown
}) {
  const query = useOrgInfiniteQuery<Paged<LedgerItem>>({
    queryKey: ['usage', 'ledger'],
    path: (cursor) =>
      `/api/billing/transactions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
  })

  return <UsageLedger query={query} variant={VARIANT_MAP[variant]} title="Usage" />
}