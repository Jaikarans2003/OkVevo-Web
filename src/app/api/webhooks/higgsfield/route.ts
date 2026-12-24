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
  finishMediaJob,
} from '@/lib/media/jobs'
import { vendors } from '@/lib/media/vendors'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer())
  const event = await vendors.higgsfield.readWebhook(req.headers, rawBody)
  if (!event.ok) {
    return NextResponse.json({ error: event.error }, { status: event.status })
  }

  const vendorRequestId = event.requestId
  if (!vendorRequestId) return NextResponse.json({ ok: true })

  let job: Awaited<ReturnType<typeof findMediaJobByVendorRequestId>>
  try {
    job = await findMediaJobByVendorRequestId('higgsfield', vendorRequestId)
  } catch (err) {
    // Fail closed on auth above; ack delivery if registry is not migrated yet
    // so HF does not retry-storm. Sweeper covers once media_jobs exists.
    console.error('hf webhook media_jobs lookup failed', err)
    return NextResponse.json({ ok: true, deferred: true })
  }
  if (!job) return NextResponse.json({ ok: true })

  if (job.state !== 'running') {
    return NextResponse.json({ ok: true })
  }

  const won = await claimMediaJobFinalizing(job.id)
  if (!won) return NextResponse.json({ ok: true })

  const status = String(event.failureDetail)
  const ok = event.state === 'success'

  if (event.state === 'pending') {
    await sql`
      update public.media_jobs
         set state = 'running', updated_at = now()
       where id = ${job.id} and state = 'finalizing'
    `
    return NextResponse.json({ ok: true })
  }

  // media_jobs.id === gateway hold id — settleFalJob also copies media-outputs.
  let settled: Awaited<ReturnType<typeof settleFalJob>>
  try {
    settled = ok
      ? await settleFalJob({
          requestId: job.id,
          ok: true,
          payload: event.payload,
        })
      : await settleFalJob({ requestId: job.id, ok: false, failureDetail: status })
  } catch (err) {
    // Not charged or not closed: leave the row for redelivery or the sweeper.
    console.error('hf webhook gateway settle failed', job.id, err)
    return NextResponse.json({ error: 'settle failed' }, { status: 500 })
  }
  if (settled === 'ignored' || settled === 'failed_over') {
    await sql`
      update public.media_jobs
         set state = 'running', updated_at = now()
       where id = ${job.id} and state = 'finalizing' and finalizing_until is null
    `
    return NextResponse.json({ ok: true, [settled]: true })
  }
  if (settled === 'busy') return NextResponse.json({ ok: true, busy: true })
  // Output not saved, nothing charged: ask Higgsfield to deliver again.
  if (settled === 'retry') return NextResponse.json({ error: 'output not saved' }, { status: 500 })

  await finishMediaJob(job, ok, ok ? 'webhook' : `webhook_${status}`)
  return NextResponse.json({ ok: true })
}
