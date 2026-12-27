/**
 * Every Razorpay payment once, whichever event or list names it: `payments` for /admin.
 * Money and credits are never decided from this table.
 */
import { sql } from '@/lib/db/client'

/** The parts of Razorpay's payment entity that we keep. */
export type RazorpayPayment = {
  id: string
  amount: number
  currency: string
  status: string
  method?: string | null
  amount_refunded?: number | null
  error_description?: string | null
  created_at: number
  notes?: Record<string, string | undefined> | unknown[]
}

/** Razorpay's words → ours. A payment only ever moves forward: pending → failed → paid → refunded. */
function statusOf(p: RazorpayPayment): 'pending' | 'paid' | 'failed' | 'part_refunded' | 'refunded' {
  const back = Number(p.amount_refunded) || 0
  if (p.status === 'refunded' || (back > 0 && back >= p.amount)) return 'refunded'
  if (back > 0) return 'part_refunded'
  if (p.status === 'captured') return 'paid'
  return p.status === 'failed' ? 'failed' : 'pending'
}
const RANK = ['pending', 'failed', 'paid', 'part_refunded', 'refunded']

export async function recordPayment(p: RazorpayPayment, from: { subscriptionId?: string | null; notes?: Record<string, string | undefined> } = {}): Promise<void> {
  const notes = { ...from.notes, ...(Array.isArray(p.notes) ? {} : p.notes) }
  const subscription = from.subscriptionId ?? null
  const kind = notes.purpose === 'nia_add_credits' ? 'top_up' : subscription ? 'subscription' : 'other'
  const user = notes.userId ?? notes.uid ?? null
  const status = statusOf(p)
  await sql`
    insert into public.payments as t (id, billing_account_id, user_id, kind, subscription_id, status, amount_minor, refunded_minor, currency, method, failure_reason, paid_at)
    select ${p.id}, b.id, coalesce(${user}, b.owner_user_id), ${kind}, ${subscription}, ${status}, ${p.amount}, ${Number(p.amount_refunded) || 0},
           ${p.currency.toUpperCase()}, ${p.method ?? null}, ${p.error_description ?? null}, ${new Date(p.created_at * 1000)}
      from (select 1) one
      left join public.razorpay_subscriptions s on s.id = ${subscription}
      left join public.billing_accounts b on b.id = coalesce(
        s.billing_account_id,
        (select id from public.billing_accounts where id::text = ${notes.billing_account_id ?? null}),
        (select id from public.billing_accounts where owner_user_id = ${user})
      )
    on conflict (id) do update set
      billing_account_id = coalesce(t.billing_account_id, excluded.billing_account_id),
      user_id = coalesce(t.user_id, excluded.user_id),
      kind = case when t.kind = 'other' then excluded.kind else t.kind end,
      subscription_id = coalesce(t.subscription_id, excluded.subscription_id),
      status = case when array_position(${RANK}::text[], excluded.status) > array_position(${RANK}::text[], t.status) then excluded.status else t.status end,
      refunded_minor = greatest(t.refunded_minor, excluded.refunded_minor),
      method = coalesce(excluded.method, t.method),
      failure_reason = coalesce(excluded.failure_reason, t.failure_reason),
      updated_at = now()
  `
}

type Entity<T> = { entity?: T }
/** The payment inside a webhook event, if it names one. */
export async function recordPaymentEvent(payload: {
  payment?: Entity<RazorpayPayment & { subscription_id?: string }>
  subscription?: Entity<{ id: string; notes?: Record<string, string | undefined> | unknown[] }>
  invoice?: Entity<{ subscription_id?: string | null }>
}): Promise<void> {
  const p = payload.payment?.entity
  if (!p?.id || !p.currency) return
  const s = payload.subscription?.entity
  await recordPayment(p, {
    subscriptionId: s?.id ?? payload.invoice?.entity?.subscription_id ?? p.subscription_id ?? null,
    notes: s?.notes && !Array.isArray(s.notes) ? s.notes : {},
  })
}
