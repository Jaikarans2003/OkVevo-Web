import { NextRequest } from 'next/server'

import { withEditErrors } from '@/lib/admin/editReply'
import { changePrices, readEdit } from '@/lib/admin/models'
import { requireAdmin } from '@/lib/admin/requireAdmin'

export const runtime = 'nodejs'

/** GET /api/admin/prices?edit=<json>: what this edit would do. Saves nothing. */
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req)
  if (admin instanceof Response) return admin
  return withEditErrors(async () => ({ changes: await changePrices(readEdit(JSON.parse(req.nextUrl.searchParams.get('edit') ?? '{}'))) }))
}

/** POST /api/admin/prices: the same edit, saved as new price lines with the admin's e-mail. */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, { write: true })
  if (admin instanceof Response) return admin
  return withEditErrors(async () => ({ changes: await changePrices(readEdit(await req.json()), admin.email) }))
}
