/**
 * One vendor model, one request body: its defaults, its price, and what to say when these
 * settings have no price. Pure: no database, no vendor.
 */
import { fieldValues, mapCanonicalArgs, settingOf } from './canonical'
import type { FieldProblem } from './errors'
import { priceJob, type Settings } from './priceJob'
import type { Send, VendorModel } from './products'
import { askFor } from './request'
import { capTokenArgs } from './tokenHold'
import { clipDuration, pricedFields, usageBefore, type DraftFacts, type FileFacts } from './usage'

type Args = Record<string, unknown>

/** The vendor's own names and values for settings it calls something else; null = it has no such field. */
export function vendorBody(body: Args, send: Send): Args {
  const out: Args = {}
  for (const [field, value] of Object.entries(body)) {
    const rule = send[field]
    if (rule === undefined) out[field] = value
    else if (rule) {
      const one = (v: unknown, i: number) => (rule.item ? fill(rule.item, v, i + 1) : (rule.map?.[String(v)] ?? v))
      out[rule.to] = Array.isArray(value) ? value.map(one) : one(value, 0)
    }
  }
  return out
}
/** `$` in an item template is the value, `$n` its number. */
function fill(t: unknown, value: unknown, n: number): unknown {
  if (t === '$') return value
  if (typeof t === 'string') return t.replaceAll('$n', String(n))
  if (Array.isArray(t)) return t.map((x) => fill(x, value, n))
  return t && typeof t === 'object' ? Object.fromEntries(Object.entries(t).map(([k, v]) => [k, fill(v, value, n)])) : t
}

export type Misfit = { fields: FieldProblem[] }
export const misfit = (p: Omit<FieldProblem, 'ask'> & { ask?: string }): Misfit => ({ fields: [{ ...p, ask: p.ask ?? askFor(p.field.replace(/^extra\./, '')) }] })

/** Every setting with a default gets it here: the vendor makes what was shown and priced, never its own choice. */
export function withDefaults(body: Args, model: VendorModel, files: FileFacts[]): Args {
  const props = (model.schema.properties ?? {}) as Record<string, { default?: unknown; minimum?: number; maximum?: number }>
  const out = { ...body }
  for (const [f, p] of Object.entries(props)) if (out[f] === undefined && p.default != null) out[f] = p.default
  const clip = clipDuration(body, model.measure, files)
  if (clip !== undefined) out.duration = Math.min(Math.max(clip, props.duration?.minimum ?? 1), props.duration?.maximum ?? Infinity)
  return capTokenArgs(model.vendorModelId, out)
}

/** These settings have no price: name the first one whose other values have one, and those values. */
export function unpriced(model: VendorModel, body: Args, files: FileFacts[], draft: DraftFacts | undefined, s: Settings): Misfit {
  for (const field of pricedFields(model.lines, model.measure)) {
    const allowed = fieldValues(model.schema, field).filter((value) => {
      if (value === body[field]) return false
      const mapped = mapCanonicalArgs({ extra: { ...body, [field]: value } }, { json_schema: model.schema })
      try {
        return 'body' in mapped && priceOf(model, mapped.body, files, draft, s).credits > 0
      } catch {
        return false
      }
    })
    if (allowed.length) return misfit({ field: settingOf(field), reason: body[field] === undefined ? 'missing' : 'not_allowed', got: body[field], allowed, suggested: allowed[0] })
  }
  return misfit({ field: 'model', reason: 'not_supported', ask: 'These settings have no price for this model.' })
}

export function priceOf(model: VendorModel, body: Args, files: FileFacts[], draft: DraftFacts | undefined, s: Settings) {
  const before = usageBefore({ vendorModelId: model.vendorModelId, lines: model.lines, measure: model.measure, body, files, draft })
  const settings: Settings = { creditsPerUsd: s.creditsPerUsd, markup: s.markup, ...(model.measure.round_usd_up_to ? { roundUsdUpTo: model.measure.round_usd_up_to } : {}) }
  return { ...before, settings, ...priceJob(model.lines, before.usage, settings) }
}
