/**
 * /admin Overview through a transaction pooler, with as many people and companies as staging has.
 * Overview asks 7 questions at once and we have 5 database lines. Supavisor loses the answer when a second
 * question comes down a line that still waits for its first answer: on staging Overview then never loaded, and
 * the lines it kept blocked every other page. The stand-in pooler here loses such a question the same way.
 * Local Supabase. Run: npx tsx src/lib/admin/overviewPooler.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'

import { assertLocalDatabaseUrl } from '../db/localOnly'

process.env.OKVEVO_ENV ??= 'local'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ??= 'ledgercheck-bucket'
const direct = new URL(process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres')
assertLocalDatabaseUrl(direct.href)

let lost = 0
/** Postgres messages: a type byte (not in the very first one of the browser side), a length, the rest. */
const messages = (typed: boolean, on: (type: string, all: Buffer) => void) => {
  let rest = Buffer.alloc(0)
  return (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk])
    for (;;) {
      const head = typed ? 1 : 0
      if (rest.length < head + 4) return
      const size = head + rest.readInt32BE(head)
      if (rest.length < size) return
      const all = rest.subarray(0, size)
      rest = rest.subarray(size)
      on(typed ? String.fromCharCode(all[0]!) : 'start', all)
      typed = true
    }
  }
}
const pooler = net.createServer((site) => {
  const db = net.connect(Number(direct.port || 5432), direct.hostname)
  let waiting = true
  let question: Buffer[] = []
  let half = false // the site first asks which types a question has (Flush), then sends the rest of it
  site.on('data', messages(false, (type, all) => {
    if (type === 'start' || type === 'p' || type === 'X') return void db.write(all)
    question.push(all)
    if (!['S', 'Q', 'H'].includes(type)) return // more of it is coming
    if (waiting && !half) lost += 1
    else db.write(Buffer.concat(question))
    waiting = true
    half = type === 'H'
    question = []
  }))
  db.on('data', messages(true, (type, all) => {
    if (type === 'Z') waiting = false // the database is ready for the next question
    site.write(all)
  }))
  for (const [a, b] of [[site, db], [db, site]] as const) a.on('close', () => b.destroy()).on('error', () => b.destroy())
})
await new Promise<void>((r) => pooler.listen(0, '127.0.0.1', r))
const through = new URL(direct)
through.port = String((pooler.address() as net.AddressInfo).port)
process.env.DATABASE_URL = through.href

const { sql } = await import('@/lib/db/client')
const { withTx } = await import('@/lib/db/tx')
const { overview } = await import('./overview')
const late = (what: string) => new Promise<never>((_, no) => { setTimeout(() => no(new Error(`${what}: no answer in 10 seconds, ${lost} questions were lost`)), 10_000).unref() })

const [{ users, companies }] = (await sql<{ users: number; companies: number }[]>`select (select count(*) from public.users)::int as users, (select count(*) from public.organizations)::int as companies`) as never as [{ users: number; companies: number }]
await sql`insert into public.users (id, email) select 'pooler-' || n, 'pooler-' || n || '@example.com' from generate_series(1, 451) n`
await sql`insert into public.organizations (public_id, kind, name) select 'pooler-' || n, 'org', 'Pooler ' || n from generate_series(1, 238) n`
try {
  for (let i = 0; i < 5; i++) {
    const o = await Promise.race([overview(), late('Overview')])
    assert.equal(o.counts.users, users + 451)
    assert.equal(o.counts.companies + o.counts.parents, companies + 238)
  }
  // Many visitors at once, and changes that hold a line: all get their own answer.
  const many = Array.from({ length: 40 }, (_, i) => (i % 4 ? sql`select ${i}::int as i` : withTx((tx) => tx`select ${i}::int as i`)).then((r) => r[0]!.i as number))
  assert.deepEqual(await Promise.race([Promise.all(many), late('40 questions at once')]), many.map((_, i) => i))
  assert.equal(lost, 0)
} finally {
  await import('@/lib/db/client').then((m) => m.resetSql())
  process.env.DATABASE_URL = direct.href
  await sql`delete from public.organizations where public_id like 'pooler-%'`
  await sql`delete from public.users where id like 'pooler-%'`
  await sql.end()
  pooler.close()
}
console.log('overviewPooler.ledgercheck: ok')
process.exit(0)
