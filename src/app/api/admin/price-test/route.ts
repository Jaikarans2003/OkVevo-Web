import { NextRequest } from 'next/server'

import { withEditErrors } from '@/lib/admin/editReply'
import { testPrice } from '@/lib/admin/models'
import { requireAdmin } from '@/lib/admin/requireAdmin'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/admin/price-test?id=&settings=<json>&seconds=&width=&height=&live=1: what one job costs. Changes nothing. */
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req)
  if (admin instanceof Response) return admin
  const q = req.nextUrl.searchParams
  const n = (k: string) => {
    const v = Number(q.get(k))
    return Number.isFinite(v) && v > 0 ? v : undefined
  }
  return withEditErrors(() =>
    testPrice({ id: q.get('id') ?? '', settings: JSON.parse(q.get('settings') || '{}') as Record<string, unknown>, seconds: n('seconds'), width: n('width'), height: n('height'), live: q.get('live') === '1' })
  )
}
