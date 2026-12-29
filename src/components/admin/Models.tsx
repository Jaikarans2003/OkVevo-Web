'use client'

/** AI models: what every price line costs us, what the vendor asks now and what the user pays. The only page that changes prices. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, ChevronDown, ChevronRight, Pencil } from 'lucide-react'
import { Fragment, useDeferredValue, useState, type ReactNode } from 'react'

import { ErrorNote } from '@/components/portal/dashboard/org/dashboard-parts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { AdminLine, AdminProduct, AdminVendorModel, Flag } from '@/lib/admin/models'
import { cn } from '@/lib/utils'

import { adminJson } from './client'
import { arrange, badges, FLAGS, lowCampaign, ORDER } from './flags'
import { CopyText, day, ExampleText, lineName, num, RED, settingsText, State, time, usd, words } from './format'
import { Confirm, LoadError } from './parts'
import { EditPrice, TestPrice, type Edit } from './PriceDialogs'

const baseUp = (m: AdminVendorModel) => !!m.check?.base && m.check.base.usd > m.check.base.first_usd
const campaigns = (m: AdminVendorModel) => m.lines.filter((l) => l.campaignCredits != null).length
const sum = (p: AdminProduct, of: (m: AdminVendorModel) => number) => p.models.reduce((a, m) => a + of(m), 0)

const SHOW: Record<string, (p: AdminProduct) => boolean> = {
  'All states': () => true,
  On: (p) => p.models.some((m) => m.status === 'On'), Off: (p) => p.models.some((m) => m.status === 'Off'),
  'No price': (p) => p.models.some((m) => m.status === 'No price'), Retired: (p) => p.models.some((m) => m.status === 'Retired'),
  'Base price went up': (p) => p.models.some(baseUp), 'Campaign running': (p) => sum(p, campaigns) > 0, 'Bill did not match': (p) => p.models.some((m) => m.priceProblem),
}
const TYPES: Record<string, string> = { all: 'Pictures and videos', image: 'Pictures', video: 'Videos' }

const FlagBadge = ({ flag, children }: { flag: Flag; children?: ReactNode }) => <Badge variant="outline" className={cn('whitespace-nowrap font-normal', FLAGS[flag].className)}>{children ?? FLAGS[flag].label}</Badge>
const Unknown = () => <span className="text-muted-foreground">unknown</span>

/** The colour of one price, and why. */
function LineState({ l }: { l: AdminLine }) {
  const low = lowCampaign(l)
  const why =
    l.flag === 'red' ? 'The user pays less than the vendor bills us.'
    : l.now?.upSince ? `Was ${usd(l.usd)}, now ${usd(l.now.usd)}, seen on ${day(l.now.upSince)}.`
    : low ? (l.now ? "The campaign loses money when the vendor's sale ends." : "The campaign is below our saved cost. The vendor's price is unknown.")
    : l.flag === 'blue' ? 'Users pay too much.' : l.flag === 'grey' ? 'The vendor gives no estimate.' : null
  return (
    <span className="grid min-w-[170px] justify-items-start gap-1">
      <FlagBadge flag={l.flag}>{low ? 'Campaign too low' : null}</FlagBadge>
      {why ? <span className="text-xs text-muted-foreground">{why}</span> : null}
    </span>
  )
}

function Pick({ label, value, set, options, className }: { label: string; value: string; set: (v: string) => void; options: [string, string][]; className?: string }) {
  return (
    <Select value={value} onValueChange={set}>
      <SelectTrigger aria-label={label} className={cn('h-9 w-auto min-w-[150px] gap-2', className)}><SelectValue /></SelectTrigger>
      <SelectContent>{options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
    </Select>
  )
}

/** Asks both vendors for every price, in rounds, because one request may not take long. */
function CheckNow() {
  const cache = useQueryClient()
  const [left, setLeft] = useState<number | null>(null)
  const run = useMutation({
    mutationFn: async () => {
      const all = { models: 0, compared: 0, up: 0, leftOver: 0 }
      for (;;) {
        const r = await adminJson<typeof all>('cost-check', {})
        all.models += r.models
        all.compared += r.compared
        all.up += r.up
        all.leftOver = r.leftOver
        setLeft(r.leftOver)
        if (!r.leftOver || !r.models) return all
      }
    },
    onSettled: () => { setLeft(null); return cache.invalidateQueries({ queryKey: ['admin'] }) },
  })
  return (
    <div className="ml-auto flex items-center gap-3 text-sm text-muted-foreground" aria-live="polite">
      {run.isPending ? (left ? `${left} models left` : 'Asking the vendors…') : run.isError ? <ErrorNote error={run.error} />
        : run.data ? `${run.data.models} models asked, ${run.data.compared} prices compared, ${run.data.up} went up${run.data.leftOver ? `, ${run.data.leftOver} not reached` : ''}` : null}
      <Button variant="outline" size="sm" className="h-9" disabled={run.isPending} onClick={() => run.mutate()}>Check vendor costs now</Button>
    </div>
  )
}

function Lines({ model, edit }: { model: AdminVendorModel; edit: (e: Edit) => void }) {
  const Change = ({ what, l }: { what: 'cost' | 'campaign'; l: AdminLine }) => (
    <button
      type="button" className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={`Change the ${what === 'cost' ? 'vendor cost' : 'campaign'}: ${lineName(l, l.per)}`}
      onClick={() => edit({ what, title: lineName(l, l.per), lines: [l] })}
    >
      <Pencil className="h-3.5 w-3.5" aria-hidden />
    </button>
  )
  return (
    <div className="overflow-x-auto rounded-md border bg-card">
      <table className="w-full text-sm">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {['State', 'Price', 'My saved cost', "Vendor's full price now", "Vendor's discount now", 'Vendor bills us now', 'Last checked', 'User pays', 'Everyday example', 'Campaign', 'Ends', 'Saved'].map((h) => <TableHead key={h} className="h-9 whitespace-nowrap px-3">{h}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {model.lines.map((l) => (
            <TableRow key={l.id} className="align-top">
              <TableCell className="px-3 py-2"><LineState l={l} /></TableCell>
              <TableCell className="min-w-[180px] px-3 py-2">{lineName(l, l.per)}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums">{usd(l.usd)} <Change what="cost" l={l} /></TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums">{l.now ? usd(l.now.usd) : <Unknown />}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2">
                {l.now?.percentOff ? <><Badge variant="secondary" className="font-normal">{num(l.now.percentOff, 3)}% off now</Badge> <span className="text-xs text-muted-foreground">since {day(l.now.saleSince)}</span></>
                  : l.now?.percentOff === 0 ? 'None' : <span className="text-muted-foreground">discount unknown</span>}
              </TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums">{l.now?.billed != null ? usd(l.now.billed) : <Unknown />}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 text-muted-foreground">{l.now ? time(l.now.at) : model.check ? time(model.check.at) : 'not yet'}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums">{num(l.credits)} credits</TableCell>
              <TableCell className="px-3 py-2"><ExampleText x={l.example} later={lowCampaign(l) && !!l.now?.percentOff} /></TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums">{l.campaignCredits == null ? <span className="text-muted-foreground">–</span> : `${num(l.campaignCredits)} credits`} <Change what="campaign" l={l} /></TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2">{l.campaignCredits == null ? <span className="text-muted-foreground">–</span> : l.campaignEndsAt ? day(Date.parse(l.campaignEndsAt) - 1) : 'When you end it'}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 text-muted-foreground" title={l.changedBy}>{day(l.since)}{l.changedBy.includes('@') ? ` by ${l.changedBy.split('@')[0]}` : ''}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </table>
    </div>
  )
}

function VendorModel({ m, name, edit, test }: { m: AdminVendorModel; name: string; edit: (e: Edit) => void; test: () => void }) {
  const cache = useQueryClient()
  const on = !m.offAt
  const base = m.check?.base
  return (
    <section className="grid min-w-0 gap-2" aria-label={`${words(m.vendor)} ${m.path}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <strong className="font-medium">{words(m.vendor)}</strong>
        <CopyText text={m.path} href={m.url} className="max-w-md" />
        <span className="text-muted-foreground">{words(m.job)}</span>
        <State value={m.status} />
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={!m.lines.length} onClick={test}>Test a price</Button>
          <Button size="sm" variant="outline" disabled={!m.lines.length} onClick={() => edit({ what: 'campaign', title: `All prices of ${m.path}`, lines: m.lines })}>Campaign for all</Button>
          <Confirm
            label={on ? 'Switch off' : 'Switch on'} title={`${on ? 'Switch off' : 'Switch on'} ${name}, ${m.path}?`}
            text={on ? 'Users can no longer choose it. Jobs that are running finish as usual.' : 'Users can choose it again, at the prices shown here.'}
            run={() => adminJson('models', { ids: [m.id], on: !on }).then(() => cache.invalidateQueries({ queryKey: ['admin', 'models'] }))}
          />
        </span>
      </div>
      {m.priceProblem && m.priceProblem.billed_usd < m.priceProblem.our_usd ? <p className="text-sm text-muted-foreground">On {day(m.priceProblem.at)} the vendor billed only {usd(m.priceProblem.billed_usd)} for a job that our prices put at {usd(m.priceProblem.our_usd)}. It does not say whether that is a discount or whether our saved cost is too high. The user paid our price. Please check; a bill that matches, or a new saved cost, removes this note.</p>
        : m.priceProblem ? <p className={cn('text-sm', RED)}>On {day(m.priceProblem.at)} the vendor billed {usd(m.priceProblem.billed_usd)} for a job that our prices put at {usd(m.priceProblem.our_usd)}. Check the saved cost. Saving a new one removes this note.</p> : null}
      {m.lines.length ? <Lines model={m} edit={edit} /> : <p className="text-sm text-muted-foreground">No price is saved, so this is not sold.</p>}
      <p className="text-xs text-muted-foreground">
        {[
          !m.check ? 'The vendor was not asked yet.' : m.check.estimated ? `The vendor was asked on ${time(m.check.at)}.`
            : `The vendor gives no free estimate for this model${base ? `. Its base price is ${usd(base.usd)} per ${base.unit}${base.usd === base.first_usd ? ', as when we first asked' : `, it was ${usd(base.first_usd)} when we first asked`}` : ''} (asked on ${time(m.check.at)}).`,
          m.offAt ? `Switched off on ${day(m.offAt)} by ${m.offBy}.` : '', m.retiresAt ? `The vendor ends it on ${day(m.retiresAt)}.` : '', m.alwaysAsk ? 'Every job also asks the vendor for its price first.' : '',
        ].filter(Boolean).join(' ')}
        {baseUp(m) ? <strong className={cn('ml-1 font-medium', RED)}>The base price went up.</strong> : null}
      </p>
      {m.changes.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Changes of the saved cost: {m.changes.length}</summary>
          <ul className="mt-2 grid gap-1 rounded-md border bg-card p-3 tabular-nums">
            {m.changes.map((c) => <li key={`${c.at} ${c.meter} ${JSON.stringify(c.when)}`}>{time(c.at)}: {lineName(c, c.per)}, {usd(c.from)} to {usd(c.to)}, by {c.by}</li>)}
          </ul>
        </details>
      ) : null}
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Limits, and the price text you pasted</summary>
        <div className="mt-2 grid gap-3 rounded-md border bg-card p-3 md:grid-cols-2">
          <ul className="grid content-start gap-1">{m.limits.length ? m.limits.map((l) => <li key={l}>{l}</li>) : <li>No limits are listed.</li>}</ul>
          <p className="whitespace-pre-wrap break-words text-muted-foreground">{m.source || 'No text is saved.'}</p>
        </div>
      </details>
    </section>
  )
}

export default function Models() {
  const list = useQuery({ queryKey: ['admin', 'models'], queryFn: () => adminJson<{ products: AdminProduct[] }>('models') })
  const [text, setText] = useState('')
  const search = useDeferredValue(text).trim().toLowerCase()
  const [type, setType] = useState('all')
  const [state, setState] = useState('All states')
  const [colour, setColour] = useState<Flag | 'all'>('all')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [edit, setEdit] = useState<Edit | null>(null)
  const [test, setTest] = useState<{ name: string; model: AdminVendorModel } | null>(null)
  if (list.isError) return <LoadError q={list} />
  const all = list.data?.products
  const shown = all && arrange(all, colour).filter((p) => (type === 'all' || p.type === type) && SHOW[state]!(p) && (!search || [p.name, p.id, ...p.models.flatMap((m) => [m.path, m.vendor])].join(' ').toLowerCase().includes(search)))
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n })
  const cell = (children: ReactNode, className?: string) => <TableCell className={cn('px-3 py-2', className)}>{children}</TableCell>

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Search" placeholder="Search" value={text} className="h-9 w-56" onChange={(e) => setText(e.target.value)} />
        <Pick label="Type" value={type} set={setType} options={Object.entries(TYPES)} />
        <Pick label="State" value={state} set={setState} options={Object.keys(SHOW).map((k) => [k, k])} />
        <Pick label="Colour" value={colour} set={(v) => setColour(v as Flag | 'all')} options={[['all', 'All colours'], ...ORDER.map((f): [string, string] => [f, `${words(f)}: ${FLAGS[f].label}${f === 'yellow' ? ', or campaign too low' : ''}`])]} />
        <CheckNow />
      </div>
      <div className="overflow-auto rounded-lg border bg-card">
        <table className="w-full text-sm">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-8 px-2"><span className="sr-only">Open</span></TableHead>
              {['Model', 'Type', 'What it can do', 'Vendors', 'User pays, from', 'To know', 'State'].map((h) => <TableHead key={h} className="h-10 whitespace-nowrap px-3">{h}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {!shown ? Array.from({ length: 8 }, (_, i) => <TableRow key={i}><TableCell colSpan={8} className="p-3"><Skeleton className="h-4 w-full" /></TableCell></TableRow>) : null}
            {shown?.map((p) => {
              const [rise, sale, on, none] = [p.models.some(baseUp), sum(p, campaigns), p.models.filter((m) => m.status === 'On').length, p.models.filter((m) => m.status === 'No price').length]
              const flags = badges(p.models.flatMap((m) => m.lines))
              const off = Math.max(0, ...p.models.flatMap((m) => m.lines.map((l) => l.now?.percentOff ?? 0)))
              const cheapest = p.models.flatMap((m) => m.lines).filter((l) => !l.example.unit).sort((a, b) => a.example.credits - b.example.credits)[0]?.example
              return (
                <Fragment key={p.id}>
                  <TableRow className="cursor-pointer" onClick={() => toggle(p.id)}>
                    <TableCell className="px-2 py-1.5">
                      <button type="button" aria-expanded={open.has(p.id)} aria-label={`Prices of ${p.name}`} className="rounded p-1 hover:bg-muted" onClick={(e) => { e.stopPropagation(); toggle(p.id) }}>
                        {open.has(p.id) ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                      </button>
                    </TableCell>
                    {cell(p.name, 'whitespace-nowrap font-medium')}
                    {cell(p.type === 'image' ? 'Picture' : 'Video')}
                    {cell([...new Set(p.models.map((m) => m.job))].join(' · '))}
                    {cell([...new Set(p.models.map((m) => words(m.vendor)))].join(', '))}
                    {cell(cheapest ? <>{num(cheapest.credits)} credits <span className="text-muted-foreground">({settingsText(cheapest.settings) || 'one job'})</span></> : '–')}
                    {cell(
                      <span className="flex flex-wrap gap-1.5">
                        {flags.filter(([f], i) => i === 0 || f === 'red' || f === 'yellow' || f === 'blue').map(([f, label, n]) => <FlagBadge key={label} flag={f}>{n > 1 && f !== 'grey' && f !== 'green' ? `${label}: ${n}` : label}</FlagBadge>)}
                        {off ? <Badge variant="secondary" className="font-normal">{num(off, 3)}% off now</Badge> : null}
                        {rise ? <Badge variant="outline" className="font-normal"><ArrowUp className="mr-1 h-3 w-3" aria-hidden />Base price went up</Badge> : null}
                        {p.models.some((m) => m.priceProblem) ? <Badge variant="outline" className={cn('border-destructive/50 font-normal', RED)}>A bill did not match</Badge> : null}
                        {none && none < p.models.length ? <Badge variant="outline" className={cn('border-destructive/50 font-normal', RED)}>{none === 1 ? 'No price' : `No price: ${none}`}</Badge> : null}
                        {sale ? <Badge variant="outline" className="font-normal">Campaign</Badge> : null}
                      </span>
                    )}
                    {cell(on === p.models.length ? <State value="On" /> : on ? `${on} of ${p.models.length} on` : <State value={p.models[0]!.status} />, 'whitespace-nowrap')}
                  </TableRow>
                  {open.has(p.id) ? (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={8} className="bg-muted/40 p-4">
                        <div className="grid gap-6">{p.models.map((m) => <VendorModel key={m.id} m={m} name={p.name} edit={setEdit} test={() => setTest({ name: p.name, model: m })} />)}</div>
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              )
            })}
            {shown && !shown.length ? <TableRow className="hover:bg-transparent"><TableCell colSpan={8} className="p-8 text-center text-muted-foreground">{all!.length ? 'Nothing matches this search.' : 'No models are loaded yet.'}</TableCell></TableRow> : null}
          </TableBody>
        </table>
      </div>
      {shown ? <p className="text-sm text-muted-foreground">{shown.length === all!.length ? `${all!.length} models` : `${shown.length} of ${all!.length} models`}. A new price is used for new jobs at once. Jobs that are running keep the old one.</p> : null}
      {edit ? <EditPrice edit={edit} close={() => setEdit(null)} /> : null}
      {test ? <TestPrice {...test} close={() => setTest(null)} /> : null}
    </div>
  )
}
