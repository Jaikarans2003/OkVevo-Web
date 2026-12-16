/**
 * Live multi-route quote for canonical model ids (B5/B8).
 */
import { estimateFalRequest, estimateHistoricalCost, getEndpointPricing } from '@/lib/fal/client'
import { quantity } from '@/lib/fal/quantity'
import { resolveRoutePrice, unitIsUnambiguous } from '@/lib/fal/priceSource'
import { creditsFromUsd, MARGIN } from '@/lib/gateway/pricing'

import { HOLD_MULTIPLIER } from './constants'
import { estimateHiggsfield } from './higgsfieldClient'
import { orderRoutes, type MediaRouteCandidate } from './router'
import { listAvailableRoutes, resolveActiveModelId } from './routes'

export type MediaQuoteResult = {
  modelId: string
  credits: number | { low: number; high: number }
  unit: string
  unitPrice: number
  estimate: boolean
  chosen: { vendor: 'fal' | 'higgsfield'; vendorModelId: string }
  candidates: Array<{ vendor: string; vendorModelId: string; rawUsd: number }>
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

  const routes = await listAvailableRoutes(modelId)
  if (routes.length === 0) {
    return { error: `no available routes for ${modelId}`, status: 400 }
  }

  const candidates: MediaRouteCandidate[] = []
  let unit = ''
  let unitPrice = 0

  for (const route of routes) {
    if (route.vendor === 'higgsfield') {
      const estimated = await estimateHiggsfield(route.vendor_model_id, opts.args)
      if (!estimated) continue
      unit = 'request'
      unitPrice = estimated.usd
      candidates.push({
        vendor: 'higgsfield',
        vendorModelId: route.vendor_model_id,
        rawUsd: estimated.usd,
        exactQuote: true,
        certainty: 'exact',
      })
      continue
    }

    const [estimateUsd, pricing, historicalUsd] = await Promise.all([
      estimateFalRequest(route.vendor_model_id, opts.args),
      getEndpointPricing(route.vendor_model_id),
      estimateHistoricalCost(route.vendor_model_id, 1),
    ])
    let qty: number | null = null
    if (pricing && unitIsUnambiguous(pricing.unit)) {
      try {
        qty = quantity({
          unit: pricing.unit,
          endpoint: route.vendor_model_id,
          args: opts.args,
        })
      } catch {
        qty = null
      }
    }
    const resolved = resolveRoutePrice({
      estimateUsd,
      unit: pricing?.unit,
      unitPrice: pricing?.unitPrice,
      quantity: qty,
      historicalUsd,
      manual: null,
    })
    if (!resolved) continue
    unit = resolved.unit
    unitPrice = pricing?.unitPrice ?? resolved.usd
    candidates.push({
      vendor: 'fal',
      vendorModelId: route.vendor_model_id,
      rawUsd: resolved.usd,
      exactQuote: resolved.certainty === 'exact',
      certainty: resolved.certainty,
    })
  }

  const ordered = orderRoutes(candidates, { runId: opts.runId, modelId })
  const best = ordered[0]
  if (!best) {
    return { error: 'could not price any route', status: 502 }
  }

  const lowCredits = creditsFromUsd(best.rawUsd * MARGIN).credits
  const credits = best.exactQuote
    ? lowCredits
    : { low: lowCredits, high: lowCredits * HOLD_MULTIPLIER }

  return {
    modelId,
    credits,
    unit,
    unitPrice,
    estimate: !best.exactQuote,
    chosen: { vendor: best.vendor, vendorModelId: best.vendorModelId },
    candidates: ordered.map((c) => ({
      vendor: c.vendor,
      vendorModelId: c.vendorModelId,
      rawUsd: c.rawUsd,
    })),
  }
}
