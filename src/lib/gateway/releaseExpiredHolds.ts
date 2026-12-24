/**
 * Release chat/tavily holds past hold_expires_at. A chat hold with an OpenRouter
 * generation id (a stopped or cut-off reply) is charged what OpenRouter billed
 * for it instead, capped at the hold (the rest absorbed, admin alerted). A bill
 * that can't be read yet is retried for BILL_RETRY_MS, then the hold is released
 * with an admin alert. Replies freed by a resend get their bill recorded and a
 * daily admin total. Cron: POST /api/cron/release-expired-holds every 5 min.
 */
import { sql } from '@/lib/db/client'
import { reconcileCredits, releaseCredits, STOPPED_BILL_WAIT_MS } from '@/lib/gateway/debit'
import { creditsFromUsd } from '@/lib/gateway/pricing'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

const BILL_RETRY_MS = 10 * 60_000

async function generationCostUsd(id: string): Promise<{ usd: number; model: string | null } | null> {
  const key = process.env.OPENROUTER_API_KEY?.trim()
  if (!key) return null
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    const data = ((await res.json()) as { data?: { total_cost?: unknown; model?: unknown } }).data
    const usd = Number(data?.total_cost)
    return usd > 0 ? { usd, model: typeof data?.model === 'string' ? data.model : null } : null
  } catch {
    return null
  }
}

const alert = (condition: string, id: string, text: string, nowMs = Date.now()) =>
  sendOpsAlert({ severity: 'HIGH', condition, id, text }, { nowMs, store: alertStore(sql) })

export async function releaseExpiredHolds(
  now: Date = new Date()
): Promise<{ scanned: number; released: number; charged: number }> {
  const rows = await sql<{ id: string; generation_id: string | null; model: string | null; hold_expires_at: Date }[]>`
    select id, generation_id, coalesce(requested_model, endpoint) as model, hold_expires_at
    from gateway_jobs
    where status = 'reserved'
      and hold_expires_at is not null
      and hold_expires_at < ${now}
    order by hold_expires_at
    limit 200
  `
  let released = 0
  let charged = 0
  for (const row of rows) {
    const bill = row.generation_id ? await generationCostUsd(row.generation_id) : null
    if (bill) {
      const credits = creditsFromUsd(bill.usd)
      const absorbed = await reconcileCredits({
        requestId: row.id,
        actualCredits: credits.credits,
        provider: 'openrouter',
        model: bill.model ?? row.model ?? 'openrouter',
        costUsd: credits.costUsd,
        priceUsd: credits.rawUsd,
        capAtHold: true,
      })
      if (absorbed > 0) await alert('chat-bill-over-hold', row.id, `stopped chat reply billed ${absorbed} credits above its hold; absorbed, user charged the hold`)
      charged += 1
      continue
    }
    if (row.generation_id && now.getTime() - row.hold_expires_at.getTime() < BILL_RETRY_MS) continue
    const ok = await releaseCredits(row.id, {
      from: ['reserved'],
      patch: { releaseReason: 'expired' },
    })
    if (!ok) continue
    released += 1
    if (row.generation_id) await alert('chat-bill-unreadable', row.id, `stopped chat reply released free: no readable OpenRouter bill after ${BILL_RETRY_MS / 60_000} min`)
  }
  await recordResentCosts(now)
  return { scanned: rows.length, released, charged }
}

/** What OpenRouter billed us for replies freed by a resend; one admin alert a day with yesterday's total. */
async function recordResentCosts(now: Date): Promise<void> {
  const freed = await sql<{ id: string; generation_id: string }[]>`
    select id, generation_id from gateway_jobs
     where release_reason = 'resent' and resend_cost_usd is null and generation_id is not null
       and resend_freed_at < ${new Date(now.getTime() - STOPPED_BILL_WAIT_MS)}
       and resend_freed_at > ${new Date(now.getTime() - 864e5)}
     limit 200
  `
  for (const row of freed) {
    const bill = await generationCostUsd(row.generation_id)
    if (bill) await sql`update gateway_jobs set resend_cost_usd = ${bill.usd} where id = ${row.id} and resend_cost_usd is null`
  }
  const today = Date.parse(now.toISOString().slice(0, 10))
  // Wait 30 min into the day so the last replies freed yesterday have a readable bill.
  if (now.getTime() - today < 30 * 60_000) return
  const [day] = await sql<{ n: number; usd: string | null }[]>`
    select count(*)::int as n, sum(resend_cost_usd) as usd from gateway_jobs
     where release_reason = 'resent'
       and resend_freed_at >= ${new Date(today - 864e5)} and resend_freed_at < ${new Date(today)}
  `
  if (!day?.n) return
  await alert('chat-resend-cost', new Date(today - 864e5).toISOString().slice(0, 10),
    `${day.n} chat replies freed by a resend yesterday; OpenRouter billed us $${Number(day.usd ?? 0).toFixed(4)} for them`, now.getTime())
}
