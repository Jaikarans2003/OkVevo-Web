import { NextRequest, NextResponse } from 'next/server'

import { requireAdmin } from '@/lib/admin/requireAdmin'
import { checkVendorCosts } from '@/lib/media/vendorCosts'

export const runtime = 'nodejs'
export const maxDuration = 60

/** POST /api/admin/cost-check { path? }: ask the vendors now. Stops after 40 s; `leftOver` models wait for the next call. */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, { write: true })
  if (admin instanceof Response) return admin
  const { path } = (await req.json().catch(() => ({}))) as { path?: unknown }
  return NextResponse.json(await checkVendorCosts({ budgetMs: 40_000, ...(typeof path === 'string' && path ? { path } : {}) }))
}
