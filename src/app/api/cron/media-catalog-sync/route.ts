/**
 * Hourly catalog sync. Cloud Scheduler → POST Authorization: Bearer CRON_SECRET.
 * Lease-locked; concurrent runs → one no-op (Decision 6).
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { runMediaCatalogSync } from '@/lib/media/catalogSync'

export const runtime = 'nodejs'

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const result = await runMediaCatalogSync()
  return NextResponse.json({ ok: true, ...result })
}
