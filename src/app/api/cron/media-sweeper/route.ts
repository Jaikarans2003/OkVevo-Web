/**
 * Cloud Scheduler every 10 min → POST Authorization: Bearer CRON_SECRET.
 * Open media_jobs older than 15 min: claim finalizing (idempotent vs webhook).
 * Fal poll uses status_url stored on the job payload when present; otherwise
 * leaves the row for the next pass (submit path must stamp status_url).
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { falQueueGet } from '@/lib/fal/client'
import { settleFalJob } from '@/lib/fal/handleQueue'
import { sql } from '@/lib/db/client'
import {
  claimMediaJobFinalizing,
  insertMediaSettlement,
  listStaleOpenMediaJobs,
  markMediaJobTerminal,
} from '@/lib/media/jobs'

export const runtime = 'nodejs'

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

type JobPayload = { status_url?: string }

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const stale = await listStaleOpenMediaJobs(15 * 60_000)
  let claimed = 0
  let settled = 0
  let failed = 0
  let skipped = 0

  for (const job of stale) {
    if (job.state !== 'running') continue
    const won = await claimMediaJobFinalizing(job.id)
    if (!won) continue
    claimed += 1

    const rows = await sql<{ payload: JobPayload | null }[]>`
      select payload from public.media_jobs where id = ${job.id}
    `
    const statusUrl = rows[0]?.payload?.status_url
    if (job.vendor === 'fal' && job.vendor_request_id && statusUrl) {
      try {
        const res = await falQueueGet(statusUrl)
        const body = (res.json ?? {}) as { status?: string }
        const falStatus = String(body.status ?? '').toUpperCase()
        const ok = falStatus === 'COMPLETED' || falStatus === 'OK'
        const terminal = ok || falStatus === 'FAILED' || falStatus === 'ERROR'
        if (!terminal) {
          // Still in flight — roll back to running for another pass.
          await sql`
            update public.media_jobs
               set state = 'running', updated_at = now()
             where id = ${job.id} and state = 'finalizing'
          `
          skipped += 1
          continue
        }
        await settleFalJob({
          requestId: job.vendor_request_id,
          ok,
          payload: res.json,
        })
        const credits = ok ? (job.held_credits ?? job.approved_credits ?? 0) : 0
        await insertMediaSettlement({
          runId: job.run_id,
          jobId: job.id,
          credits,
          kind: ok ? 'sweeper' : 'sweeper_fail',
        })
        await markMediaJobTerminal(job.id, ok ? 'completed' : 'failed', credits)
        if (ok) settled += 1
        else failed += 1
      } catch (err) {
        console.error('media-sweeper fal poll failed', job.id, err)
        await sql`
          update public.media_jobs
             set state = 'running', updated_at = now()
           where id = ${job.id} and state = 'finalizing'
        `
        skipped += 1
      }
    } else {
      await sql`
        update public.media_jobs
           set state = 'running', updated_at = now()
         where id = ${job.id} and state = 'finalizing'
      `
      skipped += 1
    }
  }

  return NextResponse.json({
    ok: true,
    stale: stale.length,
    claimed,
    settled,
    failed,
    skipped,
  })
}
