/**
 * Unauthenticated health check for Cloud Monitoring uptime checks.
 * 200 { ok: true } when the DB answers `select 1` within DB_TIMEOUT_MS,
 * else 503 { ok: false }. Never echo error details — the body is public.
 */
import { NextResponse } from 'next/server'

import { sql } from '@/lib/db/client'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const DB_TIMEOUT_MS = 5_000

export async function GET() {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      sql`select 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('health: db timeout')), DB_TIMEOUT_MS)
      }),
    ])
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('health: db check failed', err)
    return NextResponse.json({ ok: false }, { status: 503 })
  } finally {
    clearTimeout(timer)
  }
}
