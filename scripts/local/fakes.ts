/** Pretend sign-in server and pretend vendor costs for `npm run local`. Any password works. Vendor costs are our own saved ones, moved a little for a few models. */
import { createServer } from 'node:http'

import { sql } from '@/lib/db/client'
import { listProducts, pricingSettings } from '@/lib/media/products'
import { exampleOf } from '@/lib/media/priceLoad'
import { SAMPLE_FACTS } from '@/lib/media/higgsfieldMap'
import { pretendToken } from './token.mjs'

// path part → [cost now against saved, sale in percent]
const MOVED: [RegExp, number, number][] = [[/kling-video\/v3\.0\/std/, 1.12, 0], [/seedance-2\.5\/flash/, 1.08, 0], [/seedance-2\.0\/(text|image)/, 1, 30], [/recast/, 1, 50], [/nano-banana-lite/, 0.9, 0]]
const NO_ESTIMATE = /gpt-image|nano-banana-3|avatar|lipsync|upscale/
const SOURCES = new Set(['prompt'])
let revokedAt = 0
async function cost(path: string, args: Record<string, unknown>) {
  if (NO_ESTIMATE.test(path)) return null
  const p = (await listProducts({ path }))[0]
  const m = p?.models.find((x: { vendorModelId: string }) => x.vendorModelId === path)
  if (!m) return null
  const plain = Object.fromEntries(Object.entries(args).filter(([k, v]) => !SOURCES.has(k) && !JSON.stringify(v).includes('http')))
  const [, factor, off] = MOVED.find(([r]) => r.test(path)) ?? [null, 1, 0]
  try { return { list: exampleOf(m, p.type, await pricingSettings(), plain, SAMPLE_FACTS).costUsd * factor, off } } catch { return null }
}
/** People of the sample data keep their id; anyone else gets one that holds the email. */
const idOf = async (email: string) => (await sql`select id from public.users where email = ${email} limit 1`)[0]?.id ?? `local-${Buffer.from(email).toString('hex')}`
const emailIn = (id: string) => (id.startsWith('local-') ? Buffer.from(id.slice(6), 'hex').toString() : undefined)
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
const signedIn = (uid: string, email: string) => {
  const idToken = pretendToken(uid, email), refreshToken = `${uid} ${email}`
  return { localId: uid, email, idToken, refreshToken, expiresIn: '3600', id_token: idToken, access_token: idToken, refresh_token: refreshToken, expires_in: '3600', user_id: uid }
}

createServer(async (req, res) => {
  // The browser talks to this server too, from our own page only.
  res.setHeader('access-control-allow-origin', process.env.NEXT_PUBLIC_SITE_URL ?? '')
  res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '')
  if (req.method === 'OPTIONS') return void res.end()
  let raw = ''
  for await (const c of req) raw += c
  const body = !raw ? {} : raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
  const say = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)) }
  if (req.url === '/cost') return say(await cost(body.path, body.args))
  if (req.url === '/revoke') return say({ since: (revokedAt = body.off ? 0 : Math.floor(Date.now() / 1000) + 5) })
  if (/accounts:(signUp|signInWithPassword)/.test(req.url ?? '')) return say(signedIn(await idOf(body.email), body.email))
  if (req.url?.includes('/token')) {
    const [uid, email] = String(body.refresh_token).split(' ')
    return say(signedIn(uid!, email!))
  }
  if (req.url?.endsWith(':createSessionCookie')) {
    const claims = claimsOf(body.idToken)
    const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    return say({ sessionCookie: `${b({ alg: 'none', typ: 'JWT' })}.${b({ ...claims, iss: 'https://session.firebase.google.com/demo-okvevo', iat: now, exp: now + Number(body.validDuration) })}.` })
  }
  if (req.url?.includes('accounts:lookup')) {
    const ids: string[] = body.idToken ? [claimsOf(body.idToken).sub] : (body.localId ?? [])
    const rows = await sql`select id, email, created_at from public.users where id = any(${ids}) and id <> 'demo-admin'`
    const ms = (d: Date) => String(d.getTime())
    const known = new Set(rows.map((r) => r.id))
    return say({ users: [
      ...(ids.includes('demo-admin') ? [{ localId: 'demo-admin', email: 'admin@demo.test', emailVerified: true, validSince: String(revokedAt) }] : []),
      ...rows.map((r, i) => ({ localId: r.id, email: r.email ?? undefined, emailVerified: true, validSince: '0', createdAt: ms(r.created_at), lastLoginAt: String(Date.now() - (i * 31 + 2) * 3600e3), providerUserInfo: [{ providerId: i % 3 ? 'google.com' : 'password', rawId: r.id }] })),
      ...ids.filter((id) => !known.has(id) && emailIn(id)).map((id) => ({ localId: id, email: emailIn(id), emailVerified: true, validSince: '0' })),
    ] })
  }
  res.statusCode = 404
  say({ error: { message: 'NOT_FOUND' } })
}).listen(55399, '127.0.0.1', () => console.log('Pretend sign-in and vendors: ready'))
