import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'

import { auth } from '@/lib/firebase-admin'
import { QUOTE_TTL_MS } from '@/lib/fal/priceGate'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { quoteMediaModel } from '@/lib/media/quote'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status })
}

/**
 * Read-only credit quote for canonical model ids (B8).
 * NEVER reserves or debits. Shape compatible with /api/fal/quote.
 */
export async function POST(request: NextRequest) {
  const token = gatewayIdToken(request)
  if (!token) return jsonError(401, 'invalid_token')
  try {
    await auth.verifyIdToken(token)
  } catch {
    return jsonError(401, 'invalid_token')
  }

  let body: Record<string, unknown>
  try {
    const text = await request.text()
    body = text ? JSON.parse(text) : {}
  } catch {
    return jsonError(400, 'invalid json')
  }

  const modelOrEndpoint =
    (typeof body.model === 'string' && body.model.trim()) ||
    (typeof body.endpoint === 'string' && body.endpoint.trim()) ||
    ''
  if (!modelOrEndpoint) return jsonError(400, 'missing model')

  const args =
    body.args && typeof body.args === 'object' && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {}

  const runId =
    (typeof body.run_id === 'string' && body.run_id.trim()) ||
    (typeof body.runId === 'string' && body.runId.trim()) ||
    randomUUID()

  const quoted = await quoteMediaModel({ modelOrEndpoint, args, runId })
  if ('error' in quoted) return jsonError(quoted.status, quoted.error)

  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
  return NextResponse.json({
    credits: quoted.credits,
    unit: quoted.unit,
    unitPrice: quoted.unitPrice,
    snapshotId: randomUUID(),
    expiresAt,
    estimate: quoted.estimate,
    model: quoted.modelId,
    chosen: quoted.chosen,
  })
}
