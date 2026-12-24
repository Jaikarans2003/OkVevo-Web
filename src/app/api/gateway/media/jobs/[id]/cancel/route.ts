/**
 * Stop a media job. Queued: credits back at once (`state: done`). Started: credits
 * back only when the vendor confirms; otherwise `state: running` and it is
 * delivered and charged as normal.
 */
import { NextRequest, NextResponse } from 'next/server'

import { sql } from '@/lib/db/client'
import { handleCancel, uidFromRequest } from '@/lib/fal/handleQueue'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NOT_FOUND = () => NextResponse.json({ error: { message: 'That job was not found.' } }, { status: 404 })

export async function POST(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const uid = await uidFromRequest(request)
  if (!uid) return invalidTokenResponse()
  const { id } = await ctx.params
  const [job] = await sql<{ state: string }[]>`select state from public.media_jobs where id = ${id} and user_id = ${uid}`
  if (!job) return NOT_FOUND()
  if (job.state === 'completed' || job.state === 'failed') return NextResponse.json({ ok: true, state: 'done' })
  const res = await handleCancel(uid, id)
  return res.status === 404 ? NOT_FOUND() : res
}
