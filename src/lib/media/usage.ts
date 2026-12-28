/**
 * What one job uses, in the vendor's own units (brief 4.2): once before it runs (from the request
 * and the measured inputs) and once after (from the saved files and the vendor's reply).
 * `measure` is stored per vendor model, so a new model needs data and no code.
 * Anything that cannot be measured is refused; nothing here guesses a price.
 */
import type { FileFacts } from './measure'
import { priceJob, type PriceLine, type Settings, type Usage } from './priceJob'
import { tokenAmounts } from './tokenHold'

export type { FileFacts }

type Args = Record<string, unknown>
export type Quantity = 'pixels' | 'short_side' | 'fps' | 'input_video_second'

export type SettingRule =
  /** Another field of the vendor's request; `else` when the request leaves it out. */
  | { field: string; map?: Record<string, string>; else?: string }
  /** The first band whose limit is not exceeded; `above` past the last one. */
  | { from: Quantity; bands: Array<[limit: number, label: string]>; above?: string }
  /** yes / no: a file of this kind is attached. */
  | { has: FileFacts['kind'] }
  /** yes / no: the draft being finished was made from a video. */
  | { draft: 'video' }

export type Measure = {
  /** Price settings that are not simply the request field of the same name. */
  settings?: Record<string, SettingRule>
  /** Where the length comes from; default the ordered `duration`. A number is the longest the vendor makes. */
  seconds?: 'duration' | 'video' | 'audio' | 'longest' | 'speech' | 'draft' | number
  /** An edit without a stated length is ordered at the length of its source clip. */
  fill_duration?: true
  /** The shortest and longest source clip the vendor takes. */
  source_seconds?: [min: number, max: number]
  round?: 'up' | 'nearest'
  min_seconds?: number
  max_seconds?: number
  /** On top for clips longer than `over` seconds, held and charged (vendors that bill overlapping parts); the late bill refunds the rest. */
  margin?: { over: number; times: number }
  /** The vendor bills the length measured before the run, not the finished file's. */
  fixed?: true
  max_clip_seconds?: number
  max_input_seconds?: number
  /** Output size: the input enlarged by a request field, or the input plus expand_*. Default: `image_size`. */
  size?: 'expand' | { times: string }
  frames?: { fps: number; max?: number; step?: number }
  /** Pixels per frame, by "resolution aspect" or "resolution" (video tokens). */
  px?: Record<string, number>
  /** The vendor's token formula counts one frame more (default) or not. */
  extra_frame?: 0 | 1
  /** How many files it makes: a request field, or one per input picture. */
  outputs?: string
  /** Worst case for token meters the code knows nothing about. */
  max?: Record<string, number>
  /** Token meter → field of the reply's `usage` ("a.b" for a nested one), or a fixed number. */
  reply?: Record<string, string | number>
  round_usd_up_to?: number
  /** Delivers no file (a trained character). */
  no_file?: true
  /** This request makes a draft that a "finish" model can complete. */
  draft?: { when: Record<string, unknown>; id: 'draft_id' | 'request_id'; days: number }
}

/** What a finished draft needs for its own price. */
export type DraftFacts = { seconds: number; aspect?: string; video: boolean }

/** Kept with the job, so it is priced again with the same lines when its files are in. */
export type PriceRecord = {
  lines: PriceLine[]
  usage: Usage
  fixed: boolean
  measure: Measure
  settings: Settings
  /** This job makes a draft: its facts, and where the vendor's reply has its id. */
  draft?: DraftFacts & Pick<NonNullable<Measure['draft']>, 'id' | 'days'>
}

export class UsageError extends Error {
  /** `field`: the OkVevo setting the user must give or change. */
  constructor(message: string, readonly field?: string) {
    super(message)
    this.name = 'UsageError'
  }
}

const TOKEN_METER = /token/
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number.parseFloat(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}
const label = (v: unknown): string =>
  typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v).trim().toLowerCase()
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0)

/** Standard named picture sizes (width × height). */
const PRESET_SIZES: Record<string, [number, number]> = {
  square_hd: [1024, 1024],
  square: [512, 512],
  portrait_4_3: [768, 1024],
  portrait_16_9: [576, 1024],
  landscape_4_3: [1024, 768],
  landscape_16_9: [1024, 576],
}

function secondsOf(f: FileFacts): number {
  if (!f.seconds) throw new UsageError('Upload the video or audio through OkVevo first, so its length can be measured.', f.kind === 'audio' ? 'audio_refs' : 'video_refs')
  return f.seconds
}

/** The clip an edit or extend works on; reference clips come after it. */
const sourceClip = (files: FileFacts[]) => files.find((f) => f.field === 'video_url') ?? files.find((f) => f.kind === 'video')

function outputSeconds(a: Args, m: Measure, files: FileFacts[], draft?: DraftFacts): number {
  const from = m.seconds ?? 'duration'
  const audio = files.find((f) => f.kind === 'audio')
  const video = sourceClip(files)
  let s: number | undefined
  if (typeof from === 'number') s = from
  else if (from === 'draft') s = draft?.seconds
  else if (from === 'duration') s = num(a.duration)
  else if (from === 'video') s = video && secondsOf(video)
  else if (from === 'audio') s = audio && secondsOf(audio)
  else if (from === 'longest') s = Math.max(video ? secondsOf(video) : 0, audio ? secondsOf(audio) : 0) || undefined
  // ponytail: 8 characters a second is slow speech, so the hold is on the high side; the file or the bill decides.
  else s = audio ? secondsOf(audio) : typeof a.prompt === 'string' && a.prompt.trim() ? Math.max(3, a.prompt.length / 8) : undefined
  if (s === undefined) throw new UsageError('The length of this job is not known.', from === 'audio' || from === 'speech' ? 'audio_refs' : from === 'duration' ? 'duration' : 'video_refs')
  return roundSeconds(s, m)
}

function roundSeconds(s: number, m: Measure): number {
  if (m.max_seconds) s = Math.min(s, m.max_seconds)
  if (m.round === 'up') s = Math.ceil(s - 1e-6)
  if (m.round === 'nearest') s = Math.max(1, Math.round(s))
  return Math.max(s, m.min_seconds ?? 0)
}

const withMargin = (s: number, m: Measure) => (m.margin && s > m.margin.over ? s * m.margin.times : s)

/** Whole seconds to order for an edit that states no length; undefined when the model needs none. */
export function clipDuration(a: Args, m: Measure, files: FileFacts[]): number | undefined {
  const clip = m.fill_duration && a.duration == null ? sourceClip(files) : undefined
  return clip && Math.max(1, Math.round(Math.min(secondsOf(clip), m.max_clip_seconds ?? Infinity)))
}

function inputSeconds(m: Measure, files: FileFacts[]): number {
  const clips = files.filter((f) => f.kind === 'video').map((f) => Math.min(secondsOf(f), m.max_clip_seconds ?? Infinity))
  return Math.min(sum(clips), m.max_input_seconds ?? Infinity)
}

function sizeOf(f: FileFacts | undefined): [number, number] {
  if (!f?.width || !f.height) throw new UsageError('Upload the file through OkVevo first, so its size can be measured.', f?.kind === 'video' ? 'video_refs' : 'image_refs')
  return [f.width, f.height]
}

/** Width and height of one output, before the run. */
function outputSize(a: Args, m: Measure, files: FileFacts[]): [number, number] {
  const source = sourceClip(files) ?? files.find((f) => f.kind === 'image')
  if (m.size === 'expand') {
    const [w, h] = sizeOf(source)
    const n = (k: string) => num(a[k]) ?? 0
    return [w + n('expand_left') + n('expand_right'), h + n('expand_top') + n('expand_bottom')]
  }
  if (m.size) {
    const [w, h] = sizeOf(source)
    const times = num(a[m.size.times])
    if (!times) throw new UsageError('The size of this job is not known.', `extra.${m.size.times}`)
    return [w * times, h * times]
  }
  const s = a.image_size as { width?: unknown; height?: unknown } | string | undefined
  if (s && typeof s === 'object') {
    const [w, h] = [num(s.width), num(s.height)]
    if (w && h) return [w, h]
    throw new UsageError('A picture size needs a width and a height.', 'extra.image_size')
  }
  return (typeof s === 'string' && PRESET_SIZES[s]) || sizeOf(source)
}

function frameCount(seconds: number, m: Measure): number {
  const f = m.frames
  if (!f) throw new UsageError('The frames of this job are not known.')
  const n = Math.min(Math.round(seconds * f.fps), f.max ?? Infinity)
  return f.step ? Math.floor((n - 1) / f.step) * f.step + 1 : n
}

function framePixels(a: Args, m: Measure, draft?: DraftFacts): number {
  const res = label(a.resolution ?? '')
  const aspect = label(draft?.aspect ?? a.aspect_ratio ?? '')
  const px = m.px?.[`${res} ${aspect}`] ?? m.px?.[res]
  if (!px) throw new UsageError('This size has no price.', 'resolution')
  return px
}

const videoTokens = (px: number, seconds: number, m: Measure) =>
  m.extra_frame === 0 ? Math.ceil((px * 24 * seconds) / 1024) : Math.floor((px * (24 * seconds + 1)) / 1024)

/** How many files are asked for. */
export function outputCount(a: Args, m: Measure, files: FileFacts[]): number {
  if (m.outputs === 'input_image') return Math.max(1, files.filter((f) => f.kind === 'image').length)
  const n = num(m.outputs ? a[m.outputs] : (a.num_images ?? a.batch_size ?? a.num_outputs))
  return n && n > 0 ? Math.floor(n) : 1
}

const settingKeys = (lines: PriceLine[]) => new Set(lines.flatMap((l) => Object.keys(l.when)))

/** Request fields a price depends on; the quote sends them with a real value, never left to the vendor. */
export function pricedFields(lines: PriceLine[], m: Measure): string[] {
  const enlarged = typeof m.size === 'object' ? [m.size.times] : []
  return enlarged.concat([...settingKeys(lines)].flatMap((k) => {
    const rule = m.settings?.[k]
    if (!rule) return [k]
    return 'field' in rule && rule.else === undefined ? [rule.field] : 'from' in rule && rule.from === 'fps' ? ['target_fps'] : []
  }))
}

/** A file given in a request: its link, what it is by the name of its field, and the top-level field. */
type Given = { kind: FileFacts['kind']; field: string; link: string }

const kindOf = (key: string): FileFacts['kind'] | null =>
  /video/i.test(key) ? 'video' : /audio|voice|sound/i.test(key) ? 'audio' : /image|photo|picture|face|mask|frame/i.test(key) ? 'image' : null
const LINK = /^([a-z][a-z0-9+.-]*:|\/\/)/i

export function linksIn(value: unknown, key: string, field: string): Given[] {
  if (Array.isArray(value)) return value.flatMap((v) => linksIn(v, key, field))
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => linksIn(v, k, field || k))
  const kind = kindOf(key)
  return kind && typeof value === 'string' && LINK.test(value.trim()) ? [{ kind, field, link: value.trim() }] : []
}

/** What a price depends on, in the words of the price table ("yes" / "no", "720p"). */
export function priceSettings(
  lines: PriceLine[],
  m: Measure,
  a: Args,
  see: { has(kind: FileFacts['kind']): boolean; draftVideo?: boolean; quantity(from: Quantity): number }
): Record<string, string> {
  const settings: Record<string, string> = {}
  for (const key of settingKeys(lines)) {
    const rule = m.settings?.[key] ?? { field: key }
    let value: string | undefined
    if ('field' in rule) {
      const v = a[rule.field] == null ? undefined : label(a[rule.field])
      value = v === undefined ? rule.else : rule.map ? rule.map[v] : v
    } else if ('has' in rule) value = see.has(rule.has) ? 'yes' : 'no'
    else if ('draft' in rule) value = see.draftVideo === undefined ? undefined : see.draftVideo ? 'yes' : 'no'
    else {
      const q = see.quantity(rule.from)
      value = (rule.bands.find(([limit]) => q <= limit + 1e-6)?.[1] ?? rule.above)?.toLowerCase()
    }
    if (value !== undefined) settings[key] = value
  }
  return settings
}

/**
 * Units of one job before it runs. `upTo`: some of it is only known after the run, so the charge
 * may be lower than this. `fixed`: the seconds are what was ordered (or measured before the run),
 * whatever the finished file measures.
 */
export function usageBefore(o: {
  vendorModelId: string
  lines: PriceLine[]
  measure: Measure
  body: Args
  files: FileFacts[]
  draft?: DraftFacts
}): { usage: Usage; upTo: boolean; fixed: boolean } {
  const { lines, measure: m, body: a, files, draft } = o
  const fixed = Boolean(m.fixed) || m.seconds === 'draft' || ((m.seconds ?? 'duration') === 'duration' && num(a.duration) !== undefined)
  let upTo = false
  if (m.source_seconds) {
    const clip = sourceClip(files) ?? files.find((f) => f.kind === 'audio')
    const [min, max] = m.source_seconds
    if (clip && (secondsOf(clip) < min || secondsOf(clip) > max)) {
      throw new UsageError(`The clip must be ${max < 3600 ? `${min} to ${max}` : `at least ${min}`} seconds long.`, `${clip.kind}_refs`)
    }
  }
  const settings = priceSettings(lines, m, a, {
    has: (kind) => files.some((f) => f.kind === kind),
    draftVideo: draft?.video,
    quantity: (from) => {
      if (from === 'input_video_second') return inputSeconds(m, files)
      if (from === 'short_side') return Math.min(...outputSize(a, m, files))
      if (from === 'pixels') return outputSize(a, m, files).reduce((w, h) => w * h)
      const fps = num(a.target_fps) ?? sourceClip(files)?.fps
      if (fps === undefined) throw new UsageError('The frame rate of this job is not known.', 'extra.target_fps')
      return fps
    },
  })

  const out = () => {
    const s = outputSeconds(a, m, files, draft)
    if (!fixed) upTo = true
    return withMargin(s, m)
  }
  const n = outputCount(a, m, files)
  const amounts: Record<string, number> = {}
  let tokens: Record<string, number> | null | undefined
  for (const meter of new Set(lines.map((l) => l.meter))) {
    if (meter === 'request') continue
    if (meter === 'output_second') amounts[meter] = out()
    else if (meter === 'input_video_second') amounts[meter] = inputSeconds(m, files)
    else if (meter === 'billed_second') {
      const s = out()
      amounts[meter] = s + Math.max(inputSeconds(m, files), s)
    } else if (meter === 'output_image') {
      amounts[meter] = n
      if (n > 1) upTo = true
    } else if (meter === 'input_image') amounts[meter] = files.filter((f) => f.kind === 'image').length
    else if (meter === 'input_pixel') amounts[meter] = sum(files.filter((f) => f.kind === 'image').map((f) => sizeOf(f).reduce((w, h) => w * h)))
    else if (meter === 'output_pixel') {
      amounts[meter] = outputSize(a, m, files).reduce((w, h) => w * h) * (m.frames ? frameCount(out(), m) : n)
    } else if (meter === 'output_frame') amounts[meter] = frameCount(out(), m)
    else if (meter === 'video_token') {
      amounts[meter] = videoTokens(framePixels(a, m, draft), out() + inputSeconds(m, files), m)
      if (files.some((f) => f.kind === 'video')) upTo = true
    } else if (TOKEN_METER.test(meter)) {
      tokens ??= tokenAmounts(o.vendorModelId, a, files.filter((f) => f.kind === 'image').length)
      const amount = m.max?.[meter] ?? tokens?.[meter]
      if (amount !== undefined) amounts[meter] = amount
      upTo = true
    }
  }
  return { usage: { settings, amounts }, upTo, fixed }
}

/** The draft this request makes, if it makes one. */
export function draftMade(m: Measure, a: Args, files: FileFacts[]): PriceRecord['draft'] {
  const seconds = num(a.duration)
  if (!m.draft || !seconds || !Object.entries(m.draft.when).every(([k, v]) => a[k] === v)) return undefined
  return {
    id: m.draft.id,
    days: m.draft.days,
    seconds,
    ...(typeof a.aspect_ratio === 'string' ? { aspect: a.aspect_ratio } : {}),
    video: files.some((f) => f.kind === 'video'),
  }
}

const at = (v: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o as Args | null | undefined)?.[k], v)

/**
 * Units after the run: what was ordered or measured before stays; files returned, lengths that
 * follow the content, sizes and tokens are read from the saved files and the vendor's reply.
 * Null when a needed value cannot be read (the caller keeps the amount held and alerts).
 */
export function usageAfter(o: { before: Usage; fixed: boolean; measure: Measure; outputs: FileFacts[]; reply: unknown }): Usage | null {
  const { before, measure: m, outputs } = o
  const amounts = { ...before.amounts }
  const videos = outputs.filter((f) => f.kind === 'video')
  const main = videos[0] ?? outputs[0]
  const seconds = (): number | null => {
    const s = sum(videos.map((f) => f.seconds ?? 0))
    return s > 0 ? withMargin(roundSeconds(s, { ...m, max_seconds: undefined }), m) : null
  }
  if ('output_image' in amounts) amounts.output_image = Math.min(outputs.length, amounts.output_image!)
  if (!o.fixed) {
    const s = 'output_second' in amounts || 'billed_second' in amounts ? seconds() : 0
    if (s === null) return null
    if ('output_second' in amounts) amounts.output_second = s
    if ('billed_second' in amounts) amounts.billed_second = s + Math.max(amounts.input_video_second ?? 0, s)
  }
  if ('output_pixel' in amounts) {
    if (!outputs.length || outputs.some((f) => !f.width || !f.height || (m.frames && !f.frames))) return null
    amounts.output_pixel = sum(outputs.map((f) => f.width! * f.height! * (m.frames ? f.frames! : 1)))
  }
  if ('output_frame' in amounts) {
    if (!main?.frames) return null
    amounts.output_frame = main.frames
  }
  const usage = at(o.reply, 'usage')
  const read = new Set<string>()
  if (m.reply && usage) {
    for (const [meter, from] of Object.entries(m.reply)) {
      const v = typeof from === 'number' ? from : num(at(usage, from))
      if (v === undefined || !(meter in amounts)) continue
      amounts[meter] = v
      read.add(meter)
    }
  }
  const margin = !o.fixed && m.margin && (seconds() ?? 0) > m.margin.over
  const open = Object.keys(amounts).filter((k) => (TOKEN_METER.test(k) ? amounts[k]! > 0 && !read.has(k) : margin && k === 'output_second'))
  return { settings: before.settings, amounts, ...(open.length ? { open } : {}) }
}

/** The amounts of a finished job that only the vendor's bill can tell. All that comes out of it, when its files could not be measured. */
export const openMeters = (p: PriceRecord, final: Usage | undefined): string[] =>
  final ? (final.open ?? []) : Object.keys(p.usage.amounts).filter((k) => TOKEN_METER.test(k) || (/^(output|billed)_/.test(k) && !(p.fixed && k.endsWith('_second'))))

const BILL_UNIT = /^(?:([\d,.]+)\s*)?(k|m|thousand|million)?\s*(token|second|image|megapixel|pixel|frame)s?$/i
const BIG: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 }

/**
 * The job at our saved price for the use on the vendor's bill. Null when the bill does not name that
 * one open amount in words we know, or the result is not between what we paid and the most it could be.
 */
export function costOfBilledUse(p: PriceRecord, final: Usage | undefined, bill: { quantity?: number | null; unit?: string | null }[], between: [paid: number, most: number]): number | null {
  const [meter, second] = openMeters(p, final)
  const unit = bill.length === 1 ? BILL_UNIT.exec(bill[0]!.unit?.trim() ?? '') : null
  if (!meter || second || !unit || !(bill[0]!.quantity! > 0)) return null
  const kind = unit[3]!.toLowerCase()
  if (!meter.endsWith(kind.replace('mega', ''))) return null
  const size = Number((unit[1] ?? '1').replaceAll(',', '')) * (BIG[unit[2]?.toLowerCase() ?? ''] ?? 1) * (kind === 'megapixel' ? (p.lines.find((l) => l.meter === meter)?.per ?? NaN) : 1)
  const { settings, amounts } = final ?? p.usage
  try {
    const { costUsd } = priceJob(p.lines, { settings, amounts: { ...amounts, [meter]: bill[0]!.quantity! * size } }, p.settings)
    return costUsd >= between[0] * 0.99 && costUsd <= between[1] * 1.01 ? costUsd : null
  } catch {
    return null
  }
}
