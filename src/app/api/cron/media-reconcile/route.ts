/**
 * Daily Fal usage vs ledger drift (Decision 9): aggregates media_settlements
 * fal_usd for the previous UTC day. Also flags manual costs older than 30
 * days, lists every manual_estimate row (r6) and new needs_price models. No tagged true-up.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { falServerKey } from '@/lib/fal/client'
import {
  driftExceedsThreshold,
  driftPct,
  manualCostReport,
  needsPriceAlert,
  type ManualCostRow,
} from '@/lib/media/reconcileDrift'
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

  const manual = manualCostReport(
    await sql<ManualCostRow[]>`
      select vendor, model_path, tier_key, cost_usd::float8 as cost_usd, source, valid_from
        from public.media_vendor_cost_overrides
       where valid_to is null
       order by vendor, model_path, tier_key
    `,
    nowMs
  )
  for (const [condition, list, what] of [
    ['media-manual-cost-stale', manual.stale, 'manual costs older than 30 days'],
    ['media-manual-estimate', manual.estimates, 'manual_estimate costs to replace with exact prices'],
  ] as const) {
    if (list.length === 0) continue
    await sendOpsAlert(
      { severity: 'INFO', condition, id: day, text: `${list.length} ${what}: ${list.join('; ')}` },
      { nowMs, store: alertStore(sql) }
    )
  }

  const needsPrice = needsPriceAlert(
    await sql<{ id: string; created_at: Date }[]>`
      select id, created_at from public.media_models
       where status = 'hidden' and hidden_reason = 'needs_price'
       order by id
    `,
    nowMs
  )
  if (needsPrice) {
    await sendOpsAlert(
      { severity: 'INFO', condition: 'media-needs-price', id: day, text: needsPrice },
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
    staleManual: manual.stale,
    manualEstimates: manual.estimates,
  })
}
