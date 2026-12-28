'use client'

import { useQuery } from '@tanstack/react-query'

import { ErrorNote } from '@/components/portal/dashboard/org/dashboard-parts'
import { Skeleton } from '@/components/ui/skeleton'
import type { Overview as Data } from '@/lib/admin/overview'

import { adminJson } from './client'
import { int } from './format'
import { Box, DayChart, Figures } from './parts'

const dollars = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const people = (n: number, one: string, many: string) => (n ? [`${int(n)} ${n === 1 ? one : many}`] : [])

export default function Overview() {
  const q = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => adminJson<Data>('overview') })
  if (q.isError) return <ErrorNote error={q.error} />
  if (!q.data) return <div className="grid gap-4 lg:grid-cols-2">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-32" />)}</div>
  const { counts, plans, jobs, credits, margin, models } = q.data
  const most = models[0]?.credits ?? 1
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Figures title="People and companies" items={[
        { label: 'Users', value: int(counts.users) }, { label: 'Individuals', value: int(counts.individuals) }, { label: 'Companies', value: int(counts.companies) },
        { label: 'Parent companies', value: int(counts.parents) }, { label: 'New users in 7 days', value: int(counts.new_7d) },
      ]} />
      <Figures title="Paying accounts by plan" items={plans.length
        ? plans.map((p) => ({ label: p.plan, value: int(p.people + p.companies), note: [...people(p.people, 'person', 'people'), ...people(p.companies, 'company', 'companies')].join(', ') }))
        : [{ label: 'Nobody pays yet', value: '0' }]} />
      <Figures title="Credits used" items={[
        { label: 'Last 24 hours', value: int(credits.used_24h) }, { label: 'Last 7 days', value: int(credits.used_7d) }, { label: 'Last 30 days', value: int(credits.used_30d) }, { label: 'Last year', value: int(credits.used_1y) },
      ]} />
      <Figures title="Jobs" items={[
        { label: 'Running now', value: int(jobs.running) }, { label: 'Failed, 24 hours', value: int(jobs.failed_24h) }, { label: 'Failed, 7 days', value: int(jobs.failed_7d) }, { label: 'Completed, 7 days', value: int(jobs.done_7d) },
      ]} />
      <div className="lg:col-span-2">
        <Figures title="Charged against vendor cost, jobs of the last 30 days" items={[
          { label: 'Credits charged', value: int(margin.credits) }, { label: 'Worth in dollars', value: dollars(margin.usd) }, { label: 'What the vendors cost us', value: dollars(margin.cost_usd) }, { label: 'Left for us', value: dollars(margin.usd - margin.cost_usd) },
        ]} />
      </div>
      <DayChart />
      <Box title="Top 10 models, last 30 days, in credits">
        {models.length ? (
          <ol className="grid gap-2 text-sm">
            {models.map((m) => (
              <li key={m.model} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_70px] items-center gap-3">
                <span className="truncate" title={m.model}>{m.model}</span>
                <span className="h-3.5 rounded-r" style={{ width: `${Math.max(1, (m.credits / most) * 100)}%`, background: 'hsl(var(--chart-1))' }} aria-hidden />
                <span className="text-right tabular-nums">{int(m.credits)}</span>
              </li>
            ))}
          </ol>
        ) : <p className="py-10 text-center text-sm text-muted-foreground">No credits were used in the last 30 days.</p>}
      </Box>
    </div>
  )
}
