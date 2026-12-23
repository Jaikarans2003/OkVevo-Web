/**
 * Cloud Scheduler every 10 min → POST Authorization: Bearer CRON_SECRET.
 * Open media_jobs older than 15 min: claim finalizing (idempotent vs webhook).
 * Fal/HF poll uses status_url on the job payload when present.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { falQueueGet } from '@/lib/fal/client'
import { settleFalJob } from '@/lib/fal/handleQueue'
import { sql } from '@/lib/db/client'
import { higgsfieldStatus } from '@/lib/media/higgsfieldClient'
import {
  claimMediaJobFinalizing,
  finishMediaJob,
  listStaleOpenMediaJobs,
} from '@/lib/media/jobs'

export const runtime = 'nodejs'

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

type JobPayload = { status_url?: string }

async function rollbackRunning(jobId: string): Promise<void> {
  await sql`
    update public.media_jobs
       set state = 'running', updated_at = now()
     where id = ${jobId} and state = 'finalizing'
  `
}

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

    // Rows written before the sql.json fix hold the payload as a JSON string.
    const rows = await sql<{ payload: JobPayload | null }[]>`
      select case when jsonb_typeof(payload) = 'string' then (payload #>> '{}')::jsonb else payload end as payload
        from public.media_jobs where id = ${job.id}
    `
    const statusUrl = rows[0]?.payload?.status_url
    if (!statusUrl || !job.vendor_request_id) {
      await rollbackRunning(job.id)
      skipped += 1
      continue
    }

    try {
      let ok = false
      let terminal = false
      let payload: unknown

      if (job.vendor === 'fal') {
        const res = await falQueueGet(statusUrl)
        payload = res.json
        const st = res.json as { status?: string; response_url?: string } | null
        const falStatus = String(st?.status ?? '').toUpperCase()
        ok = falStatus === 'COMPLETED' || falStatus === 'OK'
        terminal = ok || falStatus === 'FAILED' || falStatus === 'ERROR'
        // The status reply has no file; the result lives at response_url.
        if (ok) {
          if (!st?.response_url) throw new Error('fal status has no response_url')
          const got = await falQueueGet(st.response_url)
          if (got.status < 200 || got.status >= 300) throw new Error(`fal response ${got.status}`)
          payload = got.json
        }
      } else if (job.vendor === 'higgsfield') {
        const st = await higgsfieldStatus(statusUrl)
        payload = st?.json
        const status = String(st?.status ?? '').toLowerCase()
        ok = status === 'completed'
        terminal =
          ok || status === 'failed' || status === 'nsfw' || status === 'canceled'
      } else {
        await rollbackRunning(job.id)
        skipped += 1
        continue
      }

      if (!terminal) {
        await rollbackRunning(job.id)
        skipped += 1
        continue
      }

      // Fal webhook/settle keys on vendor request id (alias). HF stamps hold as media_jobs.id.
      const settleId = job.vendor === 'higgsfield' ? job.id : job.vendor_request_id
      const outcome = await settleFalJob({
        requestId: settleId,
        ok,
        payload: ok ? payload : undefined,
        failureDetail: ok ? undefined : payload,
      })
      if (outcome === 'ignored' || outcome === 'failed_over') {
        await rollbackRunning(job.id)
        skipped += 1
        continue
      }
      await finishMediaJob(job, ok, ok ? 'sweeper' : 'sweeper_fail')
      if (ok) settled += 1
      else failed += 1
    } catch (err) {
      console.error('media-sweeper poll failed', job.id, job.vendor, err)
      await rollbackRunning(job.id)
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
