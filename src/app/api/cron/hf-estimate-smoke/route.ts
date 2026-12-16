/**
 * One-shot Higgsfield /estimate smoke (counts toward $5 HF cap).
 * POST Authorization: Bearer CRON_SECRET
 * Returns only { ok, usd } — never echoes credentials.
 */
import { NextRequest, NextResponse } from 'next/server'

import { env } from '@/config/env'
import { estimateHiggsfieldDetailed, higgsfieldConfigured } from '@/lib/media/higgsfieldClient'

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

  const estimated = await estimateHiggsfieldDetailed('higgsfield-ai/soul/v2/standard', {
    prompt: 'OkVevo estimate smoke',
  })
  if (!estimated.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: 'estimate_failed',
        reason: estimated.reason,
        vendorStatus: estimated.status,
        path: 'higgsfield-ai/soul/v2/standard',
        keyIdLen: (process.env.HF_API_KEY_ID ?? '').trim().length,
        keySecretLen: (process.env.HF_API_KEY_SECRET ?? '').trim().length,
      },
      { status: 502 }
    )
  }
  return NextResponse.json({
    ok: true,
    usd: estimated.usd,
    path: 'higgsfield-ai/soul/v2/standard',
  })
}
