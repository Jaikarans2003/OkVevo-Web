/**
 * A message from Razorpay that never arrived: the daily timer asks Razorpay and puts our plan right, once.
 * Through the real timer and the real webhook, with a pretend Razorpay and clock.
 * Run: DATABASE_URL=... npx tsx src/lib/billing/missedMessages.ledgercheck.ts (a clean database: the timer visits every wallet)
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:9099'
process.env.CRON_SECRET = 'missed-messages-check'
process.env.RAZORPAY_KEY_ID ??= 'rzp_test_layer1_dummy'
process.env.RAZORPAY_KEY_SECRET ??= 'layer1_dummy_key_secret'
process.env.RAZORPAY_WEBHOOK_SECRET ??= 'layer1_dummy_webhook_secret'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { getBillingByUserId, getRazorpaySubscription, upsertRazorpaySubscription } = await import('@/lib/db/wallet')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { getBillingSummary, installFirebaseAuthMock, installRazorpayApiMock, postWebhook, resetRazorpayCalls, restoreClock, setClock, setRazorpayResponder } =
  await import('@/lib/billing/layer1Harness')
const { subscriptionActivatedPayload } = await import('@/lib/billing/__fixtures__/razorpayEvents')
const { getRazorpayPlanId, SUBSCRIPTION_PLANS } = await import('@/config/razorpay')
const { listTable } = await import('@/lib/admin/tables')
const { POST: timerRoute } = await import('@/app/api/cron/allocation-refresh/route')
await installRazorpayApiMock()
await installFirebaseAuthMock()

const STARTER = SUBSCRIPTION_PLANS.starter.creditsIncluded
const PRO = SUBSCRIPTION_PLANS.pro.creditsIncluded
const DAY = 24 * 3600_000
const at = (iso: string) => new Date(iso).getTime()
const unix = (ms: number) => Math.floor(ms / 1000)
type Period = { start: number; end: number }
const JAN: Period = { start: at('2027-01-26T10:24:31Z'), end: at('2027-02-25T18:30:00Z') }
const FEB: Period = { start: JAN.end, end: at('2027-03-25T18:30:00Z') }
const MAR: Period = { start: FEB.end, end: at('2027-04-25T18:30:00Z') }
const YEAR: Period = { start: JAN.start, end: at('2028-01-25T18:30:00Z') }

// === The pretend Razorpay ======================================================================
type Sub = Record<string, unknown> & { id: string; status: string; notes: Record<string, string>; current_start: number | null; current_end: number | null }
type Pay = { id: string; amount: number; currency: string; status: string; method: string; amount_refunded: number; created_at: number; notes: unknown[] }
type Invoice = { id: string; subscription_id: string; status: string; billing_start: number; billing_end: number; paid_at: number | null; payment_id: string | null }
const subs = new Map<string, Sub>()
const pays = new Map<string, Pay>()
let invoices: Invoice[] = []
let down = false
const cancelsAt = new Set<string>()
setRazorpayResponder(({ method, url, data }) => {
  if (down) throw Object.assign(new Error('gateway timeout'), { statusCode: 504 })
  const q = (data ?? {}) as { count?: number; skip?: number; subscription_id?: string }
  const page = <T>(all: T[]) => ({ items: all.slice(q.skip ?? 0, (q.skip ?? 0) + (q.count ?? 10)) })
  const [, kind, id, action] = url.split('/')
  if (action === 'cancel') { cancelsAt.add(id!); return { status: 'active' } }
  if (method !== 'get') return { id: 'x' }
  if (kind === 'subscriptions') return id ? { ...subs.get(id) } : page([...subs.values()].map((s) => ({ ...s })))
  if (kind === 'invoices') return page(invoices.filter((i) => i.subscription_id === q.subscription_id))
  if (kind === 'payments') return { ...pays.get(id!) }
  throw new Error(`the pretend Razorpay does not know ${method} ${url}`)
})

const stamp = Date.now().toString(16)
let seq = 0
type Plan = { uid: string; sub: string; plan: 'starter' | 'pro'; billing: 'monthly' | 'annual' }
const person = (tag: string, plan: Plan['plan'] = 'starter', billing: Plan['billing'] = 'monthly'): Plan =>
  ({ uid: `mm-${tag}-${stamp}`, sub: `sub_mm_${tag}_${stamp}`, plan, billing })
const s = (p: Plan) => subs.get(p.sub)!

/** Razorpay takes the money for a period. */
function pay(p: Plan, t: Period, when = t.start): Pay {
  const id = `pay_mm_${++seq}_${stamp}`
  const payment = { id, amount: 1900, currency: 'USD', status: 'captured', method: 'upi', amount_refunded: 0, created_at: unix(when), notes: [] }
  pays.set(id, payment)
  invoices = [{ id: `inv_${seq}`, subscription_id: p.sub, status: 'paid', billing_start: unix(t.start), billing_end: unix(t.end), paid_at: unix(when), payment_id: id }, ...invoices]
  Object.assign(s(p), { status: 'active', current_start: unix(t.start), current_end: unix(t.end), paid_count: Number(s(p).paid_count) + 1 })
  return payment
}
function open(p: Plan, notes: Record<string, string> = {}, status = 'created') {
  subs.set(p.sub, {
    id: p.sub, entity: 'subscription', plan_id: getRazorpayPlanId(p.plan, p.billing, 'USD'), status, current_start: null, current_end: null, paid_count: 0, has_scheduled_changes: false,
    notes: { userId: p.uid, planType: p.plan, billingPeriod: p.billing, currency: 'USD', ...notes },
  })
}
const message = (p: Plan, name: string, payment?: Pay) =>
  ({ eventType: `subscription.${name}`, payload: { subscription: { entity: { ...s(p) } }, ...(payment && { payment: { entity: { ...payment } } }) } })
async function send(m: { eventType: string; payload: Record<string, unknown> }) {
  const { status, json } = await postWebhook(m)
  assert.equal(status, 200, `${m.eventType}: ${JSON.stringify(json)}`)
}
/** Buys the plan and we hear about it: the normal start. */
async function start(p: Plan, t: Period): Promise<Pay> {
  setClock(new Date(t.start))
  open(p)
  const payment = pay(p, t)
  await send({ eventType: 'subscription.activated', payload: { ...subscriptionActivatedPayload({ subscriptionId: p.sub, userId: p.uid, planType: p.plan, billingPeriod: p.billing, currentStart: unix(t.start), currentEnd: unix(t.end) }), payment: { entity: payment } } })
  await send(message(p, 'charged', payment))
  return payment
}
async function timer(ms: number) {
  setClock(new Date(ms))
  return (await timerRoute(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: 'Bearer missed-messages-check' } }))).status
}
const wallet = async (p: Plan) => (await getBillingByUserId(sql, p.uid))!
/** Plan, state, plan credits, end of the paid time, and how often plan credits were given. */
const has = async (p: Plan) => {
  const w = await wallet(p)
  const [g] = await sql`select count(*)::int as n from credit_transactions where billing_account_id = ${w.id} and type = 'grant' and bucket = 'allocation' and amount > 0`
  return { plan: w.plan, status: w.planStatus, credits: w.allocationBalance, end: w.currentPeriodEnd?.getTime(), ends: w.cancelAtPeriodEnd, given: g!.n }
}
const records = async (p: Plan) => (await sql`select data ->> 'text' as text, data ->> 'severity' as severity from ops_alerts where data ->> 'condition' = 'plan-corrected' and data ->> 'id' like ${`${p.sub}%`}`)
const shown = async (p: Plan) => (await getBillingSummary(p.uid)).json as { status: string; entitled: boolean }

const scenarios: Array<[string, () => Promise<void>]> = []
const scenario = (name: string, fn: () => Promise<void>) => scenarios.push([name, fn])

// === Cancelled =================================================================================
scenario('cancelled in the UPI app, the message arrives: usable until the paid month ends, no new credits, then over', async () => {
  const p = person('told')
  await start(p, JAN)
  setClock(new Date(JAN.start + 5 * DAY))
  s(p).status = 'cancelled'
  await send(message(p, 'cancelled'))
  const paid = { plan: 'starter', status: 'active', credits: STARTER, end: JAN.end, ends: true, given: 1 }
  assert.deepEqual(await has(p), paid)
  assert.equal((await shown(p)).entitled, true)
  await timer(JAN.start + 6 * DAY)
  assert.deepEqual(await has(p), paid)
  assert.equal((await records(p)).length, 0, 'nothing was wrong')
  await timer(JAN.end + DAY)
  assert.deepEqual(await has(p), { ...paid, status: 'cancelled', credits: 0, ends: false })
  assert.deepEqual((await records(p)).map((r) => r.severity), ['INFO'], 'the normal end is no alarm')
})
scenario('cancelled in the UPI app, no message: the timer finds it, records it once, and the late message changes nothing', async () => {
  const p = person('silent')
  await start(p, JAN)
  s(p).status = 'cancelled'
  await timer(JAN.start + 5 * DAY)
  const paid = { plan: 'starter', status: 'active', credits: STARTER, end: JAN.end, ends: true, given: 1 }
  assert.deepEqual(await has(p), paid)
  assert.equal((await getRazorpaySubscription(sql, p.sub))?.status, 'cancelled')
  assert.equal((await records(p))[0]?.severity, 'HIGH')
  await timer(JAN.start + 6 * DAY)
  assert.equal((await records(p)).length, 1, 'right now, so not corrected again')
  await send(message(p, 'cancelled'))
  assert.deepEqual(await has(p), paid)
})
scenario('cancelled and over long ago, ours still active', async () => {
  const p = person('longago')
  await start(p, JAN)
  s(p).status = 'cancelled'
  await timer(JAN.end + 14 * DAY)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'cancelled', credits: 0, end: JAN.end, ends: false, given: 1 })
})
scenario('cancelled and the payment refunded: over at once, whichever message comes first', async () => {
  for (const order of ['refund first', 'cancel first', 'no message']) {
    const p = person(`refund-${order[0]}${order.length}`)
    const payment = await start(p, JAN)
    setClock(new Date(JAN.start + 2 * DAY))
    const refund = async () => { Object.assign(payment, { amount_refunded: payment.amount, status: 'refunded' }); if (order !== 'no message') await send({ eventType: 'refund.processed', payload: { refund: { entity: { id: 'r' } }, payment: { entity: { ...payment } } } }) }
    const cancel = async () => { s(p).status = 'cancelled'; if (order !== 'no message') await send(message(p, 'cancelled')) }
    if (order === 'refund first') { await refund(); assert.equal((await has(p)).status, 'active', 'a refund alone does not end the plan'); await cancel() }
    else { await cancel(); await refund() }
    if (order === 'no message') await timer(JAN.start + 3 * DAY)
    assert.equal((await has(p)).status, 'cancelled', order)
    assert.equal((await shown(p)).entitled, false, order)
  }
})
scenario('cancelled while still paid, and the refund message is lost: the timer ends it', async () => {
  const p = person('refundlost')
  const payment = await start(p, JAN)
  setClock(new Date(JAN.start + 2 * DAY))
  s(p).status = 'cancelled'
  await send(message(p, 'cancelled'))
  Object.assign(payment, { amount_refunded: payment.amount, status: 'refunded' })
  await timer(JAN.start + 3 * DAY)
  assert.equal((await has(p)).status, 'cancelled')
})
scenario('half of the payment refunded: the paid month stays', async () => {
  const p = person('half')
  const payment = await start(p, JAN)
  payment.amount_refunded = payment.amount / 2
  s(p).status = 'cancelled'
  await timer(JAN.start + 3 * DAY)
  assert.deepEqual([(await has(p)).status, (await has(p)).ends], ['active', true])
})
scenario('a yearly plan is cancelled: the paid year is given in full, as with the cancel button', async () => {
  const p = person('year', 'starter', 'annual')
  await start(p, YEAR)
  s(p).status = 'cancelled'
  for (let ms = YEAR.start + DAY; ms < YEAR.end + 2 * DAY; ms += 10 * DAY) await timer(ms)
  await timer(YEAR.end + 2 * DAY)
  assert.deepEqual([(await has(p)).given, (await has(p)).status, (await has(p)).credits], [12, 'cancelled', 0])
})

// === Renewal ===================================================================================
scenario('the renewal was paid, no message: one month of credits, and the late messages give nothing more', async () => {
  const p = person('renewal')
  await start(p, JAN)
  setClock(new Date(FEB.start))
  const payment = pay(p, FEB)
  assert.equal(await timer(FEB.start + 6 * 3600_000), 200)
  const now = { plan: 'starter', status: 'active', credits: STARTER, end: FEB.end, ends: false, given: 2 }
  assert.deepEqual(await has(p), now)
  await send(message(p, 'charged', payment))
  await send(message(p, 'activated', payment))
  await timer(FEB.start + 2 * DAY)
  assert.deepEqual(await has(p), now)
  assert.equal((await sql`select status from payments where id = ${payment.id}`)[0]?.status, 'paid', 'the payment is in /admin')
  assert.equal((await records(p)).length, 1)
})
scenario('renewed and then cancelled, both messages lost: the paid month counts, then it is over', async () => {
  const p = person('both')
  await start(p, JAN)
  pay(p, FEB)
  s(p).status = 'cancelled'
  await timer(FEB.start + DAY)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'active', credits: STARTER, end: FEB.end, ends: true, given: 2 })
  await timer(FEB.end + DAY)
  assert.deepEqual([(await has(p)).status, (await has(p)).given], ['cancelled', 2])
})

// === Failed payment ============================================================================
scenario('the renewal failed, no message: Razorpay moves the end date, we give nothing', async () => {
  const p = person('failed')
  await start(p, JAN)
  Object.assign(s(p), { status: 'pending', current_start: unix(FEB.start), current_end: unix(FEB.end) })
  await timer(FEB.start + DAY)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'active', credits: 0, end: JAN.end, ends: false, given: 1 })
  assert.deepEqual([(await shown(p)).status, (await shown(p)).entitled], ['ended', false])
  assert.equal((await getRazorpaySubscription(sql, p.sub))?.status, 'pending')
  s(p).status = 'halted'
  await timer(FEB.start + 5 * DAY)
  assert.deepEqual([(await has(p)).status, (await has(p)).given], ['halted', 1])
  // Paid after all, and that message is lost too.
  pay(p, FEB, FEB.start + 6 * DAY)
  await timer(FEB.start + 7 * DAY)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'active', credits: STARTER, end: FEB.end, ends: false, given: 2 })
  await timer(FEB.start + 8 * DAY)
  assert.equal((await records(p)).length, 3)
})

// === Upgrade and downgrade =====================================================================
const change = (p: Plan, plan: Plan['plan'], when: 'now' | 'cycle_end'): Plan => {
  const next = { ...p, sub: `${p.sub}_next`, plan }
  open(next, { upgrade_flow: 'true', replacing_subscription_id: p.sub, schedule_change_at: when })
  return next
}
const linked = async (p: Plan, next: Plan) => upsertRazorpaySubscription(sql, next.sub, (await wallet(p)).id, { replacingSubscriptionId: p.sub, planType: next.plan })
scenario('upgrade paid, no message: the new plan with its credits once, the old one is cancelled', async () => {
  const p = person('up')
  await start(p, JAN)
  const next = change(p, 'pro', 'now')
  await linked(p, next)
  const t = { start: JAN.start + 5 * DAY, end: at('2027-02-27T18:30:00Z') }
  const payment = pay(next, t)
  assert.equal(await timer(t.start + 6 * 3600_000), 200)
  const now = { plan: 'pro', status: 'active', credits: STARTER + PRO, end: t.end, ends: false, given: 2 }
  assert.deepEqual(await has(p), now)
  assert.ok(cancelsAt.has(p.sub), 'nobody pays for two plans')
  await send(message(next, 'activated', payment))
  await send(message(next, 'charged', payment))
  await timer(t.start + 2 * DAY)
  assert.deepEqual(await has(p), now)
  assert.equal((await records(next)).length, 1)
})
scenario('first purchase paid, no message at all: the plan is there the next day', async () => {
  const p = person('first')
  setClock(new Date(JAN.start))
  open(p)
  const { ensureUserAndBilling } = await import('@/lib/db/wallet')
  await ensureUserAndBilling(sql, p.uid)
  await upsertRazorpaySubscription(sql, p.sub, (await wallet(p)).id, { planType: 'starter' })
  await timer(JAN.start + 3600_000)
  assert.equal((await has(p)).given, 0, 'a purchase that was not paid gives nothing')
  pay(p, JAN)
  await timer(JAN.start + DAY)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'active', credits: STARTER, end: JAN.end, ends: false, given: 1 })
})
scenario('downgrade confirmed, no message: the old plan is cancelled for the end of the month, then the small one starts', async () => {
  const p = person('down', 'pro')
  await start(p, JAN)
  const next = change(p, 'starter', 'cycle_end')
  await linked(p, next)
  s(next).status = 'authenticated'
  await timer(JAN.start + 5 * DAY)
  assert.ok(cancelsAt.has(p.sub), 'the big plan must not be charged again')
  assert.deepEqual([(await has(p)).plan, (await wallet(p)).hasScheduledChanges], ['pro', true])
  await timer(JAN.start + 6 * DAY)
  assert.equal((await records(next)).length, 1)
  s(p).status = 'cancelled'
  pay(next, FEB)
  await timer(FEB.start + 6 * 3600_000)
  assert.deepEqual(await has(p), { plan: 'starter', status: 'active', credits: STARTER, end: FEB.end, ends: false, given: 2 })
})
scenario('Razorpay changed the plan itself: ours follows, and the late message gives nothing more', async () => {
  const p = person('inplace')
  await start(p, JAN)
  s(p).plan_id = getRazorpayPlanId('pro', 'monthly', 'USD')
  await timer(JAN.start + 5 * DAY)
  const now = await has(p)
  assert.deepEqual([now.plan, now.status, now.given], ['pro', 'active', 2])
  assert.ok(now.credits > STARTER && now.credits < PRO, `only the days that are left: ${now.credits}`)
  await send(message(p, 'updated'))
  await timer(JAN.start + 6 * DAY)
  assert.deepEqual(await has(p), now)
})

// === When Razorpay or a plan is out of order ===================================================
scenario('Razorpay does not answer: nothing changes, the run shows it, credits of a paid year still come', async () => {
  const p = person('downtime')
  await start(p, JAN)
  const y = person('downyear', 'starter', 'annual')
  await start(y, YEAR)
  s(p).status = 'cancelled'
  down = true
  try { assert.equal(await timer(at('2027-02-26T00:10:00Z') - 3 * DAY), 500); assert.equal((await has(p)).ends, false); await timer(at('2027-02-26T00:10:00Z')); assert.equal((await has(y)).given, 2) } finally { down = false }
})
scenario('a cancel that arrives while the timer reads its list is not undone', async () => {
  const p = person('race')
  await start(p, JAN)
  const stale = { ...s(p) }
  setClock(new Date(JAN.start + 5 * DAY))
  s(p).status = 'cancelled'
  await send(message(p, 'cancelled'))
  const fresh = subs.get(p.sub)!
  const { comparePlansWithRazorpay } = await import('@/lib/billing/comparePlans')
  // The list was read before the cancel; the single plan is read after it.
  const values = subs.values.bind(subs)
  subs.values = (() => [...values()].map((x) => (x.id === p.sub ? stale : x)).values()) as typeof subs.values
  try { await comparePlansWithRazorpay() } finally { subs.values = values }
  assert.equal(fresh.status, 'cancelled')
  assert.deepEqual([(await has(p)).ends, (await records(p)).length], [true, 0])
})
scenario('a paid plan that no account of ours knows, and a plan of ours that Razorpay does not know: an alert, no change', async () => {
  const p = person('lost')
  await start(p, JAN)
  const sub = s(p)
  subs.delete(p.sub)
  const stranger = person('stranger')
  open(stranger)
  pay(stranger, JAN)
  await timer(JAN.start + DAY)
  assert.deepEqual([(await has(p)).status, await getBillingByUserId(sql, stranger.uid)], ['active', undefined])
  const found = await sql`select data ->> 'id' as id from ops_alerts where data ->> 'condition' = 'plan-without-match' and data ->> 'id' in (${p.sub}, ${stranger.sub})`
  assert.equal(found.length, 2)
  subs.set(p.sub, sub)
  subs.delete(stranger.sub)
})

// === What people see ===========================================================================
scenario('an ended plan is never shown as active', async () => {
  const p = person('shown')
  setClock(new Date())
  const t = { start: Date.now() - 40 * DAY, end: Date.now() - 5 * DAY }
  await start(p, t)
  restoreClock()
  assert.equal((await wallet(p)).planStatus, 'active', 'the timer has not run yet')
  await sql`update razorpay_subscriptions set billing_account_id = ${(await wallet(p)).id} where id = ${p.sub}` // as the purchase route does
  const row = async (table: string, q: Record<string, string>) => (await listTable(table, new URLSearchParams(q)))!.rows
  assert.equal((await row('users', { q: p.uid }))[0]?.plan_status, 'ended')
  assert.equal((await row('subscriptions', { q: p.sub }))[0]?.status, 'ended')
  assert.equal((await row('users', { q: p.uid, plan_status: 'active' })).length, 0)
  assert.equal((await row('users', { q: p.uid, plan_status: 'ended' })).length, 1)
  assert.equal((await shown(p)).status, 'ended')
  const { GET } = await import('@/app/api/billing/payments/route')
  const history = await (await GET(new NextRequest('http://localhost/api/billing/payments', { headers: { authorization: `Bearer ${p.uid}` } }))).json() as { items: { status: string }[] }
  assert.ok(history.items.length > 0 && history.items.every((i) => i.status !== 'active'), JSON.stringify(history.items))
})

let failures = 0
const { log, error, warn } = console
const only = process.env.ONLY
for (const [name, fn] of scenarios.filter(([n]) => !only || n.includes(only))) {
  try {
    console.log = console.error = console.warn = () => {} // the routes talk a lot
    await fn()
    log(`  ok  ${name}`)
  } catch (err) {
    failures += 1
    log(`FAIL  ${name}\n      ${err instanceof Error ? err.message.split('\n').slice(0, 24).join('\n      ') : err}`)
  } finally {
    Object.assign(console, { log, error, warn })
    restoreClock()
    // Each scenario has its own people: the next one starts with an empty Razorpay and nobody to visit.
    subs.clear(); invoices = []; cancelsAt.clear(); resetRazorpayCalls()
    await sql`update billing_accounts set razorpay_subscription_id = null, plan_status = 'cancelled' where owner_user_id like ${`mm-%-${stamp}`}`
    await sql`update razorpay_subscriptions set status = 'cancelled', replacing_subscription_id = null where id like ${`sub_mm_%${stamp}%`}`
  }
}
const mine = new Set((await sql`select id from billing_accounts where owner_user_id like ${`mm-%-${stamp}`}`).map((r) => String(r.id)))
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => mine.has(m.billingAccountId)), [], 'every wallet equals its ledger')
console.log(`missedMessages.ledgercheck: ${scenarios.length - failures}/${scenarios.length} passed`)
await sql.end({ timeout: 1 })
if (failures) process.exit(1)
