/**
 * AI models on /admin: every vendor model with its price lines, and the only code that changes a
 * price by hand. An edit is first worked out and shown, then saved as a new line with the admin's
 * e-mail; the old line is closed, never changed. Jobs that already run keep their price.
 */
import { sql } from '@/lib/db/client'
import { withTx, type TxSql } from '@/lib/db/tx'
import { fieldValues } from '@/lib/media/canonical'
import { SAMPLE_FACTS } from '@/lib/media/higgsfieldMap'
import { EXAMPLE, exampleOf } from '@/lib/media/priceLoad'
import type { PriceLine, Settings } from '@/lib/media/priceJob'
import { campaignCredits, pricingSettings, type VendorModel } from '@/lib/media/products'
import { pricedFields } from '@/lib/media/usage'
import { isHigher, lineKey, probe, sampleBody, type Seen } from '@/lib/media/vendorCosts'
import { vendors, type Vendor } from '@/lib/media/vendors'

/** What the admin typed cannot be used; the message is shown as it is. */
export class EditError extends Error {
  constructor(message: string, public status: 400 | 409 = 400) {
    super(message)
  }
}

/** `unit`: only a special file reaches this line, so the example is one unit of it and not a whole job. */
export type Example = { settings: Record<string, unknown>; costUsd: number; credits: number; normal: number; loss: number; unit?: true }
/** red: we lose money on it now. yellow: the vendor's full price is above our saved cost, or a campaign is below it. blue: our saved cost is too high. grey: the vendor gives no estimate. */
export type Flag = 'red' | 'yellow' | 'blue' | 'grey' | 'green'
export type AdminLine = {
  id: string; meter: string; when: Record<string, string>; usd: number; per: number; campaignCredits: number | null; campaignEndsAt: string | null
  /** The vendor now: its full price, its sale and what it bills us (null: it does not say), and since when. Null: it gives no estimate. */
  now: { usd: number; percentOff: number | null; billed: number | null; at: string; saleSince: string | null; upSince: string | null } | null
  flag: Flag
  changedBy: string; since: string
  /** Normal credits for the units of this line. */
  credits: number
  example: Example
}
export type CostChange = { meter: string; when: Record<string, string>; per: number; from: number; to: number; by: string; at: string }
export type TestField = { name: string; values: (string | number | boolean)[]; default: unknown }
export type AdminVendorModel = {
  id: string; vendor: string; path: string; url: string; job: string; status: 'On' | 'Off' | 'No price' | 'Retired'; retiresAt: string | null; offAt: string | null; offBy: string | null
  alwaysAsk: boolean; priceProblem: { billed_usd: number; our_usd: number; at: string } | null
  check: { at: string; estimated: boolean; base: { usd: number; unit: string; first_usd: number } | null } | null
  source: string; limits: string[]; fields: TestField[]; takesFiles: boolean; lines: AdminLine[]
  /** Every new vendor cost, newest first. */
  changes: CostChange[]
}
export type AdminProduct = { id: string; name: string; type: 'image' | 'video'; models: AdminVendorModel[] }

type LineRow = Omit<AdminLine, 'now' | 'flag' | 'credits' | 'example'> & {
  roundUp: boolean; included: number; min: number; source: string; now_usd: number | null; percent_off: number | null; checked_at: string | null
}
type ModelRow = Omit<VendorModel, 'lines'> & Pick<AdminVendorModel, 'id' | 'retiresAt' | 'offAt' | 'offBy' | 'priceProblem'> & { check: (NonNullable<AdminVendorModel['check']> & { seen?: Seen }) | null } & { name: string; type: 'image' | 'video'; retired: boolean; lines: LineRow[] | null }

const running = (l: Pick<LineRow, 'campaignCredits' | 'campaignEndsAt'>) => l.campaignCredits != null && (!l.campaignEndsAt || Date.parse(l.campaignEndsAt) > Date.now())
/** The line as the price code reads it; `normal`: as if it had no campaign. */
const priced = (l: LineRow, normal = false): PriceLine => ({ meter: l.meter, when: l.when, usd: l.usd, per: l.per, roundUp: l.roundUp, included: l.included, min: l.min, campaignCredits: !normal && running(l) ? l.campaignCredits : null })
const asModel = (m: ModelRow, lines: LineRow[], normal = false): VendorModel => ({ ...m, lines: lines.map((l) => priced(l, normal)) })

async function readModels(db: typeof sql | TxSql = sql, onlyLines: string[] | null = null): Promise<ModelRow[]> {
  return db<ModelRow[]>`
    select v.id, v.vendor, v.vendor_model_id as "vendorModelId", v.model_id as "modelId", v.job, v.input_schema as schema, v.send, v.measure, v.example, v.always_ask as "alwaysAsk",
           v.retires_at as "retiresAt", coalesce(v.retires_at <= now(), false) as retired, v.off_at as "offAt", v.off_by as "offBy", v.price_problem as "priceProblem", v.cost_check as "check",
           m.display_name as name, m.type,
           (select jsonb_agg(jsonb_build_object('id', l.id, 'meter', l.meter, 'when', l.when_settings, 'usd', l.cost_usd, 'per', l.per, 'roundUp', l.round_up, 'included', l.included, 'min', l.min_units,
                     'campaignCredits', l.campaign_credits, 'campaignEndsAt', l.campaign_ends_at, 'source', l.source_text, 'now_usd', l.vendor_cost_now_usd, 'percent_off', l.vendor_discount_percent,
                     'checked_at', l.vendor_checked_at, 'changedBy', l.changed_by, 'since', l.valid_from) order by l.meter desc, l.when_settings)
              from public.media_prices l where l.vendor = v.vendor and l.vendor_model_id = v.vendor_model_id and l.valid_to is null) as lines
      from public.media_vendor_models v
      join public.media_models m on m.id = v.model_id
     where ${onlyLines}::uuid[] is null or exists (select 1 from public.media_prices l where l.id = any(${onlyLines}::uuid[]) and l.vendor = v.vendor and l.vendor_model_id = v.vendor_model_id)
     order by m.type desc, m.display_name, v.job, v.vendor, v.vendor_model_id
  `
}

/** Credits that a job costs us more than it brings in. */
const lossOf = (costUsd: number, credits: number, s: Settings) => Math.max(0, Math.ceil(costUsd * s.creditsPerUsd - credits - 1e-6))

/** One everyday job that uses this line. */
function lineExample(m: ModelRow, lines: LineRow[], line: LineRow, s: Settings): Example {
  const x = probe(asModel(m, lines), m.type, priced(line), s, {}, EXAMPLE)
  if (!x) {
    const normal = unitCredits(line.usd, s)
    const credits = running(line) ? line.campaignCredits! : normal
    return { settings: {}, costUsd: line.usd, credits, normal, loss: lossOf(line.usd, credits, s), unit: true }
  }
  const normal = probe(asModel(m, lines, true), m.type, priced(line), s, {}, EXAMPLE)!.credits
  return { settings: x.settings, costUsd: x.costUsd, credits: x.credits, normal, loss: lossOf(x.costUsd, x.credits, s) }
}
const unitCredits = (usd: number, s: Settings) => Number((usd * s.markup * s.creditsPerUsd).toPrecision(10))

/** The vendor now, next to our saved cost, and what that means for the everyday job of this line. */
function vendorNow(m: ModelRow, l: LineRow, x: Example, s: Settings): Pick<AdminLine, 'now' | 'flag'> {
  const asked = m.check?.estimated && l.now_usd != null
  // No estimate: our saved cost is all we know of the vendor's full price.
  const full = asked && l.usd > 0 ? (x.costUsd * l.now_usd!) / l.usd : x.costUsd
  const left = 1 - (l.percent_off ?? 0) / 100
  /** What the user pays for it does not cover this cost. `full` is our own saved cost when the vendor's differs only by its rounding, so every loss counts here. */
  const loses = (usd: number) => lossOf(usd, x.credits, s) > 0
  const up = isHigher(full, x.costUsd)
  const flag: Flag =
    asked && l.percent_off != null && loses(full * left) ? 'red'
    : up || (x.credits < x.normal && loses(full)) ? 'yellow'
    : isHigher(x.costUsd, full) ? 'blue'
    : asked ? 'green' : 'grey'
  if (!asked) return { flag, now: null }
  const seen = m.check!.seen?.[lineKey(l)]
  return {
    flag,
    now: {
      usd: l.now_usd!, percentOff: l.percent_off, billed: l.percent_off == null ? null : Number((l.now_usd! * left).toPrecision(10)), at: l.checked_at!,
      saleSince: l.percent_off ? (seen?.sale ?? l.checked_at) : null, upSince: up ? (seen?.up ?? l.checked_at) : null,
    },
  }
}

type Prop = { type?: string; minimum?: number; maximum?: number; default?: unknown; maxItems?: number }
const range = (p: Prop | undefined) => (p?.type === 'integer' && p.minimum != null && p.maximum != null && p.maximum - p.minimum <= 60 ? Array.from({ length: p.maximum - p.minimum + 1 }, (_, i) => p.minimum! + i) : [])
const TESTED = ['duration', 'resolution', 'aspect_ratio', 'image_size', 'num_images']

function describe(m: ModelRow, lines: LineRow[]): Pick<AdminVendorModel, 'limits' | 'fields' | 'takesFiles'> {
  const props = (m.schema.properties ?? {}) as Record<string, Prop>
  const names = [...new Set([...pricedFields(lines.map((l) => priced(l)), m.measure), ...TESTED, ...(m.measure.outputs ? [m.measure.outputs] : [])])].filter((f) => props[f])
  const fields = names.map((name) => ({ name, values: [...fieldValues(m.schema, name), ...(fieldValues(m.schema, name).length ? [] : range(props[name]))] as TestField['values'], default: props[name]!.default ?? null })).filter((f) => f.values.length)
  const limits = Object.entries(props).flatMap(([f, p]) => {
    if (/prompt|seed/.test(f)) return []
    const v = [...fieldValues(m.schema, f)].filter((x) => typeof x !== 'boolean')
    const text = v.length ? (v.length > 10 ? `${v.length} choices` : v.join(', ')) : p.minimum != null && p.maximum != null ? `${p.minimum} to ${p.maximum}` : p.maxItems ? `up to ${p.maxItems}` : ''
    return text ? [`${f.replaceAll('_', ' ')}: ${text}`] : []
  })
  if (m.measure.source_seconds) limits.push(`source clip: ${m.measure.source_seconds.join(' to ')} seconds`)
  return { limits, fields, takesFiles: Object.keys(props).some((f) => /image|video|audio/.test(f) && /url|refs/.test(f)) }
}

function withExample(m: ModelRow, lines: LineRow[], l: LineRow, s: Settings): Pick<AdminLine, 'example' | 'now' | 'flag'> {
  const example = lineExample(m, lines, l, s)
  return { example, ...vendorNow(m, l, example, s) }
}

export async function adminModels(): Promise<{ products: AdminProduct[]; settings: Settings }> {
  const [rows, s, changes] = await Promise.all([
    readModels(),
    pricingSettings(),
    sql<(CostChange & { model: string })[]>`
      select vendor || ' ' || vendor_model_id as model, meter, when_settings as when, per::float8 as per, before::float8 as from, cost_usd::float8 as to, changed_by as by, valid_from as at
        from (select *, lag(cost_usd) over (partition by vendor, vendor_model_id, meter, when_settings order by valid_from, created_at) as before from public.media_prices) p
       where before <> cost_usd
       order by valid_from desc`,
  ])
  const out = new Map<string, AdminProduct>()
  for (const m of rows) {
    const lines = m.lines ?? []
    const p = out.get(m.modelId) ?? { id: m.modelId, name: m.name, type: m.type, models: [] }
    out.set(p.id, p)
    p.models.push({
      id: m.id, vendor: m.vendor, path: m.vendorModelId, url: vendors[m.vendor as Vendor].page(m.vendorModelId), job: m.job, retiresAt: m.retiresAt, offAt: m.offAt, offBy: m.offBy, alwaysAsk: m.alwaysAsk, priceProblem: m.priceProblem, check: m.check,
      status: m.retired ? 'Retired' : m.offAt ? 'Off' : lines.length ? 'On' : 'No price',
      source: lines[0]?.source ?? '', ...describe(m, lines),
      changes: changes.filter((c) => c.model === `${m.vendor} ${m.vendorModelId}`).map(({ model: _model, ...c }) => c),
      lines: lines.map((l) => ({
        id: l.id, meter: l.meter, when: l.when, usd: l.usd, per: l.per, campaignCredits: running(l) ? l.campaignCredits : null, campaignEndsAt: running(l) ? l.campaignEndsAt : null,
        ...withExample(m, lines, l, s), changedBy: l.changedBy, since: l.since, credits: unitCredits(l.usd, s),
      })),
    })
  }
  return { products: [...out.values()], settings: { creditsPerUsd: s.creditsPerUsd, markup: s.markup } }
}

// --- Editing ------------------------------------------------------------------------------------

export type PriceEdit = {
  /** The open lines to change: one, or all lines of a model for a campaign in percent. */
  lines: string[]
  /** A new vendor cost, one line only. */
  usd?: number
  /** A campaign price for the units of the line; null ends it. */
  campaign?: { credits: number } | { usd: number } | { percentOff: number } | null
  /** The last day of the campaign in India, YYYY-MM-DD; none = until you end it. */
  lastDay?: string | null
}
export type PriceChange = { id: string; path: string; meter: string; when: Record<string, string>; per: number; before: { usd: number; campaign: number | null; endsAt: string | null }; after: { usd: number; campaign: number | null; endsAt: string | null }; exampleBefore: Example; exampleAfter: Example }

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const amount = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new EditError(`${what} must be a number above 0.`)
  return v
}

/** Reads an edit from outside. Anything unknown or impossible is refused with a sentence. */
export function readEdit(v: unknown): PriceEdit {
  const e = (v ?? {}) as Record<string, unknown>
  const lines = Array.isArray(e.lines) ? [...new Set(e.lines)] : []
  if (!lines.length || lines.length > 200 || !lines.every((x): x is string => typeof x === 'string' && UUID.test(x))) throw new EditError('Choose the price to change.')
  const out: PriceEdit = { lines }
  if (e.usd !== undefined) {
    if (lines.length > 1) throw new EditError('Change the vendor cost one line at a time.')
    out.usd = amount(e.usd, 'The vendor cost')
  }
  if (e.campaign === null) out.campaign = null
  else if (e.campaign !== undefined) {
    const c = e.campaign as Record<string, unknown>
    const kind = (['credits', 'usd', 'percentOff'] as const).filter((k) => c?.[k] !== undefined)
    if (kind.length !== 1) throw new EditError('Type the campaign as credits, dollars or percent.')
    const n = amount(c[kind[0]!], 'The campaign price')
    if (kind[0] === 'percentOff' && n >= 100) throw new EditError('A campaign can take off less than 100%.')
    if (kind[0] !== 'percentOff' && lines.length > 1) throw new EditError('For a whole model, type the campaign as a percentage.')
    out.campaign = { [kind[0]!]: n } as PriceEdit['campaign']
    if (e.lastDay != null && e.lastDay !== '') {
      if (typeof e.lastDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.lastDay) || Number.isNaN(Date.parse(e.lastDay))) throw new EditError('The last day is not a date.')
      if (dayEnd(e.lastDay).getTime() <= Date.now()) throw new EditError('The last day of the campaign is in the past.')
      out.lastDay = e.lastDay
    }
  }
  if (out.usd === undefined && out.campaign === undefined) throw new EditError('There is nothing to change.')
  return out
}
/** Midnight in India after this day. */
const dayEnd = (day: string) => new Date(Date.parse(`${day}T00:00:00+05:30`) + 86_400_000)

/** What an edit would do, line by line. With `saveAs` it is saved, in the same transaction as the reading. */
export async function changePrices(edit: PriceEdit, saveAs?: string): Promise<PriceChange[]> {
  const s = await pricingSettings()
  return withTx(async (tx) => {
    const open = await tx<{ id: string }[]>`select id from public.media_prices where id = any(${edit.lines}::uuid[]) and valid_to is null order by id for update`
    if (open.length !== edit.lines.length) throw new EditError('This price was changed in the meantime. Load the page again.', 409)
    const changes: PriceChange[] = []
    for (const m of await readModels(tx, edit.lines)) {
      const lines = m.lines!
      const next = lines.map((l): LineRow => {
        const kept = { ...l, campaignCredits: running(l) ? l.campaignCredits : null, campaignEndsAt: running(l) ? l.campaignEndsAt : null }
        if (!edit.lines.includes(l.id)) return l
        const usd = edit.usd ?? l.usd
        if (edit.campaign === undefined) return { ...kept, usd }
        if (edit.campaign === null) return { ...kept, usd, campaignCredits: null, campaignEndsAt: null }
        return { ...kept, usd, campaignCredits: campaignCredits(edit.campaign, { usd }, s), campaignEndsAt: edit.lastDay ? dayEnd(edit.lastDay).toISOString() : null }
      })
      for (const [i, l] of lines.entries()) {
        if (!edit.lines.includes(l.id)) continue
        const n = next[i]!
        const side = (x: LineRow) => ({ usd: x.usd, campaign: running(x) ? x.campaignCredits : null, endsAt: running(x) ? x.campaignEndsAt : null })
        const [before, after] = [side(l), side(n)]
        if (before.usd === after.usd && before.campaign === after.campaign && (before.endsAt && Date.parse(before.endsAt)) === (after.endsAt && Date.parse(after.endsAt))) continue
        changes.push({ id: l.id, path: m.vendorModelId, meter: l.meter, when: l.when, per: l.per, before, after, exampleBefore: lineExample(m, lines, l, s), exampleAfter: lineExample(m, next, n, s) })
        if (!saveAs) continue
        // The database closes the old line. The vendor's price of today stays with the new one.
        await tx`
          insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, per, round_up, included, min_units, campaign_credits, campaign_ends_at, source_text,
                                           vendor_cost_now_usd, vendor_discount_percent, vendor_checked_at, changed_by)
          select vendor, vendor_model_id, meter, when_settings, ${n.usd}, per, round_up, included, min_units, ${n.campaignCredits}, ${n.campaignEndsAt}, source_text,
                 vendor_cost_now_usd, vendor_discount_percent, vendor_checked_at, ${saveAs}
            from public.media_prices where id = ${l.id}
        `
        // A new cost is the answer to "the vendor billed more than our table says".
        if (before.usd !== after.usd) await tx`update public.media_vendor_models set price_problem = null, updated_at = now() where id = ${m.id} and price_problem is not null`
      }
    }
    if (!changes.length) throw new EditError('That is the price already.')
    return changes
  })
}

/** On or off for vendor models. A model that is off is not shown and not sold; running jobs finish. */
export async function switchModels(ids: unknown, on: unknown, by: string): Promise<number> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every((x) => typeof x === 'string' && UUID.test(x)) || typeof on !== 'boolean') throw new EditError('Choose the model to switch.')
  const rows = await sql`
    update public.media_vendor_models set off_at = ${on ? null : new Date()}, off_by = ${on ? null : by}, updated_at = now()
     where id = any(${ids as string[]}::uuid[]) and (off_at is null) <> ${on} returning 1
  `
  return rows.length
}

export type PriceTest = Example & { usage: Record<string, number>; live: { usd: number; percentOff: number | null; ours: number; sampleFiles: boolean } | null | undefined }

/** The price tester. `live` also asks the vendor's free estimate, for the same job with our sample files. */
export async function testPrice(o: { id: string; settings: Record<string, unknown>; seconds?: number; width?: number; height?: number; live?: boolean }): Promise<PriceTest> {
  if (!UUID.test(o.id)) throw new EditError('Choose a model.')
  const [m, s] = [(await readModels()).find((x) => x.id === o.id), await pricingSettings()]
  if (!m?.lines) throw new EditError('This model has no price.')
  const file = { ...EXAMPLE.video, ...(o.seconds ? { seconds: o.seconds, frames: Math.round(o.seconds * 24) } : {}), ...(o.width && o.height ? { width: o.width, height: o.height } : {}) }
  const files = { ...EXAMPLE, video: file, audio: { ...EXAMPLE.audio, seconds: o.seconds ?? 5 }, image: { ...EXAMPLE.image, ...(o.width && o.height ? { width: o.width, height: o.height } : {}) } }
  try {
    const model = asModel(m, m.lines)
    const x = exampleOf(model, m.type, s, o.settings, files)
    const normal = exampleOf(asModel(m, m.lines, true), m.type, s, o.settings, files).credits
    let live: PriceTest['live']
    if (o.live) {
      const same = exampleOf(model, m.type, s, o.settings, SAMPLE_FACTS)
      const [cost] = await vendors[m.vendor as Vendor].estimateCost([{ model: m.vendorModelId, args: sampleBody(model, same.body) }])
      live = cost ? { usd: cost.listUsd, percentOff: cost.percentDiscount, ours: same.costUsd, sampleFiles: JSON.stringify(same.body).includes('https://x/') } : null
    }
    return { settings: x.settings, usage: x.usage.amounts, costUsd: x.costUsd, credits: x.credits, normal, loss: lossOf(x.costUsd, x.credits, s), live }
  } catch (err) {
    throw new EditError(`These settings have no price: ${err instanceof Error ? err.message : err}`)
  }
}
