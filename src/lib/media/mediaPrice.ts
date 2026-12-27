/**
 * Media price for one route (plan r6 Decisions 2, 3, 17). Credit math lives
 * in Postgres `resolve_media_price`; this file only feeds it the live cost,
 * tier, and scale. Stored costs are one reference job: 1 image or 5 s video.
 */
import { sql } from '@/lib/db/client'

import type { PriceRecord } from './usage'
import { vendors, type Vendor } from './vendors'

export type MediaVendor = Vendor
export type CostSource = 'live' | 'api' | 'manual' | 'manual_estimate' | 'price_table'

/** `upTo`: from the vendor's live unit price, so the hold is a ceiling and the real bill is charged. */
export type LiveCost = { costUsd: number; listUsd: number; upTo?: true }

export type RoutePrice = {
  vendor: MediaVendor
  vendorModelId: string
  tierKey: string
  vendorCostUsd: number
  /** Vendor price before any vendor sale, for the same settings (the list re-prices from it). */
  listUsd: number
  costSource: CostSource
  costRowId: string | null
  settingsRowId: string
  promotionId: string | null
  percentOffApplied: number
  priceCredits: number
  floorApplied: boolean
  /** Priced from media_prices: the lines and units, for the charge after the run. */
  price?: PriceRecord
}

export const REFERENCE_SECONDS = 5
const LIVE_TTL_MS = 5 * 60_000
const liveCache = new Map<string, { at: number; value: LiveCost | null }>()

/** Price-tier inputs (Decision 19): resolution / quality enums, audio booleans; tierKeyFor adds the other price switches. */
export const TIER_STRING_KEYS = ['resolution', 'quality'] as const
export const TIER_AUDIO_KEYS = ['generate_audio', 'enable_audio', 'with_audio'] as const

/** `k=v` pairs sorted by key, e.g. `generate_audio=true,resolution=1080p`; else `default`. */
export function tierKeyFor(args: Record<string, unknown>): string {
  const parts: string[] = []
  const keys = [...TIER_STRING_KEYS, ...TIER_AUDIO_KEYS, 'audio', 'generate_audio_switch', 'image_size', 'mode', 'sound']
  for (const k of keys.sort()) {
    const v = args[k]
    const size = v as { width?: unknown; height?: unknown } | null
    if (k === 'audio' && typeof v === 'string' && !/^(on|off)$/i.test(v.trim())) continue
    if (typeof v === 'string' && v.trim()) parts.push(`${k}=${v.trim().toLowerCase()}`)
    if (typeof v === 'boolean') parts.push(`${k}=${v}`)
    if (k === 'image_size' && typeof size?.width === 'number' && typeof size.height === 'number') {
      parts.push(`${k}=${size.width}x${size.height}`)
    }
  }
  return parts.length ? parts.join(',') : 'default'
}

const UNIT_FIELDS: Record<string, string[]> = {
  second: ['duration'],
  image: ['num_images', 'num_outputs', 'batch_size'],
  layer: ['num_layers'],
}
const QUANTITY_FIELD = /^(duration|n|num_\w+|max_\w+|\w+_count|\w*frames)$/

function realNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?s?$/i.test(v.trim()) ? Number.parseFloat(v) : NaN
  return n > 0 ? n : null
}

/**
 * Reference-job multiples (5 s, or 1 image/layer) for an approved manual price in `unit`.
 * Null when the vendor body has no real length or count (missing, "auto"), or carries a
 * length or count the unit doesn't cover. A per-request price is never scaled.
 */
export function manualScale(unit: string | null, body: Record<string, unknown>): number | null {
  if (unit === 'request') return 1
  const own = unit ? UNIT_FIELDS[unit] : undefined
  if (!own) return null
  if (Object.keys(body).some((k) => QUANTITY_FIELD.test(k) && !own.includes(k))) return null
  const given = own.filter((k) => k in body).map((k) => realNumber(body[k]))
  const n = given.length === 1 ? given[0] : null
  if (n == null) return null
  if (unit === 'second') return n / REFERENCE_SECONDS
  return Number.isInteger(n) ? n : null
}

/**
 * Per-job live vendor cost for this exact body, cached 5 min. A failed estimate is retried
 * once and never cached. Per-token Fal routes: worst-case token hold.
 */
export async function liveRouteCost(
  vendor: MediaVendor,
  vendorModelId: string,
  args: Record<string, unknown>
): Promise<LiveCost | null> {
  const tokenHold = vendors[vendor].holdUsd(vendorModelId, args)
  if (tokenHold != null) return { costUsd: tokenHold, listUsd: tokenHold }
  const key = `${vendor}|${vendorModelId}|${JSON.stringify(args)}`
  const hit = liveCache.get(key)
  if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.value
  for (let attempt = 0; attempt < 2; attempt++) {
    const [est] = await vendors[vendor].estimateCost([{ model: vendorModelId, args }])
    if (!est) continue
    const value: LiveCost = { costUsd: est.costUsd, listUsd: est.listUsd, ...(est.upTo ? { upTo: true as const } : {}) }
    liveCache.set(key, { at: Date.now(), value })
    return value
  }
  return null
}

/** Unit of the exact `manual` price Karan approved for these settings (with the vendor page); null if none. */
async function approvedManualUnit(vendor: MediaVendor, modelPath: string, tierKey: string): Promise<string | null> {
  const [row] = await sql<{ unit: string | null }[]>`
    select unit from public.media_vendor_cost_overrides
     where vendor = ${vendor} and model_path = ${modelPath} and tier_key = ${tierKey}
       and source = 'manual' and screenshot_url is not null
       and valid_from <= now() and (valid_to is null or valid_to > now())
     order by valid_from desc
     limit 1
  `
  return row?.unit ?? null
}

type ResolveRow = {
  vendor_cost_usd: string | null
  cost_source: CostSource | null
  cost_row_id: string | null
  settings_row_id: string | null
  promotion_id: string | null
  percent_off_applied: number | null
  price_credits: number | null
  floor_applied: boolean | null
  row_list_cost_usd: string | null
}

/**
 * Credits for one route via resolve_media_price, for this exact tier only. The live estimate
 * is the price; without one, only an approved `manual` price stands in. Null = not priced.
 */
export function attachesVideo(body: Record<string, unknown>): boolean {
  return Object.entries(body).some(
    ([k, v]) => /video/i.test(k) && (typeof v === 'string' ? v !== '' : Array.isArray(v) && v.length > 0)
  )
}

export async function resolveMediaPrice(opts: {
  vendor: MediaVendor
  vendorModelId: string
  tierKey: string
  live?: LiveCost | null
  /** The exact translated vendor body. */
  body: Record<string, unknown>
  /** Clip-priced routes: the measured source clip is the length. */
  clipSeconds?: number
}): Promise<RoutePrice | null> {
  let scale = 1
  if (!opts.live) {
    // A manual rate can't price attached video seconds the vendor may bill.
    if (opts.clipSeconds == null && attachesVideo(opts.body)) return null
    const unit = await approvedManualUnit(opts.vendor, opts.vendorModelId, opts.tierKey)
    const body = opts.clipSeconds == null ? opts.body : { ...opts.body, duration: opts.clipSeconds }
    const s = manualScale(unit, body)
    if (s == null) return null
    scale = s
  }
  const [r] = await sql<ResolveRow[]>`
    select p.*,
           (select coalesce(h.list_cost_usd, h.cost_usd) * ${scale}::numeric
              from public.media_vendor_cost_history h where h.id = p.cost_row_id) as row_list_cost_usd
      from public.resolve_media_price(
        ${opts.vendor}, ${opts.vendorModelId}, ${opts.tierKey},
        ${opts.live?.costUsd ?? null}::numeric, now(),
        ${opts.live?.listUsd ?? null}::numeric, ${scale}::numeric
      ) p
  `
  if (!r?.price_credits || !r.settings_row_id || !r.cost_source) return null
  if (!opts.live && r.cost_source !== 'manual') return null
  return {
    vendor: opts.vendor,
    vendorModelId: opts.vendorModelId,
    tierKey: opts.tierKey,
    vendorCostUsd: Number(r.vendor_cost_usd),
    listUsd: opts.live ? opts.live.listUsd : Number(r.row_list_cost_usd ?? r.vendor_cost_usd),
    costSource: r.cost_source,
    costRowId: r.cost_row_id,
    settingsRowId: r.settings_row_id,
    promotionId: r.promotion_id,
    percentOffApplied: r.percent_off_applied ?? 0,
    priceCredits: r.price_credits,
    floorApplied: r.floor_applied === true,
  }
}
