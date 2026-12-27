import { NextRequest, NextResponse } from 'next/server'

import { overview } from '@/lib/admin/overview'
import { requireAdmin } from '@/lib/admin/requireAdmin'

export const runtime = 'nodejs'

export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req)
  return admin instanceof Response ? admin : NextResponse.json(await overview())
}
