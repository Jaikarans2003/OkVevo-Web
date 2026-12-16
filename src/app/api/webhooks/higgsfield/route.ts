/**
 * Higgsfield Standard Webhooks receiver (B7).
 * Completes media_jobs via claim-finalizing + unique settlement.
 * Requires HF_WEBHOOK_SECRET (whsec_…) at runtime.
 */
import { NextRequest, NextResponse } from 'next/server'

import { sql } from '@/lib/db/client'
import { settleFalJob } from '@/lib/fal/handleQueue'
import {
  claimMediaJobFinalizing,
  findMediaJobByVendorRequestId,
  insertMediaSettlement,
  markMediaJobTerminal,
} from '@/lib/media/jobs'
import { copyVendorOutputToStorage, extractOutputUrls } from '@/lib/media/outputStorage'
import { verifyHiggsfieldWebhook } from '@/lib/media/verifyHiggsfieldWebhook'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer())
  const auth = verifyHiggsfieldWebhook(
    {
      id: req.headers.get('webhook-id'),
      timestamp: req.headers.get('webhook-timestamp'),
      signature: req.headers.get('webhook-signature'),
    },
    rawBody
  )
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  let event: {
    request_id?: string
    status?: string
    error?: string | null
    payload?: unknown
  }
  try {
    event = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const vendorRequestId = event.request_id?.trim() || ''
  if (!vendorRequestId) return NextResponse.json({ ok: true })

  const job = await findMediaJobByVendorRequestId('higgsfield', vendorRequestId)
  if (!job) return NextResponse.json({ ok: true })

  if (job.state !== 'running') {
    return NextResponse.json({ ok: true })
  }

  const won = await claimMediaJobFinalizing(job.id)
  if (!won) return NextResponse.json({ ok: true })

  const status = String(event.status ?? '').toLowerCase()
  const ok = status === 'completed'
  const failed = status === 'failed' || status === 'nsfw' || status === 'canceled'

  if (!ok && !failed) {
    await sql`
      update public.media_jobs
         set state = 'running', updated_at = now()
       where id = ${job.id} and state = 'finalizing'
    `
    return NextResponse.json({ ok: true })
  }

  const credits = ok ? (job.held_credits ?? job.approved_credits ?? 0) : 0
  // media_jobs.id === gateway hold id — settle ledger + copy outputs.
  try {
    if (ok) {
      await settleFalJob({
        requestId: job.id,
        ok: true,
        payload: event.payload,
      })
    } else {
      await settleFalJob({ requestId: job.id, ok: false })
    }
  } catch (err) {
    console.error('hf webhook gateway settle failed', job.id, err)
  }

  if (ok && event.payload) {
    try {
      const urls = extractOutputUrls(event.payload)
      for (let i = 0; i < urls.length; i++) {
        await copyVendorOutputToStorage({
          runId: job.run_id,
          sourceUrl: urls[i]!,
          index: i,
        })
      }
    } catch (err) {
      console.error('hf webhook media copy failed', job.id, err)
    }
  }

  await insertMediaSettlement({
    runId: job.run_id,
    jobId: job.id,
    credits,
    kind: ok ? 'webhook' : `webhook_${status}`,
  })
  await markMediaJobTerminal(job.id, ok ? 'completed' : 'failed', credits)
  return NextResponse.json({ ok: true })
}
