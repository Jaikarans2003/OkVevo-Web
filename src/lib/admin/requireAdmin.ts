/**
 * The one door to /admin. Data routes ask `requireAdmin` (the sign-in token in the Authorization
 * header); the page asks `adminCookie`, which only opens an empty page. Everyone else gets 404.
 * In the development build (`NODE_ENV`, set by Next.js itself) reading is open; changes never are.
 */
import type { NextRequest } from 'next/server'

import { isPlatformAdmin } from '@/lib/api/me'
import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'

/** Classic Firebase Hosting passes no other cookie on. */
export const ADMIN_COOKIE = '__session'
export const ADMIN_COOKIE_DAYS = 5

export type Admin = { uid: string; email: string; name: string | null }

export const isDevBuild = () => process.env.NODE_ENV === 'development'

export const notFound = () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })

/** A browser names the page that sent the request; another website's page is refused. */
function fromElsewhere(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin') return true
  const origin = req.headers.get('origin')
  if (!origin) return false
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
  try {
    return new URL(origin).host !== host
  } catch {
    return true
  }
}

/** The signed-in admin, or the 404 to return. `write`: also a token that was not revoked, sent by our own site. */
export async function requireAdmin(req: NextRequest, o: { write?: boolean } = {}): Promise<Admin | Response> {
  if (o.write && fromElsewhere(req)) return notFound()
  const token = gatewayIdToken(req)
  if (token) {
    try {
      const d = await auth.verifyIdToken(token, o.write === true)
      if (isPlatformAdmin({ email: d.email, email_verified: d.email_verified === true })) return { uid: d.uid, email: d.email!, name: d.name ?? null }
    } catch {
      // Not a valid token: the same answer as no token.
    }
  }
  return !o.write && isDevBuild() ? { uid: 'local', email: 'local', name: null } : notFound()
}

/** Whether this cookie opens the page. `revoked`: also ask Firebase whether the sign-in still stands. */
export async function adminCookie(value: string | undefined, revoked = false): Promise<boolean> {
  if (isDevBuild()) return true
  if (!value) return false
  try {
    const d = await auth.verifySessionCookie(value, revoked)
    return isPlatformAdmin({ email: d.email, email_verified: d.email_verified === true })
  } catch {
    return false
  }
}
