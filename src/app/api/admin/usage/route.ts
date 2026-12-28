import { NextRequest, NextResponse } from 'next/server'

import { creditsPerDay } from '@/lib/admin/overview'
import { requireAdmin } from '@/lib/admin/requireAdmin'

export const runtime = 'nodejs'

/** GET /api/admin/usage?user_id= or ?org_id=: credits per day, for the side panels. */
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req)
  if (admin instanceof Response) return admin
  const q = req.nextUrl.searchParams
  return NextResponse.json({ days: await creditsPerDay({ userId: q.get('user_id'), orgId: q.get('org_id'), days: Number(q.get('days')) || 30 }) })
}
