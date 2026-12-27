/**
 * /admin answers like an address that does not exist, unless the browser holds the cookie of a
 * signed-in admin (`/api/admin/session`). The page itself checks the cookie again, and no data
 * comes from either: every admin route asks for the sign-in token.
 */
import { NextResponse, type NextRequest } from 'next/server'

import { ADMIN_COOKIE, adminCookie } from '@/lib/admin/requireAdmin'

export async function proxy(req: NextRequest) {
  if (await adminCookie(req.cookies.get(ADMIN_COOKIE)?.value, true)) return NextResponse.next()
  // No route has this name, so Next.js answers with not-found.tsx and a real 404.
  return NextResponse.rewrite(new URL('/no-such-page', req.url))
}

export const config = { matcher: ['/admin', '/admin/:path*'] }
