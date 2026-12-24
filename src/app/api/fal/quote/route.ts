import { NextRequest, NextResponse } from 'next/server'

import { auth } from '@/lib/firebase-admin'
import { randomUUID } from 'node:crypto'

import { isMeterableEndpoint } from '@/lib/media/meterable'
import { getEndpointPricing } from '@/lib/fal/client'
import { meterRawUsd } from '@/lib/fal/handleQueue'
import { MediaResolveError, resolveMediaArgs } from '@/lib/fal/mediaResolve'
import { QUOTE_TTL_MS } from '@/lib/fal/priceGate'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { legacyMediaCredits } from '@/lib/media/jobs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status })
}

/**
 * Read-only credit quote for the approval gate. Same meterRawUsd + legacyMediaCredits
 * as submit (live Fal estimate × media_pricing_settings markup). NEVER reserves or debits.
 */
export async function POST(request: NextRequest) {
  const token = gatewayIdToken(request)
  if (!token) return jsonError(401, 'invalid_token')
  let uid: string
  try {
    uid = (await auth.verifyIdToken(token)).uid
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
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
  if (!endpoint) return jsonError(400, 'missing endpoint')
  if (!(await isMeterableEndpoint(endpoint))) {
    return jsonError(400, `Fal endpoint is not meterable on the OkVevo gateway: ${endpoint}`)
  }
  const args =
    body.args && typeof body.args === 'object' && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {}

  const pricing = await getEndpointPricing(endpoint)
  if (!pricing) return jsonError(502, 'Fal pricing unavailable')

  let media
  try {
    media = (await resolveMediaArgs(endpoint, args, uid)).media
  } catch (err) {
    if (err instanceof MediaResolveError) return jsonError(400, err.message)
    throw err
  }

  let rawUsd: number
  try {
    rawUsd = await meterRawUsd({
      endpoint,
      unit: pricing.unit,
      unitPrice: pricing.unitPrice,
      args,
      media,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'cannot meter this request'
    return jsonError(400, msg)
  }

  const { credits } = await legacyMediaCredits(rawUsd)
  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
  return NextResponse.json({
    credits,
    unit: pricing.unit,
    unitPrice: pricing.unitPrice,
    snapshotId: randomUUID(),
    expiresAt,
    estimate: true,
  })
}
