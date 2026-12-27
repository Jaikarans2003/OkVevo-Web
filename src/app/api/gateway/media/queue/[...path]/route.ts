/**
 * Media queue alias (B8). Fal-queue-compatible path shape.
 * Submit for a product (its id, or one vendor model's path) is priced once from
 * the price table (quoteProduct); handleFalQueue holds once and tries each priced
 * vendor model in order (media_job_attempts). Other Fal endpoints and
 * status/result/cancel pass to handleFalQueue (those look the job up by request id).
 */
import { NextRequest } from 'next/server'

import { handleFalQueue, uidFromRequest } from '@/lib/fal/handleQueue'
import { quoteProduct } from '@/lib/media/priceQuote'
import { findProduct } from '@/lib/media/products'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

function jsonError(status: number, message: string) {
  return Response.json({ error: { message } }, { status })
}

async function delegate(request: NextRequest, segments: string[]) {
  const isSubmit = request.method === 'POST' && !segments.includes('requests')
  if (!isSubmit) return handleFalQueue(request, segments)

  const modelOrEndpoint = segments.join('/')
  // A vendor's own path (more than one part) that is not in our price table keeps its old way.
  const canonical = segments.length === 1
  if (!canonical && 'nearest' in (await findProduct(modelOrEndpoint))) return handleFalQueue(request, segments)
  const uid = await uidFromRequest(request)
  if (!uid) return jsonError(401, 'invalid_token')

  let body: Record<string, unknown>
  try {
    const text = await request.text()
    body = text ? JSON.parse(text) : {}
  } catch {
    return jsonError(400, 'invalid json')
  }
  const runId = typeof body.run_id === 'string' ? body.run_id.trim() : ''
  if (!runId) return jsonError(400, 'run_id is required for every metered submit')

  // Model id (or a name to look up) → OkVevo request; a vendor id path keeps the vendor body.
  const quoted = await quoteProduct({ modelOrEndpoint, args: body, runId, uid, canonical })
  if ('error' in quoted) {
    return quoted.body ? Response.json(quoted.body, { status: quoted.status }) : jsonError(quoted.status, quoted.error)
  }

  // The run's idempotency hash covers the normalized client request, not one route's mapping.
  const rebuilt = new NextRequest(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(quoted.request),
  })
  return handleFalQueue(rebuilt, quoted.modelId.split('/'), quoted)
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
