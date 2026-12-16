/**
 * Media queue alias (B8). Fal-queue-compatible path shape.
 * Canonical model id (single segment) → cheapest available Fal vendor path.
 * Multi-segment Fal endpoint ids pass through to handleFalQueue unchanged.
 */
import { NextRequest } from 'next/server'

import { getEndpointPricing } from '@/lib/fal/client'
import { handleFalQueue } from '@/lib/fal/handleQueue'
import { orderRoutes } from '@/lib/media/router'
import { listAvailableRoutes, resolveActiveModelId } from '@/lib/media/routes'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function rewriteToFalEndpoint(segments: string[]): Promise<string[] | null> {
  if (segments.length === 0) return null

  const requestsAt = segments.indexOf('requests')
  const head = requestsAt >= 0 ? segments.slice(0, requestsAt) : segments
  const rest = requestsAt >= 0 ? segments.slice(requestsAt) : []

  // Multi-segment path is already a Fal (or vendor) endpoint id.
  if (head.length > 1) return segments

  const modelOrEndpoint = head[0]!
  const modelId = await resolveActiveModelId(modelOrEndpoint)
  if (!modelId) return null

  const routes = await listAvailableRoutes(modelId)
  const falRoutes = routes.filter((r) => r.vendor === 'fal')
  if (falRoutes.length === 0) return null

  const candidates = []
  for (const r of falRoutes) {
    const pricing = await getEndpointPricing(r.vendor_model_id)
    const rawUsd = Number(pricing?.unitPrice ?? r.pricing?.unit_price ?? 0)
    if (!(rawUsd > 0)) continue
    candidates.push({
      vendor: 'fal' as const,
      vendorModelId: r.vendor_model_id,
      rawUsd,
      exactQuote: true,
    })
  }
  const ordered = orderRoutes(candidates, { runId: modelId, modelId })
  const best = ordered[0]
  if (!best) return null

  return [...best.vendorModelId.split('/').filter(Boolean), ...rest]
}

async function delegate(request: NextRequest, path: string[]) {
  const rewritten = await rewriteToFalEndpoint(path)
  if (!rewritten) {
    return Response.json(
      { error: { message: 'unknown or unroutable media model' } },
      { status: 400 }
    )
  }
  return handleFalQueue(request, rewritten)
}

type Ctx = { params: Promise<{ path: string[] }> }

export async function POST(request: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params
  return delegate(request, path ?? [])
}

export async function GET(request: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params
  return delegate(request, path ?? [])
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params
  return delegate(request, path ?? [])
}
