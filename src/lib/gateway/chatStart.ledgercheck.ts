/**
 * How long a chat message waits before the model is asked: trips to the database and prices.
 * The stand-in pooler counts every trip, can make each one slow (TRIP_MS=23 is about staging), and loses a
 * question that comes down a line still waiting for an answer, as Supavisor does.
 * Mocked OpenRouter and sign-in; local Supabase. Run: npx tsx src/lib/gateway/chatStart.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'

import { assertLocalDatabaseUrl } from '../db/localOnly'

process.env.OKVEVO_ENV ??= 'local'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.OPENROUTER_API_KEY = 'ledgercheck-key'
const TRIP_MS = Number(process.env.TRIP_MS) || 0
const direct = new URL(process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres')
assertLocalDatabaseUrl(direct.href)

// --- The pooler ------------------------------------------------------------------------------
let trips = 0
let connecting = 0
let lost = 0
let slow = false // only while measuring, not while the test people are made
/** Postgres messages: a type byte (not in the very first one of the website's side), a length, the rest. */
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
  const send = (b: Buffer) => void setTimeout(() => db.write(b), slow ? TRIP_MS : 0)
  let waiting = true
  let question: Buffer[] = []
  let half = false // the site first asks which types a question has (Flush), then sends the rest of it
  site.on('data', messages(false, (type, all) => {
    if (type === 'start' || type === 'p') { connecting += 1; return send(all) }
    if (type === 'X') return send(all)
    question.push(all)
    if (!['S', 'Q', 'H'].includes(type)) return // more of it is coming
    if (waiting && !half) lost += 1
    else { trips += 1; send(Buffer.concat(question)) }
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

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByOrgId } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { creditsFromTokens } = await import('@/lib/gateway/pricing')
const { createChildOrg } = await import('@/lib/orgs/createChildOrg')
const { joinOrgAsMember } = await import('@/lib/orgs/joinCodes')
const { transferCredits } = await import('@/lib/orgs/transferCredits')
const { upgradeIndividualToOrg } = await import('@/lib/orgs/upgrade')
const chatRoute = await import('@/app/api/gateway/chat/completions/route')

const stamp = Date.now().toString(16)
const MODEL = `ledger/start-${stamp}`
let seq = 0

// --- Fakes -----------------------------------------------------------------------------------
auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
/** Trips made before the model was asked. */
let before = 0
/** The price list: price per token, how often it was asked, and an answer that is not there yet. */
let price = 0.000001
let asked = 0
let listDown = false
let priceList: Promise<void> = Promise.resolve()
/** The real bill in dollars; null: the reply came without one. */
let bill: number | null = 0.004
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://openrouter.ai/api/v1/models')) {
    asked += 1
    await priceList
    if (listDown) return new Response('down', { status: 503 })
    return Response.json({ data: { pricing: { prompt: String(price), completion: String(price) } } })
  }
  if (url !== 'https://openrouter.ai/api/v1/chat/completions') return new Response('not found', { status: 404 })
  before = trips
  const id = `gen-${stamp}-${seq++}`
  const usage = { prompt_tokens: 100, completion_tokens: 900, ...(bill === null ? {} : { cost: bill }) }
  return new Response(`data: ${JSON.stringify({ id, model: MODEL, choices: [{ delta: { content: 'hello' } }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}) as typeof fetch
const timings: Array<{ db_ms: number }> = []
const log = console.log
console.log = (line: unknown, ...rest: unknown[]) => {
  if (String(line).includes('chat timing')) timings.push(JSON.parse(String(line)))
  else log(line, ...rest)
}

async function chat(uid: string, org?: string, content = `message ${seq++}`) {
  const start = trips
  const res = await chatRoute.POST(
    new NextRequest('http://localhost/api/gateway/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json', ...(org ? { 'x-okvevo-org': org } : {}) },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content }] }),
    })
  )
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return { trips: before - start, ms: timings.at(-1)!.db_ms }
}
const middle = (n: number[]) => n.sort((a, b) => a - b)[Math.floor(n.length / 2)]!
async function measure(name: string, uid: string, org?: string) {
  const all = []
  for (let i = 0; i < 5; i++) all.push(await chat(uid, org))
  log(`${name}: ${middle(all.map((a) => a.trips))} trips, ${middle(all.map((a) => a.ms))} ms`)
  return middle(all.map((a) => a.trips))
}

// --- People ----------------------------------------------------------------------------------
const paid = { plan: 'max', planStatus: 'active', currentPeriodEnd: new Date(Date.now() + 30 * 864e5) }
async function user(name: string) {
  const uid = `start-${name}-${stamp}`
  await ensureUserAndBilling(sql, uid, { ...paid, allocationBalance: 0, topUpBalance: 0 })
  await grantCredits({ uid, amount: 10_000, reason: 'ledgercheck', bucket: 'topUp', requestId: `${uid}-g` })
  return uid
}
const { withTx } = await import('@/lib/db/tx')
const { updateBillingById } = await import('@/lib/db/wallet')
const alone = await user('alone')
const owner = await user('owner')
const up = await withTx((tx) => upgradeIndividualToOrg(tx, { userId: owner, name: `Start ${stamp}`, kind: 'super_org' }))
assert.ok(up.ok)
const parent = (await getBillingByOrgId(sql, up.orgId))!
await updateBillingById(sql, parent.id, paid)
await grantCredits({ billingAccountId: parent.id, amount: 5000, reason: 'ledgercheck', bucket: 'topUp', requestId: `start-parent-${stamp}` })
const child = await withTx((tx) => createChildOrg(tx, { parentOrgId: up.orgId, name: `Start child ${stamp}`, confirmName: `Start child ${stamp}`, createdBy: owner }))
assert.ok(child.ok)
assert.ok((await withTx((tx) => transferCredits(tx, { fromSuperOrgId: up.orgId, toOrgId: child.orgId, credits: 1000, idempotencyKey: `start-${stamp}`, actorUserId: owner }))).ok)
const member = await user('member')
assert.ok((await withTx((tx) => joinOrgAsMember(tx, { orgId: child.orgId, userId: member }))).ok)

// --- Trips to the database -------------------------------------------------------------------
slow = true
await chat(alone)
const own = await measure('own wallet', alone)
const company = await measure('company of the person', owner)
const inside = await measure('member of a child company', member, child.orgPublicId)
log(`a new line to the database: ${connecting} trips`)
slow = false
// Before: 26, 28 and 34. Each one is about 23 ms on staging.
assert.ok(own <= 9, `own wallet: ${own} trips`)
assert.ok(company <= 9, `company: ${company} trips`)
assert.ok(inside <= 21, `child company: ${inside} trips`)

// --- Prices after a quiet time ---------------------------------------------------------------
const now = Date.now
const later = (minutes: number) => { Date.now = () => now() + minutes * 60_000 }
const last = async () =>
  (await sql<{ held: number; charged: number }[]>`select estimated_credits as held, actual_credits as charged from gateway_jobs where user_id = ${alone} order by created_at desc limit 1`)[0]!
await chat(alone)
const cheap = (await last()).held
const noWait = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => { setTimeout(() => no(new Error('the message waited for the price list')), 5_000).unref() })])

// Ten quiet minutes, the price is ten times higher now, and the list is slow.
price = 0.00001
asked = 0
let answer = () => {}
priceList = new Promise((r) => { answer = r })
later(10)
await noWait(chat(alone))
assert.deepEqual(await last(), { held: cheap, charged: 8 }, 'held with the saved price, charged the real bill of $0.004')
await noWait(chat(alone))
assert.equal(asked, 1, 'asked once in the background, also with a second message')
answer()
await priceList
await new Promise((r) => setTimeout(r, 20))
await chat(alone)
assert.ok(Math.abs((await last()).held - 10 * cheap) <= 10, 'the next message holds with the new price')
assert.equal(asked, 1)

// A reply without a bill is charged by its tokens: with today's price, never with the saved one.
later(30)
price = 0.00002
bill = null
await chat(alone)
assert.equal((await last()).charged, creditsFromTokens({ promptTokens: 100, completionTokens: 900, promptPerToken: price, completionPerToken: price }).credits)

// The list is down after a quiet time: chat goes on with the saved price, and the real bill counts.
later(60)
bill = 0.004
listDown = true
await chat(alone)
assert.equal((await last()).charged, 8)
listDown = false

// Older than a day: wait for the price again.
later(60 * 30)
price = 0.000001
await chat(alone)
assert.equal((await last()).held, cheap)
Date.now = now

// --- Many messages at once: each sees the holds before it --------------------------------------
const { reserveCredits, PlanConcurrencyError } = await import('@/lib/gateway/debit')
const many = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => reserveCredits({ uid: alone, requestId: `start-run-${i}-${stamp}`, provider: 'openrouter', estimatedCredits: 5 })))
for (const r of many) if (r.status === 'rejected') assert.ok(r.reason instanceof PlanConcurrencyError, String(r.reason))
assert.equal(many.filter((r) => r.status === 'fulfilled').length, 12, 'Max runs 12 replies at once, never more')

// --- The person becomes a company while a message waits for the wallet -------------------------
const mover = await user('mover')
const id = `start-mover-${stamp}`
const waiting: Array<Promise<number>> = []
const moved = await withTx(async (tx) => {
  const r = await upgradeIndividualToOrg(tx, { userId: mover, name: `Mover ${stamp}`, kind: 'org' })
  waiting.push(reserveCredits({ uid: mover, requestId: id, provider: 'openrouter', estimatedCredits: 5 }))
  await new Promise((done) => setTimeout(done, 200))
  return r
})
assert.ok(moved.ok)
await Promise.all(waiting)
const [job] = await sql`select org_id, billing_account_id from gateway_jobs where id = ${id}`
assert.equal(job!.org_id, moved.orgId, 'the company pays')
assert.equal(job!.billing_account_id, (await getBillingByOrgId(sql, moved.orgId))!.id)

const [limits] = await withTx((tx) => tx`select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as statement`)
assert.deepEqual({ ...limits }, { lock: '5s', statement: '10s' })
assert.equal(lost, 0, 'never two questions on one line')

await sql.end()
pooler.close()
log('chatStart.ledgercheck: ok')
