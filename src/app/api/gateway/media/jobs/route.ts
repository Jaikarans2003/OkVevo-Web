/**
 * The caller's media jobs changed after `after`, up to 50, with fresh 15-min file links.
 * Resume with the returned `next` cursor.
 */
import { NextRequest, NextResponse } from 'next/server'

import { uidFromRequest } from '@/lib/fal/handleQueue'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'
import { listJobs } from '@/lib/media/jobRoutes'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const uid = await uidFromRequest(request)
  if (!uid) return invalidTokenResponse()
  const q = request.nextUrl.searchParams
  return NextResponse.json(await listJobs(uid, q.get('after'), Number(q.get('limit') ?? 50)))
}
