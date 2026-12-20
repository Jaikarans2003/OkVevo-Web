/**
 * Fail-fast check: a pooler that accepts TCP but never answers must error
 * within connect_timeout (not postgres.js's 30 s default), and /api/health
 * must then return 503 { ok: false }. No real DB needed.
 * Run: npx tsx src/lib/db/client.selfcheck.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'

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
console.log(`client.selfcheck: ok (CONNECT_TIMEOUT after ${connectMs}ms)`)
