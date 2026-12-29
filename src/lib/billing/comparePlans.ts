/**
 * Razorpay's messages can get lost. Once a day every plan is compared with Razorpay, and what is missing
 * is handled as if its message had arrived now: by the webhook itself, with the same request ids. So a
 * message that comes late after all finds nothing left to do and never gives credits twice.
 */
import { NextRequest } from 'next/server'

import { POST as webhook } from '@/app/api/razorpay/webhook/route'
import { lookupPlanById, RAZORPAY_CONFIG } from '@/config/razorpay'
import { isRefunded, type RazorpayPayment } from '@/lib/billing/payments'
import { razorpayClient } from '@/lib/billing/razorpayClient'
import { signRazorpayWebhookBody } from '@/lib/billing/razorpayWebhookSig'
import { sql } from '@/lib/db/client'
import { sendOpsAlert, type AlertSeverity } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

type Subscription = {
  id: string
  status: string
  plan_id: string
  current_start?: number | null
  current_end?: number | null
  has_scheduled_changes?: boolean
  notes?: Record<string, string | undefined>
}
type Invoice = { status: string; payment_id?: string | null; paid_at?: number | null; billing_start?: number | null; billing_end?: number | null }
type Lists = {
  subscriptions: { all(q: object): Promise<{ items: Subscription[] }>; fetch(id: string): Promise<Subscription> }
  invoices: { all(q: object): Promise<{ items: Invoice[] }> }
  payments: { fetch(id: string): Promise<RazorpayPayment> }
}
type Ours = {
  id: string
  status: string | null
  known: boolean
  current: boolean
  wallet_sub: string | null
  plan: string | null
  billing_cycle: string | null
  plan_status: string | null
  current_period_end: Date | null
  cancel_at_period_end: boolean
  has_scheduled_changes: boolean
}
type Message = { event: string; subscription: Subscription; payment?: RazorpayPayment; at?: number }

const ENDED = ['cancelled', 'completed']
const COUNT = 100

const readOurs = (id?: string) => sql<Ours[]>`
  select s.id, s.status, (s.activated_at is not null or s.charge_count > 0 or b.razorpay_subscription_id is not distinct from s.id) as known,
         b.razorpay_subscription_id is not distinct from s.id as current, b.razorpay_subscription_id as wallet_sub,
         b.plan, b.billing_cycle, b.plan_status, b.current_period_end, b.cancel_at_period_end, b.has_scheduled_changes
    from public.razorpay_subscriptions s
    join public.billing_accounts b on b.id = s.billing_account_id or (s.billing_account_id is null and b.razorpay_subscription_id = s.id)
   where ${id ? sql`s.id = ${id}` : sql`true`}`

/** The messages we should have had, in their order. None: we agree with Razorpay. */
async function missing(rzp: Lists, sub: Subscription, our: Ours, now: number): Promise<{ messages: Message[]; expected: boolean }> {
  const messages: Message[] = []
  const add = (event: string, more: Partial<Message> = {}) => messages.push({ event, subscription: sub, ...more })
  const result = (expected = false) => ({ messages, expected })
  const over = ENDED.includes(sub.status)
  const overHere = ENDED.includes(our.status ?? '')
  const active = our.current && our.plan_status === 'active'
  const oursEnd = our.current_period_end?.getTime() ?? 0

  if (sub.status === 'authenticated') {
    // A smaller plan that waits for the end of the month. Until we act on it, the old plan is charged again.
    if (sub.notes?.schedule_change_at === 'cycle_end' && sub.notes.replacing_subscription_id === our.wallet_sub && !our.has_scheduled_changes) add('authenticated')
    return result()
  }
  // Both agree that it is over, and nobody uses it: no need to ask for its payments.
  if (sub.status === 'created' || sub.status === 'expired' || (over && overHere && !active)) return result()

  // Not `current_end`: Razorpay moves that on when a renewal fails, too. Only a paid invoice is a paid period.
  const { items } = await rzp.invoices.all({ subscription_id: sub.id, count: COUNT })
  const [last] = items.filter((i) => i.status === 'paid' && i.payment_id && i.billing_end).sort((a, b) => b.billing_end! - a.billing_end!)
  const payment = last && (await rzp.payments.fetch(last.payment_id!))
  const paidEnd = last ? last.billing_end! * 1000 : 0
  const paid: Partial<Message> = last ? { subscription: { ...sub, current_start: last.billing_start, current_end: last.billing_end }, payment } : {}

  if (last && !our.known && !overHere) {
    if (paidEnd > now) add('activated', paid)
  } else if (last && our.current) {
    const plan = lookupPlanById(sub.plan_id)
    if (sub.status === 'active' && plan && (plan.name !== our.plan || plan.billingCycle !== our.billing_cycle || paidEnd < oursEnd)) {
      // A change in the middle of a period is paid then: from that moment the days left are counted.
      const changed = last.paid_at && last.billing_start && last.paid_at - last.billing_start > 3600 ? last.paid_at : undefined
      add('updated', { ...paid, subscription: { ...paid.subscription!, has_scheduled_changes: false }, at: changed })
    } else if (sub.has_scheduled_changes && !our.has_scheduled_changes) add('updated')
    if (paidEnd > oursEnd) add('charged', paid)
  }

  if (over) {
    const usable = active || messages.length > 0
    const ended = Math.max(paidEnd, our.current ? oursEnd : 0) <= now
    const refunded = Boolean(payment && isRefunded(payment))
    const cancelUnknown = sub.status === 'cancelled' && our.current && !our.cancel_at_period_end
    if (!overHere || (usable && (ended || refunded || cancelUnknown || messages.length > 0))) {
      // We knew that it was cancelled: that the paid month is over now is nobody's mistake.
      const expected = overHere && ended && messages.length === 0
      add(sub.status, { payment })
      return result(expected)
    }
  } else if (sub.status === 'active') {
    const started = messages.some((m) => m.event === 'activated')
    if (!started && our.known && (our.status !== 'active' || (our.current && our.plan_status !== 'active'))) add('resumed')
  } else if (our.known && (our.status !== sub.status || (our.current && sub.status !== 'pending' && our.plan_status !== sub.status))) {
    add(sub.status) // pending, halted or paused
  }
  return result()
}

async function handle(m: Message): Promise<void> {
  const body = JSON.stringify({
    event: `subscription.${m.event}`,
    created_at: m.at ?? Math.floor(Date.now() / 1000),
    payload: { subscription: { entity: m.subscription }, ...(m.payment && { payment: { entity: m.payment } }) },
  })
  const answer = await webhook(
    new NextRequest('http://localhost/api/razorpay/webhook', {
      method: 'POST',
      headers: {
        'x-razorpay-signature': signRazorpayWebhookBody(body, process.env.RAZORPAY_WEBHOOK_SECRET || RAZORPAY_CONFIG.keySecret),
        'x-razorpay-event-id': `daily_${m.subscription.id}_${m.event}_${Date.now()}`,
      },
      body,
    })
  )
  if (!answer.ok) throw new Error(`subscription.${m.event} for ${m.subscription.id} was answered ${answer.status}`)
}

const inWords = (o: Ours) =>
  [o.status ?? 'new', o.current ? `${o.plan}, ${o.plan_status}, ends ${o.current_period_end?.toISOString().slice(0, 10) ?? '-'}` : 'not the plan in use'].join('; ')

/** Corrects every plan that differs. Throws, and has changed nothing, when Razorpay does not give its list. */
export async function comparePlansWithRazorpay(): Promise<{ compared: number; corrected: number; failed: string[] }> {
  const rzp = razorpayClient() as unknown as Lists
  const alert = (severity: AlertSeverity, condition: string, id: string, text: string) =>
    sendOpsAlert({ severity, condition, id, text }, { nowMs: Date.now(), store: alertStore(sql) })

  // ponytail: reads every subscription there ever was, 100 per request; by date once that takes minutes.
  const theirs = new Map<string, Subscription>()
  for (let skip = 0; ; skip += COUNT) {
    const { items } = await rzp.subscriptions.all({ count: COUNT, skip })
    for (const s of items) theirs.set(s.id, s)
    if (items.length < COUNT) break
  }
  const ours = new Map((await readOurs()).map((o) => [o.id, o]))

  let corrected = 0
  const failed: string[] = []
  for (const listed of theirs.values()) {
    const seen = ours.get(listed.id)
    try {
      if (!seen) {
        if (listed.status === 'active') await alert('HIGH', 'plan-without-match', listed.id, 'Razorpay charges for this plan, but no account of ours has it. Look it up in Razorpay')
        continue
      }
      if (!(await missing(rzp, listed, seen, Date.now())).messages.length) continue
      // The real message may have arrived since the list was read: look at both again.
      const [now] = await readOurs(listed.id)
      const { messages, expected } = await missing(rzp, await rzp.subscriptions.fetch(listed.id), now!, Date.now())
      if (!messages.length) continue
      for (const m of messages) await handle(m)
      const [after] = await readOurs(listed.id)
      corrected++
      const events = messages.map((m) => m.event).join(', ')
      await alert(
        expected ? 'INFO' : 'HIGH', 'plan-corrected', `${listed.id}/${messages.map((m) => m.event).join('+')}`,
        `${expected ? 'The paid time of a cancelled plan is over' : 'We had no message from Razorpay about this plan'} (${events}). Before: ${inWords(now!)}. Now: ${inWords(after!)}`
      )
    } catch (err) {
      failed.push(listed.id)
      console.error(`plan ${listed.id} not compared with Razorpay:`, err)
    }
  }
  for (const o of ours.values()) {
    if (o.current && o.plan_status === 'active' && (o.current_period_end?.getTime() ?? 0) > Date.now() && !theirs.has(o.id)) {
      await alert('HIGH', 'plan-without-match', o.id, 'This plan is active here, but Razorpay does not know it. Nothing was changed')
    }
  }
  return { compared: theirs.size, corrected, failed }
}
