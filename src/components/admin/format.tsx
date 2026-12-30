'use client'

/** How /admin writes numbers, dates in India, money, units and states. */
import { Check, Copy } from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { Badge } from '@/components/ui/badge'
import type { AdminLine, Example } from '@/lib/admin/models'
import type { ColType } from '@/lib/admin/tables'
import { cn } from '@/lib/utils'

const ZONE = 'Asia/Kolkata'
const DATE = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric' })
const TIME = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' })
export const day = (v: unknown) => (v ? DATE.format(new Date(v as string)) : '–')
export const time = (v: unknown) => (v ? TIME.format(new Date(v as string)) : '–')
export const int = (v: unknown) => (v == null ? '–' : Math.round(Number(v)).toLocaleString('en-US'))
/** A number that may have a fraction, for example credits per picture. */
export const num = (v: unknown, digits = 6) => (v == null ? '–' : Number(Number(v).toPrecision(digits)).toLocaleString('en-US', { maximumFractionDigits: 8 }))
/** Dollars with as many digits as they need, never fewer than cents. */
export const usd = (v: unknown) => (v == null ? '–' : `$${Number(Number(v).toPrecision(6)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`)
export const money = (v: unknown) =>
  Array.isArray(v) && v.length ? (v as { currency: string; minor: number }[]).map((m) => (m.minor / 100).toLocaleString('en-US', { style: 'currency', currency: m.currency })).join(' + ') : '–'
export const words = (v: unknown) => {
  const s = String(v ?? '').replaceAll(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`).replaceAll(/[_-]/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

const UNITS: Record<string, string> = {
  output_second: 'second of video', input_video_second: 'second of source video', billed_second: 'billed second', output_image: 'picture', input_image: 'source picture', request: 'job',
  output_pixel: 'output pixel', input_pixel: 'source pixel', output_frame: 'frame',
}
export const unit = (meter: string, per = 1): string => {
  const one = UNITS[meter] ?? meter.replaceAll('_', ' ')
  if (per === 1) return `per ${one}`
  return `per ${per === 1_048_576 ? '1,048,576' : per >= 1e6 ? `${per / 1e6} million` : per.toLocaleString('en-US')} ${one}s`
}
export const settingsText = (s: Record<string, unknown>) =>
  Object.entries(s).map(([k, v]) => (v === true || v === 'yes' ? `with ${k.replaceAll('_', ' ')}` : v === false || v === 'no' ? `no ${k.replaceAll('_', ' ')}` : k === 'duration' ? `${v} s` : /resolution|aspect_ratio/.test(k) ? String(v) : `${k.replaceAll('_', ' ')} ${v}`)).join(' · ')

/** "5 · 720p: 600 credits", and the loss in words when a job costs us more than it brings in. */
export function ExampleText({ x, later }: { x: Example; /** The vendor's sale covers the loss for now. */ later?: boolean }) {
  return (
    <span className="block min-w-[150px]">
      <span className="text-muted-foreground">{x.unit ? 'One unit' : settingsText(x.settings) || 'One job'}: </span>{num(x.credits)} credits
      {x.credits !== x.normal ? <span className="text-muted-foreground"> instead of {num(x.normal)}</span> : null}
      {x.loss > 0 ? <strong className={cn('block font-medium', RED)}>{later ? 'Without the sale you lose' : 'You lose'} {int(x.loss)} {x.loss === 1 ? 'credit' : 'credits'} per job</strong> : null}
    </span>
  )
}
export const lineName = (l: Pick<AdminLine, 'meter' | 'when'>, per?: number) => [unit(l.meter, per), settingsText(l.when)].filter(Boolean).join(' · ')

export function CopyText({ text, href, className }: { text: string; /** Opens in a new tab. */ href?: string; className?: string }) {
  const [done, setDone] = useState(false)
  return (
    <span className={cn('inline-flex max-w-[260px] items-center gap-1', className)}>
      {href ? <a href={href} target="_blank" rel="noopener noreferrer" title={`${text}, opens in a new tab`} className="truncate underline underline-offset-2">{text}</a> : <span className="truncate" title={text}>{text}</span>}
      <button
        type="button" aria-label={`Copy ${text}`} className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        onClick={(e) => {
          e.stopPropagation()
          void navigator.clipboard.writeText(text).then(() => {
            setDone(true)
            setTimeout(() => setDone(false), 1200)
          })
        }}
      >
        {done ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
      </button>
    </span>
  )
}

/** Bad news in red that can be read on light and dark. */
export const RED = 'text-destructive [.dark_&]:text-red-400'
const BAD = new Set(['failed', 'halted', 'HIGH', 'No price', 'Retired'])
const QUIET = new Set(['stopped', 'cancelled', 'ended', 'Off', 'INFO', 'refunded', 'paused', 'completed', 'paid', 'active', 'approved'])
/** Always a word, never only a colour. */
export function State({ value }: { value: string }) {
  return (
    <Badge variant="outline" className={cn('whitespace-nowrap font-normal', BAD.has(value) ? cn('border-destructive/50', RED) : QUIET.has(value) ? 'text-muted-foreground' : '')}>
      {value === 'HIGH' || value === 'INFO' ? { HIGH: 'High', INFO: 'Info' }[value] : words(value)}
    </Badge>
  )
}
const STATES = new Set(['state', 'status', 'plan_status', 'severity'])

export const isNumber = (t: ColType) => t === 'number' || t === 'usd' || t === 'money'

export function Cell({ type, name, value }: { type: ColType; name: string; value: unknown }): ReactNode {
  if (value == null || value === '') return <span className="text-muted-foreground">–</span>
  switch (type) {
    case 'number': return int(value)
    case 'usd': return usd(value)
    case 'money': return <span className="whitespace-nowrap">{money(value)}</span>
    case 'date': return <span className="whitespace-nowrap">{time(value)}</span>
    case 'day': return <span className="whitespace-nowrap">{day(value)}</span>
    case 'copy': return <CopyText text={String(value)} />
    case 'status': return STATES.has(name) ? <State value={String(value)} /> : value === 'true' ? 'Yes' : value === 'false' ? 'No' : words(value)
    case 'long': return <span className="line-clamp-2 min-w-[220px] max-w-[420px]" title={String(value)}>{String(value)}</span>
    case 'settings': {
      const v = value as { settings?: Record<string, unknown>; amounts?: Record<string, number> }
      const text = v.settings || v.amounts ? [settingsText(v.settings ?? {}), ...Object.entries(v.amounts ?? {}).filter(([, n]) => n).map(([m, n]) => `${Number(n.toPrecision(5)).toLocaleString('en-US')} ${(UNITS[m] ?? m.replaceAll('_', ' ')).split(' of ')[0]}${n === 1 ? '' : 's'}`)].filter(Boolean).join(' · ') : settingsText(value as Record<string, unknown>)
      return <span className="line-clamp-2 min-w-[180px] max-w-[320px]" title={text}>{text || '–'}</span>
    }
    default: return <span className="block max-w-[260px] truncate" title={String(value)}>{String(value)}</span>
  }
}
