/**
 * App v1.0.1 end to end, over the same HTTP calls tag v1.0.1 makes (plugins/okvevo/gateway.py
 * okvevo_fal_quote + media.py via fal_client's queue handle): POST /api/fal/quote → POST
 * /api/gateway/fal/queue/<endpoint> (Key auth, run_id, no approved_credits) → poll the returned
 * status_url until COMPLETED → GET the returned response_url. Image, video, and a failed job.
 * Only fal's own HTTP API is faked; local Supabase, mocked sign-in and storage.
 * Run: npx tsx src/lib/fal/v101Flow.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { finishDeps } = await import('@/lib/media/finish')
const quoteRoute = await import('@/app/api/fal/quote/route')
const queueRoute = await import('@/app/api/gateway/fal/queue/[...path]/route')

const stamp = Date.now().toString(16)
auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
finishDeps.save = async ({ runId, index }) => {
  const path = `media-outputs/${runId}/${index}`
  return { path, signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: new Date(Date.now() + 9e5).toISOString(), bytes: 12 }
}

// fal's HTTP API: exact URL, or a prefix ending in '*'. Anything else 404s (the estimate API too).
let fal: Record<string, unknown> = {}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  const key = url in fal ? url : Object.keys(fal).find((k) => k.endsWith('*') && url.startsWith(k.slice(0, -1)))
  const next = key === undefined ? undefined : Array.isArray(fal[key]) ? (fal[key] as unknown[]).shift() : fal[key]
  return next === undefined ? new Response('not found', { status: 404 }) : Response.json(next)
}) as typeof fetch

const users: string[] = []
async function newUser() {
  const uid = `v101-${randomUUID().slice(0, 8)}-${stamp}`
  users.push(uid)
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  await grantCredits({ uid, amount: 5000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  return uid
}
const wallet = async (uid: string) => {
  const b = (await getBillingByUserId(sql, uid))!
  return b.allocationBalance + b.topUpBalance
}
const debits = async (uid: string) =>
  (await sql<{ n: number; c: number }[]>`
    select coalesce(sum(amount), 0)::int as n, count(*)::int as c
      from public.credit_transactions where user_id = ${uid} and type = 'debit'`)[0]!

/** One HTTP call the way fal_client / httpx sends it from v1.0.1. */
async function call(uid: string, method: 'GET' | 'POST', url: string, body?: unknown) {
  const u = new URL(url)
  const req = new NextRequest(u, {
    method,
    headers: { authorization: `Key ${uid}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (u.pathname === '/api/fal/quote') return quoteRoute.POST(req)
  const prefix = '/api/gateway/fal/queue/'
  assert.ok(u.pathname.startsWith(prefix), `v1.0.1 only follows /fal/queue links, got ${url}`)
  const ctx = { params: Promise.resolve({ path: u.pathname.slice(prefix.length).split('/') }) }
  return method === 'POST' ? queueRoute.POST(req, ctx) : queueRoute.GET(req, ctx)
}

/** fal_client SyncRequestHandle: any non-2xx raises; a 2xx status must be one _parse_status knows. */
async function followStatus(uid: string, statusUrl: string) {
  for (let i = 0; i < 5; i++) {
    const res = await call(uid, 'GET', `${statusUrl}?logs=0`)
    const body = (await res.json()) as { status?: string; error?: { message?: string; code?: string } }
    if (res.status >= 300) return { res, body }
    assert.ok(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'].includes(String(body.status)), `fal_client can't parse ${JSON.stringify(body)}`)
    if (body.status === 'COMPLETED') return { res, body }
  }
  assert.fail('never COMPLETED')
}

async function run(tag: string, unit: string, args: Record<string, unknown>, vendorStatus: unknown[], vendorResult?: unknown) {
  const uid = await newUser()
  const endpoint = `ledger/v101-${tag}-${stamp}`
  const falId = `fal-${tag}-${stamp}`
  const base = `https://queue.fal.run/${endpoint}/requests/${falId}`
  fal = {
    [`https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`]: { prices: [{ endpoint_id: endpoint, unit, unit_price: 0.05 }] },
    [`https://queue.fal.run/${endpoint}*`]: { request_id: falId, response_url: base, status_url: `${base}/status`, cancel_url: `${base}/cancel` },
  }
  const origin = 'http://localhost'
  const quoteRes = await call(uid, 'POST', `${origin}/api/fal/quote`, { endpoint, args })
  const quote = (await quoteRes.json()) as { credits: number }
  assert.equal(quoteRes.status, 200, `${tag} quote: ${JSON.stringify(quote)}`)
  assert.ok(Number.isInteger(quote.credits) && quote.credits > 0, `${tag}: quote has credits`)

  const submitRes = await call(uid, 'POST', `${origin}/api/gateway/fal/queue/${endpoint}`, { ...args, run_id: randomUUID() })
  const handle = (await submitRes.json()) as Record<string, string>
  assert.equal(submitRes.status, 200, `${tag} submit: ${JSON.stringify(handle)}`)
  for (const k of ['request_id', 'status_url', 'response_url', 'cancel_url']) assert.equal(typeof handle[k], 'string', `${tag}: submit reply has ${k}`)

  // fal's own replies, served in order to the server's polls (base = the result).
  Object.assign(fal, { [`${base}/status`]: [...vendorStatus], ...(vendorResult ? { [base]: vendorResult } : {}) })
  const status = await followStatus(uid, handle.status_url!)
  return { uid, quote, handle, status }
}

// --- Image ---------------------------------------------------------------------------------------
{
  const made = { images: [{ url: 'https://v3.fal.media/files/apple.png', width: 1024, height: 1024 }] }
  const { uid, quote, handle, status } = await run('img', 'images', { prompt: 'a red apple' },
    [{ status: 'IN_PROGRESS' }, { status: 'COMPLETED' }], made)
  assert.equal(status.res.status, 200, JSON.stringify(status.body))
  const res = await call(uid, 'GET', handle.response_url!)
  const result = (await res.json()) as { images?: { url?: string }[] }
  assert.equal(res.status, 200, JSON.stringify(result))
  assert.match(String(result.images?.[0]?.url), /^https:\/\//, 'v1.0.1 reads images[0].url')
  assert.deepEqual(await debits(uid), { n: quote.credits, c: 1 }, 'image: charged the quote, once')
  assert.equal(await wallet(uid), 5000 - quote.credits)
  await call(uid, 'GET', handle.response_url!)
  assert.deepEqual(await debits(uid), { n: quote.credits, c: 1 }, 'reading the result again is free')
}

// --- Video ---------------------------------------------------------------------------------------
{
  const made = { video: { url: 'https://v3.fal.media/files/waves.mp4', content_type: 'video/mp4', file_size: 12 } }
  const { uid, quote, handle, status } = await run('vid', 'seconds', { prompt: 'ocean waves', duration: '5' },
    [{ status: 'IN_QUEUE', queue_position: 0 }, { status: 'COMPLETED' }], made)
  assert.equal(status.res.status, 200, JSON.stringify(status.body))
  const res = await call(uid, 'GET', handle.response_url!)
  const result = (await res.json()) as { video?: { url?: string } }
  assert.equal(res.status, 200, JSON.stringify(result))
  assert.match(String(result.video?.url), /^https:\/\//, 'v1.0.1 reads video.url')
  assert.deepEqual(await debits(uid), { n: quote.credits, c: 1 }, 'video: charged the quote, once')
  assert.equal(await wallet(uid), 5000 - quote.credits)
}

// --- Failed job ----------------------------------------------------------------------------------
{
  const { uid, status } = await run('fail', 'images', { prompt: 'a red apple' },
    [{ status: 'IN_PROGRESS' }, { status: 'FAILED', error: 'worker crashed' }])
  assert.ok(status.res.status >= 400, `v1.0.1 sees an HTTP error, got ${status.res.status} ${JSON.stringify(status.body)}`)
  assert.equal(typeof status.body.error?.message, 'string', 'error body v1.0.1 reads: { error: { message } }')
  assert.equal(await wallet(uid), 5000, 'failed: credits returned')
  assert.deepEqual(await debits(uid), { n: 0, c: 0 }, 'failed: no charge')
}

const mine = new Set(await Promise.all(users.map(async (u) => (await getBillingByUserId(sql, u))!.id)))
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => mine.has(m.billingAccountId)), [], 'ledger clean')
await sql.end({ timeout: 1 })
console.log('v101Flow.ledgercheck: ok')
