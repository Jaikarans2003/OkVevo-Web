import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'

import { auth } from '@/lib/firebase-admin'
import { QUOTE_TTL_MS } from '@/lib/fal/priceGate'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { creditShortfallFor } from '@/lib/gateway/debit'
import { needsOk } from '@/lib/media/needsOk'
import { quoteProduct } from '@/lib/media/priceQuote'
import { endCustomerRefFromRequest, orgPublicIdFromRequest } from '@/lib/orgs/orgContext'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status })
}

/**
 * Read-only credit quote for canonical model ids (B8).
 * NEVER reserves or debits. `credits` = the hold (v1.0.1 reads it); `credits_min`..`credits_max`
 * = the prices of the vendors that can make it; `settings` = what is priced, defaults included.
 * `upTo` = the hold is a ceiling, not a fixed price (the finished file or the bill decides).
 * `needs_ok` = the user confirms this price first (above a tenth of the plan's month, or a trained character).
 * `affordable` = the caller's wallet covers it (desktop blocks before approval). When it doesn't,
 * `credits_short` carries the Section E reason, amounts and the sentence the app shows unchanged.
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

  const canonical = typeof body.model === 'string' && body.model.trim() !== ''
  const quoted = await quoteProduct({ modelOrEndpoint, args, runId, uid, canonical })
  if ('error' in quoted) {
    return quoted.body ? NextResponse.json(quoted.body, { status: quoted.status }) : jsonError(quoted.status, quoted.error)
  }

  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
  const payer = {
    uid,
    credits: quoted.holdCredits,
    orgPublicId: orgPublicIdFromRequest(request),
    endCustomerRef: endCustomerRefFromRequest(request),
  }
  const [short, needs_ok] = await Promise.all([creditShortfallFor(payer), needsOk({ ...payer, always: quoted.alwaysAsk })])
  return NextResponse.json({
    credits: quoted.holdCredits,
    credits_min: quoted.creditsMin,
    credits_max: quoted.creditsMax,
    settings: quoted.settings,
    message: quoted.message,
    affordable: short === null,
    credits_short: short,
    upTo: quoted.candidates.some((c) => c.upTo === true),
    needs_ok,
    snapshotId: randomUUID(),
    expiresAt,
    model: quoted.modelId,
  })
}
