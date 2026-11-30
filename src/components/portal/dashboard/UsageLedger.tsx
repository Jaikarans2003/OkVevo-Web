'use client'

/**
 * Shared usage ledger: Date, Type, Model, From/To, Credits.
 * Client page-size pager over loaded rows; fetchNextPage when the user
 * pages past what is already loaded. No search or type filter.
 */
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { LedgerItem, LedgerPage } from '@/lib/api/billingTransactions'

import {
  fmtDateTime,
  ledgerCounterparty,
  ledgerTypeLabel,
  signedAmount,
} from './personal/format'

const PAGE_SIZES = [10, 25, 50] as const

export type LedgerVariant = 'personal' | 'org' | 'super' | 'member'

type LedgerQuery = UseInfiniteQueryResult<InfiniteData<LedgerPage, string | null>, Error>

function cellText(value: string | null | undefined): string {
  const t = value?.trim()
  if (!t || t === 'Unknown' || t === 'null' || t === 'undefined') return '—'
  return t
}

export default function UsageLedger({
  query,
  variant = 'personal',
  viewAllHref,
  previewLimit,
}: {
  query: LedgerQuery
  variant?: LedgerVariant
  /** Overview “View all” link to the account Usage page. */
  viewAllHref?: string
  /** When set (e.g. 5 on Overview), show only the first N loaded rows. */
  previewLimit?: number
}) {
  const [pageSize, setPageSize] = useState<(typeof PAGE_SIZES)[number]>(10)
  const [page, setPage] = useState(0)

  const items = useMemo(
    () => query.data?.pages.flatMap((p) => p.items) ?? [],
    [query.data]
  )

  const isPreview = previewLimit != null
  const effectiveSize = isPreview ? previewLimit : pageSize
  const pageCount = Math.max(1, Math.ceil(items.length / effectiveSize) || 1)

  useEffect(() => {
    setPage(0)
  }, [pageSize, previewLimit, items.length])

  // Load the next server page when the user steps past what we have.
  useEffect(() => {
    if (isPreview) return
    const need = (page + 1) * pageSize
    if (need > items.length && query.hasNextPage && !query.isFetchingNextPage) {
      void query.fetchNextPage()
    }
  }, [page, pageSize, items.length, query, isPreview])

  const slice = isPreview
    ? items.slice(0, previewLimit)
    : items.slice(page * pageSize, page * pageSize + pageSize)

  if (query.isPending) {
    return (
      <div className="grid gap-3" role="status" aria-busy="true" aria-label="Loading usage">
        <Skeleton className="h-64 rounded-2xl" />
      </div>
    )
  }
  if (query.isError) {
    return (
      <p className="pt-note pt-note--bad" role="alert">
        Couldn’t load usage. {query.error.message}
      </p>
    )
  }

  return (
    <div className="rounded-2xl border bg-card text-card-foreground shadow">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        {/* Full Usage pages already have ModulePage h1; only preview needs a card title. */}
        {isPreview ? <h2 className="text-lg font-semibold">Recent activity</h2> : <span className="sr-only">Usage rows</span>}
        <div className="flex flex-wrap items-center gap-3">
          {viewAllHref ? (
            <Link href={viewAllHref} className="text-sm font-medium text-primary underline-offset-4 hover:underline">
              View all
            </Link>
          ) : null}
          {!isPreview ? (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Rows
              <Select
                value={String(pageSize)}
                onValueChange={(v) => setPageSize(Number(v) as (typeof PAGE_SIZES)[number])}
              >
                <SelectTrigger className="h-8 w-[72px]" aria-label="Rows per page">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZES.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          ) : null}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="px-6 py-12 text-center">
          <p className="text-lg font-semibold">No usage yet</p>
          <p className="pt-fine">Credits you spend and receive will show up here.</p>
        </div>
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>From / To</TableHead>
                <TableHead className="text-right">Credits</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {slice.map((tx) => (
                <LedgerRow key={tx.id} tx={tx} variant={variant} />
              ))}
            </TableBody>
          </Table>
          {!isPreview ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t px-6 py-3 text-sm text-muted-foreground">
              <span>
                {items.length === 0
                  ? '0 rows'
                  : `${page * pageSize + 1}–${Math.min((page + 1) * pageSize, items.length)} of ${items.length}${
                      query.hasNextPage ? '+' : ''
                    }`}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={page <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={
                    (page + 1) * pageSize >= items.length && !query.hasNextPage
                      ? true
                      : query.isFetchingNextPage && (page + 1) * pageSize >= items.length
                  }
                  onClick={() => setPage((p) => p + 1)}
                >
                  {query.isFetchingNextPage && (page + 1) * pageSize >= items.length
                    ? 'Loading…'
                    : 'Next'}
                </button>
              </div>
              <span className="sr-only">
                Page {page + 1} of {pageCount}
              </span>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

function LedgerRow({ tx, variant }: { tx: LedgerItem; variant: LedgerVariant }) {
  const model =
    tx.type === 'debit' || tx.type === 'refund' ? cellText(tx.modelLabel) : '—'
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap">{fmtDateTime(tx.createdAt)}</TableCell>
      <TableCell>{ledgerTypeLabel(tx)}</TableCell>
      <TableCell>{model}</TableCell>
      <TableCell>{ledgerCounterparty(tx, variant)}</TableCell>
      <TableCell className="text-right tabular-nums">
        {signedAmount(tx.type, tx.amount)}
      </TableCell>
    </TableRow>
  )
}
