/**
 * Release chat/tavily holds past hold_expires_at. A chat hold with an OpenRouter
 * generation id (a stopped or cut-off reply) is charged what OpenRouter billed
 * for it instead, capped at the hold; with no generation record it is released.
 * Cron: POST /api/cron/release-expired-holds every 5 min.
 */
import { sql } from '@/lib/db/client'
import { reconcileCredits, releaseCredits } from '@/lib/gateway/debit'
import { creditsFromUsd } from '@/lib/gateway/pricing'

async function generationCostUsd(id: string): Promise<{ usd: number; model: string | null } | null> {
  const key = process.env.OPENROUTER_API_KEY?.trim()
  if (!key) return null
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
    })
    if (!res.ok) return null
    const data = ((await res.json()) as { data?: { total_cost?: unknown; model?: unknown } }).data
    const usd = Number(data?.total_cost)
    return usd > 0 ? { usd, model: typeof data?.model === 'string' ? data.model : null } : null
  } catch {
    return null
  }
}

export async function releaseExpiredHolds(
  now: Date = new Date()
): Promise<{ scanned: number; released: number; charged: number }> {
  const rows = await sql<{ id: string; generation_id: string | null; model: string | null }[]>`
    select id, generation_id, coalesce(requested_model, endpoint) as model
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
      await reconcileCredits({
        requestId: row.id,
        actualCredits: credits.credits,
        provider: 'openrouter',
        model: bill.model ?? row.model ?? 'openrouter',
        costUsd: credits.costUsd,
        priceUsd: credits.rawUsd,
      })
      charged += 1
      continue
    }
    const ok = await releaseCredits(row.id, {
      from: ['reserved'],
      patch: { releaseReason: 'expired' },
    })
    if (ok) released += 1
  }
  return { scanned: rows.length, released, charged }
}
