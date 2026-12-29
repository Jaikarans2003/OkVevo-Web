/**
 * Karan's price data → the rows of the price table (v1.0.2). Pure: the settings a vendor lists are
 * cut down to what we offer, and every setting that changes a price must have exactly one line.
 * scripts/media-price-load.ts does the reading and writing; docs/ADD-A-MODEL.md explains it.
 */
import Ajv from 'ajv'

import { fieldValues, mapCanonicalArgs, sampleRequest } from './canonical'
import type { PriceLine, Settings } from './priceJob'
import { priceJob } from './priceJob'
import type { Job, Send, VendorModel } from './products'
import { priceOf, withDefaults } from './rowPrice'
import { linksIn, priceSettings, type FileFacts, type Measure, type Quantity } from './usage'
import type { Vendor } from './vendors'

type Json = Record<string, unknown>

/** One vendor model in the data file. */
export type LoadEntry = {
  product: string
  vendor: Vendor
  path: string
  job: Job
  /** The vendor's price text as Karan pasted it. */
  source?: string
  prices: Array<{ meter: string; when: Record<string, string>; usd: number; per: number; round_up?: boolean; included?: number; min?: number; campaign?: number }>
  /** Vendor settings we do not offer. */
  hide?: string[]
  /** Values we do not offer. */
  deny?: Record<string, unknown[]>
  /** Our default; null = the user must choose. */
  default?: Record<string, unknown>
  require?: string[]
  /** Fields the vendor's list calls required although its free estimate accepts a request without them. */
  optional?: string[]
  max_items?: Record<string, number>
  /** Fields the vendor's list lacks or describes wrongly. */
  properties?: Record<string, Json>
  /** Replaces the vendor's own if/then rules. */
  rules?: Json[]
  /** Combinations that have no price on purpose; the quote refuses them. */
  hidden?: Array<Record<string, string>>
  send?: Send
  measure?: Measure
  always_ask?: boolean
}

export type LoadFile = { products: Record<string, { name: string; type: 'image' | 'video'; description: string }>; models: LoadEntry[] }

/** Ours to decide, never the user's. */
const NEVER_OFFERED = ['sync_mode', 'enable_safety_checker', 'enable_output_safety_checker', 'safety_tolerance', 'end_user_id', 'return_last_frame']
const KEYWORDS = new Set([
  'type', 'enum', 'const', 'default', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern',
  'items', 'minItems', 'maxItems', 'uniqueItems', 'properties', 'required', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else',
])

/** The rules of a schema without its texts (the texts name the vendor and are not ours). */
function bare(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(bare)
  if (!node || typeof node !== 'object') return node
  return Object.fromEntries(
    Object.entries(node)
      .filter(([k]) => KEYWORDS.has(k))
      .map(([k, v]) => [k, k === 'properties' ? Object.fromEntries(Object.entries(v as Json).map(([f, p]) => [f, bare(p)])) : ['enum', 'const', 'default'].includes(k) ? v : bare(v)])
  )
}

/** Every enum inside a field, also in its alternatives, without the values we do not offer. */
function without(node: unknown, denied: (v: unknown) => boolean): unknown {
  const n = { ...(node as Json) }
  if (Array.isArray(n.enum)) n.enum = n.enum.filter((v) => !denied(v))
  for (const k of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(n[k])) n[k] = (n[k] as unknown[]).map((c) => without(c, denied))
  if (denied(n.default)) delete n.default
  return n
}

const size = (v: unknown) => {
  const m = String(v).toLowerCase().match(/^(\d+(?:\.\d+)?)(k|p|s)?$/)
  return m ? Number(m[1]) * (m[2] === 'k' ? 1000 : 1) : NaN
}
const nearest = (values: unknown[], want: number) =>
  values.filter((v) => Number.isFinite(size(v))).sort((a, b) => Math.abs(size(a) - want) - Math.abs(size(b) - want))[0]

const needed = (vendor: Json, e: LoadEntry) => ((vendor.required as string[]) ?? []).filter((f) => !e.optional?.includes(f))

/** The vendor's settings list, cut down to what we offer and with our defaults. */
export function offeredSchema(vendor: Json, e: LoadEntry, type: 'image' | 'video'): Json {
  const props = Object.fromEntries(Object.entries({ ...(vendor.properties as Json), ...e.properties }).map(([k, v]) => [k, bare(v) as Json]))
  for (const f of [...NEVER_OFFERED, ...(e.hide ?? [])]) delete props[f]
  const json = { properties: props }
  if (props.duration) props.duration = without(props.duration, (v) => v === 'auto') as Json
  for (const [f, values] of Object.entries(e.deny ?? {})) props[f] = without(props[f], (v) => values.includes(v)) as Json
  for (const [f, n] of Object.entries(e.max_items ?? {})) props[f] = { ...props[f], maxItems: n }
  if (type === 'video') {
    // Nothing said: 720p and 5 seconds, or the nearest the model takes.
    for (const f of ['resolution', 'target_resolution']) {
      const v = props[f] && nearest(fieldValues(json, f), 720)
      if (v !== undefined) props[f] = { ...props[f], default: v }
    }
    const d = props.duration as { type?: string; minimum?: number; maximum?: number } | undefined
    if (d && !e.measure?.fill_duration) {
      const five = Math.min(Math.max(5, d.minimum ?? 5), d.maximum ?? 5)
      props.duration = { ...d, default: nearest(fieldValues(json, 'duration'), 5) ?? (d.type === 'string' ? String(five) : five) }
    } else if (d) delete (d as Json).default
  }
  for (const [f, v] of Object.entries(e.default ?? {})) {
    props[f] = { ...props[f], default: v }
    if (v === null) delete props[f].default
  }
  const required = [...new Set([...needed(vendor, e), ...(e.require ?? [])])].filter((f) => props[f])
  const rules = e.rules ? (e.rules.length ? { allOf: e.rules } : {}) : Object.fromEntries(['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'].filter((k) => vendor[k]).map((k) => [k, bare(vendor[k])]))
  return { type: 'object', properties: props, required, additionalProperties: false, ...rules }
}

export const linesOf = (e: LoadEntry): PriceLine[] =>
  e.prices.map((p) => ({ meter: p.meter, when: p.when, usd: p.usd, per: p.per, roundUp: p.round_up ?? false, included: p.included ?? 0, min: p.min ?? 0, campaignCredits: p.campaign ?? null }))

const has = (schema: Json, kind: FileFacts['kind']) => {
  const fields = Object.keys(schema.properties as Json).filter((f) => linksIn({ [f]: 'https://x' }, '', '')[0]?.kind === kind)
  const required = (schema.required as string[]).some((f) => fields.includes(f))
  return required ? [true] : fields.length ? [true, false] : [false]
}

const ajv = new Ajv({ allErrors: true, strict: false, logger: false })

/** Problems of one entry: settings without exactly one price, lines no setting can reach, required vendor fields nobody fills. */
export function priceGaps(e: LoadEntry, vendor: Json, schema: Json): string[] {
  const lines = linesOf(e)
  const m = e.measure ?? {}
  const props = schema.properties as Json
  const gaps: string[] = []
  const filled = new Set([...Object.keys(props).filter((f) => e.send?.[f] === undefined), ...Object.values(e.send ?? {}).flatMap((s) => (s ? [s.to] : []))])
  for (const f of needed(vendor, e)) if (!filled.has(f)) gaps.push(`the vendor needs ${f}, and nothing fills it`)
  for (const f of [...Object.keys(e.send ?? {}), ...Object.keys(e.deny ?? {}), ...Object.keys(e.max_items ?? {})]) if (!props[f]) gaps.push(`${f} is not a setting of this model`)

  // One axis per thing a price depends on.
  type Axis = { key: string; values: unknown[]; field?: string; from?: Quantity; has?: FileFacts['kind']; draft?: true }
  const axes: Axis[] = []
  for (const key of new Set(lines.flatMap((l) => Object.keys(l.when)))) {
    const rule = m.settings?.[key] ?? { field: key }
    if ('field' in rule) {
      const p = props[rule.field] as { minimum?: number; maximum?: number; default?: unknown } | undefined
      const listed = fieldValues(schema, rule.field)
      const range = p?.minimum != null && p.maximum != null && p.maximum - p.minimum <= 20 ? Array.from({ length: p.maximum - p.minimum + 1 }, (_, i) => p.minimum! + i) : []
      const values: unknown[] = listed.length ? listed : range
      if (!values.length) gaps.push(`${key}: ${rule.field} is not a setting with a list of values`)
      const optional = !(schema.required as string[]).includes(rule.field) && p?.default == null
      axes.push({ key, field: rule.field, values: optional ? [...values, undefined] : values })
    } else if ('has' in rule) axes.push({ key, has: rule.has, values: has(schema, rule.has) })
    else if ('draft' in rule) axes.push({ key, draft: true, values: [true, false] })
    else axes.push({ key, from: rule.from, values: [...rule.bands.map(([limit]) => limit), ...(rule.above ? [rule.bands.at(-1)![0] + 1] : [])] })
  }
  let cases: unknown[][] = [[]]
  for (const a of axes) cases = cases.flatMap((c) => a.values.map((v) => [...c, v]))

  const valid = ajv.compile(schema)
  const amounts = Object.fromEntries(lines.map((l) => [l.meter, 1]))
  const used = new Set<PriceLine>()
  for (const c of cases) {
    const at = (test: (a: Axis) => unknown) => c[axes.findIndex((a) => test(a))]
    const body = Object.fromEntries(axes.flatMap((a, i) => (a.field && c[i] !== undefined ? [[a.field, c[i]]] : [])))
    valid(body)
    // Only these settings are set, so a missing prompt or picture is no reason to skip a case.
    if ((valid.errors ?? []).some((x) => !['required', 'if', 'anyOf', 'oneOf'].includes(x.keyword))) continue
    const settings = priceSettings(lines, m, body, {
      has: (kind) => at((a) => a.has === kind) === true,
      draftVideo: at((a) => a.draft) as boolean | undefined,
      quantity: (from) => at((a) => a.from === from) as number,
    })
    if (e.hidden?.some((h) => Object.entries(h).every(([k, v]) => settings[k] === v))) continue
    try {
      priceJob(lines, { settings, amounts }, { creditsPerUsd: 1000, markup: 2 })
      for (const l of lines) if (Object.entries(l.when).every(([k, v]) => settings[k] === v)) used.add(l)
    } catch (err) {
      gaps.push(`${JSON.stringify(settings)}: ${(err as Error).message}`)
    }
  }
  for (const l of lines) if (!used.has(l)) gaps.push(`no setting reaches the line ${l.meter} ${JSON.stringify(l.when)}`)
  return gaps
}

/** The files of the everyday example: 5 seconds at 720p, one 1024 × 1024 picture. */
export const EXAMPLE: Record<FileFacts['kind'], FileFacts> = {
  image: { kind: 'image', width: 1024, height: 1024 },
  video: { kind: 'video', seconds: 5, width: 1280, height: 720, fps: 24, frames: 120 },
  audio: { kind: 'audio', seconds: 5 },
}
const FILE_SETTINGS = ['start_image', 'end_image', 'mask_image', 'image_refs', 'video_refs', 'audio_refs']

/** What the everyday request costs: the vendor's body, our cost and credits. Throws when it has no price. */
export function exampleOf(model: VendorModel, type: 'image' | 'video', s: Settings, set: Json = {}, given = EXAMPLE) {
  const schema = { json_schema: model.schema }
  const wanted: Record<Job, string[]> = {
    text: [], finish: [], picture: ['start_image', 'image_refs'], reference: ['image_refs', 'video_refs'], edit: ['video_refs', 'image_refs', 'start_image'], extend: ['video_refs'],
  }
  let request: Json = sampleRequest(schema, type)
  const fits = (r: Json) => !('fields' in mapCanonicalArgs(r, schema, { type }))
  const extra: Json = { ...set }
  // Required choices without a default (an avatar, a style): the first one.
  for (const f of model.schema.required as string[]) {
    const p = (model.schema.properties as Json)[f] as { default?: unknown; minimum?: number }
    if (extra[f] !== undefined || linksIn({ [f]: 'https://x' }, '', '').length || f === 'prompt') continue
    extra[f] = p.default ?? fieldValues(model.schema, f)[0] ?? p.minimum ?? 'example'
  }
  request = { ...request, extra }
  if (!FILE_SETTINGS.some((f) => f in request)) {
    const samples: Json = { start_image: 'https://x/a.png', image_refs: ['https://x/a.png'], video_refs: ['https://x/a.mp4'] }
    const add = wanted[model.job].find((f) => fits({ ...request, [f]: samples[f] }))
    if (add) request[add] = samples[add]
  }
  const mapped = mapCanonicalArgs(request, schema, { type })
  if ('fields' in mapped) throw new Error(`the example request does not fit: ${JSON.stringify(mapped.fields)}`)
  const files = linksIn(mapped.body, '', '').map((l) => ({ ...given[l.kind], field: l.field }))
  const body = withDefaults(mapped.body, model, files)
  const p = priceOf(model, body, files, model.job === 'finish' ? { seconds: 5, video: false } : undefined, s)
  const settings = Object.fromEntries(Object.entries({ ...mapped.settings, ...(body.duration ? { duration: Number.parseInt(String(body.duration), 10) } : {}) }).filter(([k]) => !FILE_SETTINGS.includes(k) && k !== 'prompt'))
  return { body, settings, usage: p.usage, costUsd: p.costUsd, credits: p.credits }
}
