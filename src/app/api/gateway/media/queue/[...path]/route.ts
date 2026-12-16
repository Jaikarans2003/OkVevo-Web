/**
 * Media queue alias (B8). Fal-queue-compatible path shape.
 * Canonical model id (single segment) → ordered vendor route (Fal or HF).
 * Multi-segment Fal endpoint ids pass through to handleFalQueue unchanged.
 */
import { NextRequest } from 'next/server'

import { getEndpointPricing } from '@/lib/fal/client'
import { handleFalQueue } from '@/lib/fal/handleQueue'
import { tryHiggsfieldMediaQueue } from '@/lib/media/higgsfieldQueue'
import { orderRoutes } from '@/lib/media/router'
import { listAvailableRoutes, resolveActiveModelId } from '@/lib/media/routes'
import { estimateHiggsfield } from '@/lib/media/higgsfieldClient'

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
  const candidates = []
  for (const r of routes) {
    if (r.vendor === 'higgsfield') {
      const estimated = await estimateHiggsfield(r.vendor_model_id, { prompt: 'route' })
      if (!estimated) continue
      candidates.push({
        vendor: 'higgsfield' as const,
        vendorModelId: r.vendor_model_id,
        rawUsd: estimated.usd,
        exactQuote: true,
        certainty: 'exact' as const,
      })
      continue
    }
    const pricing = await getEndpointPricing(r.vendor_model_id)
    const rawUsd = Number(pricing?.unitPrice ?? r.pricing?.unit_price ?? 0)
    if (!(rawUsd > 0)) continue
    const stored = String(r.pricing?.price_source ?? '')
    const certainty =
      stored === 'historical' ? 'historical' : stored === 'manual' ? 'manual' : 'exact'
    candidates.push({
      vendor: 'fal' as const,
      vendorModelId: r.vendor_model_id,
      rawUsd,
      exactQuote: certainty === 'exact',
      certainty,
    })
  }
  const ordered = orderRoutes(candidates, { runId: modelId, modelId })
  const best = ordered[0]
  if (!best || best.vendor !== 'fal') return null

  return [...best.vendorModelId.split('/').filter(Boolean), ...rest]
}

async function delegate(request: NextRequest, path: string[]) {
  const segments = path ?? []
  if (request.method === 'POST' && segments.length === 1) {
    let body: Record<string, unknown> = {}
    try {
      const text = await request.text()
      body = text ? JSON.parse(text) : {}
    } catch {
      return Response.json({ error: { message: 'invalid json' } }, { status: 400 })
    }
    const hf = await tryHiggsfieldMediaQueue(request, segments[0]!, body)
    if (hf) return hf
    // Rebuild request for Fal path (body already consumed).
    const rebuilt = new NextRequest(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(body),
    })
    const rewritten = await rewriteToFalEndpoint(segments)
    if (!rewritten) {
      return Response.json(
        { error: { message: 'unknown or unroutable media model' } },
        { status: 400 }
      )
    }
    return handleFalQueue(rebuilt, rewritten)
  }

  const rewritten = await rewriteToFalEndpoint(segments)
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
