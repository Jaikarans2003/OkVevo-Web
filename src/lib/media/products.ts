/**
 * The model list (v1.0.2): OkVevo products, the vendor models behind each, and the price lines in
 * force now. No price = not shown. `media_models.status` belongs to the old catalog and is not read.
 */
import { createHash } from 'node:crypto'

import { sql } from '@/lib/db/client'

import { modelSettings } from './canonical'
import { priceJob, type PriceLine, type Settings } from './priceJob'
import { nearestModels } from './request'
import type { Measure } from './usage'
import type { Vendor } from './vendors'

export type MediaSale = {
  /** OkVevo's lowest price in the previous 30 days (never the vendor's). */
  was_price_credits: number
  now_price_credits: number
  /** Fixed end; null = "Limited time, may end without notice". */
  ends_at: string | null
  /** Count down to ends_at only for an OkVevo promotion with show_countdown. */
  countdown: boolean
}

export type MediaCatalogModel = {
  id: string
  display_name: string
  description: string
  type: 'image' | 'video'
  kind: 'model' | 'workflow'
  modes: string[]
  credits: number
  credits_min: number
  credits_max: number
  /** One per route, lowest first: the price and the default settings it is for. */
  prices: Array<{ credits: number; settings: Record<string, unknown> }>
  sale: MediaSale | null
  released_at: string | null
  /** Workflows only: required inputs + JSON schema of the vendor route. */
  inputs?: unknown
}

export type Job = 'text' | 'picture' | 'reference' | 'edit' | 'extend' | 'finish'

/** Vendor field → its other name there, or null when the vendor has no such field. */
export type Send = Record<string, null | { to: string; map?: Record<string, string>; item?: unknown }>

export type VendorModel = {
  vendor: Vendor
  vendorModelId: string
  modelId: string
  job: Job
  schema: Record<string, unknown>
  send: Send
  measure: Measure
  /** The request the list price is for: OkVevo settings and its units. */
  example: { settings?: Record<string, unknown>; usage?: { settings: Record<string, string>; amounts: Record<string, number> } }
  alwaysAsk: boolean
  lines: Array<PriceLine & { campaignEndsAt?: string | null }>
}

export type Product = { id: string; name: string; description: string; type: 'image' | 'video'; releasedAt: Date | null; models: VendorModel[] }

type Row = VendorModel & { name: string; description: string; type: 'image' | 'video'; releasedAt: Date | null }

/** Products with an open price; `id` and `path` narrow it to one product or one vendor model. */
export async function listProducts(only: { id?: string; path?: string } = {}): Promise<Product[]> {
  const rows = await sql<Row[]>`
    select v.vendor, v.vendor_model_id as "vendorModelId", v.model_id as "modelId", v.job, v.input_schema as schema,
           v.send, v.measure, v.example, v.always_ask as "alwaysAsk", p.lines,
           m.display_name as name, m.description, m.type, m.released_at as "releasedAt"
      from public.media_vendor_models v
      join public.media_models m on m.id = v.model_id
      cross join lateral (
        select jsonb_agg(jsonb_build_object(
                 'meter', l.meter, 'when', l.when_settings, 'usd', l.cost_usd, 'per', l.per,
                 'roundUp', l.round_up, 'included', l.included, 'min', l.min_units,
                 'campaignCredits', case when l.campaign_ends_at is null or l.campaign_ends_at > now() then l.campaign_credits end,
                 'campaignEndsAt', case when l.campaign_ends_at > now() then l.campaign_ends_at end
               ) order by l.meter, l.when_settings) as lines
          from public.media_prices l
         where l.vendor = v.vendor and l.vendor_model_id = v.vendor_model_id
           and l.valid_from <= now() and (l.valid_to is null or l.valid_to > now())
      ) p
     where p.lines is not null and v.off_at is null and (v.retires_at is null or v.retires_at > now())
       and (${only.id ?? null}::text is null or v.model_id = ${only.id ?? null})
       and (${only.path ?? null}::text is null or v.vendor_model_id = ${only.path ?? null})
     order by m.released_at desc nulls last, m.display_name, v.vendor, v.vendor_model_id
  `
  const out = new Map<string, Product>()
  for (const { name, description, type, releasedAt, ...model } of rows) {
    const p = out.get(model.modelId) ?? { id: model.modelId, name, description, type, releasedAt, models: [] }
    p.models.push(model)
    out.set(p.id, p)
  }
  return [...out.values()]
}

/** A product by id or name, or one vendor model by its path; else the nearest 5 products. */
export async function findProduct(query: string): Promise<Product | { nearest: string[] }> {
  const q = query.trim()
  const [names, [byPath]] = await Promise.all([
    sql<{ id: string; display_name: string }[]>`
      select m.id, m.display_name from public.media_models m
       where exists (select 1 from public.media_vendor_models v where v.model_id = m.id)
    `,
    listProducts({ path: q }),
  ])
  if (byPath) return byPath
  const id = names.find((m) => m.id === q) ?? names.find((m) => m.display_name.toLowerCase() === q.toLowerCase())
  const [product] = id ? await listProducts({ id: id.id }) : []
  return product ?? { nearest: nearestModels(q, names.filter((m) => m !== id)) }
}

/** Credits per dollar and markup in force now. */
export async function pricingSettings(): Promise<Settings & { id: string }> {
  const [r] = await sql<{ id: string; markup: string; credits_per_usd: number }[]>`
    select id, markup::text, credits_per_usd from public.media_pricing_settings
     where valid_from <= now() and (valid_to is null or valid_to > now())
     order by valid_from desc limit 1
  `
  if (!r) throw new Error('no media_pricing_settings row in force')
  return { id: r.id, creditsPerUsd: r.credits_per_usd, markup: Number(r.markup) }
}

export const modesOf = (type: Product['type'], m: VendorModel): string[] => {
  if (m.job === 'finish') return []
  if (type === 'image') return [m.job === 'text' ? 'text_to_image' : 'edit']
  if (m.job === 'text') return ['text_to_video']
  if (m.job === 'edit' || m.job === 'extend') return ['video_to_video']
  const speaks = ((m.schema.required ?? []) as string[]).some((f) => f.includes('audio'))
  return speaks ? ['image_to_video', 'audio_to_video'] : ['image_to_video']
}
const facts = (p: Product) => ({
  id: p.id,
  display_name: p.name,
  description: p.description,
  type: p.type,
  kind: 'model' as const,
  modes: [...new Set(p.models.flatMap((m) => modesOf(p.type, m)))],
})

/** The model list the app shows. Prices are for each vendor model's default request, lowest first. */
export async function listCatalog(o: { type?: string; mode?: string; q?: string }): Promise<{ models: MediaCatalogModel[]; etag: string }> {
  const [products, s] = await Promise.all([listProducts(), pricingSettings()])
  const q = o.q?.trim().toLowerCase()
  const models = products.flatMap((p): MediaCatalogModel[] => {
    const base = facts(p)
    if ((o.type?.trim() && p.type !== o.type.trim()) || (o.mode?.trim() && !base.modes.includes(o.mode.trim()))) return []
    if (q && ![p.name, p.description, ...base.modes].some((t) => t.toLowerCase().includes(q))) return []
    const sales: MediaSale[] = []
    const prices = p.models
      .flatMap((m) => {
        if (m.job === 'finish' || !m.example.usage) return []
        const use = m.example.usage
        const at = { ...s, roundUsdUpTo: m.measure.round_usd_up_to }
        const { credits } = priceJob(m.lines, use, at)
        const normal = priceJob(m.lines.map((l) => ({ ...l, campaignCredits: null })), use, at).credits
        const ends = m.lines.filter((l) => l.campaignCredits != null && l.campaignEndsAt && Object.entries(l.when).every(([k, v]) => use.settings[k] === v)).map((l) => l.campaignEndsAt!)
        if (normal > credits) sales.push({ was_price_credits: normal, now_price_credits: credits, ends_at: ends.length ? new Date(ends.sort()[0]!).toISOString() : null, countdown: false })
        return [{ credits, settings: m.example.settings ?? {} }]
      })
      .sort((a, b) => a.credits - b.credits)
      .filter((x, i, all) => i === 0 || JSON.stringify(x) !== JSON.stringify(all[i - 1]))
    if (!prices.length) return []
    const credits = prices.at(-1)!.credits
    return [{ ...base, credits, credits_min: prices[0]!.credits, credits_max: credits, prices, sale: sales.find((x) => x.now_price_credits === credits) ?? null, released_at: p.releasedAt?.toISOString() ?? null }]
  })
  return { models, etag: createHash('sha1').update(JSON.stringify(models)).digest('hex') }
}

/** One product with every setting it takes; `jobs` is what it can do with the files given. */
export function productDetail(p: Product) {
  const models = p.models.filter((m) => m.job !== 'finish')
  return {
    ...facts(p),
    jobs: [...new Set(models.map((m) => m.job))],
    settings: modelSettings(models.map((m) => ({ json_schema: m.schema })), p.type),
  }
}

/** A campaign price typed as credits, dollars or a percentage off, in credits for the line's own units. */
export function campaignCredits(price: { credits: number } | { usd: number } | { percentOff: number }, line: Pick<PriceLine, 'usd'>, s: Settings): number {
  const credits =
    'credits' in price ? price.credits
    : 'usd' in price ? price.usd * s.creditsPerUsd
    : line.usd * s.markup * s.creditsPerUsd * (1 - price.percentOff / 100)
  if (!(credits > 0)) throw new Error('a campaign price must be above 0 credits')
  return Number(credits.toPrecision(12))
}
