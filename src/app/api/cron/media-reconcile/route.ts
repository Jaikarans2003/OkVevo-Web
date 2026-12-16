/**
 * Daily Fal usage vs ledger drift (Decision 9). Tagged true-up only when
 * FAL_TAGGED_BILLING_ENABLED. Scaffold: aggregates media_settlements fal_usd
 * for the previous UTC day and alerts when ops wiring compares to Fal usage.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { falServerKey } from '@/lib/fal/client'
import { FAL_TAGGED_BILLING_ENABLED } from '@/lib/media/constants'
import { driftExceedsThreshold, driftPct } from '@/lib/media/reconcileDrift'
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

  let falUsageUsd: number | null = null
  const key = falServerKey()
  if (key) {
    try {
      const start = `${day}T00:00:00Z`
      const endDate = new Date(`${day}T00:00:00Z`)
      endDate.setUTCDate(endDate.getUTCDate() + 1)
      const end = endDate.toISOString()
      const res = await fetch(
        `https://rest.fal.ai/models/usage?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
        {
          headers: { Authorization: `Key ${key}` },
          signal: AbortSignal.timeout(30_000),
          cache: 'no-store',
        }
      )
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as
          | { cost_total?: number; items?: Array<{ cost_total?: number }> }
          | null
        if (typeof json?.cost_total === 'number') {
          falUsageUsd = json.cost_total
        } else if (Array.isArray(json?.items)) {
          falUsageUsd = json.items.reduce((s, it) => s + Number(it.cost_total ?? 0), 0)
        }
      }
    } catch (err) {
      console.error('media-reconcile fal usage fetch failed', err)
    }
  }

  const pct = falUsageUsd != null ? driftPct(ledgerUsd, falUsageUsd) : null
  if (falUsageUsd != null && driftExceedsThreshold(ledgerUsd, falUsageUsd)) {
    await sendOpsAlert(
      {
        severity: 'HIGH',
        condition: 'media-cost-drift',
        id: day,
        text: `media reconcile drift ${((pct ?? 0) * 100).toFixed(1)}% day=${day} ledger=${ledgerUsd} fal=${falUsageUsd}`,
      },
      { nowMs, store: alertStore(sql) }
    )
  }

  return NextResponse.json({
    ok: true,
    day,
    ledgerUsd,
    credits,
    falUsageUsd,
    driftPct: pct,
    taggedBilling: FAL_TAGGED_BILLING_ENABLED,
  })
}
