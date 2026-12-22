/**
 * Fail-fast check: a pooler that accepts TCP but never answers must error
 * within connect_timeout (not postgres.js's 30 s default), and /api/health
 * must then return 503 { ok: false }. No real DB needed.
 * Run: npx tsx src/lib/db/client.selfcheck.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'

setTimeout(() => {
  console.error('client.selfcheck: FAIL (hung; the pool was not reset)')
  process.exit(1)
}, 60_000).unref()

const sockets = new Set<net.Socket>()
const blackhole = net.createServer((s) => sockets.add(s))
await new Promise<void>((r) => blackhole.listen(0, '127.0.0.1', r))
const { port } = blackhole.address() as net.AddressInfo
process.env.OKVEVO_ENV = 'local'
process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`

const { sql } = await import('./client')
const { GET } = await import('../../app/api/health/route')

let started = Date.now()
await assert.rejects(sql`select 1`, (err: { code?: string }) => err.code === 'CONNECT_TIMEOUT')
const connectMs = Date.now() - started
assert.ok(connectMs < 10_000, `connect took ${connectMs}ms; expected fail-fast`)

started = Date.now()
const res = await GET()
assert.equal(res.status, 503)
assert.deepEqual(await res.json(), { ok: false })
assert.ok(Date.now() - started < 10_000)

await sql.end({ timeout: 0 })
for (const s of sockets) s.destroy()
blackhole.close()

// Hang mid-query: the handshake succeeds, then queries never get an answer.
// /api/health must 503 and drop the pool so the next query opens a fresh socket.
let opened = 0
const hung = net.createServer((s) => {
  opened++
  sockets.add(s)
  const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49])
  const msg = (type: string, body = Buffer.alloc(0)) => {
    const len = Buffer.alloc(4)
    len.writeInt32BE(body.length + 4)
    return Buffer.concat([Buffer.from(type), len, body])
  }
  let seen = 0
  s.on('data', () => {
    seen++
    if (seen === 1) s.write(Buffer.concat([msg('R', Buffer.alloc(4)), ready]))
    // postgres.js's own array-type lookup gets an empty result; every later query hangs.
    if (seen === 2) s.write(Buffer.concat([msg('1'), msg('2'), msg('n'), msg('C', Buffer.from('SELECT 0\0')), ready]))
  })
})
await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r))
const { resetSql } = await import('./client')
resetSql()
process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${(hung.address() as net.AddressInfo).port}/postgres`

const stuck = sql`select 1`.catch((e: unknown) => e)
started = Date.now()
const hungRes = await GET()
assert.equal(hungRes.status, 503)
assert.ok(Date.now() - started < 10_000)
assert.ok((await stuck) instanceof Error, 'queued query rejects once the pool is dropped')
const before = opened
void sql`select 1`.catch(() => {})
await new Promise((r) => setTimeout(r, 300))
assert.ok(opened > before, 'next query opens a fresh socket')

resetSql()
for (const s of sockets) s.destroy()
hung.close()
console.log(`client.selfcheck: ok (CONNECT_TIMEOUT after ${connectMs}ms; hung pool reset)`)
