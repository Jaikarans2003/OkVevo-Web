/**
 * Multi-route quote for canonical model ids (B5/B8, r6 Decisions 2–3).
 * Each route: live per-job estimate → manual cost → hidden, priced by
 * resolve_media_price. Hold = highest candidate quote (Q3); one number.
 */
import { sql } from '@/lib/db/client'
import type { PriceSnapshot } from '@/lib/fal/priceGate'

import {
  liveRouteCost,
  referenceScale,
  resolveMediaPrice,
  tierKeyFor,
  type RoutePrice,
} from './mediaPrice'
import { orderRoutes, type PriceCertainty } from './router'
import { listAvailableRoutes, resolveActiveModelId } from './routes'

export type MediaQuoteResult = {
  modelId: string
  /** Approval number = hold = highest candidate-route quote. */
  holdCredits: number
  chosen: RoutePrice
  /** Ordered by certainty, then cheapest (attempt order). */
  candidates: RoutePrice[]
}

export function mediaQuoteSnapshot(q: MediaQuoteResult): PriceSnapshot {
  const c = q.chosen
  return {
    endpoint: c.vendorModelId,
    unit: 'request',
    unitPrice: c.vendorCostUsd,
    source: 'media_quote',
    fetchedAt: new Date().toISOString(),
    rawUsd: c.vendorCostUsd,
    media: {
      modelId: q.modelId,
      vendor: c.vendor,
      tierKey: c.tierKey,
      vendorCostUsd: c.vendorCostUsd,
      costSource: c.costSource,
      costRowId: c.costRowId,
      settingsRowId: c.settingsRowId,
      promotionId: c.promotionId,
      percentOffApplied: c.percentOffApplied,
      priceCredits: c.priceCredits,
      holdCredits: q.holdCredits,
    },
  }
}

function certaintyOf(p: RoutePrice): PriceCertainty {
  if (p.costSource === 'live' || p.costSource === 'api') return 'live'
  return p.costSource
}

export async function quoteMediaModel(opts: {
  modelOrEndpoint: string
  args: Record<string, unknown>
  runId: string
}): Promise<MediaQuoteResult | { error: string; status: number }> {
  const modelId = await resolveActiveModelId(opts.modelOrEndpoint)
  if (!modelId) {
    return { error: `unknown or inactive model: ${opts.modelOrEndpoint}`, status: 400 }
  }
  const [model] = await sql<{ type: 'image' | 'video' }[]>`
    select type from public.media_models where id = ${modelId}
  `
  const routes = await listAvailableRoutes(modelId)
  if (!model || routes.length === 0) {
    return { error: `no available routes for ${modelId}`, status: 400 }
  }

  const tierKey = tierKeyFor(opts.args)
  const scale = referenceScale(model.type, opts.args)
  const priced = await Promise.all(
    routes.map(async (route) => {
      const live = await liveRouteCost(route.vendor, route.vendor_model_id, opts.args)
      return resolveMediaPrice({
        vendor: route.vendor,
        vendorModelId: route.vendor_model_id,
        tierKey,
        live,
        scale,
      })
    })
  )
  const prices = priced.filter((p): p is RoutePrice => p != null)
  const ordered = orderRoutes(
    prices.map((p) => ({
      vendor: p.vendor,
      vendorModelId: p.vendorModelId,
      priceCredits: p.priceCredits,
      certainty: certaintyOf(p),
    })),
    { runId: opts.runId, modelId }
  )
  const candidates = ordered.map(
    (c) => prices.find((p) => p.vendor === c.vendor && p.vendorModelId === c.vendorModelId)!
  )
  const chosen = candidates[0]
  if (!chosen) return { error: 'could not price any route', status: 502 }

  return {
    modelId,
    holdCredits: Math.max(...candidates.map((c) => c.priceCredits)),
    chosen,
    candidates,
  }
}
