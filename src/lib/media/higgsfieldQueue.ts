/**
 * Higgsfield media submit (B5/B8).
 * Reuses Fal hold ledger (provider='fal') for credits; stamps media_jobs as higgsfield.
 */
import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'

import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { getJob } from '@/lib/db/wallet'
import { auth } from '@/lib/firebase-admin'
import { creditsFromUsd, MARGIN } from '@/lib/gateway/pricing'
import { gatewayIdToken } from '@/lib/gateway/auth'
import {
  commitFalSubmitted,
  IdempotencyConflictError,
  InsufficientCreditsError,
  OrgAccessDeniedError,
  PlanNotActiveError,
  peekFalRun,
  releaseCredits,
  reserveFalRun,
} from '@/lib/gateway/debit'
import {
  endCustomerRefFromRequest,
  orgPublicIdFromRequest,
} from '@/lib/orgs/orgContext'
import { claimQueuedToDispatching } from '@/lib/fal/dispatch'
import { QueueFullError } from '@/lib/fal/falQueue'
import { clientRequestHash } from '@/lib/fal/idempotency'
import { MAX_JOB_CREDITS, submitPriceGate } from '@/lib/fal/priceGate'

import { estimateHiggsfield, submitHiggsfield } from './higgsfieldClient'
import { insertMediaJobRunning } from './jobs'
import { quoteMediaModel } from './quote'

function jsonError(status: number, message: string) {
  return NextResponse.json({ error: { message } }, { status })
}

export async function handleHiggsfieldMediaSubmit(
  request: NextRequest,
  opts: {
    modelId: string
    restModelPath: string
    body: Record<string, unknown>
  }
): Promise<Response> {
  const token = gatewayIdToken(request)
  if (!token) return jsonError(401, 'invalid_token')
  let uid: string
  let email: string | null = null
  let emailVerified = false
  try {
    const decoded = await auth.verifyIdToken(token)
    uid = decoded.uid
    email = typeof decoded.email === 'string' ? decoded.email : null
    emailVerified = decoded.email_verified === true
  } catch {
    return jsonError(401, 'invalid_token')
  }

  const args = opts.body
  const runId =
    (typeof args.run_id === 'string' && args.run_id.trim()) ||
    (typeof args.runId === 'string' && args.runId.trim()) ||
    ''
  if (!runId) return jsonError(400, 'run_id is required for every metered submit')

  const approved =
    typeof args.approved_credits === 'number'
      ? args.approved_credits
      : typeof args.approvedCredits === 'number'
        ? args.approvedCredits
        : null

  const estimated = await estimateHiggsfield(opts.restModelPath, args)
  if (!estimated) return jsonError(502, 'Higgsfield pricing unavailable')
  const rawUsd = estimated.usd
  const creditQuote = creditsFromUsd(rawUsd * MARGIN).credits
  if (!(creditQuote > 0)) return jsonError(400, 'unpriced Higgsfield request')
  if (creditQuote > MAX_JOB_CREDITS) {
    return jsonError(400, `job exceeds MAX_JOB_CREDITS (${MAX_JOB_CREDITS})`)
  }
  const gate = submitPriceGate(creditQuote, approved, runId, approved != null)
  if (gate === 'price_exceeded') {
    return jsonError(409, 'price is higher than the approved estimate; confirm again')
  }
  if (gate === 'approved_required') {
    return jsonError(400, 'approved_credits is required')
  }

  const bodyHash = clientRequestHash(`hf:${opts.restModelPath}`, args)
  const peeked = await peekFalRun(uid, runId, bodyHash)
  if (peeked.action === 'conflict') return jsonError(409, 'idempotency conflict')
  if (peeked.action === 'replay' && peeked.holdId) {
    return NextResponse.json({
      request_id: peeked.falRequestId || peeked.holdId,
      status: 'IN_PROGRESS',
      status_url: `${env.siteUrl}/api/gateway/media/queue/${opts.modelId}/requests/${peeked.holdId}/status`,
    })
  }

  let reserved: Awaited<ReturnType<typeof reserveFalRun>>
  try {
    reserved = await reserveFalRun({
      uid,
      runId,
      bodyHash,
      estimatedCredits: creditQuote,
      orgPublicId: orgPublicIdFromRequest(request),
      endCustomerRef: endCustomerRefFromRequest(request),
      email,
      emailVerified,
      extra: {
        endpoint: opts.restModelPath,
        requestedModel: opts.modelId,
        falBody: args,
        reservedFalUsd: rawUsd * MARGIN,
        mediaVendor: 'higgsfield',
      },
    })
  } catch (err) {
    if (err instanceof InsufficientCreditsError) return jsonError(402, 'insufficient credits')
    if (err instanceof PlanNotActiveError) return jsonError(403, 'plan not active')
    if (err instanceof OrgAccessDeniedError) return jsonError(403, err.message)
    if (err instanceof QueueFullError) return jsonError(429, 'queue full')
    if (err instanceof IdempotencyConflictError) return jsonError(409, 'idempotency conflict')
    throw err
  }

  const holdId = reserved.holdId
  if (reserved.kind === 'replay' || reserved.kind === 'unknown') {
    return jsonError(202, 'submit outcome unknown; hold kept, not resubmitted')
  }
  if (reserved.placement === 'queued') {
    return NextResponse.json({
      request_id: holdId,
      status: 'IN_QUEUE',
      status_url: `${env.siteUrl}/api/gateway/media/queue/${opts.modelId}/requests/${holdId}/status`,
    })
  }

  const ready = await claimQueuedToDispatching(uid, runId, holdId)
  if (!ready) {
    return NextResponse.json({
      request_id: holdId,
      status: 'IN_QUEUE',
      status_url: `${env.siteUrl}/api/gateway/media/queue/${opts.modelId}/requests/${holdId}/status`,
    })
  }

  const submitted = await submitHiggsfield(opts.restModelPath, args)
  if (!submitted) {
    await releaseCredits(holdId, {
      from: ['dispatching'],
      patch: { releaseReason: 'hf_not_accepted', clientMessage: 'Higgsfield submit failed' },
    })
    return jsonError(502, 'Higgsfield submit failed')
  }

  const committed = await commitFalSubmitted({
    holdId,
    uid,
    runId,
    falRequestId: submitted.request_id,
    falStatusUrl: submitted.status_url,
    falResponseUrl: submitted.status_url,
    falCancelUrl: submitted.cancel_url,
  })
  if (!committed.ok) {
    try {
      await fetch(submitted.cancel_url, { method: 'POST' }).catch(() => null)
    } catch {
      /* ignore */
    }
    return jsonError(499, 'cancelled')
  }

  try {
    const jobRow = await getJob(sql, holdId)
    const billingAccountId =
      typeof jobRow?.billingAccountId === 'string' ? jobRow.billingAccountId : null
    if (billingAccountId) {
      await insertMediaJobRunning({
        id: holdId,
        runId,
        userId: uid,
        billingAccountId,
        modelId: opts.modelId,
        vendor: 'higgsfield',
        vendorRequestId: submitted.request_id,
        approvedCredits: creditQuote,
        heldCredits: creditQuote,
        payload: {
          status_url: submitted.status_url,
          cancel_url: submitted.cancel_url,
          endpoint: opts.restModelPath,
        },
      })
    }
  } catch (err) {
    console.error('media_jobs insert after hf submit failed', holdId, err)
  }

  return NextResponse.json({
    request_id: holdId,
    vendor_request_id: submitted.request_id,
    status: 'IN_QUEUE',
    status_url: `${env.siteUrl}/api/gateway/media/queue/${opts.modelId}/requests/${holdId}/status`,
    cancel_url: submitted.cancel_url,
    id: holdId || randomUUID(),
  })
}

/** When quote prefers Higgsfield, submit via HF; otherwise null (caller uses Fal). */
export async function tryHiggsfieldMediaQueue(
  request: NextRequest,
  modelOrEndpoint: string,
  body: Record<string, unknown>
): Promise<Response | null> {
  const runId =
    (typeof body.run_id === 'string' && body.run_id.trim()) ||
    (typeof body.runId === 'string' && body.runId.trim()) ||
    randomUUID()
  const quoted = await quoteMediaModel({
    modelOrEndpoint,
    args: body,
    runId,
  })
  if ('error' in quoted) return null
  if (quoted.chosen.vendor !== 'higgsfield') return null
  return handleHiggsfieldMediaSubmit(request, {
    modelId: quoted.modelId,
    restModelPath: quoted.chosen.vendorModelId,
    body: { ...body, run_id: runId },
  })
}
