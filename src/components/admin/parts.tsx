'use client'

/** Small shared parts of /admin: groups of figures, the graph per day, facts, a question before a change. */
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'

import { ErrorNote } from '@/components/portal/dashboard/org/dashboard-parts'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button, type ButtonProps } from '@/components/ui/button'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import type { Day } from '@/lib/admin/overview'
import type { Col } from '@/lib/admin/tables'

import { adminJson } from './client'
import type { Row } from './DataTable'
import { Cell, int } from './format'

const dayName = (day: string, year?: 'numeric') => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year }).format(new Date(`${day}T00:00:00Z`))

export function Box({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid min-w-0 content-start gap-3 rounded-lg border bg-card p-4">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="text-sm font-medium">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

/** What a page shows when it could not be loaded. */
export function LoadError({ q }: { q: { error: unknown; refetch: () => unknown } }) {
  return (
    <div className="grid justify-items-start gap-3">
      <ErrorNote error={q.error} />
      <Button variant="outline" size="sm" onClick={() => void q.refetch()}>Try again</Button>
    </div>
  )
}

export function Figures({ title, items }: { title: string; items: { label: string; value: ReactNode; note?: string }[] }) {
  return (
    <Box title={title}>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(90px,1fr))] gap-x-4 gap-y-3">
        {items.map((i) => (
          <div key={i.label} className="flex flex-col-reverse justify-end">
            <dt className="text-xs text-muted-foreground">{i.label}{i.note ? <span className="block">{i.note}</span> : null}</dt>
            <dd className="text-xl font-semibold">{i.value}</dd>
          </div>
        ))}
      </dl>
    </Box>
  )
}

/** Credits per day in India, charges minus refunds; `who` is empty for everyone. */
export function DayChart({ who = {} }: { who?: Record<string, string> }) {
  const [days, setDays] = useState('30')
  const q = new URLSearchParams({ ...who, days }).toString()
  const usage = useQuery({ queryKey: ['admin', 'usage', q], queryFn: () => adminJson<{ days: Day[] }>(`usage?${q}`) })
  const data = usage.data?.days
  const total = data?.reduce((a, d) => a + d.credits, 0)
  return (
    <Box
      title="Credits used per day"
      right={
        <Select value={days} onValueChange={setDays}>
          <SelectTrigger aria-label="Period" className="h-8 w-[130px]"><SelectValue /></SelectTrigger>
          <SelectContent>{[['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']].map(([v, l]) => <SelectItem key={v} value={v!}>{l}</SelectItem>)}</SelectContent>
        </Select>
      }
    >
      {usage.isError ? <LoadError q={usage} /> : !data ? <Skeleton className="h-[220px]" /> : (
        <>
          <ChartContainer config={{ credits: { label: 'Credits', color: 'hsl(var(--chart-1))' } }} className="aspect-auto h-[220px] w-full">
            <LineChart data={data} margin={{ left: 0, right: 12, top: 8 }} accessibilityLayer>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={8} minTickGap={40} tickFormatter={(v: string) => dayName(v)} />
              <YAxis tickLine={false} axisLine={false} width={56} allowDecimals={false} tickFormatter={int} />
              <ChartTooltip content={<ChartTooltipContent indicator="line" labelFormatter={(v) => dayName(String(v), 'numeric')} />} />
              <Line dataKey="credits" type="linear" stroke="var(--color-credits)" strokeWidth={2} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
            </LineChart>
          </ChartContainer>
          <details className="text-sm text-muted-foreground">
            <summary className="cursor-pointer">{int(total)} credits in this period. Show the days as a table</summary>
            <div className="mt-2 max-h-56 overflow-auto">
              <table className="tabular-nums">
                <tbody>{[...data].reverse().map((d) => <tr key={d.day}><th scope="row" className="pr-6 text-left font-normal">{dayName(d.day, 'numeric')}</th><td className="text-right text-foreground">{int(d.credits)}</td></tr>)}</tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </Box>
  )
}

/** Everything a table knows about one row. */
export function Facts({ row, cols }: { row: Row; cols: Col[] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-3">
      {cols.map((c) => (
        <div key={c.key} className="min-w-0" title={c.hint}>
          <dt className="text-xs text-muted-foreground">{c.label}</dt>
          <dd className="break-words">{c.type === 'long' ? String(row[c.key] ?? '–') : <Cell type={c.type} name={c.key} value={row[c.key]} />}</dd>
        </div>
      ))}
    </dl>
  )
}

/** A change that asks once more; the window stays open with the reason when it fails. */
export function Confirm({ label, title, text, run, ...button }: { label: string; title: string; text: string; run: () => Promise<unknown> } & Omit<ButtonProps, 'onClick'>) {
  const [open, setOpen] = useState(false)
  const act = useMutation({ mutationFn: run, onSuccess: () => setOpen(false) })
  return (
    <AlertDialog open={open} onOpenChange={(o) => { setOpen(o); act.reset() }}>
      <AlertDialogTrigger asChild><Button size="sm" variant="outline" {...button}>{label}</Button></AlertDialogTrigger>
      <AlertDialogContent className="text-foreground">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        {act.isError ? <ErrorNote error={act.error} /> : null}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button disabled={act.isPending} onClick={() => act.mutate()}>{act.isPending ? 'Working…' : label}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
