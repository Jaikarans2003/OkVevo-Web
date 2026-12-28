/**
 * v1.0.2 chat places: a reply that is stopped, cut off or can't be settled gives its place
 * back at once. Its credits stay held until the bill is read, and it is charged once.
 * Places are per person: Starter 3, Pro 6, Max 12, also inside a company.
 * And what the user reads when chat is busy or the supplier refuses: never the supplier's name.
 * Mocked OpenRouter and sign-in; local Supabase. Every case runs and is reported by name.
 * Run: npx tsx src/lib/gateway/chatPlaces.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.OPENROUTER_API_KEY = 'ledgercheck-key'
process.env.TAVILY_API_KEY = 'ledgercheck-key'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { withTx } = await import('@/lib/db/tx')
const { auth } = await import('@/lib/firebase-admin')
const { ensureUserAndBilling, getBillingByOrgId, getBillingByUserId, updateBillingById } = await import('@/lib/db/wallet')
const { grantCredits, PlanConcurrencyError, releaseCredits, reserveCredits } = await import('@/lib/gateway/debit')
const { releaseExpiredHolds } = await import('@/lib/gateway/releaseExpiredHolds')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { createChildOrg } = await import('@/lib/orgs/createChildOrg')
const { joinOrgAsMember } = await import('@/lib/orgs/joinCodes')
const { transferCredits } = await import('@/lib/orgs/transferCredits')
const { upgradeIndividualToOrg } = await import('@/lib/orgs/upgrade')
const { supplierNamesIn } = await import('@/lib/media/supplierNames')
const chatRoute = await import('@/app/api/gateway/chat/completions/route')
const searchRoute = await import('@/app/api/gateway/tavily/[action]/route')

const stamp = Date.now().toString(16)
const MODEL = `ledger/places-${stamp}`
const pricing = { prompt: '0.000001', completion: '0.000002' }
const periodEnd = new Date(Date.now() + 30 * 864e5)

// --- Fakes -----------------------------------------------------------------------------------
/** done: a full reply. open: first words, then silence. cut: first words, then the line breaks. plainCut: a non-streaming reply that breaks. bad: a full reply whose usage can't be booked. refused: the supplier's own error. */
type Mode = 'done' | 'open' | 'cut' | 'plainCut' | 'bad' | 'refused'
const REFUSAL = {
  error: {
    message: 'Provider returned error',
    code: 429,
    metadata: { raw: 'model-x is rate-limited. Add your own key: https://openrouter.ai/settings/integrations or ask support@openrouter.ai', provider_name: 'OpenRouter' },
  },
}
/** The model's own words stay as they are, whatever they say. */
const HELLO = 'hello नमस्ते → openrouter "cost": 1'
let mode: Mode = 'done'
let seq = 0
const bills: Record<string, number> = {}
auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://openrouter.ai/api/v1/models')) {
    return Response.json(url.endsWith('/models') ? { data: [{ id: MODEL, pricing }] } : { data: { pricing } })
  }
  if (url.startsWith('https://openrouter.ai/api/v1/generation?id=')) {
    const id = decodeURIComponent(url.split('id=')[1]!)
    return id in bills ? Response.json({ data: { id, total_cost: bills[id] } }) : new Response('not found', { status: 404 })
  }
  if (url.startsWith('https://api.tavily.com/')) {
    if (mode === 'cut') throw new Error('line broke')
    return Response.json({ detail: { error: 'Unauthorized: get a key at https://app.tavily.com or mail support@tavily.com' } }, { status: 432 })
  }
  if (url !== 'https://openrouter.ai/api/v1/chat/completions') return new Response('not found', { status: 404 })
  const now = mode
  if (now === 'refused') return Response.json(REFUSAL, { status: 429 })
  const id = `gen-${stamp}-${seq++}`
  const usage = { prompt_tokens: now === 'bad' ? 1e12 : 100, completion_tokens: 50, cost: 0.004, cost_details: { upstream_inference_cost: 0.003 }, is_byok: false }
  if ((now === 'bad' || now === 'done') && JSON.parse(String(init?.body)).stream === false) {
    return Response.json({ id, provider: 'SomeSupplier', model: MODEL, choices: [{ message: { content: HELLO } }], usage })
  }
  // Every byte on its own, so letters and lines arrive in pieces.
  const text = [
    ': OPENROUTER PROCESSING\n\n',
    ...[
      { id, provider: 'SomeSupplier', model: MODEL, choices: [{ delta: { content: HELLO } }] },
      ...(now === 'done' || now === 'bad' ? [{ id, provider: 'SomeSupplier', model: MODEL, choices: [], usage }, { id, error: REFUSAL.error, choices: [] }] : []),
    ].map((c) => `data: ${JSON.stringify(c)}\n\n`),
    ...(now === 'done' ? ['data: [DONE]'] : []),
  ].join('')
  const chunks = now === 'done' ? Array.from(new TextEncoder().encode(text), (b) => Uint8Array.of(b)) : [new TextEncoder().encode(text)]
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(c) {
        const chunk = now === 'plainCut' ? undefined : chunks.shift()
        if (chunk) c.enqueue(chunk)
        else if (now === 'open') await new Promise(() => {})
        else if (now === 'cut' || now === 'plainCut') c.error(new Error('line broke'))
        else c.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } }
  )
}) as typeof fetch

// --- Users and messages ----------------------------------------------------------------------
const wallets = new Set<string>()
async function user(plan: 'starter' | 'pro' | 'max' = 'starter') {
  const uid = `places-${seq++}-${stamp}`
  await ensureUserAndBilling(sql, uid, { plan, planStatus: 'active', allocationBalance: 0, topUpBalance: 0, currentPeriodEnd: periodEnd })
  await grantCredits({ uid, amount: 10_000, reason: 'ledgercheck', bucket: 'allocation', requestId: `${uid}-alloc` })
  wallets.add((await getBillingByUserId(sql, uid))!.id)
  return uid
}
const credits = async (uid: string) => (await getBillingByUserId(sql, uid))!.allocationBalance
const jobs = (uid: string) =>
  sql<{ id: string; status: string; estimated_credits: number; generation_id: string | null }[]>`
    select id, status, estimated_credits, generation_id from gateway_jobs where user_id = ${uid} order by created_at`
const debits = async (uid: string) =>
  (await sql<{ amount: number }[]>`select amount from public.credit_transactions where user_id = ${uid} and type = 'debit'`).map((r) => r.amount)

function send(uid: string, extra: Record<string, unknown> = {}) {
  return chatRoute.POST(
    new NextRequest('http://localhost/api/gateway/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' },
      // Every message is different: a resend of the same one is freed by another rule.
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: `message ${seq++}` }], ...extra }),
    })
  )
}
/** Sends a message and reads the whole answer. */
async function chat(uid: string, how: Mode = 'done', extra?: Record<string, unknown>) {
  mode = how
  const res = await send(uid, extra)
  return { status: res.status, text: await res.text().catch(() => ''), headers: res.headers }
}
/** The user presses Stop after the first words. */
async function stop(uid: string) {
  mode = 'open'
  const res = await send(uid)
  assert.equal(res.status, 200, 'the message to stop was refused')
  const reader = res.body!.getReader()
  await reader.read()
  await reader.cancel()
  // The server closes the reply just after: wait until it has set the short bill wait.
  for (let i = 0; i < 100; i++) {
    const [open] = await sql`select 1 from gateway_jobs where user_id = ${uid} and status = 'reserved' and hold_expires_at > now() + interval '5 minutes'`
    if (!open) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('the stopped reply was never closed')
}
/** `n` replies that are still running. */
async function running(uid: string, n: number, orgPublicId?: string) {
  const all = await Promise.allSettled(
    Array.from({ length: n }, () => reserveCredits({ uid, requestId: `run-${seq++}-${stamp}`, provider: 'openrouter', estimatedCredits: 5, orgPublicId }))
  )
  const refused = all.filter((r) => r.status === 'rejected')
  for (const r of refused) assert.ok(r.reason instanceof PlanConcurrencyError, String(r.reason))
  return n - refused.length
}
async function full(uid: string) {
  const res = await chat(uid)
  assert.equal(res.status, 429, `expected "busy", got ${res.status}`)
  const { error } = JSON.parse(res.text)
  assert.equal(error.code, 'plan_concurrency_limit')
  assert.equal(error.message, 'You already have the most replies your plan can run at once. Wait for one to finish or stop one, then send again.')
  assert.ok(error.reset_at > Date.now() / 1000, 'the app shows when it tries again')
  assert.equal(res.headers.get('retry-after'), '30')
  assert.deepEqual(supplierNamesIn(res.text), [])
}
const goes = async (uid: string) => assert.equal((await chat(uid)).status, 200, 'the next message was refused')

const cases: [string, () => Promise<void>][] = []
const test = (name: string, run: () => Promise<void>) => void cases.push([name, run])

// === Timing ==================================================================================
test('one timing line per reply, with every step and no word of the user', async () => {
  const uid = await user()
  const { log } = console
  for (const [how, extra, started] of [['done', {}, true], ['done', { stream: false }, true], ['refused', {}, false]] as const) {
    const lines: string[] = []
    console.log = (l: unknown) => void (String(l).includes('chat timing') && lines.push(String(l)))
    try { await chat(uid, how, extra) } finally { console.log = log }
    assert.equal(lines.length, 1, how)
    const line = JSON.parse(lines[0]!)
    for (const step of ['sign_in_ms', 'read_ms', 'prices_ms', 'db_ms', 'supplier_ms']) assert.ok(Number.isInteger(line[step]), step)
    assert.equal(Number.isInteger(line.first_word_ms), started, how)
    assert.ok(!lines[0]!.includes(uid) && !lines[0]!.includes('hello'))
  }
})

test('a reply does not show our supplier or what we pay', async () => {
  const uid = await user()
  const hidden = /SomeSupplier|OpenRouter|OPENROUTER|cost_details|upstream_inference|is_byok|0\.00[34]/
  const plain = (await chat(uid, 'done', { stream: false })).text
  assert.doesNotMatch(plain, hidden)
  assert.equal(JSON.parse(plain).choices[0].message.content, HELLO)
  assert.deepEqual(JSON.parse(plain).usage, { prompt_tokens: 100, completion_tokens: 50 })
  const lines = (await chat(uid)).text.split('\n').filter(Boolean)
  assert.doesNotMatch(lines.join('\n'), hidden)
  const data = lines.filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)))
  assert.equal(data[0].choices[0].delta.content, HELLO)
  assert.deepEqual(data[1].usage, { prompt_tokens: 100, completion_tokens: 50 })
  assert.equal(data[2].error.code, 429)
  assert.equal(lines.at(-1), 'data: [DONE]')
  // The bill is still read: both replies were charged at the supplier's cost.
  assert.equal((await sql`select 1 from credit_transactions where user_id = ${uid} and type = 'debit' and amount = 8`).length, 2)
})

// === Replies that ended ======================================================================
test('stopped by the user, 4 times on Starter: the next message goes', async () => {
  const uid = await user()
  for (let i = 0; i < 4; i++) await stop(uid)
  await goes(uid)
  assert.equal(await running(uid, 5), 3, 'only running replies take a place')
  await full(uid)
})
test('cut off, 4 times on Starter: the next message goes', async () => {
  const uid = await user()
  for (let i = 0; i < 4; i++) assert.equal((await chat(uid, 'cut')).status, 200)
  await goes(uid)
})
test('a stopped reply keeps its credits held until the bill, then is charged once', async () => {
  const uid = await user()
  await stop(uid)
  const [job] = await jobs(uid)
  assert.equal(job!.status, 'reserved')
  assert.equal(await credits(uid), 10_000 - job!.estimated_credits, 'credits stay held')
  await goes(uid)
  assert.equal(await credits(uid), 10_000 - job!.estimated_credits - 8, 'the next reply is charged on its own')
  bills[job!.generation_id!] = 0.002
  const later = new Date(Date.now() + 5 * 60_000)
  await releaseExpiredHolds(later)
  await releaseExpiredHolds(later)
  assert.deepEqual((await debits(uid)).sort(), [4, 8])
  assert.equal(await credits(uid), 10_000 - 12)
})
test('a non-streaming reply that breaks: place and credits are back at once', async () => {
  const uid = await user()
  for (let i = 0; i < 4; i++) {
    const res = await chat(uid, 'plainCut', { stream: false })
    assert.equal(res.status, 502)
    assert.equal(JSON.parse(res.text).error.message, 'upstream unavailable')
  }
  assert.equal(await credits(uid), 10_000)
  assert.deepEqual((await jobs(uid)).map((j) => j.status), Array(4).fill('released'))
  await goes(uid)
})
test('a reply whose charge fails: the place is free, the bill is still charged', async () => {
  const uid = await user()
  for (const stream of [true, true, false, false]) assert.equal((await chat(uid, 'bad', { stream })).status, 200)
  const open = await jobs(uid)
  assert.deepEqual(open.map((j) => j.status), Array(4).fill('reserved'))
  await goes(uid)
  for (const j of open) bills[j.generation_id!] = 0.002
  await releaseExpiredHolds(new Date(Date.now() + 20 * 60_000))
  assert.deepEqual((await debits(uid)).sort(), [4, 4, 4, 4, 8])
})
test('the server died during replies and the timer has not run: places are free after the hold time', async () => {
  const uid = await user()
  await running(uid, 5)
  await full(uid)
  await sql`update gateway_jobs set hold_expires_at = now() - interval '1 second' where user_id = ${uid} and status = 'reserved'`
  await goes(uid)
})

// === What the user reads when a supplier refuses =============================================
for (const stream of [true, false]) {
  test(`chat refused by the supplier (${stream ? 'streaming' : 'in one piece'}): same shape, no supplier name, nothing charged`, async () => {
    const uid = await user()
    const res = await chat(uid, 'refused', { stream })
    assert.equal(res.status, 429)
    const { error } = JSON.parse(res.text)
    assert.deepEqual([error.message, error.code], ['Provider returned error', 429], 'the app reads these')
    assert.equal(error.metadata.raw, 'model-x is rate-limited. Add your own key: OkVevo or ask OkVevo')
    assert.deepEqual(supplierNamesIn(res.text), [])
    assert.equal(await credits(uid), 10_000)
    assert.deepEqual((await jobs(uid)).map((j) => j.status), ['released'])
  })
}
test('web search refused or unreachable: no supplier name, nothing charged', async () => {
  const uid = await user()
  for (const [how, status] of [['refused', 432], ['cut', 502]] as const) {
    mode = how
    const res = await searchRoute.POST(
      new NextRequest('http://localhost/api/gateway/tavily/search', { method: 'POST', headers: { authorization: `Bearer ${uid}` }, body: JSON.stringify({ query: 'x' }) }),
      { params: Promise.resolve({ action: 'search' }) }
    )
    const text = await res.text()
    assert.equal(res.status, status, text)
    assert.ok(JSON.parse(text), 'still JSON')
    assert.deepEqual(supplierNamesIn(text), [])
  }
  assert.equal(await credits(uid), 10_000)
})
test('a missing key on our side: a plain sentence', async () => {
  const uid = await user()
  const saved = [process.env.OPENROUTER_API_KEY, process.env.TAVILY_API_KEY]
  process.env.OPENROUTER_API_KEY = process.env.TAVILY_API_KEY = ''
  try {
    const search = await searchRoute.POST(
      new NextRequest('http://localhost/api/gateway/tavily/search', { method: 'POST', headers: { authorization: `Bearer ${uid}` }, body: JSON.stringify({ query: 'x' }) }),
      { params: Promise.resolve({ action: 'search' }) }
    )
    for (const [status, text] of [[search.status, await search.text()], [(await send(uid)).status, await (await send(uid)).text()]] as const) {
      assert.equal(status, 500)
      assert.equal(JSON.parse(text).error.message, 'Something went wrong on our side. You were not charged.')
    }
  } finally {
    ;[process.env.OPENROUTER_API_KEY, process.env.TAVILY_API_KEY] = saved
  }
})

// === How many ================================================================================
for (const [plan, places] of [['starter', 3], ['pro', 6], ['max', 12]] as const) {
  test(`${plan}: ${places} replies at the same time, also when all are sent at once`, async () => {
    const uid = await user(plan)
    assert.equal(await running(uid, places + 4), places)
    await full(uid)
  })
}
test('inside a company: the parent company\'s plan, counted per person', async () => {
  const owner = await user('pro')
  const up = await withTx((tx) => upgradeIndividualToOrg(tx, { userId: owner, name: `Places ${stamp}`, kind: 'super_org' }))
  assert.ok(up.ok)
  const parent = (await getBillingByOrgId(sql, up.orgId))!
  await updateBillingById(sql, parent.id, { plan: 'pro', planStatus: 'active', currentPeriodEnd: periodEnd })
  await grantCredits({ billingAccountId: parent.id, amount: 5000, reason: 'ledgercheck', bucket: 'topUp', requestId: `places-parent-${stamp}` })
  const child = await withTx((tx) => createChildOrg(tx, { parentOrgId: up.orgId, name: `Places child ${stamp}`, confirmName: `Places child ${stamp}`, createdBy: owner }))
  assert.ok(child.ok)
  wallets.add(child.billingAccountId)
  const sent = await withTx((tx) => transferCredits(tx, { fromSuperOrgId: up.orgId, toOrgId: child.orgId, credits: 1000, idempotencyKey: `places-${stamp}`, actorUserId: owner }))
  assert.ok(sent.ok)
  for (const who of ['first person', 'second person, own places']) {
    const uid = await user()
    assert.ok((await withTx((tx) => joinOrgAsMember(tx, { orgId: child.orgId, userId: uid }))).ok)
    assert.equal(await running(uid, 9, child.orgPublicId), 6, who)
  }
})

// === Run =====================================================================================
const failed: string[] = []
for (const [name, run] of cases) {
  if (process.argv[2] && !name.includes(process.argv[2])) continue
  try {
    await run()
    console.log(`ok    ${name}`)
  } catch (err) {
    failed.push(name)
    console.log(`FAIL  ${name}\n      ${String((err as Error).message).split('\n').slice(0, 6).join('\n      ')}`)
  }
}
// Leave no open hold behind for the next check on this database.
for (const { id } of await sql<{ id: string }[]>`select id from gateway_jobs where status = 'reserved' and billing_account_id in ${sql([...wallets])}`) await releaseCredits(id)
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => wallets.has(m.billingAccountId)), [], 'ledger clean')
await sql.end({ timeout: 1 })
console.log(failed.length ? `chatPlaces.ledgercheck: ${failed.length} of ${cases.length} failed` : 'chatPlaces.ledgercheck: ok')
if (failed.length) process.exit(1)
