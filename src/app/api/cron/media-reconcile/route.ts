/**
 * Daily Fal usage vs ledger drift (Decision 9). Tagged true-up only when
 * FAL_TAGGED_BILLING_ENABLED. Scaffold: aggregates media_settlements fal_usd
 * for the previous UTC day and alerts when ops wiring compares to Fal usage.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { FAL_TAGGED_BILLING_ENABLED } from '@/lib/media/constants'
import { sendOpsAlert, utcDay } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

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

  const nowMs = Date.now()
  const day = utcDay(nowMs - 86_400_000) // previous UTC day
  const rows = await sql<{ fal_usd: string | null; credits: number }[]>`
    select fal_usd, credits
    from public.media_settlements
    where created_at >= ${day}::date
      and created_at < (${day}::date + interval '1 day')
  `
  let ledgerUsd = 0
  let credits = 0
  for (const row of rows) {
    ledgerUsd += Number(row.fal_usd ?? 0)
    credits += Number(row.credits ?? 0)
  }

  // Live Fal usage comparison requires FAL billing key + usage API window —
  // wired when smoke budget is available. Drift alert placeholder when empty.
  const falUsageUsd: number | null = null
  let driftPct: number | null = null
  if (falUsageUsd != null && falUsageUsd > 0) {
    driftPct = Math.abs(falUsageUsd - ledgerUsd) / falUsageUsd
    if (driftPct > 0.05) {
      await sendOpsAlert(
        {
          severity: 'HIGH',
          condition: 'media-cost-drift',
          id: day,
          text: `media reconcile drift ${(driftPct * 100).toFixed(1)}% day=${day} ledger=${ledgerUsd} fal=${falUsageUsd}`,
        },
        { nowMs, store: alertStore(sql) }
      )
    }
  }

  return NextResponse.json({
    ok: true,
    day,
    ledgerUsd,
    credits,
    falUsageUsd,
    driftPct,
    taggedBilling: FAL_TAGGED_BILLING_ENABLED,
  })
}
