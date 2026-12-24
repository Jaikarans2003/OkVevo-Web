/**
 * W4 history: one line per generation (all charge and refund rows of a request),
 * net amount, net 0 hidden, never split across pages; grants, expiries and rows
 * with no request stay as their own lines. Local Supabase.
 * Run: npx tsx src/lib/billing/historyGroups.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId } = await import('@/lib/db/wallet')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { listBillingTransactions } = await import('@/lib/api/billingTransactions')

const stamp = Date.now().toString(16)
const uid = `history-${stamp}`
await ensureUserAndBilling(sql, uid, {
  plan: 'starter',
  planStatus: 'active',
  allocationBalance: 0,
  topUpBalance: 0,
  currentPeriodEnd: new Date(Date.now() + 30 * 864e5),
})
const billingId = (await getBillingByUserId(sql, uid))!.id

let tick = 0
const base = Date.parse('2026-12-01T00:00:00Z')
// Rows a few microseconds apart, so groups share a millisecond and the cursor must keep microseconds.
const at = () => {
  tick += 1
  return `${new Date(base + Math.floor(tick / 3)).toISOString().slice(0, 23)}${String(tick % 3).padStart(3, '0')}Z`
}
async function row(id: string, type: string, amount: number, requestId: string | null, when = at()) {
  await sql`
    insert into public.credit_transactions (id, billing_account_id, user_id, type, bucket, amount, request_id, model, created_at)
    values (${id}, ${billingId}, ${uid}, ${type}, 'allocation', ${amount}, ${requestId}, 'ledger-model', ${when}::text::timestamptz)
  `
}
const r = (n: string) => `${n}-${stamp}`

await row(r('grant'), 'grant', 10_000, r('grant'))
// Media: hold charged on two lots, then a capture refund → one line, net 1,200.
await row(r('m1'), 'debit', 1500, r('m1'))
await row(`${r('m1')}:alloc:2`, 'debit', 500, r('m1'))
await row(`${r('m1')}:capture`, 'refund', 800, r('m1'))
// Charged and fully refunded: hidden.
await row(r('m0'), 'debit', 300, r('m0'))
await row(`${r('m0')}:capture`, 'refund', 300, r('m0'))
// 60 rows of one generation stay one line on one page.
for (let i = 0; i < 60; i++) await row(`${r('big')}:alloc:${i}`, 'debit', 1, r('big'))
// Rows with no request id are never merged.
await row(r('expire'), 'expire', 10, null)
await row(r('loose'), 'debit', 7, null)
// 120 chat replies.
for (let i = 0; i < 120; i++) await row(r(`chat${i}`), 'debit', 5, r(`chat${i}`))

await sql`
  update public.billing_accounts set allocation_balance = (
    select sum(case when type in ('grant', 'refund') then amount else -amount end)
      from public.credit_transactions where billing_account_id = ${billingId}
  ) where id = ${billingId}
`

type Item = Awaited<ReturnType<typeof listBillingTransactions>>['items'][number]
const lines: Item[] = []
const pages: number[] = []
let cursor: string | null = null
do {
  const page = await listBillingTransactions(billingId, cursor)
  pages.push(page.items.length)
  lines.push(...page.items)
  cursor = page.nextCursor
  assert.ok(pages.length < 10, 'paging ends')
} while (cursor)

const byRequest = (id: string) => lines.filter((l) => l.requestId === id)
assert.equal(lines.length, 1 + 1 + 1 + 2 + 120, 'one line per generation, net-0 hidden')
assert.equal(new Set(lines.map((l) => l.id)).size, lines.length, 'no line twice')
assert.deepEqual(pages, [50, 50, 25], 'pages hold 50 lines')

const m1 = byRequest(r('m1'))
assert.equal(m1.length, 1)
assert.equal(m1[0]!.type, 'debit')
assert.equal(m1[0]!.amount, 1200, 'net amount')
assert.equal(byRequest(r('m0')).length, 0, 'a fully refunded generation is hidden')
assert.equal(byRequest(r('big')).length, 1)
assert.equal(byRequest(r('big'))[0]!.amount, 60, 'a 60-row generation is one line, never split')
assert.ok(lines.some((l) => l.id === r('expire') && l.type === 'expire' && l.amount === 10))
assert.ok(lines.some((l) => l.id === r('loose') && l.amount === 7))
assert.equal(byRequest(r('grant'))[0]!.type, 'grant')
const times = lines.map((l) => l.createdAt)
assert.deepEqual(times, [...times].sort().reverse(), 'newest first')

const mine = await listBillingTransactions(billingId, null, uid)
assert.equal(mine.items[0]!.id, lines[0]!.id, 'member filter keeps the grouping')

const bad = (await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === billingId)
assert.deepEqual(bad, [], 'wallet matches its ledger')

await sql.end()
console.log('historyGroups.ledgercheck: ok')
