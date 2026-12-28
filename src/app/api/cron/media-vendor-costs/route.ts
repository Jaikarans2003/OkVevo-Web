/**
 * What the vendors charge now, every 6 hours, for /admin. Changes no price. Cloud Scheduler → POST
 * Authorization: Bearer CRON_SECRET. Models that did not fit in the time are first in the next run.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { checkVendorCosts } from '@/lib/media/vendorCosts'

export const runtime = 'nodejs'
export const maxDuration = 300

export async function POST(request: NextRequest) {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  if (!secret || token !== secret) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return NextResponse.json({ ok: true, ...(await checkVendorCosts()) })
}
