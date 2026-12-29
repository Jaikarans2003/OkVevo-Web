/**
 * Tests and the local demo only: a parent company with two companies, five people and three
 * individuals, with jobs, credits and payments. Every credit goes through the real code (holds,
 * charges, refunds, transfers, grants), with pretend vendors; only the dates are moved back
 * afterwards. `events` is what was done, so a test can add it up without reading our own queries.
 */
import { NextRequest } from 'next/server'

import { insertContactSubmission, insertSuperOrgApplication } from '@/lib/api/contact'
import { recordPayment } from '@/lib/billing/payments'
import { sql } from '@/lib/db/client'
import { assertLocalDatabaseUrl } from '@/lib/db/localOnly'
import { withTx } from '@/lib/db/tx'
import { ensureUserAndBilling, getBillingByOrgId, getBillingByUserId, upsertRazorpaySubscription } from '@/lib/db/wallet'
import { auth } from '@/lib/firebase-admin'
import { grantCredits, reconcileCredits, releaseCredits, reserveCredits, settleCompletedChat } from '@/lib/gateway/debit'
import { captureLateBill, finishDeps } from '@/lib/media/finish'
import type { FileFacts } from '@/lib/media/measure'
import { seedProduct } from '@/lib/media/priceTable.fixture'
import { checkJob, readTimerJob } from '@/lib/media/timer'
import { vendors, type VendorResult } from '@/lib/media/vendors'
import { approveSuperOrgApplication } from '@/lib/orgs/approveSuperOrg'
import { createChildOrg } from '@/lib/orgs/createChildOrg'
import { transferCredits } from '@/lib/orgs/transferCredits'

const PEOPLE = {
  asha: ['Asha Rao', 90], bharat: ['Bharat Mehta', 80], chitra: ['Chitra Nair', 70], dev: ['Dev Kapoor', 60], esha: ['Esha Iyer', 5],
  farah: ['Farah Khan', 420], gopal: ['Gopal Das', 45], hema: ['Hema Joshi', 2],
} as const
export type Person = keyof typeof PEOPLE
type CompanyKey = 'group' | 'films' | 'kids'
export type SampleEvent = {
  id: string; who: Person; company: CompanyKey | null; model: string
  /** Credits charged when it ended, and given back later. */
  charged: number; refunded: number; hoursAgo: number; refundHoursAgo: number
  /** Before the vendor's sale; `paidUsd`: its bill, when it differs or is known. */
  costUsd: number; paidUsd?: number; state: 'completed' | 'failed' | 'stopped' | 'running'; held: number; absorbed: number
}
export type SampleCompany = { id: string; publicId: string; name: string; walletId: string }
type MediaPick = { id: string; args: Record<string, unknown>; files: FileFacts[] }

const clip: FileFacts = { kind: 'video', seconds: 5, width: 1280, height: 720, fps: 24, frames: 120 }
const picture: FileFacts = { kind: 'image', width: 1024, height: 1024 }
const ago = (hours: number) => new Date(Date.now() - hours * 3600e3)

/** `films`: credits sent to the company that then uses a little more than it got. */
export async function makeSampleData(o: { stamp: string; days?: number; films?: number; video?: MediaPick; image?: MediaPick }) {
  assertLocalDatabaseUrl(process.env.DATABASE_URL)
  const { stamp } = o
  const uid = (p: Person) => `${p}-${stamp}`
  const mail = (p: Person) => `${p}.${stamp}@example.com`
  let seq = 0

  // --- Pretend vendors, storage and sign-in, in this process only. ---
  const says = new Map<string, VendorResult>()
  for (const [name, v] of Object.entries(vendors)) {
    v.prepareArgs = (_m, args) => args
    v.submit = async () => {
      const id = `${name}-${stamp}-${++seq}`
      const url = `https://queue.vendor.test/requests/${id}`
      return { ok: true, requestId: id, statusUrl: `${url}/status`, responseUrl: url, cancelUrl: `${url}/cancel` }
    }
    v.getResult = async (statusUrl) => says.get(statusUrl.split('/').at(-2)!) ?? { state: 'pending', payload: null }
    v.cancelAndConfirm = async () => true
  }
  let made: FileFacts[] = []
  finishDeps.save = async ({ runId, index }) => {
    const path = `media-outputs/${runId}/${index}.bin`
    return { path, signedUrl: `https://storage.okvevo.test/${path}`, expiresAt: ago(-1).toISOString(), bytes: 12, facts: made[index] ?? null }
  }
  auth.verifyIdToken = (async (token: string) => ({ uid: token })) as typeof auth.verifyIdToken

  // --- Models: invented ones, unless real ones are given. ---
  const seconds = { duration: { type: 'integer', minimum: 3, maximum: 15, default: 5 } }
  const video = o.video ?? {
    id: await seedProduct(sql, `sample-video-${stamp}`, [{ vendor: 'fal', path: `sample/video-${stamp}`, properties: seconds, lines: [{ meter: 'output_second', usd: 0.1 }] }]),
    args: { prompt: 'a boat on a lake', duration: 5 }, files: [clip],
  }
  const image = o.image ?? {
    id: await seedProduct(sql, `sample-picture-${stamp}`, [{ vendor: 'higgsfield', path: `sample/picture-${stamp}`, properties: { num_images: { type: 'integer', minimum: 1, maximum: 4, default: 1 } }, lines: [{ meter: 'output_image', usd: 0.05 }] }], 'image'),
    args: { prompt: 'a red kite', num_outputs: 4 }, files: [picture, picture, picture],
  }

  // --- People, wallets and companies. ---
  const wallet = async (p: Person, plan: string | null, status: string | null, allocation: number, topUp = 0) => {
    const end = ago(-20 * 24)
    await ensureUserAndBilling(sql, uid(p), { ...(plan ? { plan: plan.toLowerCase(), planName: plan, billingCycle: 'monthly', creditsIncluded: allocation } : {}), planStatus: status, currentPeriodEnd: plan ? end : null })
    if (allocation) await grantCredits({ uid: uid(p), amount: allocation, reason: 'subscription.charged', bucket: 'allocation', requestId: `smp-plan-${uid(p)}`, expiresAt: end })
    if (topUp) await grantCredits({ uid: uid(p), amount: topUp, reason: 'top_up', bucket: 'topUp', requestId: `smp-topup-${uid(p)}` })
  }
  await wallet('asha', 'Max', 'active', 100_000, 90_000)
  await wallet('farah', 'Starter', 'active', 20_000)
  await wallet('gopal', 'Pro', 'active', 500, 5_000)
  await wallet('hema', null, null, 0)
  for (const p of ['bharat', 'chitra', 'dev', 'esha'] as const) await ensureUserAndBilling(sql, uid(p))
  for (const [i, p] of (Object.keys(PEOPLE) as Person[]).entries()) {
    await sql`update public.users set email = ${mail(p)}, display_name = ${PEOPLE[p][0]}, phone_number = ${`+91 98765 4321${i}`}, created_at = ${ago(PEOPLE[p][1] * 24)} where id = ${uid(p)}`
  }

  const application = await insertSuperOrgApplication({ userId: uid('asha'), email: mail('asha'), message: 'We run two studios and want one bill.', whatsapp: '+91 98765 43210', requestedName: 'Sunrise Group' })
  if (!application.ok) throw new Error(application.code)
  const parent = await withTx((tx) => approveSuperOrgApplication(tx, { applicationId: application.id, approvedBy: uid('asha') }))
  if (!parent.ok) throw new Error(parent.code)
  const company = async (id: string, publicId: string, name: string): Promise<SampleCompany> => {
    await sql`update public.organizations set name = ${name} where id = ${id}`
    return { id, publicId, name, walletId: (await getBillingByOrgId(sql, id))!.id }
  }
  const child = async (name: string, owner: Person, member: Person) => {
    const c = await withTx((tx) => createChildOrg(tx, { parentOrgId: parent.orgId, name, confirmName: name, createdBy: uid(owner) }))
    if (!c.ok) throw new Error(c.code)
    await sql`insert into public.memberships (org_id, user_id, role) values (${c.orgId}, ${uid(member)}, 'member')`
    return company(c.orgId, c.orgPublicId, name)
  }
  const companies: Record<CompanyKey, SampleCompany> = {
    group: await company(parent.orgId, parent.orgPublicId, 'Sunrise Group'),
    films: await child('Sunrise Films', 'bharat', 'chitra'),
    kids: await child('Sunrise Kids', 'dev', 'esha'),
  }
  // Left the company: no longer one of its people.
  await sql`insert into public.memberships (org_id, user_id, role, status) values (${companies.films.id}, ${uid('hema')}, 'member', 'removed')`
  const home: Record<Person, CompanyKey | null> = { asha: 'group', bharat: 'films', chitra: 'films', dev: 'kids', esha: 'kids', farah: null, gopal: null, hema: null }
  const send = (to: CompanyKey, credits: number, key: string) =>
    withTx((tx) => transferCredits(tx, { fromSuperOrgId: companies.group.id, toOrgId: companies[to].id, credits, idempotencyKey: `${key}-${stamp}`, actorUserId: uid('asha') })).then((r) => {
      if (!r.ok) throw new Error(r.code)
    })
  await send('films', o.films ?? 40_000, 'a')
  await send('kids', 20_000, 'b')
  await send('kids', 5_000, 'c')

  // --- Jobs. ---
  const events: SampleEvent[] = []
  const add = (who: Person, id: string, e: Partial<SampleEvent> & Pick<SampleEvent, 'model' | 'hoursAgo'>) => {
    const event: SampleEvent = { id, who, company: home[who], charged: 0, refunded: 0, refundHoursAgo: e.hoursAgo, costUsd: 0, state: 'completed', held: 0, absorbed: 0, ...e }
    events.push(event)
    return event
  }
  const hold = (who: Person, id: string, provider: 'openrouter' | 'tavily', credits: number, extra: Record<string, unknown>) =>
    reserveCredits({ uid: uid(who), requestId: id, provider, estimatedCredits: credits, orgPublicId: home[who] ? companies[home[who]!].publicId : null, extra })

  const CHAT = 'anthropic/claude-sonnet-5.6'
  async function chat(who: Person, usd: number, hoursAgo: number, model = CHAT, end: 'completed' | 'failed' | 'stopped' = 'completed') {
    const id = `smp-chat-${stamp}-${++seq}`
    const credits = Math.round(usd * 2000)
    await hold(who, id, 'openrouter', credits + 10, { requestedModel: model, endpoint: 'chat/completions' })
    if (end === 'completed') await settleCompletedChat({ uid: uid(who), requestId: id, model, scan: { id: `gen-${id}`, model, usage: { prompt_tokens: 1200, completion_tokens: 300, cost: usd } }, upstreamOk: true })
    else await releaseCredits(id, { patch: end === 'stopped' ? { cancelRequested: true } : { releaseReason: 'upstream_error' } })
    return add(who, id, { model, hoursAgo, state: end, ...(end === 'completed' ? { charged: credits, costUsd: usd } : {}) })
  }
  async function search(who: Person, usd: number, hoursAgo: number) {
    const id = `smp-search-${stamp}-${++seq}`
    await hold(who, id, 'tavily', 40, { endpoint: 'search' })
    await reconcileCredits({ requestId: id, actualCredits: Math.round(usd * 2000), provider: 'tavily', model: 'web-search', costUsd: usd * 2, priceUsd: usd })
    return add(who, id, { model: 'web-search', hoursAgo, charged: Math.round(usd * 2000), costUsd: usd })
  }
  async function media(who: Person, m: MediaPick, hoursAgo: number, end: 'completed' | 'failed' | 'running' = 'completed', bill?: { usd: number; percentOff?: number; hoursAgo: number }) {
    const { POST } = await import('@/app/api/gateway/media/queue/[...path]/route')
    const org: Record<string, string> = home[who] ? { 'x-okvevo-org': companies[home[who]!].publicId } : {}
    const res = await POST(
      new NextRequest(`http://localhost/api/gateway/media/queue/${m.id}`, {
        method: 'POST', headers: { authorization: `Bearer ${uid(who)}`, 'content-type': 'application/json', ...org }, body: JSON.stringify({ ...m.args, run_id: `run-${stamp}-${++seq}` }),
      }),
      { params: Promise.resolve({ path: [m.id] }) }
    )
    const body = (await res.json()) as { job_id?: string }
    if (!body.job_id) throw new Error(`sample ${m.id}: ${JSON.stringify(body)}`)
    const id = body.job_id
    const [g] = await sql<{ v: string; held: number }[]>`select fal_request_id as v, estimated_credits as held from public.gateway_jobs where id = ${id}`
    if (end === 'running') return add(who, id, { model: m.id, hoursAgo, state: 'running', held: g!.held })
    made = m.files
    says.set(g!.v, end === 'failed' ? { state: 'failed', payload: { detail: 'render error' } }
      : { state: 'success', payload: m.files[0]!.kind === 'video' ? { video: { url: 'https://cdn.vendor.test/0.mp4' } } : { images: m.files.map((_, i) => ({ url: `https://cdn.vendor.test/${i}.png` })) } })
    await checkJob((await readTimerJob(id))!)
    if (end === 'failed') return add(who, id, { model: m.id, hoursAgo, state: 'failed' })
    const read = async () => (await sql<{ credits: number; absorbed: number; usd: number }[]>`
      select settled_price_credits as credits, coalesce(absorbed_credits, 0) as absorbed, coalesce(settled_cost_usd, (price_lines #>> '{final,costUsd}')::numeric)::float8 as usd from public.media_jobs where id = ${id}`)[0]!
    const first = await read()
    const e = add(who, id, { model: m.id, hoursAgo, charged: first.credits, costUsd: first.usd, absorbed: first.absorbed })
    if (bill) {
      const percentDiscount = bill.percentOff ?? 0
      const paidUsd = bill.usd * (1 - percentDiscount / 100)
      await captureLateBill({
        jobId: id, costUsd: paidUsd, events: [{ quantity: 1, unit: 'units', unit_price: paidUsd }],
        estimate: async () => ({ listUsd: bill.usd, costUsd: paidUsd, percentDiscount, confidence: 'exact' }),
      })
      const last = await read()
      Object.assign(e, { refunded: first.credits - last.credits, refundHoursAgo: bill.hoursAgo, costUsd: bill.usd, paidUsd, absorbed: last.absorbed })
    }
    return e
  }

  await chat('farah', 0.05, 2)
  await chat('farah', 0.1, 3 * 24)
  await media('farah', video, 10 * 24)
  await chat('farah', 0.4, 200 * 24, 'openai/gpt-5.6')
  await chat('farah', 0.02, 400 * 24)
  await chat('farah', 0.03, 4, CHAT, 'failed')
  await chat('gopal', 0.3, 26) // The plan has 500 credits left, so this charge is split over two rows.
  await media('gopal', image, 5)
  await media('gopal', video, 4, 'failed')
  await media('gopal', video, 50, 'completed', o.video ? undefined : { usd: 0.4, percentOff: 50, hoursAgo: 3 }) // The full price is lower than ours: credits go back the next day. The sale on top is ours.
  await chat('asha', 0.25, 6)
  await media('bharat', video, 20)
  await chat('bharat', 0.5, 5 * 24, 'openai/gpt-5.6')
  await media('chitra', image, 12 * 24)
  await media('chitra', video, 30, 'completed', o.video ? undefined : { usd: 0.6, hoursAgo: 8 }) // The bill is higher: we pay the rest.
  await search('dev', 0.008, 9)
  await chat('dev', 0.15, 40 * 24)
  await chat('esha', 0.01, 1, CHAT, 'stopped')
  await media('esha', video, 0.2, 'running')
  // Weeks of ordinary use for the graphs. The same numbers on every run.
  let r = 7
  const random = () => (r = (r * 48271) % 2147483647) / 2147483647
  const busy: Person[] = ['farah', 'asha', 'bharat', 'chitra', 'dev', 'esha', 'bharat', 'farah']
  for (let day = 1; day <= (o.days ?? 0); day++) {
    for (let n = 0; n < 1 + Math.floor(random() * 4); n++) {
      const who = busy[Math.floor(random() * busy.length)]!
      const at = day * 24 + 2 + n
      const kind = random()
      if (kind < 0.7) await chat(who, Math.ceil(random() * 80) / 1000, at, random() < 0.5 ? CHAT : 'openai/gpt-5.6')
      else if (kind < 0.8) await search(who, 0.008, at)
      else await media(who, random() < 0.5 ? image : video, at)
    }
  }
  // Films uses more than it was sent, so it owes a little.
  const left = async (c: CompanyKey) => (await getBillingByOrgId(sql, companies[c].id))!.sponsoredBalance
  await chat('bharat', ((await left('films')) - 150) / 2000, 7)
  await chat('chitra', 0.1, 6.5)

  // --- Payments, subscriptions, messages and alerts. ---
  const at = (hours: number) => Math.floor(ago(hours).getTime() / 1000)
  const sub = (p: Person) => `sub_${stamp}_${p}`
  const paid: { id: string; who: Person; company: CompanyKey | null; currency: string; minor: number; refunded: number; status: string; hoursAgo: number }[] = []
  const pay = async (who: Person, amount: number, hoursAgo: number, more: { status?: string; refunded?: number; topUp?: boolean; currency?: string; error?: string } = {}) => {
    const id = `pay_${stamp}_${++seq}`
    const currency = more.currency ?? 'USD'
    const wallet = who === 'asha' ? companies.group.walletId : (await getBillingByUserId(sql, uid(who)))!.id
    await recordPayment(
      { id, amount, currency, status: more.status ?? 'captured', method: 'card', amount_refunded: more.refunded ?? 0, error_description: more.error ?? null, created_at: at(hoursAgo), notes: more.topUp ? { purpose: 'nia_add_credits', userId: uid(who), billing_account_id: wallet } : {} },
      more.topUp ? {} : { subscriptionId: sub(who), notes: { userId: uid(who) } }
    )
    paid.push({ id, who, company: who === 'asha' ? 'group' : null, currency, minor: amount, refunded: more.refunded ?? 0, status: more.status ?? 'captured', hoursAgo })
  }
  for (const [p, plan, status] of [['asha', 'max', 'active'], ['farah', 'starter', 'active'], ['gopal', 'pro', 'active'], ['hema', 'starter', 'halted']] as const) {
    const id = p === 'asha' ? companies.group.walletId : (await getBillingByUserId(sql, uid(p)))!.id
    await upsertRazorpaySubscription(sql, sub(p), id, { status, planType: plan, chargeCount: p === 'hema' ? 0 : 2, lastPaymentDate: p === 'hema' ? null : ago(10 * 24), ...(p === 'hema' ? { lastPaymentFailure: { failedAt: ago(24).toISOString(), errorDescription: 'The card was declined.' } } : {}) })
  }
  await pay('asha', 19_900, 40 * 24)
  await pay('asha', 19_900, 10 * 24)
  await pay('asha', 9_000, 9 * 24, { topUp: true })
  await pay('farah', 1_900, 40 * 24)
  await pay('farah', 1_900, 10 * 24, { refunded: 900 })
  await pay('gopal', 4_900, 10 * 24)
  await pay('gopal', 85_000, 5 * 24, { topUp: true, currency: 'INR' })
  await pay('hema', 1_900, 30, { status: 'failed', error: 'The card was declined.' })

  await insertContactSubmission({ category: 'generalQuery', email: `visitor.${stamp}@example.com`, message: 'Do you have a yearly plan for schools?', whatsapp: null })
  const waiting = await insertSuperOrgApplication({ userId: uid('gopal'), email: mail('gopal'), message: 'We are opening a second office.', requestedName: 'Das Studios' })
  if (!waiting.ok) throw new Error(waiting.code)
  for (const [severity, condition, text, h] of [['HIGH', 'media-vendor-cost-up', 'a vendor cost went up by 8.0%: sample video.', 5], ['INFO', 'fx-drift', 'The rupee moved by 2%.', 60]] as const) {
    await sql`insert into public.ops_alerts (id, data, created_at) values (${`smp-${condition}-${stamp}`}, ${sql.json({ severity, condition, text, id: `smp-${stamp}`, day: ago(h).toISOString().slice(0, 10), resolved: false })}, ${ago(h)})`
  }

  // --- Everything back in time. ---
  for (const e of events) {
    await sql`update public.gateway_jobs set created_at = ${ago(e.hoursAgo)} where id = ${e.id}`
    await sql`update public.media_jobs set created_at = ${ago(e.hoursAgo)} where id = ${e.id}`
    await sql`update public.credit_transactions set created_at = case when type = 'refund' then ${ago(e.refundHoursAgo)}::timestamptz else ${ago(e.hoursAgo)}::timestamptz end where request_id = ${e.id}`
  }
  await sql`update public.credit_transactions set created_at = ${ago(10 * 24)} where type = 'grant' and user_id like ${`%-${stamp}`}`
  await sql`update public.credit_transactions set created_at = ${ago(9 * 24)} where type in ('transfer_out', 'transfer_in') and id like ${`%-${stamp}%`}`

  return { stamp, uid, mail, home, companies, events, paid, waitingApplication: waiting.id, models: { video: video.id, image: image.id }, people: Object.keys(PEOPLE) as Person[], joinedDaysAgo: Object.fromEntries(Object.entries(PEOPLE).map(([k, v]) => [k, v[1]])) as Record<Person, number> }
}
export type SampleData = Awaited<ReturnType<typeof makeSampleData>>
