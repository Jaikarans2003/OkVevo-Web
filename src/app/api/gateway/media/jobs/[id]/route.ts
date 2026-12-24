/**
 * One media job. `?wait=25` holds the call until the job finishes (or 25 s),
 * finishing it here when the vendor's result is waiting; otherwise `poll_after_s`.
 */
import { NextRequest, NextResponse } from 'next/server'

import { uidFromRequest } from '@/lib/fal/handleQueue'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'
import { waitJob } from '@/lib/media/jobRoutes'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NOT_FOUND = () => NextResponse.json({ error: { message: 'That job was not found.' } }, { status: 404 })

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const uid = await uidFromRequest(request)
  if (!uid) return invalidTokenResponse()
  const { id } = await ctx.params
  const job = await waitJob(uid, id, Number(request.nextUrl.searchParams.get('wait') ?? 0))
  return job ? NextResponse.json(job) : NOT_FOUND()
}
