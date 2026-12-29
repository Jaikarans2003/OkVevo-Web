'use client'

/** One table of /admin: search, filters, dates, sorting, 50 rows a page and CSV, all done by the server. */
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Download, Info } from 'lucide-react'
import { Fragment, useDeferredValue, useState, type ReactNode } from 'react'

import { ErrorNote } from '@/components/portal/dashboard/org/dashboard-parts'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { Col, ListResult } from '@/lib/admin/tables'
import { cn } from '@/lib/utils'

import { adminJson, downloadCsv } from './client'
import { Cell, int, isNumber, words } from './format'
import { LoadError } from './parts'

export type Row = Record<string, unknown> & { id: string }
const PAGE = 50
const ANY = 'any'

export function DataTable({ name, fixed = {}, hide = [], onRow, expand, action, small, empty = 'Nothing here yet.' }: {
  name: string
  /** Filters that are always on, for example the person of a side panel. */
  fixed?: Record<string, string>
  hide?: string[]
  onRow?: (row: Row, cols: Col[]) => void
  expand?: (row: Row) => ReactNode
  action?: (row: Row) => ReactNode
  /** Inside a side panel: no search and filters. */
  small?: boolean
  empty?: string
}) {
  const [words_, setWords] = useState('')
  const search = useDeferredValue(words_)
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(null)
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [csv, setCsv] = useState<'busy' | Error | null>(null)

  const q = new URLSearchParams({ ...filters, ...fixed, ...(search ? { q: search } : {}), ...(sort ? { sort: sort.key, dir: sort.dir } : {}), page: String(page) })
  const list = useQuery({ queryKey: ['admin', name, q.toString()], queryFn: () => adminJson<Omit<ListResult, 'rows'> & { rows: Row[] }>(`lists/${name}?${q}`), placeholderData: keepPreviousData })
  const set = (k: string, v: string) => {
    setPage(1)
    setFilters(({ [k]: _old, ...rest }) => (v && v !== ANY ? { ...rest, [k]: v } : rest))
  }
  const data = list.data
  const cols = data?.columns.filter((c) => !hide.includes(c.key)) ?? []
  const label = (k: string) => data?.columns.find((c) => c.key === k)?.label ?? words(k)
  const span = cols.length + (expand ? 1 : 0) + (action ? 1 : 0)
  // The name stays in view when a wide table is moved sideways.
  const first = small ? '' : 'sticky left-0 bg-card'
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE))

  return (
    <div className="grid min-w-0 gap-3">
      {small ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Search" placeholder="Search" value={words_} className="h-9 w-56" onChange={(e) => { setPage(1); setWords(e.target.value) }} />
          {Object.entries(data?.filters ?? {}).filter(([k]) => !(k in fixed)).map(([k, values]) => (
            <Select key={k} value={filters[k] ?? ANY} onValueChange={(v) => set(k, v)}>
              <SelectTrigger aria-label={label(k)} className="h-9 w-auto min-w-[130px] gap-2"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{label(k)}: all</SelectItem>
                {values.map((v) => <SelectItem key={v} value={v}>{k === 'severity' ? { HIGH: 'High', INFO: 'Info' }[v] : words(v)}</SelectItem>)}
              </SelectContent>
            </Select>
          ))}
          {data?.hasDate ? (
            <div className="flex items-center gap-1 text-sm text-muted-foreground">
              <Input type="date" aria-label="From day" className="h-9 w-[140px]" value={filters.from ?? ''} onChange={(e) => set('from', e.target.value)} />
              to
              <Input type="date" aria-label="To day" className="h-9 w-[140px]" value={filters.to ?? ''} onChange={(e) => set('to', e.target.value)} />
            </div>
          ) : null}
          <Button
            variant="outline" size="sm" className="ml-auto h-9 gap-2" disabled={!data?.total || csv === 'busy'}
            onClick={() => { setCsv('busy'); downloadCsv(name, q).then(() => setCsv(null), setCsv) }}
          >
            <Download className="h-4 w-4" aria-hidden /> {csv === 'busy' ? 'Preparing…' : 'CSV'}
          </Button>
        </div>
      )}
      {list.isError ? <LoadError q={list} /> : null}
      {csv instanceof Error ? <ErrorNote error={csv} /> : null}

      <div className={cn('overflow-auto rounded-lg border bg-card', small ? 'max-h-[45vh]' : 'max-h-[calc(100dvh-220px)]')} tabIndex={0} role="region" aria-label={`Table: ${words(name)}`}>
        <table className="w-full caption-bottom text-sm" aria-busy={list.isFetching}>
          <TableHeader className="sticky top-0 z-10 bg-card shadow-[inset_0_-1px_0_hsl(var(--border))]">
            <TableRow className="hover:bg-transparent">
              {expand ? <TableHead className="w-8 px-2"><span className="sr-only">Open</span></TableHead> : null}
              {cols.map((c, i) => {
                const on = sort?.key === c.key
                const text = <>{c.label}{on ? (sort.dir === 'asc' ? <ArrowUp className="h-3.5 w-3.5" aria-hidden /> : <ArrowDown className="h-3.5 w-3.5" aria-hidden />) : null}</>
                return (
                  <TableHead key={c.key} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined} className={cn('h-10 whitespace-nowrap px-3', isNumber(c.type) && 'text-right', i === 0 && first)}>
                    <span className="inline-flex items-center gap-1">
                      {c.sort === false ? text : (
                        <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" onClick={() => { setPage(1); setSort({ key: c.key, dir: on ? (sort.dir === 'desc' ? 'asc' : 'desc') : isNumber(c.type) || c.type === 'date' || c.type === 'day' ? 'desc' : 'asc' }) }}>{text}</button>
                      )}
                      {c.hint ? <span title={c.hint}><Info className="h-3.5 w-3.5" aria-label={c.hint} /></span> : null}
                    </span>
                  </TableHead>
                )
              })}
              {action ? <TableHead className="sticky right-0 bg-card px-3"><span className="sr-only">Action</span></TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {!data && !list.isError ? Array.from({ length: 6 }, (_, i) => <TableRow key={i}><TableCell className="p-3"><Skeleton className="h-4 w-full min-w-[300px]" /></TableCell></TableRow>) : null}
            {data?.rows.map((row) => (
              <Fragment key={row.id}>
                <TableRow
                  className={cn(onRow && 'cursor-pointer')} {...(onRow ? { tabIndex: 0, onClick: () => onRow(row, data.columns), onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' && e.target === e.currentTarget) onRow(row, data.columns) } } : {})}
                >
                  {expand ? (
                    <TableCell className="px-2 py-1.5">
                      <button
                        type="button" aria-expanded={open.has(row.id)} aria-label={`People of ${String(row.name)}`} className="rounded p-1 hover:bg-muted"
                        onClick={(e) => { e.stopPropagation(); setOpen((o) => { const n = new Set(o); if (!n.delete(row.id)) n.add(row.id); return n }) }}
                      >
                        {open.has(row.id) ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                      </button>
                    </TableCell>
                  ) : null}
                  {cols.map((c, i) => (
                    <TableCell key={c.key} className={cn('px-3 py-2 align-middle', isNumber(c.type) && 'text-right tabular-nums', i === 0 && 'font-medium', i === 0 && first)} style={i === 0 && row.depth ? { paddingLeft: 32 } : undefined}>
                      <Cell type={c.type} name={c.key} value={row[c.key]} />
                    </TableCell>
                  ))}
                  {action ? <TableCell className="sticky right-0 bg-card px-3 py-1.5 text-right" onClick={(e) => e.stopPropagation()}>{action(row)}</TableCell> : null}
                </TableRow>
                {expand && open.has(row.id) ? <TableRow className="hover:bg-transparent"><TableCell colSpan={span} className="bg-muted/40 p-3 pl-12">{expand(row)}</TableCell></TableRow> : null}
              </Fragment>
            ))}
            {data && !data.rows.length ? <TableRow className="hover:bg-transparent"><TableCell colSpan={span} className="p-8 text-center text-muted-foreground">{search || Object.keys(filters).length ? 'Nothing matches this search.' : empty}</TableCell></TableRow> : null}
          </TableBody>
        </table>
      </div>

      {data && (data.total > PAGE || !small) ? (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>{int(data.total)} {data.total === 1 ? 'row' : 'rows'}</span>
          {pages > 1 ? (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Back</Button>
              <span className="tabular-nums">{page} of {pages}</span>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
