/**
 * Every route under src/app/api/admin, found by reading the folder, so a new one is tested by
 * itself: all of them answer a plain 404 to everyone who is not a signed-in site admin, and a
 * change is also refused with the cookie alone, from another website, and in the development build.
 * The page itself is not found either without an admin's cookie.
 * Mocked sign-in; local Supabase. Run: npx tsx src/lib/admin/adminRoutes.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.ADMIN_EMAILS = 'boss@okvevo.test, second@okvevo.test'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ADMIN_COOKIE, adminCookie } = await import('./requireAdmin')

const build = (v: string) => Object.assign(process.env, { NODE_ENV: v })
const people: Record<string, object> = {
  boss: { uid: 'boss', email: 'boss@okvevo.test', email_verified: true },
  second: { uid: 'second', email: 'second@okvevo.test', email_verified: true },
  user: { uid: 'user', email: 'user@example.com', email_verified: true },
  unverified: { uid: 'x', email: 'boss@okvevo.test', email_verified: false },
  lookalike: { uid: 'y', email: 'BOSS@okvevo.test.evil.com', email_verified: true },
  none: { uid: 'z' },
}
const revoked = new Set<string>()
let askedRevoked = 0
const read = async (t: string, checkRevoked?: boolean) => {
  if (checkRevoked) askedRevoked++
  if (!people[t] || (checkRevoked && revoked.has(t))) throw new Error('refused')
  return people[t]
}
auth.verifyIdToken = read as unknown as typeof auth.verifyIdToken
auth.verifySessionCookie = read as unknown as typeof auth.verifySessionCookie
auth.createSessionCookie = (async (t: string) => t) as typeof auth.createSessionCookie
auth.getUsers = (async () => ({ users: [], notFound: [] })) as unknown as typeof auth.getUsers
globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch

const root = path.resolve('src/app/api/admin')
const files = readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('route.ts')).sort()
const VALUE: Record<string, string> = { name: 'users', id: '00000000-0000-4000-8000-000000000000' }
type Handler = (req: InstanceType<typeof NextRequest>, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
const routes = (await Promise.all(files.map(async (f) => {
  const mod = (await import(path.join(root, f))) as Record<string, Handler>
  const params = Object.fromEntries([...f.matchAll(/\[([a-z]+)\]/gi)].map((m) => [m[1]!, VALUE[m[1]!]!]))
  const url = `http://localhost/api/admin/${path.dirname(f).replace(/\[([a-z]+)\]/gi, (_, k: string) => VALUE[k]!)}`
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => mod[m]).map((method) => ({
    name: `${method} ${f}`, write: method !== 'GET',
    call: (headers: Record<string, string>) => mod[method]!(new NextRequest(url, { method, headers: { host: 'localhost', ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) }), { params: Promise.resolve(params) }),
  }))
}))).flat()
assert.ok(routes.length >= 3 && routes.some((r) => r.write) && routes.some((r) => !r.write), 'the folder was read')

const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
const closed = async (r: (typeof routes)[number], headers: Record<string, string>, who: string) => {
  const res = await r.call(headers)
  assert.deepEqual([res.status, await res.text()], [404, 'Not Found'], `${r.name}: ${who}`)
}

for (const mode of ['production', 'test']) {
  build(mode)
  for (const r of routes) {
    await closed(r, {}, `${mode}, nobody`)
    for (const who of ['user', 'unverified', 'lookalike', 'none', 'rubbish']) await closed(r, bearer(who), `${mode}, ${who}`)
    await closed(r, { cookie: `${ADMIN_COOKIE}=boss` }, `${mode}, the cookie alone`)
    await closed(r, { host: 'localhost:3000', 'x-forwarded-host': 'localhost' }, `${mode}, called as localhost`)
    if (!r.write) continue
    await closed(r, { ...bearer('boss'), origin: 'https://evil.test' }, 'from another website')
    await closed(r, { ...bearer('boss'), 'sec-fetch-site': 'cross-site' }, 'from another website')
    await closed(r, { ...bearer('boss'), 'sec-fetch-site': 'same-site' }, 'from another address of ours')
    await closed(r, { ...bearer('boss'), origin: 'null' }, 'from a page without an address')
    revoked.add('boss')
    await closed(r, bearer('boss'), 'a sign-in that was ended')
    revoked.clear()
  }
}
assert.ok(askedRevoked > 0)

// An admin gets in: every read answers, every change gets past the door.
for (const r of routes) {
  for (const who of ['boss', 'second']) {
    const res = await r.call({ ...bearer(who), origin: 'http://localhost', 'sec-fetch-site': 'same-origin' })
    const text = await res.clone().text()
    // Without an edit, a model or an application these two answer with a sentence.
    if (r.write || /^GET price/.test(r.name)) assert.notEqual(text, 'Not Found', `${r.name}: ${who}`)
    else assert.equal(res.status, 200, `${r.name}: ${who} ${text}`)
  }
}

// The development build opens reading for everyone. Changes stay closed.
build('development')
for (const r of routes) {
  if (r.write) await closed(r, {}, 'development build')
  else assert.notEqual((await r.call({})).status, 404, `${r.name}: development build`)
}
assert.equal(await adminCookie(undefined), true)

// The page: without an admin's cookie the address leads to a name no route has, which is a real 404.
build('production')
const { proxy, config } = await import('@/proxy')
const page = async (cookie?: string) => {
  const res = await proxy(new NextRequest('http://localhost/admin/users', { headers: { host: 'localhost', ...(cookie ? { cookie: `${ADMIN_COOKIE}=${cookie}` } : {}) } }))
  return res.headers.get('x-middleware-next') === '1' ? 'open' : new URL(res.headers.get('x-middleware-rewrite')!).pathname
}
for (const who of [undefined, 'rubbish', 'user', 'unverified', 'lookalike', 'none']) assert.equal(await page(who), '/no-such-page', `the page: ${who}`)
assert.ok(!existsSync('src/app/no-such-page') && config.matcher.includes('/admin') && config.matcher.includes('/admin/:path*'))
assert.equal(await page('boss'), 'open')
revoked.add('boss')
assert.equal(await page('boss'), '/no-such-page', 'the page: a sign-in that was ended')
revoked.clear()

// The cookie of the page.
assert.deepEqual(await Promise.all([undefined, '', 'rubbish', 'user', 'unverified', 'boss'].map((c) => adminCookie(c))), [false, false, false, false, false, true])
revoked.add('boss')
assert.deepEqual([await adminCookie('boss', true), await adminCookie('boss')], [false, true], 'asked whether the sign-in still stands')
revoked.clear()
delete process.env.ADMIN_EMAILS
assert.equal(await adminCookie('boss'), false, 'no list of admins: nobody gets in')
for (const r of routes) await closed(r, bearer('boss'), 'no list of admins')

await sql.end({ timeout: 1 })
console.log(`adminRoutes.ledgercheck: ok (${routes.length} routes)`)
