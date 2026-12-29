/**
 * /admin against the ledger: a parent company with two companies, five people and three
 * individuals. Each number of each list is compared with what the sample did (added up here, not
 * by our queries) and with the plain ledger rows. Then payments from the webhook, company access
 * of a site admin, and approving a parent company.
 * Mocked vendors and sign-in; local Supabase. Run: npx tsx src/lib/admin/admin.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ??= 'ledgercheck-bucket'
process.env.RAZORPAY_WEBHOOK_SECRET = 'ledgercheck-secret'
process.env.RAZORPAY_KEY_ID ??= 'ledgercheck'
process.env.RAZORPAY_KEY_SECRET ??= 'ledgercheck'
process.env.ADMIN_EMAILS = 'boss@okvevo.test, second@okvevo.test'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { getBillingByOrgId, getBillingByUserId, updateBillingById, upsertRazorpaySubscription } = await import('@/lib/db/wallet')
const { findLedgerMismatches } = await import('@/lib/billing/ledgerInvariant')
const { installRazorpayApiMock, postWebhook, razorpayCalls, resetRazorpayResponder, setRazorpayResponder } = await import('@/lib/billing/layer1Harness')
const { authorizeOrg } = await import('@/lib/orgs/authorize')
const { makeSampleData } = await import('./sampleData')
const { creditsPerDay, overview } = await import('./overview')
const { readPastPayments, recordPayment } = await import('@/lib/billing/payments')
const { CSV_ROWS, listTable, PAGE, tableCsv } = await import('./tables')
type Row = Record<string, unknown>
type Person = import('./sampleData').Person

const before = await overview()
const d = await makeSampleData({ stamp: Date.now().toString(16), days: 45 })
auth.getUsers = (async (ids: { uid: string }[]) => ({
  users: ids.map(({ uid }) => ({ uid, metadata: { lastSignInTime: '2026-12-20T10:00:00Z' }, providerData: [{ providerId: 'google.com' }] })), notFound: [],
})) as unknown as typeof auth.getUsers

/** Every row of a list that belongs to this run. */
const all = async (name: string, q: Record<string, string> = {}) => (await listTable(name, new URLSearchParams({ q: name === 'alerts' ? '' : d.stamp, ...q }), true))!.rows
const one = (rows: Row[], id: string) => {
  const hit = rows.filter((r) => r.id === id)
  assert.equal(hit.length, 1, `one row for ${id}`)
  return hit[0]!
}
const near = (a: unknown, b: number, what: string) => assert.ok(Math.abs(Number(a) - b) < 1e-9, `${what}: ${a} is not ${b}`)

// --- What the sample did, added up by hand. ---
const PERIODS = { used_24h: 24, used_7d: 7 * 24, used_30d: 30 * 24, used_1y: 365 * 24 } as const
type Of = (e: (typeof d.events)[number]) => boolean
const usedBy = (of: Of, hours: number) =>
  d.events.filter(of).reduce((n, e) => n + (e.hoursAgo < hours ? e.charged : 0) - (e.refundHoursAgo < hours ? e.refunded : 0), 0)
const periods = (r: Row, of: Of, what: string) => {
  for (const [k, hours] of Object.entries(PERIODS)) assert.equal(r[k], usedBy(of, hours), `${what} ${k}`)
}
const heldBy = (of: Of) => d.events.filter(of).reduce((n, e) => n + e.held, 0)
const money = (of: (p: (typeof d.paid)[number]) => boolean) => {
  const by = new Map<string, number>()
  for (const p of d.paid.filter((x) => of(x) && x.status === 'captured')) by.set(p.currency, (by.get(p.currency) ?? 0) + p.minor - p.refunded)
  return by.size ? [...by].sort().map(([currency, minor]) => ({ currency, minor })) : null
}
/** The same sum straight from the ledger rows. */
const ledger = async (where: ReturnType<typeof sql>, hours: number) =>
  (await sql<{ n: number }[]>`select coalesce(sum(case type when 'debit' then amount else -amount end), 0)::int as n from public.credit_transactions
     where type in ('debit', 'refund') and created_at > ${new Date(Date.now() - hours * 3600e3)} and ${where}`)[0]!.n

assert.ok(d.events.length > 80 && usedBy(() => true, 24) > 0, 'the sample has jobs in every period')
assert.deepEqual((await findLedgerMismatches(sql)).length, 0, 'the sample itself is a clean ledger')

// --- Users ---
{
  const rows = await all('users')
  assert.equal(rows.length, 8)
  for (const p of d.people) {
    const r = one(rows, d.uid(p))
    periods(r, (e) => e.who === p, p)
    for (const [k, hours] of Object.entries(PERIODS)) assert.equal(r[k], await ledger(sql`user_id = ${d.uid(p)}`, hours), `${p} ${k} is the ledger`)
    assert.equal(r.email, d.mail(p))
    assert.equal(r.sign_in_method, 'Google')
    assert.deepEqual(r.total_paid ?? null, money((x) => x.who === p), `${p} paid`)
    const mine = d.events.filter((e) => e.who === p).map((e) => e.hoursAgo)
    if (mine.length) near(Math.round((Date.now() - (r.last_job as Date).getTime()) / 3600e2) / 10, Math.round(Math.min(...mine) * 10) / 10, `${p} last job`)
    else assert.equal(r.last_job, null)
    const own = await getBillingByUserId(sql, d.uid(p))
    assert.equal(r.wallet, own ? 'Own' : 'Company', p)
    if (own) {
      assert.deepEqual([r.left_plan, r.left_extra, r.held], [own.allocationBalance, own.topUpBalance, heldBy((e) => e.who === p && !e.company)], `${p} left`)
    }
  }
  const at = (p: Person) => one(rows, d.uid(p))
  assert.deepEqual([at('asha').account_type, at('bharat').account_type, at('farah').account_type], ['Parent company', 'Company', 'Individual'])
  assert.deepEqual([at('farah').plan, at('farah').plan_status, at('farah').billing_cycle], ['Starter', 'active', 'monthly'])
  assert.equal(at('chitra').companies, 'Sunrise Films (member)')
  assert.deepEqual(at('gopal').left_extra, 5000 - (usedBy((e) => e.who === 'gopal', 1e9) - 500) , 'the plan first, then the top-up')
  assert.deepEqual((await all('users', { account_type: 'Individual' })).map((r) => r.id).sort(), (['farah', 'gopal', 'hema'] as const).map(d.uid).sort())
  assert.deepEqual((await all('users', { plan: 'Starter', account_type: 'Individual' })).map((r) => r.id), [d.uid('farah')])
}

// --- Organisations, and the people in them ---
{
  const rows = await all('organisations')
  assert.deepEqual(rows.map((r) => r.name), ['Sunrise Group', 'Sunrise Films', 'Sunrise Kids'], 'the parent company first')
  for (const [key, c] of Object.entries(d.companies)) {
    const r = one(rows, c.id)
    const own: Of = (e) => e.company === key
    const of: Of = key === 'group' ? (e) => e.company !== null : own
    periods(r, of, c.name)
    const wallet = (await getBillingByOrgId(sql, c.id))!
    const got = key === 'group' ? [wallet.allocationBalance, wallet.topUpBalance, 0] : [0, Math.max(0, wallet.sponsoredBalance), Math.max(0, -wallet.sponsoredBalance)]
    assert.deepEqual([r.left_plan, r.left_extra, r.owed, r.held], [...got, heldBy(own)], `${c.name} left`)
    assert.deepEqual([r.sent, r.received], { group: [65_000, 0], films: [0, 40_000], kids: [0, 25_000] }[key as 'group'], `${c.name} sent and received`)
    assert.deepEqual([r.people, r.companies, r.parent_id], key === 'group' ? [1, 2, null] : [2, 0, d.companies.group.id])
    assert.deepEqual(r.total_paid ?? null, money((x) => x.company === key))
    // Every credit in and out of the wallet adds up to what is left in it.
    const moved = (await all('credits', { q: '', wallet_id: c.walletId })).reduce((n, x) => n + Number(x.credits), 0)
    assert.equal(moved, wallet.allocationBalance + wallet.topUpBalance + wallet.sponsoredBalance + heldBy(own), `${c.name}: the credit history adds up to the wallet`)
    const people = await all('people', { q: '', org_id: c.id })
    assert.equal(people.length, r.people)
    for (const x of people) periods(x, (e) => own(e) && d.uid(e.who) === x.id, `${c.name} ${x.email}`)
  }
  assert.ok(Number(one(rows, d.companies.films.id).owed) > 0, 'one company owes')
}

// --- Jobs ---
{
  const rows = await all('jobs', { q: '' })
  const mine = new Set(d.events.map((e) => e.id))
  assert.equal(rows.filter((r) => mine.has(String(r.id))).length, d.events.length)
  for (const e of d.events) {
    const r = one(rows, e.id)
    const what = `${e.who} ${e.model} ${e.state}`
    assert.deepEqual([r.charged, r.state, r.absorbed ?? 0, r.user_label], [e.charged - e.refunded, e.state, e.absorbed, d.mail(e.who)], what)
    assert.equal(r.company, e.company ? d.companies[e.company].name : null, what)
    if (e.state !== 'running') near(r.vendor_cost, e.costUsd, `${what} vendor cost`)
    else assert.deepEqual([r.vendor_cost, r.estimate], [null, e.held], what)
    // What we paid: the bill. A media job without one yet shows nothing.
    const paid = e.paidUsd ?? (e.id.startsWith('smp-') || e.state === 'failed' ? e.costUsd : null)
    if (paid === null) assert.equal(r.paid, null, `${what} no bill yet`)
    else near(r.paid, paid, `${what} we paid`)
    if (e.id.startsWith('smp-')) assert.equal(r.model, e.model)
  }
  assert.equal(one(rows, d.events.find((e) => e.state === 'failed' && !e.id.startsWith('smp-'))!.id).reason !== null, true, 'a failed job says why')
  const split = d.events.find((e) => e.who === 'gopal' && e.charged === 600)!
  assert.equal((await sql`select 1 from public.credit_transactions where request_id = ${split.id}`).length, 2, 'a charge over two rows')
  assert.equal((await all('jobs', { user_id: d.uid('gopal') , q: '', state: 'failed' })).length, 1)
  assert.equal((await all('jobs', { org_id: d.companies.kids.id, q: '', kind: 'Search' })).every((r) => r.model === 'web-search'), true)
}

// --- Payments, subscriptions, credits, messages, alerts ---
{
  const rows = await all('payments')
  assert.equal(rows.length, d.paid.length)
  for (const p of d.paid) {
    const r = one(rows, p.id)
    assert.deepEqual(r.amount, [{ currency: p.currency, minor: p.minor }])
    assert.deepEqual(r.refunded ?? null, p.refunded ? [{ currency: p.currency, minor: p.refunded }] : null)
    assert.equal(r.status, p.status === 'failed' ? 'failed' : p.refunded ? 'part_refunded' : 'paid')
    assert.equal(r.company, p.company ? 'Sunrise Group' : null)
  }
  assert.deepEqual((await all('payments', { kind: 'top_up' })).length, 2)
  assert.equal((await all('subscriptions')).length, 4)
  assert.equal(one(await all('subscriptions'), `sub_${d.stamp}_hema`).failure, 'The card was declined.')
  const credits = await all('credits', { q: '', user_id: d.uid('farah') })
  const farah = (await getBillingByUserId(sql, d.uid('farah')))!
  assert.equal(credits.reduce((n, r) => n + Number(r.credits), 0), farah.allocationBalance + farah.topUpBalance, 'her credit history adds up to her wallet')
  assert.equal((await all('credits', { q: '', user_id: d.uid('gopal'), kind: 'Refund' })).reduce((n, r) => n + Number(r.credits), 0), 200)
  const messages = await all('messages')
  assert.deepEqual(messages.map((m) => m.state).sort(), ['approved', 'waiting', null].sort())
  assert.equal((await all('alerts', { q: d.stamp, severity: 'HIGH' })).length, 1)
}

// --- The overview: what the sample added to it ---
{
  const now = await overview()
  const added = <T extends object>(a: T, b: T) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Number((Number(v) - Number(b[k as keyof T])).toFixed(9))]))
  assert.deepEqual(added(now.counts, before.counts), { users: 8, individuals: 3, companies: 2, parents: 1, new_7d: 2 })
  assert.deepEqual(added(now.credits, before.credits), Object.fromEntries(Object.entries(PERIODS).map(([k, h]) => [k, usedBy(() => true, h)])))
  const in7 = d.events.filter((e) => e.hoursAgo < 7 * 24)
  assert.deepEqual(added(now.jobs, before.jobs), { running: 1, failed_24h: 2, failed_7d: 2, done_7d: in7.filter((e) => e.state === 'completed').length })
  const month = d.events.filter((e) => e.hoursAgo < 30 * 24)
  const credits = month.reduce((n, e) => n + e.charged - e.refunded, 0)
  assert.deepEqual(added(now.margin, before.margin), { credits, usd: Number((credits / 1000).toFixed(9)), cost_usd: Number(month.reduce((n, e) => n + (e.paidUsd ?? e.costUsd), 0).toFixed(9)) }, 'the margin counts what we paid')
  const plan = (o: typeof now, p: string) => o.plans.find((x) => x.plan === p) ?? { people: 0, companies: 0 }
  assert.deepEqual(['Max', 'Pro', 'Starter'].map((p) => [plan(now, p).people - plan(before, p).people, plan(now, p).companies - plan(before, p).companies]), [[0, 1], [1, 0], [1, 0]])
  const hema = (await getBillingByUserId(sql, d.uid('hema')))!.id
  await updateBillingById(sql, hema, { planName: 'Pro', plan: 'pro', planStatus: 'active', currentPeriodEnd: new Date(Date.now() - 864e5) })
  assert.deepEqual((await overview()).plans, now.plans, 'a plan that ended is not counted')
  await updateBillingById(sql, hema, { planName: null, plan: null, planStatus: null, currentPeriodEnd: null })

  assert.equal(now.models.length <= 10, true)
  const ranked = new Map<string, number>()
  for (const r of await sql<{ model: string; n: number }[]>`
    select coalesce((select display_name from public.media_models where id = (select model_id from public.media_jobs where id = request_id)), requested_model, model) as model, sum(case type when 'debit' then amount else -amount end)::int as n
      from public.credit_transactions where type in ('debit', 'refund') and created_at > now() - interval '30 days' group by 1`) ranked.set(r.model, r.n)
  assert.deepEqual(now.models.map((m) => m.credits), [...ranked.values()].sort((a, b) => b - a).slice(0, 10))
  for (const m of now.models) assert.equal(m.credits, ranked.get(m.model))

  // Per day in India, the graph is the same ledger.
  const day = (hours: number) => new Date(Date.now() - hours * 3600e3 + 5.5 * 3600e3).toISOString().slice(0, 10)
  const perDay = (of: Of) => {
    const by = new Map<string, number>()
    for (const e of d.events.filter(of)) for (const [h, n] of [[e.hoursAgo, e.charged], [e.refundHoursAgo, -e.refunded]] as const) by.set(day(h), (by.get(day(h)) ?? 0) + n)
    return by
  }
  const check = (days: { day: string; credits: number }[], of: Of, what: string) => {
    assert.deepEqual([days.length, days.at(-1)!.day], [30, day(0)], what)
    const want = perDay(of)
    for (const x of days) assert.equal(x.credits, want.get(x.day) ?? 0, `${what} ${x.day}`)
  }
  check(await creditsPerDay({ userId: d.uid('gopal') }), (e) => e.who === 'gopal', 'one person')
  check(await creditsPerDay({ orgId: d.companies.films.id }), (e) => e.company === 'films', 'one company')
  check(await creditsPerDay({ orgId: d.companies.group.id }), (e) => e.company !== null, 'a parent company with its companies')
  const total = new Map(before.days.map((x) => [x.day, x.credits]))
  for (const x of now.days) assert.equal(x.credits - (total.get(x.day) ?? 0), perDay(() => true).get(x.day) ?? 0, `all ${x.day}`)
}

// --- Pages, dates in India, search, CSV ---
{
  const q = new URLSearchParams({ q: d.stamp })
  const first = (await listTable('credits', q))!
  assert.equal(first.rows.length, PAGE)
  const seen: string[] = []
  for (let page = 1; (page - 1) * PAGE < first.total; page++) {
    q.set('page', String(page))
    seen.push(...(await listTable('credits', q))!.rows.map((r) => String(r.id)))
  }
  assert.deepEqual([seen.length, new Set(seen).size], [first.total, first.total], 'every row on exactly one page')
  const csv = tableCsv((await listTable('credits', new URLSearchParams({ q: d.stamp }), true))!)
  assert.equal(csv.trim().split(/\r?\n/).length, first.total + 1, 'the CSV has every row and a header')
  assert.ok(first.total < CSV_ROWS)

  // 23:59 and 00:01 in India are two days, although both are the same day in London.
  const [a, b] = [`late-${d.stamp}`, `early-${d.stamp}`]
  for (const [id, at] of [[a, '2026-11-10T18:29:00Z'], [b, '2026-11-10T18:31:00Z']] as const) await sql`insert into public.payments (id, status, amount_minor, currency, paid_at) values (${id}, 'paid', 1, 'USD', ${at})`
  const day = async (v: string) => (await all('payments', { from: v, to: v })).map((r) => r.id)
  assert.deepEqual([await day('2026-11-10'), await day('2026-11-11')], [[a], [b]])
  assert.equal((await all('payments', { q: "%' or 1=1 --" })).length, 0, 'search words are only words')
  assert.equal(await listTable('constructor', new URLSearchParams()), null)
}

// --- Payments from the webhook ---
{
  const id = `pay_hook_${d.stamp}`
  const entity = { id, amount: 1900, currency: 'usd', method: 'card', created_at: Math.floor(Date.now() / 1000), notes: { userId: d.uid('hema') } }
  const hook = async (eventType: string, more: object) => {
    const r = await postWebhook({ eventType, payload: { payment: { entity: { ...entity, ...more } } } })
    assert.equal(r.status, 200, `${eventType} ${JSON.stringify(r.json)}`)
    const { status, refunded_minor, user_id, currency } = (await sql`select status, refunded_minor::int, user_id, currency from public.payments where id = ${id}`)[0]!
    return [status, refunded_minor, user_id, currency]
  }
  const who = [d.uid('hema'), 'USD']
  assert.deepEqual(await hook('payment.failed', { status: 'failed', error_description: 'declined' }), ['failed', 0, ...who])
  assert.deepEqual(await hook('payment.captured', { status: 'captured' }), ['paid', 0, ...who], 'a second try can still be paid')
  assert.deepEqual(await hook('refund.processed', { status: 'captured', amount_refunded: 500 }), ['part_refunded', 500, ...who])
  assert.deepEqual(await hook('payment.captured', { status: 'captured' }), ['part_refunded', 500, ...who], 'an old event that comes late changes nothing')
  assert.deepEqual(await hook('refund.processed', { status: 'refunded', amount_refunded: 1900 }), ['refunded', 1900, ...who])
  assert.deepEqual(one(await all('users'), d.uid('hema')).total_paid, [{ currency: 'USD', minor: 0 }])
}

// --- A renewal that fails, as Razorpay really sends it (staging, 28 December 2026) ---
// `payment.failed` holds only the payment: no notes and no subscription, just the invoice. Then `subscription.pending`,
// which holds only the subscription. A failed UPI renewal has no payment at all: only the second message comes.
{
  await installRazorpayApiMock()
  const T = Math.floor(Date.now() / 1000) - 3600
  const REASON = 'We are facing some trouble completing your request at the moment. Please try again shortly.'
  const failed = (name: string) => ({
    id: `pay_${name}_${d.stamp}`, entity: 'payment', amount: 199900, currency: 'INR', status: 'failed', order_id: `order_${name}`, invoice_id: `inv_${name}_${d.stamp}`, international: false, method: 'card',
    amount_refunded: 0, refund_status: null, captured: false, description: 'Recurring Payment via Subscription', card_id: 'card_1', bank: null, wallet: null, vpa: null, email: 'someone.else@example.com', contact: '+910000000000',
    customer_id: 'cust_1', notes: [], fee: null, tax: null, error_code: 'SERVER_ERROR', error_description: REASON, error_source: 'internal', error_step: 'payment_authorization', error_reason: 'server_error', acquirer_data: { auth_code: null }, created_at: T,
  })
  const pending = (id: string, userId: string, wallet: string) => ({ subscription: { entity: { id, entity: 'subscription', plan_id: 'plan_1', customer_id: 'cust_1', status: 'pending', current_start: T, current_end: T + 2678400, charge_at: T + 86400, auth_attempts: 1, total_count: 12, paid_count: 1,
    notes: { userId, planType: 'starter', billingPeriod: 'monthly', currency: 'INR', billing_account_id: wallet } } } })
  const send = async (eventType: string, payload: Record<string, unknown>) => assert.equal((await postWebhook({ eventType, payload, createdAt: T })).status, 200, eventType)
  const wallets = { farah: (await getBillingByUserId(sql, d.uid('farah')))!.id, asha: d.companies.group.walletId }
  let razorpayUp = true
  setRazorpayResponder(({ url }) => {
    if (!razorpayUp) throw new Error('Razorpay is down')
    const [, name] = url.match(/^\/invoices\/inv_([a-z]+)_/) ?? []
    return { id: url.split('/').pop(), entity: 'invoice', subscription_id: name ? `sub_${d.stamp}_renew_${name}` : null, payment_id: null, status: 'issued' }
  })
  for (const who of ['farah', 'asha'] as const) {
    const id = `sub_${d.stamp}_renew_${who}`
    await upsertRazorpaySubscription(sql, id, wallets[who], { status: 'active', planType: 'starter', chargeCount: 1 })
    // The first payment, which said who paid; a company has no single owner of its wallet.
    await recordPayment({ ...failed(who), id: `pay_first_${who}_${d.stamp}`, status: 'captured', error_description: null }, { subscriptionId: id, notes: { userId: d.uid(who) } })
    await send('payment.failed', { payment: { entity: failed(who) } })
    const row = one(await all('payments'), failed(who).id)
    assert.deepEqual([row.kind, row.status, row.subscription_id, row.user_label, row.company, row.failure_reason], ['subscription', 'failed', id, d.mail(who), who === 'asha' ? 'Sunrise Group' : null, REASON], who)
    await send('subscription.pending', pending(id, d.uid(who), wallets[who]))
    const sub = one(await all('subscriptions'), id)
    assert.deepEqual([sub.status, new Date(sub.failed_at as string).getTime(), sub.failure], ['pending', T * 1000, REASON], who)
  }
  // UPI: no payment, so a date and no reason.
  const upi = `sub_${d.stamp}_renew_upi`
  await upsertRazorpaySubscription(sql, upi, wallets.farah, { status: 'active', planType: 'starter', chargeCount: 1 })
  await send('subscription.pending', pending(upi, d.uid('farah'), wallets.farah))
  const sub = one(await all('subscriptions'), upi)
  assert.deepEqual([sub.status, new Date(sub.failed_at as string).getTime(), sub.failure], ['pending', T * 1000, null])
  // The last try fails: the plan stops, and that is the last failure.
  await postWebhook({ eventType: 'subscription.halted', payload: pending(upi, d.uid('farah'), wallets.farah), createdAt: T + 60 })
  assert.equal(new Date(one(await all('subscriptions'), upi).failed_at as string).getTime(), (T + 60) * 1000)
  // Razorpay does not answer: the payment is still listed, and the one-time reading links it later.
  razorpayUp = false
  const lost = { ...failed('farah'), id: `pay_lost_${d.stamp}` }
  await send('payment.failed', { payment: { entity: lost } })
  assert.equal(one(await all('payments'), lost.id).subscription_id, null)
  const list = <T>(items: T[]) => ({ all: async () => ({ items }) })
  await readPastPayments({ payments: list([lost]), invoices: list([{ id: lost.invoice_id, payment_id: null, subscription_id: `sub_${d.stamp}_renew_farah` }]) }, recordPayment)
  const found = one(await all('payments'), lost.id)
  assert.deepEqual([found.kind, found.subscription_id, found.user_label], ['subscription', `sub_${d.stamp}_renew_farah`, d.mail('farah')], 'an unpaid invoice names no payment, but the payment names its invoice')
  resetRazorpayResponder()
}

// --- Payments of the past, read once from Razorpay ---
{
  const past = Array.from({ length: 130 }, (_, i) => ({ id: `pay_past_${d.stamp}_${i}`, amount: 1900, currency: 'USD', status: i === 7 ? 'failed' : 'captured', amount_refunded: i === 3 ? 1900 : 0, created_at: 1_760_000_000 + i, notes: [] }))
  const invoices = [{ payment_id: past[0]!.id, subscription_id: `sub_${d.stamp}_farah` }, { payment_id: null, subscription_id: 'sub_x' }]
  const page = <T>(all: T[]) => ({ all: async ({ count, skip }: { count: number; skip: number }) => ({ items: all.slice(skip, skip + count) }) })
  const rzp = { payments: page(past), invoices: page(invoices) }
  assert.equal((await readPastPayments(rzp)).length, 130)
  assert.equal((await all('payments', { q: `pay_past_${d.stamp}` })).length, 0, 'without --apply nothing is written')
  for (let twice = 0; twice < 2; twice++) await readPastPayments(rzp, recordPayment)
  const rows = await all('payments', { q: `pay_past_${d.stamp}` })
  assert.deepEqual([rows.length, rows.filter((r) => r.status === 'failed').length, rows.filter((r) => r.status === 'refunded').length], [130, 1, 1])
  const first = one(rows, past[0]!.id)
  assert.deepEqual([first.kind, first.user_label], ['subscription', d.mail('farah')], 'the invoice says whose plan it was')
}

// --- A site admin looks into a company, and changes nothing there ---
const boss = { userId: `boss-${d.stamp}`, email: 'boss@okvevo.test', emailVerified: true }
{
  const { publicId, id } = d.companies.films
  const can = async (who: { userId: string; email?: string; emailVerified?: boolean }, need: 'read' | 'spend' | 'owner') => {
    const r = await authorizeOrg(sql, { ...who, orgPublicId: publicId, need })
    return r.ok ? [r.role, r.canSpend] : r.code
  }
  assert.deepEqual(await can(boss, 'read'), ['platform_admin', false])
  assert.equal(await can(boss, 'spend'), 'org_access_denied')
  assert.equal(await can(boss, 'owner'), 'org_access_denied')
  assert.equal(await can({ ...boss, emailVerified: false }, 'read'), 'org_access_denied', 'an e-mail that is not verified is nobody')
  assert.deepEqual(await can({ userId: d.uid('bharat') }, 'owner'), ['owner', true])
  assert.deepEqual(await can({ userId: d.uid('chitra') }, 'spend'), ['member', true])
  assert.equal(await can({ userId: d.uid('chitra') }, 'owner'), 'org_access_denied')
  assert.deepEqual(await can({ userId: d.uid('asha') }, 'read'), ['inherited_read', false])
  // An admin who really is the owner keeps those rights.
  await sql`insert into public.users (id, email) values (${boss.userId}, ${boss.email})`
  await sql`insert into public.memberships (org_id, user_id, role) values (${id}, ${boss.userId}, 'owner')`
  assert.deepEqual(await can(boss, 'owner'), ['owner', true])
  await sql`delete from public.memberships where org_id = ${id} and user_id = ${boss.userId}`
}

// --- Approving a parent company still works, for an admin only ---
{
  await installRazorpayApiMock()
  const { POST } = await import('@/app/api/admin/super-org-applications/[id]/approve/route')
  const people: Record<string, object> = {
    boss: { uid: boss.userId, email: boss.email, email_verified: true }, unverified: { uid: boss.userId, email: boss.email, email_verified: false },
    applicant: { uid: d.uid('gopal'), email: d.mail('gopal'), email_verified: true }, owner: { uid: d.uid('asha'), email: d.mail('asha'), email_verified: true },
  }
  auth.verifyIdToken = (async (t: string) => people[t] ?? Promise.reject(new Error('bad token'))) as unknown as typeof auth.verifyIdToken
  const approve = (token: string | null, headers: Record<string, string> = {}) =>
    POST(new NextRequest(`http://localhost/api/admin/super-org-applications/${d.waitingApplication}/approve`, { method: 'POST', headers: { host: 'localhost', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }), { params: Promise.resolve({ id: d.waitingApplication }) })
  for (const [t, h] of [[null, {}], ['applicant', {}], ['owner', {}], ['unverified', {}], ['rubbish', {}], ['boss', { origin: 'https://evil.test' }], ['boss', { 'sec-fetch-site': 'cross-site' }]] as [string | null, Record<string, string>][]) {
    const res = await approve(t, h)
    assert.deepEqual([res.status, await res.text()], [404, 'Not Found'], `${t} ${JSON.stringify(h)}`)
  }
  const wallet = (await getBillingByUserId(sql, d.uid('gopal')))!
  await updateBillingById(sql, wallet.id, { razorpaySubscriptionId: `sub_${d.stamp}_gopal` })
  const res = await approve('boss', { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  const [org] = await sql`select kind, name from public.organizations where id = ${body.orgId}`
  assert.deepEqual([org!.kind, org!.name], ['super_org', 'Das Studios'])
  const after = (await getBillingByOrgId(sql, body.orgId))!
  assert.deepEqual([after.id, after.allocationBalance, after.topUpBalance], [wallet.id, wallet.allocationBalance, wallet.topUpBalance], 'the same wallet with the same credits')
  assert.equal(razorpayCalls.filter((c) => c.url.includes(`sub_${d.stamp}_gopal`)).length, 1, 'the old plan ends once')
  assert.equal((await approve('boss')).status, 409, 'a second time is refused')
  assert.equal(one(await all('users'), d.uid('gopal')).account_type, 'Parent company')
  assert.equal((await all('messages', { state: 'waiting' })).length, 0)

  // The parent company's Credits page asks for its transfers: its owner and an admin see them, nobody else.
  const transfers = await import('@/app/api/orgs/[publicId]/transfers/route')
  const { publicId } = d.companies.group
  const seen = async (t: string) => {
    const r = await transfers.GET(new NextRequest(`http://localhost/api/orgs/${publicId}/transfers`, { headers: { authorization: `Bearer ${t}` } }), { params: Promise.resolve({ publicId }) })
    return [r.status, (await r.json()).items?.length > 0]
  }
  assert.deepEqual([await seen('owner'), await seen('boss'), await seen('applicant')], [[200, true], [200, true], [403, false]])
}

await sql.end({ timeout: 1 })
console.log('admin.ledgercheck: ok')
