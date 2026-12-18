import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'

import { sql } from '@/lib/db/client'
import { getBillingById } from '@/lib/db/wallet'
import { auth } from '@/lib/firebase-admin'
import { QUOTE_TTL_MS } from '@/lib/fal/priceGate'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { readBalances } from '@/lib/gateway/debit'
import { applyReserve } from '@/lib/gateway/reserve'
import { quoteMediaModel } from '@/lib/media/quote'
import { computeCreditLimit } from '@/lib/orgs/creditLimit'
import {
  endCustomerRefFromRequest,
  orgPublicIdFromRequest,
  resolvePayingWallet,
} from '@/lib/orgs/orgContext'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status })
}

/** Same bucket rule the hold uses (applyReserve); false when no paying wallet. */
async function canAfford(request: NextRequest, uid: string, credits: number): Promise<boolean> {
  const paying = await resolvePayingWallet(sql, {
    userId: uid,
    orgPublicId: orgPublicIdFromRequest(request),
    endCustomerRef: endCustomerRefFromRequest(request),
  })
  if (!paying.ok) return false
  const billing = await getBillingById(sql, paying.billingAccountId)
  if (!billing) return false
  const creditLimit = await computeCreditLimit(sql, billing.id)
  return applyReserve(readBalances(billing), undefined, credits, uid, 'fal', creditLimit).ok
}

/**
 * Read-only credit quote for canonical model ids (B8).
 * NEVER reserves or debits. `credits` = the hold: one number, no range.
 * `affordable` = the caller's wallet covers it (desktop blocks before approval).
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
  const quoted = await quoteMediaModel({ modelOrEndpoint, args, runId, canonical })
  if ('error' in quoted) return jsonError(quoted.status, quoted.error)

  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
  return NextResponse.json({
    credits: quoted.holdCredits,
    affordable: await canAfford(request, uid, quoted.holdCredits),
    snapshotId: randomUUID(),
    expiresAt,
    model: quoted.modelId,
  })
}
