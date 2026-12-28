/**
 * W4 chat money: charge what OpenRouter billed (usage.cost), a stopped reply is
 * charged from OpenRouter's generation record (once), a small balance lowers
 * max_tokens instead of refusing, and the Section E sentences with real amounts
 * (429 + reset_at while credits are only held or refunding; 402 when really gone).
 * Mocked OpenRouter and sign-in; local Supabase.
 * Run: npx tsx src/lib/gateway/chatCost.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.OPENROUTER_API_KEY = 'ledgercheck-key'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { releaseCredits, reserveCredits, creditShortfallFor } = await import('@/lib/gateway/debit')
const { releaseExpiredHolds } = await import('@/lib/gateway/releaseExpiredHolds')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const chatRoute = await import('@/app/api/gateway/chat/completions/route')

const stamp = Date.now().toString(16)
const MODEL = `ledger/chat-${stamp}`
// 1e-6 / 2e-6 USD per token: the hold (4,096 + 4,096 tokens) is 25 credits.
const pricing = { prompt: '0.000001', completion: '0.000002' }
// No token price, yet a bill: extras (a paid fallback model, a plugin), or a price per request.
const ZERO = `ledger/zero-${stamp}:free`
const LONG = `ledger/long-${stamp}`
const longPricing = { prompt: '0.000001', completion: '0.00002' }
// As in the public model list of 28 December 2026: a dearer price for long prompts; a reply limit that leaves no room for the prompt.
const TIERED = `ledger/tiered-${stamp}`
const tiered = { id: TIERED, context_length: 1_050_000, top_provider: { max_completion_tokens: 128_000 },
  pricing: { prompt: '0.000002', completion: '0.00001', overrides: [{ min_prompt_tokens: 272_000, prompt: '0.000004', completion: '0.000015' }] } }
const TIGHT = `ledger/tight-${stamp}`
const tight = { id: TIGHT, context_length: 163_840, top_provider: { max_completion_tokens: 147_456 }, pricing: { prompt: '0.00000026', completion: '0.00000038' } }
const zeroPricing = { prompt: '0', completion: '0', request: '0.1' }

type Upstream = { chunks: string[]; fail?: boolean; until?: Promise<void>; json?: unknown }
let upstream: Upstream = { chunks: [] }
const sentBodies: Record<string, unknown>[] = []
const generations: Record<string, unknown> = {}
const unreadable = new Set<string>()
auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://openrouter.ai/api/v1/models')) {
    if (!url.endsWith('/models')) return new Response('not found', { status: 404 })
    const top_provider = { max_completion_tokens: 100_000 }
    return Response.json({ data: [{ id: MODEL, pricing, top_provider }, { id: LONG, pricing: longPricing, top_provider }, { id: ZERO, pricing: zeroPricing }, tiered, tight] })
  }
  if (url.startsWith('https://openrouter.ai/api/v1/generation?id=')) {
    const id = decodeURIComponent(url.split('id=')[1]!)
    if (unreadable.has(id)) return new Response('upstream error', { status: 502 })
    return id in generations ? Response.json({ data: generations[id] }) : new Response('not found', { status: 404 })
  }
  if (url === 'https://openrouter.ai/api/v1/chat/completions') {
    const sentBody = JSON.parse(String(init?.body))
    sentBodies.push(sentBody)
    if (sentBody.stream === false) {
      const { until, json } = upstream
      await until
      return Response.json(json)
    }
    const chunks = [...upstream.chunks]
    const { fail, until } = upstream
    const enc = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        await until
        const ch = chunks.shift()
        if (ch !== undefined) c.enqueue(enc.encode(`data: ${ch}\n\n`))
        else if (fail) c.error(new Error('client went away'))
        else c.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
  return new Response('not found', { status: 404 })
}) as typeof fetch

const users: string[] = []
async function user(credits: number) {
  const uid = `chatcost-${stamp}-${users.length}`
  users.push(uid)
  await ensureUserAndBilling(sql, uid, {
    plan: 'max',
    planStatus: 'active',
    allocationBalance: credits,
    topUpBalance: 0,
    currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
  })
  await sql`insert into public.credit_transactions (id, billing_account_id, user_id, type, bucket, amount, request_id)
    values (${`grant-${uid}`}, ${(await getBillingByUserId(sql, uid))!.id}, ${uid}, 'grant', 'allocation', ${credits}, ${`grant-${uid}`})`
  return uid
}
const balance = async (uid: string) => (await getBillingByUserId(sql, uid))!.allocationBalance
const debits = async (uid: string) =>
  (await sql<{ amount: number }[]>`select amount from public.credit_transactions where user_id = ${uid} and type = 'debit'`).map((r) => r.amount)

async function chat(uid: string, extra: Record<string, unknown> = {}) {
  const res = await chatRoute.POST(
    new NextRequest('http://localhost/api/gateway/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }], ...extra }),
    })
  )
  const text = await res.text()
  return { status: res.status, text, json: res.status === 200 ? null : (JSON.parse(text) as { error: { message: string; code: string; reset_at?: number } }) }
}
const reply = (gen: string, usage?: Record<string, unknown>) => [
  JSON.stringify({ id: gen, model: MODEL, choices: [{ delta: { content: 'hello' } }] }),
  ...(usage ? [JSON.stringify({ id: gen, model: MODEL, choices: [], usage })] : []),
  '[DONE]',
]

// --- usage.cost is what we charge from (× markup), not token math ------------
const a = await user(10_000)
upstream = { chunks: reply(`gen-a-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
assert.equal((await chat(a)).status, 200)
assert.deepEqual(await debits(a), [8], 'usage.cost 0.004 × 2 = 8 credits (token math would say 1)')
upstream = { chunks: reply(`gen-a2-${stamp}`, { prompt_tokens: 100, completion_tokens: 50 }) }
await chat(a)
assert.deepEqual((await debits(a)).sort(), [1, 8], 'no cost field: token math as before')

// --- a model with no token price never runs unmetered: refused, nothing sent --
const z = await user(10_000)
for (const extra of [{ models: [MODEL] }, { plugins: [{ id: 'web' }] }, {}]) {
  const before = sentBodies.length
  const res = await chat(z, { model: ZERO, ...extra })
  assert.equal(res.status, 404, `refused with ${JSON.stringify(extra)}`)
  assert.equal(res.json!.error.code, 'model_not_found')
  assert.equal(sentBodies.length, before, 'nothing sent')
}
assert.equal((await sql`select 1 from gateway_jobs where user_id = ${z}`).length, 0, 'no hold')

// --- a stopped reply is charged from the generation record, once -------------
const b = await user(10_000)
const genB = `gen-b-${stamp}`
upstream = { chunks: reply(genB).slice(0, 1), fail: true }
await chat(b)
const [holdB] = await sql<{ status: string; generation_id: string }[]>`select status, generation_id from gateway_jobs where user_id = ${b}`
assert.equal(holdB!.status, 'reserved', 'stopped reply keeps its hold until the bill is known')
assert.equal(holdB!.generation_id, genB, 'generation id saved on the hold')
generations[genB] = { id: genB, total_cost: 0.002 }
const later = new Date(Date.now() + 20 * 60_000)
await releaseExpiredHolds(later)
await releaseExpiredHolds(later)
assert.deepEqual(await debits(b), [4], 'charged the real cost (0.002 × 2), once')
assert.equal(await balance(b), 10_000 - 4)

// --- the hold follows the prompt's length (about 4 characters a token) ---------
// A 100,000-token chat stopped early: its bill (0.1005 × 2 = 201) is above the old
// 4,096-token hold of 25, so it was capped at 25 and we absorbed the rest.
const holdOf = async (uid: string) =>
  (await sql<{ estimated_credits: number }[]>`select estimated_credits from gateway_jobs where user_id = ${uid} order by created_at desc limit 1`)[0]!.estimated_credits
const long = await user(10_000)
const genLong = `gen-long-${stamp}`
upstream = { chunks: reply(genLong).slice(0, 1), fail: true }
await chat(long, { messages: [{ role: 'user', content: 'x'.repeat(400_000) }] })
assert.ok((await holdOf(long)) >= 201, `hold covers a 100,000-token prompt (got ${await holdOf(long)})`)
generations[genLong] = { id: genLong, total_cost: 0.1005 }
await releaseExpiredHolds(later)
assert.deepEqual(await debits(long), [201], 'a long stopped chat pays its real bill, not a 4,096-token cap')
const withImage = await user(10_000)
upstream = { chunks: reply(`gen-img-${stamp}`, { prompt_tokens: 10, completion_tokens: 5 }) }
await chat(withImage, { messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(1_000_000)}` } }] }] })
assert.equal(await holdOf(withImage), 25, 'image data is not counted as text: the 4,096-token minimum holds')

// No generation record: released free, as before.
const c = await user(10_000)
upstream = { chunks: reply(`gen-c-${stamp}`).slice(0, 1), fail: true }
await chat(c)
await releaseExpiredHolds(later)
assert.deepEqual(await debits(c), [])
assert.equal(await balance(c), 10_000)
const alerted = async (condition: string, uid: string) => {
  const [job] = await sql<{ id: string }[]>`select id from gateway_jobs where user_id = ${uid} order by created_at desc limit 1`
  return (await sql`select 1 from public.ops_alerts where id like ${`falDrift-${condition}-${job!.id}-%`}`).length > 0
}
assert.ok(await alerted('chat-bill-unreadable', c), 'released without a bill: admin alerted')

// The bill can't be read yet (OpenRouter error or lag): kept and retried, then charged once it reads.
const eU = await user(10_000)
const genE = `gen-e-${stamp}`
upstream = { chunks: reply(genE).slice(0, 1), fail: true }
await chat(eU)
unreadable.add(genE)
await releaseExpiredHolds(new Date(Date.now() + 6 * 60_000))
const [holdE] = await sql<{ status: string }[]>`select status from gateway_jobs where user_id = ${eU}`
assert.equal(holdE!.status, 'reserved', 'an unreadable bill is retried, not released free')
unreadable.delete(genE)
generations[genE] = { id: genE, total_cost: 0.002 }
await releaseExpiredHolds(new Date(Date.now() + 7 * 60_000))
assert.deepEqual(await debits(eU), [4])

// Billed above the hold: the user pays at most the hold; the rest is absorbed with an admin alert.
const o = await user(10_000)
const genO = `gen-o-${stamp}`
upstream = { chunks: reply(genO).slice(0, 1), fail: true }
await chat(o)
const [holdO] = await sql<{ estimated_credits: number }[]>`select estimated_credits from gateway_jobs where user_id = ${o}`
generations[genO] = { id: genO, total_cost: 5 }
await releaseExpiredHolds(later)
assert.deepEqual(await debits(o), [holdO!.estimated_credits], 'charged the hold, never more')
const [absO] = await sql<{ absorbed: number }[]>`select absorbed from public.credit_transactions where user_id = ${o} and type = 'debit'`
assert.equal(absO!.absorbed, 10_000 - holdO!.estimated_credits, 'the rest is absorbed')
assert.ok(await alerted('chat-bill-over-hold', o), 'admin alerted')

// A stop before any reply chunk: nothing to bill, released at once.
const c2 = await user(10_000)
upstream = { chunks: [], fail: true }
await chat(c2)
assert.equal(await balance(c2), 10_000)

// --- connection drops mid-reply, the app resends: charged once ---------------
const r1 = await user(10_000)
const genCut = `gen-cut-${stamp}`
upstream = { chunks: reply(genCut).slice(0, 1), fail: true }
await chat(r1)
generations[genCut] = { id: genCut, total_cost: 0.002 }
upstream = { chunks: reply(`gen-full-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
assert.equal((await chat(r1)).status, 200)
await releaseExpiredHolds(later)
assert.deepEqual(await debits(r1), [8], 'the resent reply is charged once; the cut-off part is not charged again')
assert.equal(await balance(r1), 10_000 - 8)
const [freed1] = await sql<{ resend_cost_usd: string | null }[]>`select resend_cost_usd from gateway_jobs where generation_id = ${genCut}`
assert.equal(Number(freed1!.resend_cost_usd), 0.002, 'our cost for the freed reply is recorded')
// The same request sent 6 times, 5 cut off: only one earlier reply is freed in 15 min; the rest pay their bill (capped at the hold).
const r6 = await user(10_000)
for (let i = 0; i < 5; i++) {
  const gen = `gen-six-${i}-${stamp}`
  generations[gen] = { id: gen, total_cost: 0.05 }
  upstream = { chunks: reply(gen).slice(0, 1), fail: true }
  await chat(r6)
}
upstream = { chunks: reply(`gen-six-done-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
assert.equal((await chat(r6)).status, 200)
await releaseExpiredHolds(later)
const [hold6] = await sql<{ estimated_credits: number }[]>`select estimated_credits from gateway_jobs where user_id = ${r6} order by created_at limit 1`
assert.deepEqual((await debits(r6)).sort((x, y) => x - y), [8, ...Array(4).fill(hold6!.estimated_credits)], 'only one of the six is free')
const freed6 = await sql`select 1 from gateway_jobs where user_id = ${r6} and release_reason = 'resent'`
assert.equal(freed6.length, 1)
// Changing one character does not buy another free reply: one free per user in 15 min.
const rv = await user(10_000)
for (const text of ['hi', 'hi!']) {
  const gen = `gen-vary-${text}-${stamp}`
  generations[gen] = { id: gen, total_cost: 0.05 }
  upstream = { chunks: reply(gen).slice(0, 1), fail: true }
  await chat(rv, { messages: [{ role: 'user', content: text }] })
  upstream = { chunks: reply(`gen-vary-done-${text}-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
  assert.equal((await chat(rv, { messages: [{ role: 'user', content: text }] })).status, 200)
}
await releaseExpiredHolds(later)
const [holdV] = await sql<{ estimated_credits: number }[]>`select estimated_credits from gateway_jobs where user_id = ${rv} order by created_at limit 1`
assert.deepEqual((await debits(rv)).sort((x, y) => x - y), [8, 8, holdV!.estimated_credits].sort((x, y) => x - y), 'the second cut reply is charged')
// Next day: one admin alert with the total our freed replies cost.
const today = new Date().toISOString().slice(0, 10)
await releaseExpiredHolds(new Date(Date.parse(today) + 864e5 + 3600e3))
assert.equal((await sql`select 1 from public.ops_alerts where id = ${`falDrift-chat-resend-cost-${today}-${new Date(Date.parse(today) + 864e5).toISOString().slice(0, 10)}`}`).length, 1, 'daily alert sent')
// Silent disconnect: the first reply is still running when the app resends; one charge.
const r3 = await user(10_000)
let finishFirst!: () => void
upstream = {
  chunks: reply(`gen-slow-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.006 }),
  until: new Promise<void>((done) => (finishFirst = done)),
}
const sent = sentBodies.length
const first = chat(r3)
while (sentBodies.length === sent) await new Promise((r) => setTimeout(r, 10))
upstream = { chunks: reply(`gen-again-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
assert.equal((await chat(r3)).status, 200)
const cut = await first
assert.doesNotMatch(cut.text, /gen-slow/, 'the released first reply stops streaming; never delivered in full')
finishFirst()
assert.deepEqual(await debits(r3), [8], 'only the resent reply is charged')
assert.equal(await balance(r3), 10_000 - 8)
// Same messages fired straight after with other settings is not a resend: both are charged.
const r4 = await user(10_000)
let finishBig!: () => void
upstream = {
  chunks: reply(`gen-big-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.006 }),
  until: new Promise<void>((done) => (finishBig = done)),
}
const sent4 = sentBodies.length
const big = chat(r4, { max_tokens: 4000 })
while (sentBodies.length === sent4) await new Promise((r) => setTimeout(r, 10))
upstream = { chunks: reply(`gen-small-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
assert.equal((await chat(r4, { max_tokens: 256 })).status, 200)
finishBig()
await big
assert.deepEqual((await debits(r4)).sort((x, y) => x - y), [8, 12], 'the first reply is still charged')
// A non-streaming request is never released by a resend (it can't be cut): charged as normal.
const r5 = await user(10_000)
let finishPlain!: () => void
upstream = {
  chunks: [],
  json: { id: `gen-plain-${stamp}`, model: MODEL, choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.006 } },
  until: new Promise<void>((done) => (finishPlain = done)),
}
const sent5 = sentBodies.length
const plain = chat(r5, { stream: false })
while (sentBodies.length === sent5) await new Promise((r) => setTimeout(r, 10))
upstream = { chunks: [], fail: true }
await chat(r5)
finishPlain()
assert.equal((await plain).status, 200)
assert.deepEqual(await debits(r5), [12], 'the non-streaming reply is charged; the cancelled streaming copy is free')
// A different message after a stop is not a resend: the stopped part is still charged.
const r2 = await user(10_000)
const genStop = `gen-stop-${stamp}`
upstream = { chunks: reply(genStop).slice(0, 1), fail: true }
await chat(r2)
generations[genStop] = { id: genStop, total_cost: 0.002 }
upstream = { chunks: reply(`gen-next-${stamp}`, { prompt_tokens: 100, completion_tokens: 50, cost: 0.004 }) }
await chat(r2, { messages: [{ role: 'user', content: 'something else' }] })
await releaseExpiredHolds(later)
assert.deepEqual((await debits(r2)).sort(), [4, 8])

// --- small balance: lower max_tokens instead of refusing ---------------------
const d = await user(20)
upstream = { chunks: reply(`gen-d-${stamp}`, { prompt_tokens: 10, completion_tokens: 10, cost: 0.0001 }) }
assert.equal((await chat(d)).status, 200, '20 credits still chats')
const lowered = Number(sentBodies.at(-1)!.max_tokens)
assert.ok(lowered > 0 && lowered <= 2952, `max_tokens lowered to what 20 credits cover (got ${lowered})`)
assert.equal(await balance(d), 20 - 1)

// --- a long reply near the end of a balance: never longer than hold and balance can pay ---
// The hold covers 8,192 tokens at most; the model writes on until it is told to stop, here at 100,000.
upstream = {
  get chunks() {
    const tokens = Math.min(Number(sentBodies.at(-1)!.max_tokens ?? Infinity), 100_000)
    return reply(`gen-near-end-${sentBodies.length}-${stamp}`, { prompt_tokens: 4096, completion_tokens: tokens, cost: 4096 * 1e-6 + tokens * 2e-5 })
  },
}
const nearEnd = async (credits: number, extra: Record<string, unknown> = {}) => {
  const uid = await user(credits)
  assert.equal((await chat(uid, { model: LONG, ...extra })).status, 200)
  const rows = await sql<{ amount: number; absorbed: number }[]>`select amount, absorbed from public.credit_transactions where user_id = ${uid} and type = 'debit'`
  assert.equal(rows.reduce((n, r) => n + r.absorbed, 0), 0, `${credits} credits, ${JSON.stringify(extra).slice(0, 80)}: we pay nothing`)
  assert.equal(await balance(uid), credits - rows.reduce((n, r) => n + r.amount, 0))
  assert.ok((await balance(uid)) >= 0, 'never below zero')
  return sentBodies.at(-1)!
}
assert.equal((await nearEnd(1_000)).max_tokens, 24_795, 'nothing asked: as long as 1,000 credits pay for, far above the hold')
const asked = await nearEnd(1_000, { max_completion_tokens: 50_000 })
assert.deepEqual([asked.max_tokens, asked.max_completion_tokens], [24_795, undefined], 'asked for more than the balance pays')
assert.equal((await nearEnd(1_000, { max_tokens: 10, max_completion_tokens: 50_000 })).max_tokens, 24_795, 'two lengths: the longer one counts')
assert.equal((await nearEnd(1_000, { max_tokens: 10_000 })).max_tokens, 10_000, 'affordable: sent as asked')
assert.equal((await nearEnd(10_000)).max_tokens, undefined, 'enough for the longest reply: nothing added')
assert.equal((await nearEnd(10_000, { max_tokens: 500_000 })).max_tokens, 500_000, 'enough for the longest reply: sent as asked')
assert.equal((await nearEnd(1_000, { model: MODEL, models: [LONG] })).max_tokens, 24_795, 'a dearer fallback model counts')

const tokens = (n: number) => [{ role: 'user', content: 'abcd'.repeat(n) }]
// A long prompt has the dearer price: 300,000 tokens × $0.000004 = 2,400 of the 3,000 credits.
upstream = {
  get chunks() {
    const n = Math.min(Number(sentBodies.at(-1)!.max_tokens ?? Infinity), 128_000)
    return reply(`gen-tier-${stamp}`, { prompt_tokens: 300_000, completion_tokens: n, cost: 300_000 * 4e-6 + n * 1.5e-5 })
  },
}
const longPrompt = Number((await nearEnd(3_000, { model: TIERED, messages: tokens(300_000) })).max_tokens)
assert.ok(longPrompt > 15_000 && longPrompt <= 20_000, `600 credits are left for the reply (got ${longPrompt})`)
// The added length leaves room for the prompt, also when the prompt is longer than we count.
upstream = { chunks: reply(`gen-tight-${stamp}`, { prompt_tokens: 40_000, completion_tokens: 10, cost: 0.0104 }) }
const tightAsk = { model: TIGHT, messages: tokens(40_000) }
assert.equal((await nearEnd(125, tightAsk)).max_tokens, undefined, 'the balance pays for all the room that is left: nothing added')
const room = Number((await nearEnd(100, tightAsk)).max_tokens)
assert.ok(room > 50_000 && room + 1.5 * 40_000 < 163_840, `prompt and reply fit the model (got ${room})`)
// Extras with a flat fee (web search) are held too, so they are paid at the end of a balance.
upstream = {
  get chunks() {
    const n = Math.min(Number(sentBodies.at(-1)!.max_tokens ?? Infinity), 100_000)
    return reply(`gen-web-${stamp}`, { prompt_tokens: 4096, completion_tokens: n, cost: 0.02 + 4096 * 1e-6 + n * 2e-5 })
  },
}
await nearEnd(300, { plugins: [{ id: 'web' }] })
const router = await user(10_000)
upstream = { chunks: reply(`gen-router-${stamp}`, { prompt_tokens: 10, completion_tokens: 5 }) }
await chat(router, { plugins: [{ id: 'auto-router', allowed_models: [MODEL] }] })
assert.equal(await holdOf(router), 25, 'choosing a model costs nothing extra')

// Too little for a useful reply: the Section E 402.
const e = await user(9)
const tiny = await chat(e)
assert.equal(tiny.status, 402)
assert.equal(tiny.json!.error.code, 'insufficient_quota')
assert.equal(tiny.json!.error.message, 'This needs 25 credits and you have 9 available. Choose a cheaper option, top up or upgrade.')
const zero = await user(0)
assert.equal((await chat(zero)).json!.error.message, "You're out of credits. Top up or upgrade to continue.")

// --- held by a running job: 429 + reset_at, then works right after release ---
const f = await user(30)
await reserveCredits({ uid: f, requestId: `run-f-${stamp}`, provider: 'tavily', estimatedCredits: 26 })
const held = await chat(f)
assert.equal(held.status, 429, 'a temporary shortage is never 402')
assert.equal(held.json!.error.code, 'in_flight_budget_exhausted')
assert.ok(Number(held.json!.error.reset_at) > Date.now() / 1000)
assert.equal(held.json!.error.message, '26 credits are held for chats and generations that are still running or were just stopped. Please try again shortly.')
await releaseCredits(`run-f-${stamp}`)
upstream = { chunks: reply(`gen-f-${stamp}`, { prompt_tokens: 10, completion_tokens: 10, cost: 0.001 }) }
const after = await chat(f)
assert.equal(after.status, 200, `the next message works at once after the refund: ${after.text}`)
// Some credits held, the rest enough for a shorter reply: lower max_tokens instead of a 429.
const gU = await user(46)
await reserveCredits({ uid: gU, requestId: `run-gu-${stamp}`, provider: 'tavily', estimatedCredits: 26 })
upstream = { chunks: reply(`gen-gu-${stamp}`, { prompt_tokens: 10, completion_tokens: 10, cost: 0.0001 }) }
const partly = await chat(gU)
assert.equal(partly.status, 200, `chats while a job runs: ${partly.text}`)
assert.ok(Number(sentBodies.at(-1)!.max_tokens) <= 2952, 'max_tokens lowered to the 20 credits left')

// --- refund on its way: refund first, with the reference --------------------
const g = await user(30)
await reserveCredits({ uid: g, requestId: `run-g-${stamp}`, provider: 'fal', estimatedCredits: 28 })
await sql`update gateway_jobs set status = 'unknown' where id = ${`run-g-${stamp}`}`
const refunding = await chat(g)
assert.equal(refunding.status, 429)
assert.equal(
  refunding.json!.error.message,
  `Your refund of 28 credits is being processed. Please check back in a few minutes. If it hasn't arrived within an hour, email help@okvevo.com with reference run-g-${stamp}.`
)

// --- media quote: same rules, media amounts ---------------------------------
const h = await user(300)
assert.equal(await creditShortfallFor({ uid: h, credits: 200 }), null)
assert.equal(
  (await creditShortfallFor({ uid: h, credits: 1000 }))!.message,
  'This needs 1,000 credits and you have 300 available. Choose a cheaper option, top up or upgrade.'
)

await releaseCredits(`run-g-${stamp}`, { from: ['unknown'] })
const wallets = new Set(await Promise.all(users.map(async (u) => (await getBillingByUserId(sql, u))!.id)))
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => wallets.has(m.billingAccountId)), [], 'ledger clean')

await sql.end()
console.log('chatCost.ledgercheck: ok')
