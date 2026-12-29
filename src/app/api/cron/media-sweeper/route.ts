/**
 * Cloud Scheduler every minute → POST Authorization: Bearer CRON_SECRET.
 * The media timer (src/lib/media/timer.ts): checks open jobs, finishes or releases
 * them, and stops before the 60 s scheduler deadline.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { runTimer } from '@/lib/media/timer'

export const runtime = 'nodejs'

const BUDGET_MS = 45_000

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const counts = await runTimer({ deadlineMs: Date.now() + BUDGET_MS })
  return NextResponse.json({ ok: true, ...counts })
}
