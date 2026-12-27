import { NextRequest, NextResponse } from 'next/server'

import { adminModels, switchModels } from '@/lib/admin/models'
import { requireAdmin } from '@/lib/admin/requireAdmin'
import { withEditErrors } from '@/lib/admin/editReply'

export const runtime = 'nodejs'

export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req)
  return admin instanceof Response ? admin : NextResponse.json(await adminModels())
}

/** POST /api/admin/models { ids, on }: switch vendor models on or off. */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, { write: true })
  if (admin instanceof Response) return admin
  return withEditErrors(async () => {
    const body = (await req.json()) as { ids?: unknown; on?: unknown }
    return { changed: await switchModels(body.ids, body.on, admin.email) }
  })
}
