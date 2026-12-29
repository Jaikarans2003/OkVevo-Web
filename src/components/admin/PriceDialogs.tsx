'use client'

/** The two windows of AI models: change a price (old and new side by side before it is saved), and try one job. */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'

import { ErrorNote } from '@/components/portal/dashboard/org/dashboard-parts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { AdminLine, AdminVendorModel, PriceChange, PriceEdit, PriceTest } from '@/lib/admin/models'
import { cn } from '@/lib/utils'

import { adminJson } from './client'
import { day, ExampleText, lineName, num, RED, settingsText, usd, words } from './format'

export type Edit = { what: 'cost' | 'campaign'; title: string; lines: AdminLine[] }

const KINDS = { percentOff: 'Percent off', credits: 'Credits', usd: 'Dollars', end: 'End the campaign' }
type Kind = keyof typeof KINDS

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <label className={cn('grid gap-1.5 text-sm', className)}><span className="text-muted-foreground">{label}</span>{children}</label>
}

function Choose({ label, value, set, options }: { label: string; value: string; set: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="grid gap-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Select value={value} onValueChange={set}>
        <SelectTrigger aria-label={label} className="h-9"><SelectValue /></SelectTrigger>
        <SelectContent>{options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  )
}

function Change({ c }: { c: PriceChange }) {
  const campaign = (s: PriceChange['before']) => (s.campaign == null ? 'none' : `${num(s.campaign)} credits${s.endsAt ? ` until ${day(Date.parse(s.endsAt) - 1)}` : ''}`)
  const rows: [string, ReactNode, ReactNode][] = [
    ...(c.before.usd !== c.after.usd ? [['Vendor cost', usd(c.before.usd), usd(c.after.usd)] as [string, ReactNode, ReactNode]] : []),
    ...(campaign(c.before) !== campaign(c.after) ? [['Campaign', campaign(c.before), campaign(c.after)] as [string, ReactNode, ReactNode]] : []),
    ['Example', <ExampleText key="b" x={c.exampleBefore} />, <ExampleText key="a" x={c.exampleAfter} />],
  ]
  return (
    <table className="w-full table-fixed text-sm">
      <caption className="pb-1 text-left font-medium">{lineName(c, c.per)}</caption>
      <thead><tr className="text-left text-muted-foreground"><th className="w-24 py-1 font-normal"><span className="sr-only">What</span></th><th className="py-1 font-normal">Now</th><th className="py-1 font-normal">New</th></tr></thead>
      <tbody>{rows.map(([what, a, b]) => <tr key={what} className="border-t align-top"><th scope="row" className="py-1.5 text-left font-normal text-muted-foreground">{what}</th><td className="py-1.5 pr-3">{a}</td><td className="py-1.5">{b}</td></tr>)}</tbody>
    </table>
  )
}

export function EditPrice({ edit, close }: { edit: Edit; close: () => void }) {
  const cache = useQueryClient()
  const whole = edit.lines.length > 1
  const running = edit.lines.some((l) => l.campaignCredits != null)
  const [kind, setKind] = useState<Kind>('percentOff')
  const [typed, setTyped] = useState(edit.what === 'cost' ? String(edit.lines[0]!.usd) : '')
  const [lastDay, setLastDay] = useState('')
  const n = Number(typed)
  const ids = edit.lines.map((l) => l.id)
  const ready = typed.trim() !== '' && Number.isFinite(n) && (edit.what !== 'cost' || n !== edit.lines[0]!.usd)
  const body: PriceEdit | null = edit.what === 'campaign' && kind === 'end' ? { lines: ids, campaign: null }
    : !ready ? null
      : edit.what === 'cost' ? { lines: ids, usd: n }
        : { lines: ids, campaign: { [kind]: n } as PriceEdit['campaign'], lastDay: lastDay || null }
  const key = JSON.stringify(body)
  const preview = useQuery({ queryKey: ['admin', 'preview', key], enabled: !!body, retry: false, staleTime: 0, gcTime: 0, queryFn: () => adminJson<{ changes: PriceChange[] }>(`prices?edit=${encodeURIComponent(key)}`) })
  const save = useMutation({ mutationFn: () => adminJson('prices', body), onSuccess: () => { void cache.invalidateQueries({ queryKey: ['admin', 'models'] }); close() } })
  const changes = body && !preview.isError ? preview.data?.changes : undefined
  const kinds = (Object.entries(KINDS) as [Kind, string][]).filter(([k]) => (k === 'end' ? running : !whole || k === 'percentOff'))
  return (
    <Dialog open onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto text-foreground">
        <DialogHeader>
          <DialogTitle>{edit.what === 'cost' ? 'Change the vendor cost' : 'Campaign'}</DialogTitle>
          <DialogDescription>{edit.title}</DialogDescription>
        </DialogHeader>
        <form id="price" className="grid gap-4 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); if (changes) save.mutate() }}>
          {edit.what === 'cost' ? <Field label="Vendor cost in dollars, before its sale" className="sm:col-span-2"><Input autoFocus inputMode="decimal" value={typed} onChange={(e) => setTyped(e.target.value)} /></Field> : (
            <>
              <Choose label="Type it as" value={kind} set={(v) => setKind(v as Kind)} options={kinds} />
              {kind === 'end' ? null : (
                <>
                  <Field label={{ percentOff: 'Percent off the normal price', credits: 'Credits', usd: 'Dollars' }[kind]}><Input autoFocus inputMode="decimal" value={typed} onChange={(e) => setTyped(e.target.value)} /></Field>
                  <Field label="Last day, if it has one"><Input type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} /></Field>
                </>
              )}
            </>
          )}
        </form>
        <div className="grid min-h-28 content-start gap-4" aria-live="polite">
          {!body ? <p className="text-sm text-muted-foreground">Type a new value to see what it changes.</p>
            : preview.isError ? <ErrorNote error={preview.error} />
              : !changes ? <p className="text-sm text-muted-foreground">Working it out…</p>
                : changes.map((c) => <Change key={c.id} c={c} />)}
          {save.isError ? <ErrorNote error={save.error} /> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>Cancel</Button>
          <Button type="submit" form="price" disabled={!changes || save.isPending}>{save.isPending ? 'Saving…' : changes && changes.length > 1 ? `Save ${changes.length} prices` : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const DEFAULT = 'default'
export function TestPrice({ name, model, close }: { name: string; model: AdminVendorModel; close: () => void }) {
  const [set, setSet] = useState<Record<string, string>>({})
  const [file, setFile] = useState({ seconds: '', width: '', height: '' })
  const settings = Object.fromEntries(model.fields.flatMap((f) => { const v = f.values.find((x) => String(x) === set[f.name]); return v === undefined ? [] : [[f.name, v]] }))
  const q = new URLSearchParams({ id: model.id, settings: JSON.stringify(settings), ...Object.fromEntries(Object.entries(file).filter(([, v]) => v)) }).toString()
  const ask = (live: boolean) => () => adminJson<PriceTest>(`price-test?${q}${live ? '&live=1' : ''}`)
  const ours = useQuery({ queryKey: ['admin', 'test', q], queryFn: ask(false), retry: false, placeholderData: keepPreviousData })
  const live = useQuery({ queryKey: ['admin', 'test', q, 'live'], queryFn: ask(true), retry: false, enabled: false })
  const t = ours.isError ? undefined : ours.data
  const answer = live.data?.live
  const box = (label: string, value: ReactNode, note?: ReactNode) => (
    <div className="grid content-start gap-1 rounded-md border p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-lg font-semibold">{value}</span>
      {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
    </div>
  )
  return (
    <Dialog open onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent className="max-h-[90dvh] max-w-3xl overflow-y-auto text-foreground">
        <DialogHeader>
          <DialogTitle>Test a price: {name}</DialogTitle>
          <DialogDescription>{words(model.vendor)} · {model.path}. Nothing is made and nothing is charged.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-3">
          {model.fields.map((f) => (
            <Choose
              key={f.name} label={words(f.name)} value={set[f.name] ?? DEFAULT} set={(v) => setSet({ ...set, [f.name]: v })}
              options={[[DEFAULT, f.default == null ? 'Not set' : `${settingsText({ [f.name]: f.default })} (normal)`], ...f.values.filter((v) => v !== f.default).map((v): [string, string] => [String(v), settingsText({ [f.name]: v })])]}
            />
          ))}
          {model.takesFiles ? (['seconds', 'width', 'height'] as const).map((k) => (
            <Field key={k} label={{ seconds: 'Your file: seconds', width: 'Your file: width in pixels', height: 'Your file: height in pixels' }[k]}>
              <Input inputMode="numeric" value={file[k]} placeholder={k === 'seconds' ? '5' : ''} onChange={(e) => setFile({ ...file, [k]: e.target.value })} />
            </Field>
          )) : null}
        </div>
        {ours.isError ? <ErrorNote error={ours.error} /> : null}
        {t ? (
          <div className="grid gap-3 sm:grid-cols-4" aria-live="polite">
            {box('Costs us', usd(t.costUsd), Object.entries(t.usage).filter(([, n]) => n).map(([m, n]) => `${num(n)} ${m.replaceAll('_', ' ')}`).join(', '))}
            {box('User pays normally', `${num(t.normal)} credits`)}
            {box('With the campaign', t.credits === t.normal ? 'No campaign' : `${num(t.credits)} credits`, t.loss > 0 ? <strong className={cn('font-medium', RED)}>You lose {num(t.loss)} credits per job</strong> : null)}
            {box("Vendor's own estimate", live.isFetching ? 'Asking…' : answer ? usd(answer.usd) : answer === null ? 'None' : 'Not asked',
              answer ? <>{answer.sampleFiles ? `For our sample file. We count ${usd(answer.ours)} for it` : `We count ${usd(answer.ours)}`}{answer.percentOff ? `. Its sale now: ${num(answer.percentOff)}% off` : answer.percentOff === null ? '. Its discount is unknown' : ''}</> : answer === null ? 'This vendor gives no free estimate for it.' : null)}
          </div>
        ) : null}
        {live.isError ? <ErrorNote error={live.error} /> : null}
        <DialogFooter>
          <Button variant="outline" disabled={live.isFetching || !t} onClick={() => void live.refetch()}>Ask the vendor too</Button>
          <Button onClick={close}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
