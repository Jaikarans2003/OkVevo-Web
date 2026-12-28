/**
 * The monthly refresh of plan credits, through the real timer and the real Razorpay webhook.
 * Every billing month gives the plan credits exactly once; top-up credits are never touched;
 * a cancelled or smaller plan starts at the end of the cycle.
 * Run: DATABASE_URL=… npx tsx src/lib/billing/monthlyRefresh.ledgercheck.ts (a clean database: the timer visits every wallet)
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.CRON_SECRET = 'monthly-refresh-check'
process.env.RAZORPAY_KEY_ID ??= 'rzp_test_layer1_dummy'
process.env.RAZORPAY_KEY_SECRET ??= 'layer1_dummy_key_secret'
process.env.RAZORPAY_WEBHOOK_SECRET ??= 'layer1_dummy_webhook_secret'
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:9099'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, insertCreditTransaction, updateBillingByUserId } = await import('@/lib/db/wallet')
const { grantCredits } = await import('@/lib/gateway/debit')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { installRazorpayApiMock, postWebhook, restoreClock, setClock } = await import('@/lib/billing/layer1Harness')
const { subscriptionActivatedPayload, subscriptionChargedPayload, subscriptionStatusPayload, subscriptionUpdatedPayload } =
  await import('@/lib/billing/__fixtures__/razorpayEvents')
const { SUBSCRIPTION_PLANS } = await import('@/config/razorpay')
const { POST: timerRoute } = await import('@/app/api/cron/allocation-refresh/route')

await installRazorpayApiMock()

const CREDITS = {
  starter: SUBSCRIPTION_PLANS.starter.creditsIncluded,
  pro: SUBSCRIPTION_PLANS.pro.creditsIncluded,
}
const HOUR = 3600_000
const DAY = 24 * HOUR
const at = (iso: string) => new Date(iso).getTime()
const unix = (ms: number) => Math.floor(ms / 1000)

type Period = { start: number; end: number }
type Sub = { uid: string; sub: string; plan: 'starter' | 'pro'; billing: 'monthly' | 'annual' }

let seq = 0
const person = (tag: string, plan: Sub['plan'] = 'starter', billing: Sub['billing'] = 'monthly'): Sub => {
  const uid = `mr-${tag}-${++seq}`
  return { uid, sub: `sub_${uid}`, plan, billing }
}
const fixture = (p: Sub, t: Period) => ({
  subscriptionId: p.sub, userId: p.uid, planType: p.plan, billingPeriod: p.billing,
  currentStart: unix(t.start), currentEnd: unix(t.end),
})
async function send(eventType: string, payload: Record<string, unknown>) {
  const { status, json } = await postWebhook({ eventType, payload })
  assert.equal(status, 200, `${eventType}: ${JSON.stringify(json)}`)
}
const activate = (p: Sub, t: Period, notes?: Record<string, string>) =>
  send('subscription.activated', subscriptionActivatedPayload({ ...fixture(p, t), notes }))
const charge = (p: Sub, t: Period) => send('subscription.charged', subscriptionChargedPayload(fixture(p, t)))

/** One run of the timer at this time. */
async function timer(ms: number) {
  setClock(new Date(ms))
  const res = await timerRoute(new NextRequest('http://localhost/api/cron/allocation-refresh', {
    method: 'POST', headers: { authorization: 'Bearer monthly-refresh-check' },
  }))
  return res.status
}
const wallet = async (p: Sub) => (await getBillingByUserId(sql, p.uid))!
const planCredits = async (p: Sub) => (await wallet(p)).allocationBalance
/** How many times plan credits were given. */
const grants = async (p: Sub) =>
  Number((await sql`select count(*) from credit_transactions
    where billing_account_id = ${(await wallet(p)).id} and type = 'grant' and bucket = 'allocation'`)[0]!.count)
async function spend(p: Sub, amount: number) {
  const w = await wallet(p)
  await insertCreditTransaction(sql, `mr-spend-${p.uid}-${++seq}`, w.id, { user_id: p.uid, type: 'debit', amount, bucket: 'allocation' })
  await updateBillingByUserId(sql, p.uid, { allocationBalance: w.allocationBalance - amount })
}
async function ledgerMatches(p: Sub) {
  const { id } = await wallet(p)
  assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => m.billingAccountId === id), [], 'wallet and ledger agree')
}
/** Midnights at 00:10 UTC, when the timer runs, from one time to another. Long stretches: every fifth night, a refresh too many still counts. */
function* nights(from: number, to: number) {
  const step = to - from > 60 * DAY ? 5 * DAY : DAY
  for (let t = Math.floor(from / DAY) * DAY + 10 * 60_000; t < to; t += step) if (t >= from) yield t
}

/** Razorpay: a period starts at the time of payment and ends at midnight in India (18:30 UTC). */
const JAN26: Period = { start: at('2027-01-26T10:24:31Z'), end: at('2027-02-25T18:30:00Z') }
const FEB26: Period = { start: JAN26.end, end: at('2027-03-25T18:30:00Z') }

const scenarios: Array<[string, () => Promise<void>]> = []
const scenario = (name: string, fn: () => Promise<void>) => scenarios.push([name, fn])

// --- exactly once per billing month ---

/** A monthly plan over several paid periods: the timer runs twice every night, and Razorpay's message comes late. */
async function monthlyYear(p: Sub, ends: string[], start: string, lateBy: number[]) {
  const periods = ends.map((end, i) => ({ start: at(i ? ends[i - 1]! : start), end: at(end) }))
  setClock(new Date(periods[0]!.start))
  await activate(p, periods[0]!)
  for (const [i, t] of periods.entries()) {
    const paidAt = i ? t.start + lateBy[i % lateBy.length]! : t.start
    if (i) {
      for (const night of nights(t.start, paidAt)) await timer(night)
      assert.equal(await grants(p), i, `no credits for month ${i + 1} before it is paid`)
      setClock(new Date(paidAt))
      await charge(p, t)
      await charge(p, t) // the same payment told twice
    }
    assert.equal(await planCredits(p), CREDITS[p.plan], `month ${i + 1}: full plan credits right after the payment`)
    await spend(p, 100)
    for (const night of nights(paidAt, t.end)) {
      assert.equal(await timer(night), 200)
      assert.equal(await timer(night + 60_000), 200)
      assert.equal(await planCredits(p), CREDITS[p.plan] - 100, `${new Date(night).toISOString()}: only what was spent is gone`)
    }
    assert.equal(await grants(p), i + 1, `month ${i + 1}: given once`)
  }
  await ledgerMatches(p)
}
scenario('monthly plan: once per paid month, timer twice a night, payment told late and twice', () =>
  monthlyYear(person('monthly'), ['2027-02-25T18:30:00Z', '2027-03-25T18:30:00Z', '2027-04-25T18:30:00Z', '2027-05-25T18:30:00Z'],
    '2027-01-26T10:24:31Z', [HOUR / 2, 9 * HOUR, 30 * HOUR]))
scenario('monthly plan from the 31st: short months do not move or double the refresh', () =>
  monthlyYear(person('jan31'), ['2027-02-28T10:00:00Z', '2027-03-31T10:00:00Z', '2027-04-30T10:00:00Z', '2027-05-31T10:00:00Z'],
    '2027-01-31T10:00:00Z', [HOUR / 2]))

scenario('payment told early: the new month still starts at its time, once', async () => {
  const p = person('early')
  setClock(new Date(JAN26.start))
  await activate(p, JAN26)
  await spend(p, 100)
  setClock(new Date(JAN26.end - 2 * HOUR))
  await charge(p, FEB26)
  for (const night of nights(JAN26.end - 2 * HOUR, FEB26.end)) await timer(night)
  assert.equal(await planCredits(p), CREDITS.starter)
  assert.equal(await grants(p), 2)
  await ledgerMatches(p)
})

const YEAR: Period = { start: at('2027-01-31T10:24:31Z'), end: at('2028-01-30T18:30:00Z') }
scenario('yearly plan: 12 refreshes in the year, none after it, and again after the renewal', async () => {
  const p = person('yearly', 'starter', 'annual')
  setClock(new Date(YEAR.start))
  await activate(p, YEAR)
  let last = 1
  for (const night of nights(YEAR.start, YEAR.end)) {
    await timer(night)
    await timer(night + 60_000)
    const n = await grants(p)
    if (n > last) {
      assert.equal(await planCredits(p), CREDITS.starter, 'unspent credits do not pile up')
      await spend(p, 100)
      last = n
    } else assert.equal(await planCredits(p), CREDITS.starter - (n > 1 ? 100 : 0))
  }
  assert.equal(await grants(p), 12)
  for (const night of nights(YEAR.end, YEAR.end + 3 * DAY)) await timer(night)
  assert.equal(await grants(p), 12, 'nothing for a year that is not paid')
  setClock(new Date(YEAR.end + 3 * DAY))
  await charge(p, { start: YEAR.end, end: at('2029-01-30T18:30:00Z') })
  assert.equal(await planCredits(p), CREDITS.starter)
  await timer(YEAR.end + 4 * DAY)
  assert.equal(await grants(p), 13)
  await ledgerMatches(p)
})

scenario('timer off for 70 days: one refresh, not three', async () => {
  const p = person('late', 'starter', 'annual')
  setClock(new Date(YEAR.start))
  await activate(p, YEAR)
  await spend(p, 400)
  const back = YEAR.start + 70 * DAY
  await timer(back)
  await timer(back + HOUR)
  assert.equal(await planCredits(p), CREDITS.starter)
  assert.equal(await grants(p), 2)
  await ledgerMatches(p)
})

scenario('crash: one broken wallet changes nothing in itself and does not stop the others; the next run repairs it', async () => {
  const people = [person('crash', 'starter', 'annual'), person('after', 'starter', 'annual'), person('after', 'starter', 'annual')]
  setClock(new Date(YEAR.start))
  for (const p of people) {
    await activate(p, YEAR)
    await spend(p, 400)
  }
  const [broken, ...others] = people as [Sub, ...Sub[]]
  const { id } = await wallet(broken)
  await sql.unsafe(`create function mr_crash() returns trigger language plpgsql as $$ begin
    if new.billing_account_id = '${id}' then raise exception 'crash in the middle'; end if; return new; end $$;
    create trigger mr_crash before insert on credit_transactions for each row execute function mr_crash()`)
  const due = YEAR.start + 40 * DAY
  let status = 0
  try { status = await timer(due) } catch { /* the whole run died */ }
  await sql.unsafe('drop trigger mr_crash on credit_transactions; drop function mr_crash()')
  for (const p of others) assert.equal(await planCredits(p), CREDITS.starter, 'the others got their month')
  assert.equal(await planCredits(broken), CREDITS.starter - 400, 'nothing half done')
  assert.equal(status, 500, 'the run is reported as failed')
  assert.equal(await timer(due + HOUR), 200)
  for (const p of people) {
    assert.equal(await planCredits(p), CREDITS.starter)
    assert.equal(await grants(p), 2)
    await ledgerMatches(p)
  }
})

scenario('timer, timer and payment at the same moment: once', async () => {
  const p = person('race')
  setClock(new Date(JAN26.start))
  await activate(p, JAN26)
  await spend(p, 100)
  const now = JAN26.end + HOUR
  setClock(new Date(now))
  await Promise.all([charge(p, FEB26), charge(p, FEB26), timer(now), timer(now)])
  await timer(now + DAY)
  assert.equal(await planCredits(p), CREDITS.starter)
  assert.equal(await grants(p), 2)
  await ledgerMatches(p)
})

// --- credits from before the subscription stamp, and several grants in one month ---

scenario('two old grants without a stamp, one refresh: the wallet is the plan amount', async () => {
  const p = person('old', 'starter', 'annual')
  setClock(new Date(YEAR.start))
  for (const n of [1, 2]) await grantCredits({ uid: p.uid, amount: CREDITS.starter, reason: 'old', bucket: 'allocation', requestId: `${p.uid}-${n}` })
  await updateBillingByUserId(sql, p.uid, {
    plan: 'starter', planStatus: 'active', billingCycle: 'yearly', creditsIncluded: CREDITS.starter, razorpaySubscriptionId: p.sub,
    currentPeriodEnd: new Date(YEAR.end), nextAllocationDate: new Date(YEAR.start + 28 * DAY),
  })
  await timer(YEAR.start + 29 * DAY)
  assert.equal(await planCredits(p), CREDITS.starter)
  await ledgerMatches(p)
  // The year ends unpaid: nothing of it stays behind.
  await timer(YEAR.end + HOUR)
  assert.equal(await planCredits(p), 0)
  await ledgerMatches(p)
})

scenario('two grants that end on the same day end together, and the ledger shows both', async () => {
  const p = person('pair')
  setClock(new Date(JAN26.start))
  await ensureUserAndBilling(sql, p.uid)
  for (const n of [1, 2]) {
    await grantCredits({ uid: p.uid, amount: 300, reason: 'old', bucket: 'allocation', mode: 'add', requestId: `${p.uid}-${n}`, expiresAt: new Date(JAN26.end) })
  }
  assert.equal(await planCredits(p), 600)
  await timer(JAN26.end + HOUR)
  assert.equal(await planCredits(p), 0)
  await ledgerMatches(p)
})

scenario('bigger plan in the middle of the month: the next month is the new plan amount, not both', async () => {
  const p = person('bigger')
  setClock(new Date(JAN26.start))
  await activate(p, JAN26)
  setClock(new Date(JAN26.start + 10 * DAY))
  const pro: Sub = { ...p, plan: 'pro' }
  await send('subscription.updated', subscriptionUpdatedPayload(fixture(pro, JAN26)))
  assert.ok((await planCredits(p)) > CREDITS.starter, 'the difference is added')
  setClock(new Date(JAN26.end + HOUR))
  await charge(pro, FEB26)
  assert.equal(await planCredits(p), CREDITS.pro)
  await timer(JAN26.end + DAY)
  assert.equal(await planCredits(p), CREDITS.pro)
  await ledgerMatches(p)
})

scenario('bigger plan on a new subscription: the rest of the old one stays until its own end, then only the new plan', async () => {
  const old = person('upgrade')
  const big: Sub = { ...old, sub: `${old.sub}_new`, plan: 'pro' }
  const first: Period = { start: JAN26.start + 10 * DAY, end: at('2027-03-04T18:30:00Z') }
  setClock(new Date(JAN26.start))
  await activate(old, JAN26)
  setClock(new Date(first.start))
  await activate(big, first, { upgrade_flow: 'true', replacing_subscription_id: old.sub, schedule_change_at: 'now' })
  for (const night of nights(first.start, JAN26.end)) await timer(night)
  assert.equal(await planCredits(old), CREDITS.starter + CREDITS.pro)
  for (const night of nights(JAN26.end, first.end)) await timer(night)
  assert.equal(await planCredits(old), CREDITS.pro)
  setClock(new Date(first.end + HOUR))
  await charge(big, { start: first.end, end: at('2027-04-04T18:30:00Z') })
  await timer(first.end + DAY)
  assert.deepEqual([await planCredits(old), await grants(old)], [CREDITS.pro, 3])
  await ledgerMatches(old)
})

// --- extra credits ---

scenario('extra credits and their year are not touched by the refresh, and end after one year', async () => {
  const p = person('extra', 'starter', 'annual')
  setClock(new Date(YEAR.start))
  await activate(p, YEAR)
  await grantCredits({ uid: p.uid, amount: 700, reason: 'top_up', bucket: 'topUp', requestId: `${p.uid}-extra` })
  const extra = async () => ({
    left: (await wallet(p)).topUpBalance,
    rows: (await sql`select id, type, amount, expires_at from credit_transactions
      where billing_account_id = ${(await wallet(p)).id} and bucket = 'top_up' order by created_at`).map((r) => ({ ...r })),
  })
  const before = await extra()
  assert.equal(before.left, 700)
  assert.equal(new Date(String((before.rows[0] as { expires_at: Date }).expires_at)).getTime(), Math.floor((YEAR.start + 365 * DAY) / 1000) * 1000)
  for (const night of nights(YEAR.start, YEAR.end)) await timer(night)
  setClock(new Date(YEAR.end + HOUR))
  await charge(p, { start: YEAR.end, end: at('2029-01-30T18:30:00Z') })
  assert.deepEqual(await extra(), before, 'a year of refreshes and a renewal changed nothing')
  await timer(YEAR.start + 366 * DAY)
  await timer(YEAR.start + 367 * DAY)
  assert.equal((await wallet(p)).topUpBalance, 0, 'gone after one year')
  assert.equal(await planCredits(p), CREDITS.starter, 'plan credits stay')
  await ledgerMatches(p)
})

// --- cancelled and smaller plans ---

for (const [billing, t] of [['monthly', JAN26], ['annual', YEAR]] as const) {
  scenario(`cancelled ${billing} plan: everything until the end of the cycle, nothing after, even when Razorpay is silent`, async () => {
    const p = person('cancel', 'pro', billing)
    setClock(new Date(t.start))
    await activate(p, t)
    await updateBillingByUserId(sql, p.uid, { cancelAtPeriodEnd: true })
    for (const night of nights(t.start, t.end)) await timer(night)
    await grantCredits({ uid: p.uid, amount: 700, reason: 'top_up', bucket: 'topUp', requestId: `${p.uid}-extra` })
    const given = billing === 'annual' ? 12 : 1
    assert.equal(await grants(p), given, 'the paid cycle is given in full')
    assert.equal(await planCredits(p), CREDITS.pro)
    for (const night of nights(t.end, t.end + 3 * DAY)) await timer(night) // no word from Razorpay yet
    assert.equal(await grants(p), given, 'no new month')
    assert.equal(await planCredits(p), 0, 'the rest ended with the cycle')
    await send('subscription.cancelled', subscriptionStatusPayload({ ...fixture(p, t), status: 'cancelled' }))
    await timer(t.end + 40 * DAY)
    const w = await wallet(p)
    assert.deepEqual([await grants(p), w.allocationBalance, w.topUpBalance, w.planStatus], [given, 0, 700, 'cancelled'])
    await ledgerMatches(p)
  })
}

scenario('smaller plan: the old plan until the end of the cycle, then exactly the new one', async () => {
  const old = person('smaller', 'pro')
  const small: Sub = { ...old, sub: `${old.sub}_new`, plan: 'starter' }
  setClock(new Date(JAN26.start))
  await activate(old, JAN26)
  await updateBillingByUserId(sql, old.uid, { hasScheduledChanges: true, scheduledChangeAt: new Date(JAN26.end), scheduledPlanType: 'starter' })
  await spend(old, 100)
  for (const night of nights(JAN26.start, JAN26.end)) await timer(night)
  assert.equal(await planCredits(old), CREDITS.pro - 100, 'nothing changes before the end')
  assert.equal((await wallet(old)).plan, 'pro')
  const start = (notes: Sub) => activate(notes, FEB26, { upgrade_flow: 'true', replacing_subscription_id: old.sub, schedule_change_at: 'cycle_end' })

  setClock(new Date(JAN26.end + HOUR)) // before the timer has run
  await start(small)
  assert.equal(await planCredits(old), CREDITS.starter, 'what was left of the old plan does not come along')
  await charge(small, FEB26)
  for (const night of nights(JAN26.end + HOUR, FEB26.end)) await timer(night)
  assert.deepEqual([await planCredits(old), await grants(old), (await wallet(old)).plan], [CREDITS.starter, 2, 'starter'])
  await ledgerMatches(old)
})

scenario('smaller plan, Razorpay a day late: no month of the old plan in between', async () => {
  const old = person('smaller-late', 'pro')
  const small: Sub = { ...old, sub: `${old.sub}_new`, plan: 'starter' }
  setClock(new Date(JAN26.start))
  await activate(old, JAN26)
  await updateBillingByUserId(sql, old.uid, { hasScheduledChanges: true, scheduledChangeAt: new Date(JAN26.end), scheduledPlanType: 'starter' })
  for (const night of nights(JAN26.end, JAN26.end + 2 * DAY)) await timer(night)
  assert.deepEqual([await planCredits(old), await grants(old)], [0, 1])
  setClock(new Date(JAN26.end + 2 * DAY))
  await activate(small, FEB26, { upgrade_flow: 'true', replacing_subscription_id: old.sub, schedule_change_at: 'cycle_end' })
  await timer(JAN26.end + 3 * DAY)
  assert.deepEqual([await planCredits(old), await grants(old)], [CREDITS.starter, 2])
  await ledgerMatches(old)
})

let failures = 0
const { log, error } = console
for (const [name, fn] of scenarios) {
  try {
    console.log = console.error = () => {} // the routes talk a lot
    await fn()
    log(`  ok  ${name}`)
  } catch (err) {
    failures += 1
    log(`FAIL  ${name}\n      ${err instanceof Error ? err.message.split('\n').slice(0, 8).join('\n      ') : err}`)
  } finally {
    Object.assign(console, { log, error })
    restoreClock()
  }
}
console.log(`monthlyRefresh.ledgercheck: ${scenarios.length - failures}/${scenarios.length} passed`)
await sql.end({ timeout: 1 })
if (failures) process.exit(1)
