import { NextRequest, NextResponse } from 'next/server'

import { notFound, requireAdmin } from '@/lib/admin/requireAdmin'
import { listTable, tableCsv } from '@/lib/admin/tables'

export const runtime = 'nodejs'

/** GET /api/admin/lists/:name: one page of a table, or all of it with `csv=1`. Site admins only. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ name: string }> }) {
  const admin = await requireAdmin(req)
  if (admin instanceof Response) return admin
  const { name } = await ctx.params
  const q = req.nextUrl.searchParams
  const csv = q.get('csv') === '1'
  const list = await listTable(name, q, csv)
  if (!list) return notFound()
  if (!csv) return NextResponse.json(list)
  return new NextResponse(tableCsv(list), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="okvevo-${name}.csv"`, 'cache-control': 'no-store' },
  })
}
