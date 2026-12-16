/**
 * Live multi-route quote for canonical model ids (B5/B8).
 */
import { getEndpointPricing } from '@/lib/fal/client'
import { meterRawUsd } from '@/lib/fal/handleQueue'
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

function unitIsVariable(unit: string): boolean {
  const u = unit.toLowerCase()
  return u.includes('token') || u.includes('variable')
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
      })
      continue
    }

    const pricing = await getEndpointPricing(route.vendor_model_id)
    if (!pricing || !(pricing.unitPrice > 0)) continue
    let rawUsd: number
    try {
      rawUsd = await meterRawUsd({
        endpoint: route.vendor_model_id,
        unit: pricing.unit,
        unitPrice: pricing.unitPrice,
        args: opts.args,
      })
    } catch {
      continue
    }
    if (!(rawUsd > 0)) continue
    unit = pricing.unit
    unitPrice = pricing.unitPrice
    candidates.push({
      vendor: 'fal',
      vendorModelId: route.vendor_model_id,
      rawUsd,
      exactQuote: !unitIsVariable(pricing.unit),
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
