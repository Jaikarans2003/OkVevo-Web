/**
 * Who pays for a plan gets it, once, and pays for one plan only: through the real purchase route, the real
 * Razorpay webhook and the real timer, with a pretend Razorpay and clock.
 * Run: DATABASE_URL=... npx tsx src/lib/billing/paidPlan.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:9099'
process.env.CRON_SECRET = 'paid-plan-check'
process.env.RAZORPAY_KEY_ID ??= 'rzp_test_layer1_dummy'
process.env.RAZORPAY_KEY_SECRET ??= 'layer1_dummy_key_secret'
process.env.RAZORPAY_WEBHOOK_SECRET ??= 'layer1_dummy_webhook_secret'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { getBillingByUserId, getRazorpaySubscription, insertCreditTransaction, updateBillingByUserId } = await import('@/lib/db/wallet')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const {
  callBillingRoute, installFirebaseAuthMock, installRazorpayApiMock, postWebhook, razorpayCalls, resetRazorpayCalls,
  resetRazorpayResponder, restoreClock, setClock, setRazorpayResponder,
} = await import('@/lib/billing/layer1Harness')
const { subscriptionActivatedPayload, subscriptionChargedPayload, subscriptionStatusPayload } = await import('@/lib/billing/__fixtures__/razorpayEvents')
const { SUBSCRIPTION_PLANS } = await import('@/config/razorpay')
const { POST: timerRoute } = await import('@/app/api/cron/allocation-refresh/route')
const { POST: buyRoute } = await import('@/app/api/razorpay/create-subscription/route')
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

const stamp = Date.now().toString(16)
type Plan = { uid: string; sub: string; plan?: 'starter' | 'pro'; billing?: 'monthly' | 'annual'; notes?: Record<string, string> }
const person = (tag: string): Plan => ({ uid: `pp-${tag}-${stamp}`, sub: `sub_pp_${tag}_${stamp}` })
const facts = (p: Plan, t: Period) => ({
  subscriptionId: p.sub, userId: p.uid, planType: p.plan ?? ('starter' as const), billingPeriod: p.billing ?? ('monthly' as const),
  currentStart: unix(t.start), currentEnd: unix(t.end), notes: p.notes,
})
const event = {
  activated: (p: Plan, t: Period) => ({ eventType: 'subscription.activated', payload: subscriptionActivatedPayload(facts(p, t)) }),
  charged: (p: Plan, t: Period) => ({ eventType: 'subscription.charged', payload: subscriptionChargedPayload(facts(p, t)) }),
  other: (name: string, p: Plan, t: Period) => ({ eventType: `subscription.${name}`, payload: subscriptionStatusPayload(facts(p, t)) }),
}
async function send(e: { eventType: string; payload: Record<string, unknown> }) {
  const { status, json } = await postWebhook(e)
  assert.equal(status, 200, `${e.eventType}: ${JSON.stringify(json)}`)
}
async function timer(ms: number) {
  setClock(new Date(ms))
  return (await timerRoute(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: 'Bearer paid-plan-check' } }))).status
}
const wallet = async (p: Plan) => (await getBillingByUserId(sql, p.uid))!
/** What the customer has: the plan, its state, plan credits, and which subscription pays for it. */
const has = async (p: Plan) => {
  const w = await wallet(p)
  return [w.plan, w.billingCycle, w.planStatus, w.allocationBalance, w.razorpaySubscriptionId]
}
async function spend(p: Plan, amount: number) {
  const w = await wallet(p)
  await insertCreditTransaction(sql, `pp-spend-${p.uid}-${Math.random()}`, w.id, { user_id: p.uid, type: 'debit', amount, bucket: 'allocation' })
  await updateBillingByUserId(sql, p.uid, { allocationBalance: w.allocationBalance - amount })
}
/** Buys on the price page; the new plan as Razorpay would report it, with the notes our route sent. */
async function buy(p: Plan, body: { planType: 'starter' | 'pro'; billingPeriod: 'monthly' | 'annual'; currency?: 'INR' | 'USD' }) {
  resetRazorpayCalls()
  setRazorpayResponder((c) => (c.url === '/subscriptions' ? { id: `${p.sub}_new`, short_url: 'https://rzp.io/x' } : { status: 'cancelled' }))
  const r = await callBillingRoute(buyRoute as never, p.uid, body)
  const call = razorpayCalls.find((c) => c.url === '/subscriptions')
  resetRazorpayCalls()
  return { status: r.status, made: Boolean(call), next: { uid: p.uid, sub: `${p.sub}_new`, plan: body.planType, billing: body.billingPeriod, notes: (call?.data as { notes?: Record<string, string> })?.notes } as Plan }
}
const cancels = () => razorpayCalls.filter((c) => c.url.endsWith('/cancel')).map((c) => [c.url.split('/')[2], (c.data as { cancel_at_cycle_end?: unknown } | undefined)?.cancel_at_cycle_end])
const alerts = async (condition: string, id: string) => (await sql`select 1 from ops_alerts where id like ${`%${condition}%${id}%`}`).length

const scenarios: Array<[string, () => Promise<void>]> = []
const scenario = (name: string, fn: () => Promise<void>) => scenarios.push([name, fn])

// === Buying again =============================================================================
for (const [tag, ending] of [['halted', 'halted'], ['ended', 'pending']] as const) {
  scenario(`the renewal failed (${ending}), the same plan is bought again: plan and credits are there, the old plan is cancelled`, async () => {
    const p = person(tag)
    setClock(new Date(JAN.start))
    await send(event.activated(p, JAN))
    await timer(JAN.end + 2 * DAY)
    await send(event.other(ending, p, JAN))
    const { status, next } = await buy(p, { planType: 'starter', billingPeriod: 'monthly' })
    assert.equal(status, 200)
    const t = { start: JAN.end + 2 * DAY, end: at('2027-03-27T18:30:00Z') }
    await send(event.activated(next, t))
    await send(event.charged(next, t))
    await timer(JAN.end + 3 * DAY)
    assert.deepEqual(await has(p), ['starter', 'monthly', 'active', STARTER, next.sub])
    assert.equal(cancels()[0]?.[0], p.sub)
  })
}
scenario('from monthly to yearly of the same plan on the price page', async () => {
  const p = person('yearly')
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  await spend(p, 5000)
  setClock(new Date(JAN.start + 5 * DAY))
  const { status, next } = await buy(p, { planType: 'starter', billingPeriod: 'annual' })
  assert.equal(status, 200)
  await send(event.activated(next, { start: JAN.start + 5 * DAY, end: at('2028-01-30T18:30:00Z') }))
  assert.deepEqual(await has(p), ['starter', 'yearly', 'active', STARTER - 5000 + STARTER, next.sub])
  assert.equal(cancels()[0]?.[0], p.sub)
})
scenario('the plan that is already paid cannot be bought a second time, unless it was cancelled', async () => {
  const p = person('same')
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  const again = await buy(p, { planType: 'starter', billingPeriod: 'monthly' })
  assert.deepEqual([again.status, again.made], [400, false])
  await updateBillingByUserId(sql, p.uid, { cancelAtPeriodEnd: true })
  assert.deepEqual([(await buy(p, { planType: 'starter', billingPeriod: 'monthly' })).status], [200])
  // A smaller plan already waits for the end of the month: a second change would be paid and dropped.
  await updateBillingByUserId(sql, p.uid, { cancelAtPeriodEnd: false, hasScheduledChanges: true })
  const third = await buy(p, { planType: 'pro', billingPeriod: 'monthly' })
  assert.deepEqual([third.status, third.made], [400, false])
})

// === A hiccup on our side ======================================================================
scenario('the server dies or the database fails during a payment message: Razorpay sends it again and it counts', async () => {
  const p = person('died')
  setClock(new Date(JAN.start))
  const first = { ...event.activated(p, JAN), eventId: `evt-died-${stamp}` }
  await sql`insert into razorpay_webhook_events (event_id, event_type, received_at) values (${first.eventId}, 'subscription.activated', now())`
  assert.equal((await postWebhook(first)).status, 503, 'another server may still be busy with it: come back later')
  await sql`update razorpay_webhook_events set received_at = now() - interval '6 minutes' where event_id = ${first.eventId}`
  assert.equal((await postWebhook(first)).status, 200)
  assert.deepEqual((await has(p)).slice(2, 4), ['active', STARTER])
  assert.equal((await postWebhook(first)).json.duplicate, true, 'done is done')

  // The renewal: counting the charge fails once.
  await timer(JAN.end + 60_000)
  const renewal = { ...event.charged(p, FEB), eventId: `evt-hiccup-${stamp}` }
  await sql.unsafe(`create function pp_fail() returns trigger language plpgsql as $$ begin raise exception 'hiccup'; end $$;
    create trigger pp_fail before update on razorpay_subscriptions for each row execute function pp_fail()`)
  try { assert.equal((await postWebhook(renewal)).status, 500) } finally { await sql.unsafe('drop trigger pp_fail on razorpay_subscriptions; drop function pp_fail()') }
  assert.equal((await postWebhook(renewal)).status, 200)
  assert.deepEqual((await has(p)).slice(2, 4), ['active', STARTER])
})

// === One plan is paid, not two =================================================================
const upgrade = async (tag: string, answer: (atCycleEnd: boolean) => unknown) => {
  const p = person(tag)
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  setClock(new Date(JAN.start + 5 * DAY))
  const next: Plan = { uid: p.uid, sub: `${p.sub}_pro`, plan: 'pro', notes: { upgrade_flow: 'true', replacing_subscription_id: p.sub, schedule_change_at: 'now' } }
  resetRazorpayCalls()
  setRazorpayResponder((c) => (c.url.endsWith('/cancel') ? answer(Number((c.data as { cancel_at_cycle_end?: unknown })?.cancel_at_cycle_end) === 1) : { id: 'x' }))
  await send(event.activated(next, { start: JAN.start + 5 * DAY, end: at('2027-02-27T18:30:00Z') }))
  assert.deepEqual(await has(p), ['pro', 'monthly', 'active', STARTER + PRO, next.sub], 'the new plan is there in any case')
  return p
}
const cancelled = async (p: Plan) => Boolean((await getRazorpaySubscription(sql, p.sub))?.cancelAtCycleEnd)
scenario('upgrade, Razorpay does not answer the cancel: an alert, and the timer cancels the old plan', async () => {
  const p = await upgrade('noanswer', () => { throw new Error('gateway timeout') })
  assert.deepEqual([await cancelled(p), await alerts('old-plan-not-cancelled', p.sub)], [false, 1])
  assert.equal(await timer(JAN.start + 6 * DAY), 500, 'still failing: the run shows it')
  resetRazorpayResponder()
  resetRazorpayCalls()
  assert.equal(await timer(JAN.start + 7 * DAY), 200)
  assert.deepEqual([await cancelled(p), cancels().length], [true, 1])
  await timer(JAN.start + 8 * DAY)
  assert.equal(cancels().length, 1, 'only once')
})
scenario('upgrade from a plan Razorpay cannot cancel at the end of the cycle: it is cancelled at once', async () => {
  const p = await upgrade('final', (atCycleEnd) => {
    if (atCycleEnd) throw Object.assign(new Error(), { error: { description: 'Subscription cannot be cancelled since no billing cycle is going on.' } })
    return { status: 'cancelled' }
  })
  assert.deepEqual([await cancelled(p), await alerts('old-plan-not-cancelled', p.sub)], [true, 0])
})
scenario('a smaller plan waits, the cancel of the old one fails: the timer tries again, only at the end of the cycle', async () => {
  const p = { ...person('smaller'), plan: 'pro' as const }
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  const next: Plan = { uid: p.uid, sub: `${p.sub}_small`, notes: { upgrade_flow: 'true', replacing_subscription_id: p.sub, schedule_change_at: 'cycle_end' } }
  resetRazorpayCalls()
  setRazorpayResponder(() => { throw new Error('gateway timeout') })
  await send(event.other('authenticated', next, FEB))
  assert.deepEqual([await cancelled(p), await alerts('old-plan-not-cancelled', p.sub), cancels().length], [false, 1, 1])
  resetRazorpayResponder()
  resetRazorpayCalls()
  await timer(JAN.start + DAY)
  assert.equal(await cancelled(p), true)
  assert.deepEqual(cancels().map((c) => Number(c[1])), [1], 'the paid month is never cut short')
  assert.deepEqual((await has(p)).slice(0, 4), ['pro', 'monthly', 'active', PRO])
})

scenario('the message of an upgrade breaks off after the credits: when it comes again, the old plan is cancelled', async () => {
  const p = person('brokeoff')
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  setClock(new Date(JAN.start + 5 * DAY))
  const next: Plan = { uid: p.uid, sub: `${p.sub}_pro`, plan: 'pro', notes: { upgrade_flow: 'true', replacing_subscription_id: p.sub, schedule_change_at: 'now' } }
  const message = { ...event.activated(next, { start: JAN.start + 5 * DAY, end: at('2027-02-27T18:30:00Z') }), eventId: `evt-brokeoff-${stamp}` }
  resetRazorpayCalls()
  await sql.unsafe(`create function pp_link() returns trigger language plpgsql as $$ begin if new.replacing_subscription_id is not null then raise exception 'broke off'; end if; return new; end $$;
    create trigger pp_link before insert or update on razorpay_subscriptions for each row execute function pp_link()`)
  try { assert.equal((await postWebhook(message)).status, 500) } finally { await sql.unsafe('drop trigger pp_link on razorpay_subscriptions; drop function pp_link()') }
  assert.deepEqual([await cancelled(p), (await has(p))[4]], [false, next.sub], 'the wallet runs on the new plan, the old one still charges')
  assert.equal((await postWebhook(message)).status, 200)
  assert.deepEqual([await cancelled(p), cancels().length], [true, 1])
  assert.deepEqual(await has(p), ['pro', 'monthly', 'active', STARTER + PRO, next.sub], 'credits once')
})
scenario('two upgrades before the first old plan could be cancelled: the timer cancels it too', async () => {
  const p = await upgrade('twice', () => { throw new Error('gateway timeout') })
  resetRazorpayResponder()
  const max: Plan = { uid: p.uid, sub: `${p.sub}_max`, plan: 'pro', billing: 'annual', notes: { upgrade_flow: 'true', replacing_subscription_id: `${p.sub}_pro`, schedule_change_at: 'now' } }
  await send(event.activated(max, { start: JAN.start + 5 * DAY, end: at('2028-01-30T18:30:00Z') }))
  assert.equal(await cancelled(p), false)
  resetRazorpayCalls()
  assert.equal(await timer(JAN.start + 6 * DAY), 200)
  assert.deepEqual([await cancelled(p), cancels().map((c) => c[0])], [true, [p.sub]], 'never the plan that is paid now')
  assert.equal((await has(p))[4], max.sub)
})

// === One month, once ===========================================================================
for (const order of [['charged', 'activated'], ['activated', 'charged']] as const) {
  scenario(`a late renewal is paid (${order.join(', then ')}): one month of credits`, async () => {
    const p = person(order[0])
    setClock(new Date(JAN.start))
    await send(event.activated(p, JAN))
    await send(event.other('pending', p, JAN))
    await timer(FEB.start + DAY)
    await send(event[order[0]](p, FEB))
    await spend(p, 4000)
    await send(event[order[1]](p, FEB))
    assert.deepEqual((await has(p)).slice(2, 4), ['active', STARTER - 4000])
  })
}
scenario('Razorpay calls a yearly plan completed after its only payment: the paid year stays', async () => {
  const p = { ...person('completed'), billing: 'annual' as const }
  const year = { start: JAN.start, end: at('2028-01-25T18:30:00Z') }
  setClock(new Date(JAN.start))
  await send(event.activated(p, year))
  await send(event.other('completed', p, year))
  assert.deepEqual((await has(p)).slice(1, 4), ['yearly', 'active', STARTER])
  await timer(at('2027-02-26T00:10:00Z'))
  assert.equal((await wallet(p)).allocationBalance, STARTER)
  await timer(year.end + DAY)
  assert.equal((await wallet(p)).allocationBalance, 0, 'and ends with it')
  assert.equal((await buy(p, { planType: 'starter', billingPeriod: 'annual', currency: 'INR' })).status, 200, 'nothing runs any more: any currency')
})
scenario('a plan that is paid now keeps its currency', async () => {
  const p = person('currency')
  setClock(new Date(JAN.start))
  await send(event.activated(p, JAN))
  assert.equal((await buy(p, { planType: 'pro', billingPeriod: 'monthly', currency: 'INR' })).status, 400)
})

let failures = 0
const { log, error, warn } = console
for (const [name, fn] of scenarios) {
  try {
    console.log = console.error = console.warn = () => {} // the routes talk a lot
    await fn()
    log(`  ok  ${name}`)
  } catch (err) {
    failures += 1
    log(`FAIL  ${name}\n      ${err instanceof Error ? err.message.split('\n').slice(0, 14).join('\n      ') : err}`)
  } finally {
    Object.assign(console, { log, error, warn })
    resetRazorpayResponder()
    restoreClock()
  }
}
const mine = new Set((await sql`select id from billing_accounts where owner_user_id like ${`pp-%-${stamp}`}`).map((r) => String(r.id)))
assert.deepEqual((await findLedgerMismatches(sql)).filter((m) => mine.has(m.billingAccountId)), [], 'every wallet equals its ledger')
console.log(`paidPlan.ledgercheck: ${scenarios.length - failures}/${scenarios.length} passed`)
await sql.end({ timeout: 1 })
if (failures) process.exit(1)
