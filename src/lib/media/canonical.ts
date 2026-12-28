/**
 * OkVevo request → one route's vendor body, read from the vendor model's own
 * schema (addendum 3 B/C). Values are converted to
 * the vendor's own type and spelling; anything that cannot be translated is a field
 * problem in OkVevo names, never dropped. The finished body is checked with ajv
 * (including if/then) before any price or hold.
 */
import Ajv, { type ValidateFunction } from 'ajv'

import type { VendorInputSchema } from '@/lib/fal/catalogEligibility'

import type { FieldProblem } from './errors'
import { SAMPLE_MEDIA } from './higgsfieldMap'
import { askFor, MEDIA_SETTING_KEYS } from './request'

type Json = Record<string, unknown>

export type RouteSchema = Partial<VendorInputSchema> & { json_schema?: Json }

export type CanonicalMapResult =
  | { body: Record<string, unknown>; settings: Record<string, unknown> }
  | { fields: FieldProblem[] }

const CONTROL_KEYS = new Set(['run_id', 'extra', 'approved_credits', 'client_ref', 'job', 'finish_draft'])

/** OkVevo setting → vendor field names, first declared wins. */
const TARGETS: Record<string, string[]> = {
  prompt: ['prompt'],
  negative_prompt: ['negative_prompt'],
  seed: ['seed'],
  output_format: ['output_format'],
  num_outputs: ['num_images', 'batch_size', 'num_outputs'],
  duration: ['duration'],
  aspect_ratio: ['aspect_ratio'],
  resolution: ['resolution', 'target_resolution'],
  generate_audio: ['generate_audio', 'enable_audio', 'with_audio', 'sound', 'audio', 'generate_audio_switch'],
  start_image: ['start_image_url', 'first_frame_url', 'image_url', 'input_image_url'],
  end_image: ['end_image_url', 'last_frame_url', 'last_image_url'],
  mask_image: ['mask_url', 'mask_image_url'],
}

const REF_FIELDS: Record<'image_refs' | 'video_refs' | 'audio_refs', { single: string[]; list: string[] }> = {
  image_refs: {
    single: ['image_url', 'start_image_url', 'input_image_url', 'reference_image_url'],
    list: ['image_urls', 'reference_image_urls', 'input_image_urls'],
  },
  video_refs: { single: ['video_url'], list: ['video_urls', 'reference_video_urls'] },
  audio_refs: { single: ['audio_url'], list: ['audio_urls', 'reference_audio_urls'] },
}

/** Settings whose vendor default is shown on the approval card and fixes the price tier. */
const DEFAULTED = ['duration', 'aspect_ratio', 'resolution', 'generate_audio', 'num_outputs'] as const

const TYPE_OF: Record<string, string> = {
  duration: 'integer',
  num_outputs: 'integer',
  seed: 'integer',
  generate_audio: 'boolean',
  start_image: 'image',
  end_image: 'image',
  mask_image: 'image',
  image_refs: 'image',
  video_refs: 'video',
  audio_refs: 'audio',
}
const typeOf = (setting: string) => TYPE_OF[setting] ?? 'string'

/** fal `image_size` presets: shape at about 1 megapixel. */
const PRESETS: Record<string, { shape: string; w: number; h: number }> = {
  square_hd: { shape: '1:1', w: 1024, h: 1024 },
  portrait_4_3: { shape: '3:4', w: 768, h: 1024 },
  portrait_16_9: { shape: '9:16', w: 576, h: 1024 },
  landscape_4_3: { shape: '4:3', w: 1024, h: 768 },
  landscape_16_9: { shape: '16:9', w: 1024, h: 576 },
}
const SIZE_SCALE = /^(\d+(?:\.\d+)?)k$/
const BOOL: Record<string, boolean> = { true: true, on: true, yes: true, false: false, off: false, no: false }

type Prop = { types: Set<string>; enum?: unknown[]; min?: number; max?: number; default?: unknown; sizeObject?: { max: number } }

function describe(node: unknown, out: Prop = { types: new Set() }): Prop {
  const n = (node && typeof node === 'object' ? node : {}) as Json
  if (typeof n.type === 'string') out.types.add(n.type)
  if (Array.isArray(n.enum)) out.enum = [...(out.enum ?? []), ...n.enum.filter((v) => v !== null)]
  if (typeof n.minimum === 'number') out.min = n.minimum
  if (typeof n.maximum === 'number') out.max = n.maximum
  if ('const' in n && n.const !== null) out.enum = [...(out.enum ?? []), n.const]
  const props = n.properties as Json | undefined
  if (props?.width && props.height) out.sizeObject = { max: Number((props.width as Json).maximum) || Infinity }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    for (const child of (n[key] as unknown[] | undefined) ?? []) describe(child, out)
  }
  return out
}

const secondsOf = (v: unknown): number | 'auto' | null => {
  if (v === 'auto') return 'auto'
  const m = String(v).match(/^(\d+)s?$/)
  return m ? Number(m[1]) : null
}
const ratio = (shape: string) => {
  const [a, b] = shape.split(':').map(Number)
  return a && b ? a / b : NaN
}
const magnitude = (v: unknown) => {
  const m = String(v).toLowerCase().match(/^(\d+(?:\.\d+)?)(k|p)?$/)
  return m ? Number(m[1]) * (m[2] === 'k' ? 1000 : 1) : NaN
}

/** Nearest allowed value: by ratio for shapes, by size/number otherwise. Ties pick the first. */
function nearest(got: unknown, allowed: unknown[]): unknown {
  const score = (v: unknown) =>
    typeof got === 'string' && got.includes(':') ? ratio(String(v)) - ratio(got) : magnitude(v) - magnitude(got)
  const ranked = allowed.filter((v) => Number.isFinite(score(v))).sort((a, b) => Math.abs(score(a)) - Math.abs(score(b)))
  return ranked[0]
}

/** Sides every model with a free picture size takes as a square (the tightest vendor limits: 655,360 to 2048 × 2048 pixels, steps of 32). */
const SQUARE_SIDE = { min: 832, max: 2048, step: 32 }

const round16 = (n: number) => Math.max(16, Math.round(n / 16) * 16)

/** A sound field is an on/off switch; `audio` can also be an audio file. */
function isSwitch(props: Json, field: string, untyped: boolean): boolean {
  const p = describe(props[field])
  if (p.types.has('boolean') || p.enum?.some((e) => String(e).toLowerCase() in BOOL)) return true
  return untyped && field !== 'audio'
}

/** The on/off values a sound field takes: a model that always makes sound takes only `true`. */
const switchValues = (p: Prop): boolean[] =>
  p.enum?.length ? [true, false].filter((v) => p.enum!.some((e) => BOOL[String(e).toLowerCase()] === v)) : [true, false]

const ajv = new Ajv({ allErrors: true, strict: false, logger: false })
const validators = new Map<string, ValidateFunction | null>()
function validatorFor(schema: Json): ValidateFunction | null {
  const key = JSON.stringify(schema)
  if (!validators.has(key)) {
    try {
      validators.set(key, ajv.compile(schema))
    } catch {
      validators.set(key, null)
    }
  }
  return validators.get(key) ?? null
}

/** Unknown schema → common fal field names with no checks (routes not yet synced). */
export function mapCanonicalArgs(
  args: Record<string, unknown>,
  schema: RouteSchema | null | undefined,
  opts: { type?: 'image' | 'video' } = {}
): CanonicalMapResult {
  const json = schema?.json_schema && typeof schema.json_schema === 'object' ? schema.json_schema : null
  const jsonProps = (json?.properties as Json | undefined) ?? {}
  const required = (json?.required as string[] | undefined) ?? schema?.required ?? []
  const declared = new Set([
    ...Object.keys(jsonProps),
    ...required,
    ...Object.keys(schema?.fields ?? {}),
  ])
  const known = declared.size > 0
  const has = (f: string) => declared.has(f)
  const prop = (f: string) => describe(jsonProps[f])
  const pick = (names: string[]) =>
    known ? names.find((f) => has(f) && (names !== TARGETS.generate_audio || isSwitch(jsonProps, f, !json))) : names[0]

  const body: Record<string, unknown> = {}
  const settings: Record<string, unknown> = {}
  const owner = new Map<string, string>()
  const problems = new Map<string, FieldProblem>()
  const problem = (p: FieldProblem) => {
    if (!problems.has(p.field)) problems.set(p.field, { ...p, ask: p.ask ?? askFor(p.field.replace(/^extra\./, '')), type: p.type ?? typeOf(p.field) })
  }
  const put = (setting: string, field: string, value: unknown) => {
    if (field in body) return problem({ field: setting, reason: 'not_supported', got: args[setting] })
    body[field] = value
    owner.set(field, setting)
  }
  const notAllowed = (setting: string, got: unknown, allowed: unknown[]) =>
    problem({ field: setting, reason: 'not_allowed', got, allowed, suggested: nearest(got, allowed) })

  /** One setting value → the vendor field's own type and spelling. */
  const convert = (setting: string, field: string, value: unknown): { ok: unknown } | null => {
    const p = prop(field)
    if (setting === 'duration' && known) {
      if (p.enum?.length) {
        const hit = p.enum.find((e) => secondsOf(e) === value)
        if (hit !== undefined) return { ok: hit }
        notAllowed(setting, value, p.enum.map(secondsOf).filter((v) => v !== null))
        return null
      }
      if (value === 'auto') {
        notAllowed(setting, value, [])
        return null
      }
      if ((p.min != null && Number(value) < p.min) || (p.max != null && Number(value) > p.max)) {
        problem({ field: setting, reason: 'not_allowed', got: value, allowed: [p.min, p.max], suggested: Math.min(Math.max(Number(value), p.min ?? -Infinity), p.max ?? Infinity) })
        return null
      }
      return { ok: p.types.has('string') && !p.types.has('integer') ? String(value) : value }
    }
    if (setting === 'generate_audio' && p.enum?.length) {
      const hit = p.enum.find((e) => BOOL[String(e).toLowerCase()] === value)
      return hit !== undefined ? { ok: hit } : (notAllowed(setting, value, switchValues(p)), null)
    }
    if (p.enum?.length) {
      const hit = p.enum.find((e) =>
        typeof e === 'string' && typeof value === 'string' ? e.toLowerCase() === value.toLowerCase() : e === value
      )
      if (hit !== undefined) return { ok: hit }
      notAllowed(setting, value, p.enum)
      return null
    }
    if (typeof value === 'number' && ((p.min != null && value < p.min) || (p.max != null && value > p.max))) {
      problem({ field: setting, reason: 'not_allowed', got: value, allowed: [p.min, p.max] })
      return null
    }
    return { ok: value }
  }

  /** Shape (and k-size) on models that size by `image_size`: preset when it really matches, else width/height. */
  const sizeImage = (shape: unknown, scale: string | undefined) => {
    const p = prop('image_size')
    const presets = (p.enum ?? (json ? [] : Object.keys(PRESETS))).filter((e): e is string => typeof e === 'string' && e in PRESETS)
    const longEdge = scale ? magnitude(scale) * 1.024 : 1024
    if (shape !== undefined && !scale) {
      const preset = presets.find((e) => PRESETS[e]!.shape === shape)
      if (preset) return put('aspect_ratio', 'image_size', preset)
    }
    const r = shape === undefined ? 1 : ratio(String(shape))
    if (!p.sizeObject || !Number.isFinite(r)) {
      notAllowed('aspect_ratio', shape, [...new Set(presets.map((e) => PRESETS[e]!.shape))])
      return
    }
    const w = r >= 1 ? longEdge : longEdge * r
    const h = r >= 1 ? longEdge / r : longEdge
    if (Math.max(w, h) > p.sizeObject.max) {
      problem({ field: scale ? 'resolution' : 'aspect_ratio', reason: 'not_allowed', got: scale ?? shape })
      return
    }
    put('aspect_ratio', 'image_size', { width: round16(w), height: round16(h) })
  }

  /** A free picture size needs both sides: the vendor would fill in the other one, at a price nobody saw. */
  const wholeSize = (value: unknown) => {
    const { sizeObject } = prop('image_size')
    if (!sizeObject || !value || typeof value !== 'object' || Array.isArray(value)) return
    const { width, height } = value as { width?: unknown; height?: unknown }
    if (width != null && height != null) return
    const { min, max, step } = SQUARE_SIDE
    const side = Math.min(Math.max(Math.round((Number(width ?? height) || 1024) / step) * step, min), max, sizeObject.max)
    problem({
      field: 'extra.image_size',
      reason: 'not_allowed',
      got: value,
      suggested: { width: side, height: side },
      ask: `A picture size needs a width and a height. The nearest size that works is ${side} × ${side}.`,
    })
  }

  for (const key of Object.keys(args)) {
    if (CONTROL_KEYS.has(key)) continue
    if (!MEDIA_SETTING_KEYS.includes(key)) problem({ field: key, reason: 'not_supported', got: args[key] })
  }

  const scaled = typeof args.resolution === 'string' && SIZE_SCALE.test(args.resolution) && !has('resolution') && has('image_size')
  for (const [setting, names] of Object.entries(TARGETS)) {
    const value = args[setting]
    if (value === undefined || value === null || value === '') continue
    settings[setting] = value
    if (setting === 'resolution' && scaled) continue
    const field = pick(names) ?? (setting === 'resolution' ? pick(['quality']) : undefined)
    if (field) {
      const v = convert(setting, field, value)
      if (v) put(setting, field, v.ok)
    } else if (setting === 'aspect_ratio' && has('image_size')) {
      sizeImage(value, scaled ? String(args.resolution) : undefined)
    } else if (setting === 'num_outputs' && value === 1) {
      // One is what a model without a count makes.
    } else {
      problem({ field: setting, reason: 'not_supported', got: value })
    }
  }
  if (scaled && args.aspect_ratio === undefined) sizeImage(undefined, String(args.resolution))

  for (const [key, { single, list }] of Object.entries(REF_FIELDS)) {
    const refs = args[key]
    if (refs === undefined || refs === null) continue
    if (!Array.isArray(refs) || refs.some((v) => typeof v !== 'string' || !v.trim())) {
      problem({ field: key, reason: 'not_allowed', got: refs })
      continue
    }
    if (refs.length === 0) continue
    settings[key] = refs
    const singleField = known ? single.find((f) => has(f) && !(f in body)) : single[0]
    const listField = known ? list.find(has) : list[0]
    if (singleField && (refs.length === 1 || (listField && required.includes(singleField)))) {
      // The clip or picture to work on first, the references after it.
      put(key, singleField, refs[0])
      if (refs.length > 1) put(key, listField!, refs.slice(1))
    }
    else if (listField) put(key, listField, refs)
    else if (singleField) problem({ field: key, reason: 'not_allowed', got: refs.length, allowed: [1] })
    else problem({ field: key, reason: 'not_supported', got: refs })
  }

  const extra = args.extra
  if (extra !== undefined && extra !== null) {
    if (typeof extra !== 'object' || Array.isArray(extra)) problem({ field: 'extra', reason: 'not_allowed', got: extra })
    else {
      for (const [field, value] of Object.entries(extra as Json)) {
        if (known && !has(field)) problem({ field: `extra.${field}`, reason: 'not_supported', got: value })
        else if (field in body) problem({ field: `extra.${field}`, reason: 'not_supported', ask: `Use the ${owner.get(field)} setting instead.` })
        else {
          body[field] = value
          owner.set(field, `extra.${field}`)
          if (field === 'image_size') wholeSize(value)
        }
      }
    }
  }

  if (json) {
    for (const setting of DEFAULTED) {
      if (args[setting] !== undefined || problems.has(setting)) continue
      const field = setting === 'aspect_ratio' && !has('aspect_ratio') && has('image_size') ? 'image_size' : pick(TARGETS[setting]!) ?? (setting === 'resolution' ? pick(['quality']) : undefined)
      if (!field || field in body) continue
      const d = (jsonProps[field] as Json | undefined)?.default
      if (d === undefined || d === null) continue
      body[field] = d
      owner.set(field, setting)
      const shown =
        setting === 'duration' ? secondsOf(d) : setting === 'generate_audio' && typeof d === 'string' ? BOOL[d.toLowerCase()] : field === 'image_size' ? (typeof d === 'string' ? PRESETS[d]?.shape : undefined) : d
      if (shown !== undefined && shown !== null) settings[setting] = shown
    }
  }

  const settingFor = (field: string): string => {
    if (owner.has(field)) return owner.get(field)!
    for (const [setting, names] of Object.entries(TARGETS)) if (names.includes(field)) return field === 'image_url' && opts.type !== 'video' ? 'image_refs' : setting
    for (const [setting, { single, list }] of Object.entries(REF_FIELDS)) if (single.includes(field) || list.includes(field)) return setting
    return `extra.${field}`
  }

  for (const field of required) {
    if (body[field] === undefined) problem({ field: settingFor(field), reason: 'missing' })
  }

  const validate = json && problems.size === 0 ? validatorFor(json) : null
  if (json && problems.size === 0 && !validate) problem({ field: 'model', reason: 'not_supported', ask: 'This model cannot be used right now.' })
  if (validate && !validate(body)) {
    for (const e of validate.errors ?? []) {
      if (e.keyword === 'if' || e.keyword === 'anyOf' || e.keyword === 'oneOf') continue
      const params = e.params as { missingProperty?: string; additionalProperty?: string; allowedValue?: unknown; allowedValues?: unknown[] }
      const field = params.missingProperty ?? params.additionalProperty ?? e.instancePath.split('/')[1] ?? ''
      if (!field) continue
      const setting = settingFor(field)
      const linked = /\/(then|else)\//.test(e.schemaPath)
      const allowed = params.allowedValues ?? (params.allowedValue !== undefined ? [params.allowedValue] : undefined)
      problem({
        field: setting,
        reason: linked ? 'needs_other' : e.keyword === 'required' ? 'missing' : e.keyword === 'additionalProperties' ? 'not_supported' : 'not_allowed',
        ...(args[setting] !== undefined ? { got: args[setting] } : {}),
        ...(allowed ? { allowed, suggested: allowed[0] } : {}),
      })
    }
  }

  if (problems.size) {
    const order = (p: FieldProblem) => {
      const i = Object.keys(args).indexOf(p.field.replace(/^extra\..*/, 'extra'))
      return i === -1 ? Infinity : i
    }
    return { fields: [...problems.values()].sort((a, b) => order(a) - order(b)) }
  }
  return { body, settings }
}

/** The OkVevo setting that fills a vendor field. */
export function settingOf(field: string): string {
  const hit = [...Object.entries(TARGETS), ...Object.entries(REF_FIELDS).map(([k, v]) => [k, [...v.single, ...v.list]] as const)].find(([, names]) => names.includes(field))
  return hit ? hit[0] : `extra.${field}`
}

/** Every value a vendor field takes, when it is a list or a switch. */
export function fieldValues(json: Json, field: string): unknown[] {
  const p = describe((json.properties as Json | undefined)?.[field])
  return p.enum ?? (p.types.has('boolean') ? [true, false] : [])
}

const SAMPLE_FILES: Record<string, unknown> = {
  start_image: SAMPLE_MEDIA.image,
  end_image: SAMPLE_MEDIA.image,
  mask_image: SAMPLE_MEDIA.image,
  image_refs: [SAMPLE_MEDIA.image],
  video_refs: [SAMPLE_MEDIA.video],
  audio_refs: [SAMPLE_MEDIA.audio],
}

/** Routes that need at least one photo even when no single photo field is marked required. */
const PHOTO_ROUTES: Array<[RegExp, 'start_image' | 'image_refs']> = [
  [/image-to-video/, 'start_image'],
  [/reference-to-video|\/edit(\/|$)/, 'image_refs'],
]

/**
 * The smallest request this route takes: a prompt (when it has one) plus sample files for required
 * inputs, and a sample photo when the route path says it needs one.
 */
export function sampleRequest(schema: RouteSchema, type: 'image' | 'video', path?: string): Record<string, unknown> {
  const base: Record<string, unknown> = { prompt: 'a red square' }
  const r = mapCanonicalArgs(base, schema, { type })
  for (const f of 'fields' in r ? r.fields : []) {
    if (f.reason === 'missing' && f.field in SAMPLE_FILES) base[f.field] = SAMPLE_FILES[f.field]
    if (f.reason === 'not_supported' && f.field === 'prompt') delete base.prompt
  }
  const photo = path && !Object.keys(base).some((k) => k in SAMPLE_FILES) ? PHOTO_ROUTES.find(([re]) => re.test(path))?.[1] : undefined
  if (photo) {
    const tried = mapCanonicalArgs({ ...base, [photo]: SAMPLE_FILES[photo] }, schema, { type })
    if (!('fields' in tried && tried.fields.some((f) => f.field === photo))) base[photo] = SAMPLE_FILES[photo]
  }
  return base
}

/** Tests only: a model's request with nothing chosen, its default settings and length. */
export function listedRequest(schema: RouteSchema, type: 'image' | 'video', path?: string) {
  return mapCanonicalArgs(sampleRequest(schema, type, path), schema, { type })
}

/** Each allowed value of each setting, in OkVevo spelling, read from the vendor schema. */
function settingValues(json: Json): Array<[string, unknown]> {
  const props = (json.properties as Json | undefined) ?? {}
  const first = (names: string[]) => names.find((f) => f in props)
  const out: Array<[string, unknown]> = []
  const duration = first(TARGETS.duration!)
  if (duration) {
    const p = describe(props[duration])
    const values = p.enum?.length ? p.enum.map(secondsOf) : [p.min, p.max].filter((v) => v != null)
    for (const v of values) if (v !== null) out.push(['duration', v])
  }
  const aspect = first(TARGETS.aspect_ratio!)
  const shapes = aspect
    ? describe(props[aspect]).enum ?? []
    : 'image_size' in props
      ? [...new Set((describe(props.image_size).enum ?? []).flatMap((e) => (typeof e === 'string' && PRESETS[e] ? [PRESETS[e]!.shape] : [])))]
      : []
  for (const v of shapes) out.push(['aspect_ratio', v])
  const resolution = first(TARGETS.resolution!) ?? first(['quality'])
  for (const v of resolution ? describe(props[resolution]).enum ?? [] : []) out.push(['resolution', v])
  if (TARGETS.generate_audio!.some((f) => f in props && isSwitch(props, f, false))) {
    const field = TARGETS.generate_audio!.find((f) => f in props && isSwitch(props, f, false))!
    for (const v of switchValues(describe(props[field]))) out.push(['generate_audio', v])
  }
  return out
}

/**
 * Tests only: the bare request and every allowed value of every setting must
 * translate and pass the vendor schema. Linked rules (needs_other) are questions, not failures.
 */
export function checkEverySetting(schema: RouteSchema, type: 'image' | 'video'): string[] {
  const failed = (r: CanonicalMapResult) => ('fields' in r ? r.fields.filter((f) => f.reason !== 'needs_other') : [])
  const base = sampleRequest(schema, type)
  const bare = failed(mapCanonicalArgs(base, schema, { type }))
  if (bare.length) return bare.map((f) => `${f.field}: ${f.reason}`)
  const json = schema.json_schema
  if (!json) return []
  return settingValues(json).flatMap(([setting, value]) =>
    failed(mapCanonicalArgs({ ...base, [setting]: value }, schema, { type })).map((f) => `${setting}=${String(value)}: ${f.reason}`)
  )
}

export type SettingInfo = { allowed?: unknown[]; more?: number; min?: number; max?: number; default?: unknown; required?: true }

/** Long value lists (over a thousand ready-made avatars) are cut; `more` says how many are left out. */
const MAX_LISTED = 100

/** One route's settings in OkVevo names: allowed values or limits, the default, required files. */
function routeSettings(schema: RouteSchema, type: 'image' | 'video'): Record<string, SettingInfo> {
  const json = schema.json_schema
  const props = (json?.properties as Json | undefined) ?? Object.fromEntries(Object.keys(schema.fields ?? {}).map((k) => [k, {}]))
  const required = new Set((json?.required as string[] | undefined) ?? schema.required ?? [])
  const base = sampleRequest(schema, type)
  const mapped = mapCanonicalArgs(base, schema, { type })
  const defaults = 'settings' in mapped ? mapped.settings : {}
  const out: Record<string, SettingInfo> = {}
  const claimed = new Set<string>()
  for (const [setting, names] of Object.entries(TARGETS)) {
    const field =
      names.find((f) => f in props && (setting !== 'generate_audio' || isSwitch(props, f, !json))) ??
      (setting === 'aspect_ratio' && 'image_size' in props ? 'image_size' : undefined) ??
      (setting === 'resolution' && 'quality' in props ? 'quality' : undefined)
    if (!field || (field === 'image_url' && type === 'image')) continue
    claimed.add(field)
    const p = describe(props[field])
    const info: SettingInfo = {}
    if (setting === 'duration' && p.enum?.length) info.allowed = p.enum.map(secondsOf).filter((v) => v !== null)
    else if (setting === 'aspect_ratio' && field === 'image_size')
      info.allowed = [...new Set((p.enum ?? []).flatMap((e) => (typeof e === 'string' && PRESETS[e] ? [PRESETS[e]!.shape] : [])))]
    else if (setting === 'generate_audio') info.allowed = switchValues(p)
    else if (p.enum?.length) info.allowed = p.enum
    if (!info.allowed && p.min != null) info.min = p.min
    if (!info.allowed && p.max != null) info.max = p.max
    if (!(setting in base) && defaults[setting] !== undefined) info.default = defaults[setting]
    if ((setting === 'prompt' && required.has('prompt')) || (setting !== 'prompt' && setting in base)) info.required = true
    out[setting] = info
  }
  for (const [setting, { single, list }] of Object.entries(REF_FIELDS)) {
    const free = [...list, ...single].filter((f) => f in props && !claimed.has(f))
    for (const f of free) claimed.add(f)
    if (free.length) out[setting] = setting in base ? { required: true } : {}
  }
  // Everything else the model takes, given in `extra`.
  for (const field of json ? Object.keys(props).filter((f) => !claimed.has(f)) : []) {
    const p = describe(props[field])
    const d = (props[field] as Json | undefined)?.default
    out[`extra.${field}`] = {
      ...(p.enum?.length ? { allowed: p.enum.slice(0, MAX_LISTED) } : p.types.has('boolean') ? { allowed: [true, false] } : {}),
      ...(p.enum && p.enum.length > MAX_LISTED ? { more: p.enum.length - MAX_LISTED } : {}),
      ...(p.min != null ? { min: p.min } : {}),
      ...(p.max != null ? { max: p.max } : {}),
      ...(d != null ? { default: d } : {}),
      ...(required.has(field) ? { required: true as const } : {}),
    }
  }
  return out
}

/** A model's settings across its vendors: every value either one takes; required only when all need it. */
export function modelSettings(schemas: RouteSchema[], type: 'image' | 'video'): Record<string, SettingInfo> {
  const routes = schemas.map((s) => routeSettings(s, type))
  const merged: Record<string, SettingInfo> = {}
  for (const r of routes) {
    for (const [setting, info] of Object.entries(r)) {
      const m = (merged[setting] ??= {})
      if (info.allowed) m.allowed = [...new Set([...(m.allowed ?? []), ...info.allowed])]
      if (info.more) m.more = Math.max(m.more ?? 0, info.more)
      if (info.min != null) m.min = Math.min(m.min ?? Infinity, info.min)
      if (info.max != null) m.max = Math.max(m.max ?? -Infinity, info.max)
      if (m.default === undefined && info.default !== undefined) m.default = info.default
    }
  }
  for (const [setting, m] of Object.entries(merged)) if (routes.every((r) => r[setting]?.required)) m.required = true
  return merged
}
