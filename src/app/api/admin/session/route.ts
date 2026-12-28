import { NextRequest, NextResponse } from 'next/server'

import { ADMIN_COOKIE, ADMIN_COOKIE_DAYS, requireAdmin } from '@/lib/admin/requireAdmin'
import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'

export const runtime = 'nodejs'

/** POST /api/admin/session: the cookie that opens the empty /admin page. It never gives data. */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, { write: true })
  if (admin instanceof Response) return admin
  const expiresIn = ADMIN_COOKIE_DAYS * 86_400_000
  const res = NextResponse.json({ ok: true })
  res.cookies.set(ADMIN_COOKIE, await auth.createSessionCookie(gatewayIdToken(req)!, { expiresIn }), {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/admin', maxAge: expiresIn / 1000,
  })
  return res
}
