/**
 * Media price for one route (plan r6 Decisions 2, 3, 17). Credit math lives
 * in Postgres `resolve_media_price`; this file only feeds it the live cost,
 * tier, and scale. Stored costs are one reference job: 1 image or 5 s video.
 */
import { sql } from '@/lib/db/client'
import { estimateFalItems } from '@/lib/fal/client'

import { estimateHiggsfield } from './higgsfieldClient'
import { tokenHoldUsd } from './tokenHold'

export type MediaVendor = 'fal' | 'higgsfield'
export type CostSource = 'live' | 'api' | 'manual' | 'manual_estimate'

export type LiveCost = { costUsd: number; listUsd: number }

export type RoutePrice = {
  vendor: MediaVendor
  vendorModelId: string
  tierKey: string
  vendorCostUsd: number
  costSource: CostSource
  costRowId: string | null
  settingsRowId: string
  promotionId: string | null
  percentOffApplied: number
  priceCredits: number
  floorApplied: boolean
}

export const REFERENCE_SECONDS = 5
const LIVE_TTL_MS = 5 * 60_000
const liveCache = new Map<string, { at: number; value: LiveCost | null }>()

/** One reference job for catalog pricing: 1 image or 5 s video. */
export function referenceArgs(type: 'image' | 'video'): Record<string, unknown> {
  if (type === 'video') return { prompt: 'a red square', duration: REFERENCE_SECONDS, num_frames: 121 }
  return { prompt: 'a red square', num_images: 1, image_size: 'square_hd' }
}

/** Price-tier inputs (Decision 19): resolution / quality enums, audio booleans. */
export const TIER_STRING_KEYS = ['resolution', 'quality'] as const
export const TIER_AUDIO_KEYS = ['generate_audio', 'enable_audio', 'with_audio'] as const

/** `k=v` pairs sorted by key, e.g. `generate_audio=true,resolution=1080p`; else `default`. */
export function tierKeyFor(args: Record<string, unknown>): string {
  const parts: string[] = []
  for (const k of [...TIER_STRING_KEYS, ...TIER_AUDIO_KEYS].sort()) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) parts.push(`${k}=${v.trim().toLowerCase()}`)
    if (typeof v === 'boolean') parts.push(`${k}=${v}`)
  }
  return parts.length ? parts.join(',') : 'default'
}

/** Fal layered models bill per output layer; this is their default when the request omits `num_layers`. */
const FAL_DEFAULT_LAYERS = 4

/** Reference-job multiples for this request: video seconds ÷ 5, or image (or layer) count. */
export function referenceScale(
  type: 'image' | 'video',
  args: Record<string, unknown>,
  fields: Record<string, unknown> = {}
): number {
  if (type === 'video') {
    const seconds = Number.parseFloat(String(args.duration ?? ''))
    return seconds > 0 ? seconds / REFERENCE_SECONDS : 1
  }
  const layers = 'num_layers' in fields ? (args.num_layers ?? FAL_DEFAULT_LAYERS) : undefined
  const n = Number(args.num_images ?? args.num_outputs ?? args.batch_size ?? layers ?? 1)
  return Number.isInteger(n) && n > 0 ? n : 1
}

/** Per-job live vendor cost, cached 5 min by route + params. Per-token Fal routes: worst-case token hold. */
export async function liveRouteCost(
  vendor: MediaVendor,
  vendorModelId: string,
  args: Record<string, unknown>
): Promise<LiveCost | null> {
  const tokenHold = vendor === 'fal' ? tokenHoldUsd(vendorModelId, args) : null
  if (tokenHold != null) return { costUsd: tokenHold, listUsd: tokenHold }
  const key = `${vendor}|${vendorModelId}|${JSON.stringify(args)}`
  const hit = liveCache.get(key)
  if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.value
  let value: LiveCost | null = null
  if (vendor === 'fal') {
    const [est] = await estimateFalItems([{ endpoint: vendorModelId, input: args }])
    value = est ? { costUsd: est.costUsd, listUsd: est.listUsd } : null
  } else {
    const est = await estimateHiggsfield(vendorModelId, args)
    value = est && est.usd > 0 ? { costUsd: est.usd, listUsd: est.usd } : null
  }
  liveCache.set(key, { at: Date.now(), value })
  return value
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
}

/** Credits for one route via resolve_media_price; tier falls back to 'default'. Null = hidden. */
export async function resolveMediaPrice(opts: {
  vendor: MediaVendor
  vendorModelId: string
  tierKey: string
  live?: LiveCost | null
  scale?: number
}): Promise<RoutePrice | null> {
  const tiers = opts.tierKey === 'default' ? ['default'] : [opts.tierKey, 'default']
  for (const tierKey of tiers) {
    const rows = await sql<ResolveRow[]>`
      select * from public.resolve_media_price(
        ${opts.vendor}, ${opts.vendorModelId}, ${tierKey},
        ${opts.live?.costUsd ?? null}::numeric, now(),
        ${opts.live?.listUsd ?? null}::numeric, ${opts.scale ?? 1}::numeric
      )
    `
    const r = rows[0]
    if (!r?.price_credits || !r.settings_row_id || !r.cost_source) continue
    return {
      vendor: opts.vendor,
      vendorModelId: opts.vendorModelId,
      tierKey,
      vendorCostUsd: Number(r.vendor_cost_usd),
      costSource: r.cost_source,
      costRowId: r.cost_row_id,
      settingsRowId: r.settings_row_id,
      promotionId: r.promotion_id,
      percentOffApplied: r.percent_off_applied ?? 0,
      priceCredits: r.price_credits,
      floorApplied: r.floor_applied === true,
    }
  }
  return null
}
