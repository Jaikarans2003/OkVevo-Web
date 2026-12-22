/**
 * Higgsfield /estimate on every higgsfield-map.json entry (free; no generation).
 * POST Authorization: Bearer CRON_SECRET
 * Returns per-entry { mcp_id, ok, usd | reason } — never echoes credentials.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { estimateHiggsfieldDetailed, higgsfieldConfigured } from '@/lib/media/higgsfieldClient'
import higgsfieldMap from '@/lib/media/higgsfield-map.json'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1]
  return Boolean(secret && token && token === secret)
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!higgsfieldConfigured()) {
    return NextResponse.json(
      { ok: false, error: 'hf_keys_missing_at_runtime' },
      { status: 503 }
    )
  }

  const results = await Promise.all(
    higgsfieldMap.map(async (entry) => {
      if (!entry.rest_model_path) {
        return { mcp_id: entry.mcp_id, ok: false, reason: entry.hidden_reason ?? 'no_rest_path' }
      }
      const estimated = await estimateHiggsfieldDetailed(entry.rest_model_path, {
        prompt: 'OkVevo estimate smoke',
      })
      return estimated.ok
        ? { mcp_id: entry.mcp_id, ok: true, usd: estimated.usd }
        : { mcp_id: entry.mcp_id, ok: false, reason: estimated.reason, vendorStatus: estimated.status }
    })
  )
  const failures = results.filter((r) => !r.ok)
  return NextResponse.json({ ok: failures.length === 0, results, failures })
}
