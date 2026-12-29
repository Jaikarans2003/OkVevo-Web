/**
 * Media queue (B8). Submit for a product (its id, or one vendor model's path) is priced once
 * from the price table (quoteProduct); handleFalQueue holds once and tries each priced vendor
 * model in order (media_job_attempts). Status, result and cancel look the job up by request id.
 */
import { NextRequest } from 'next/server'

import { handleFalQueue, uidFromRequest } from '@/lib/fal/handleQueue'
import { quoteProduct } from '@/lib/media/priceQuote'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

function jsonError(status: number, message: string) {
  return Response.json({ error: { message } }, { status })
}

async function delegate(request: NextRequest, segments: string[]) {
  if (request.method !== 'POST' || segments.includes('requests')) return handleFalQueue(request, segments)

  const modelOrEndpoint = segments.join('/')
  const canonical = segments.length === 1
  const uid = await uidFromRequest(request)
  if (!uid) return jsonError(401, 'invalid_token')

  let body: Record<string, unknown>
  try {
    const text = await request.text()
    body = (text ? JSON.parse(text) : null) ?? {}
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

  return handleFalQueue(request, quoted.modelId.split('/'), quoted)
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
