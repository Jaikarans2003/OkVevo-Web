/**
 * Live price sync every 10 min (Decision 19). Cloud Scheduler → POST
 * Authorization: Bearer CRON_SECRET. Own lease row; concurrent runs → one no-op.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { runMediaPriceSync } from '@/lib/media/priceSync'

export const runtime = 'nodejs'
export const maxDuration = 60

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const result = await runMediaPriceSync()
  return NextResponse.json({ ok: true, ...result })
}
