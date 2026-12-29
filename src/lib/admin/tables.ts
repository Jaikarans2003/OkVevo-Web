/**
 * Every list on /admin: one query per table, and one engine that searches, filters, sorts and
 * pages it in the database. Credits come from `credit_transactions` (charges minus refunds),
 * so a number here is the number in the ledger.
 */
import type postgres from 'postgres'

import { csvCell, csvLine } from '@/lib/analytics/csv'
import { sql } from '@/lib/db/client'
import { auth } from '@/lib/firebase-admin'
import { RELEASABLE } from '@/lib/gateway/reserve'

export const PAGE = 50
/** ponytail: one CSV is built in memory; stream it when a table outgrows this. */
export const CSV_ROWS = 20_000

export type ColType = 'text' | 'copy' | 'number' | 'usd' | 'money' | 'date' | 'day' | 'status' | 'settings' | 'long'
export type Col = { key: string; label: string; type: ColType; sort?: false; hint?: string }
type Fragment = postgres.PendingQuery<postgres.Row[]>
type Row = Record<string, unknown>
type Table = {
  from: () => Fragment
  cols: Col[]
  search: string[]
  /** Column → its values for the menu; empty = only reachable by a link or a side panel. */
  filters: Record<string, string[]>
  sort: [key: string, dir: 'asc' | 'desc']
  /** The date a from / to filter works on. */
  date?: string
  enrich?: (rows: Row[]) => Promise<void>
}

const col = (key: string, label: string, type: ColType = 'text', more: Partial<Col> = {}): Col => ({ key, label, type, ...more })
/** The state of a wallet's plan (`b`: its alias in the query). A plan whose paid time is over is not active, whatever its row still says. */
const planState = (b: string) => sql`case when ${sql(b)}.plan_status = 'active' and ${sql(b)}.current_period_end <= now() then 'ended' else ${sql(b)}.plan_status end`
const used = (hint?: string) => [
  col('used_24h', 'Used 24 h', 'number', { hint }),
  col('used_7d', 'Used 7 d', 'number', { hint }),
  col('used_30d', 'Used 30 d', 'number', { hint }),
  col('used_1y', 'Used 1 y', 'number', { hint }),
]

export const net = () => sql`case t.type when 'debit' then t.amount when 'refund' then -t.amount else 0 end`
/** Charges minus refunds in the four periods, for the rows of `t` in scope. */
export const usedPeriods = () => sql`
  coalesce(sum(${net()}) filter (where t.created_at >= now() - interval '24 hours'), 0)::float8 as used_24h,
  coalesce(sum(${net()}) filter (where t.created_at >= now() - interval '7 days'), 0)::float8 as used_7d,
  coalesce(sum(${net()}) filter (where t.created_at >= now() - interval '30 days'), 0)::float8 as used_30d,
  coalesce(sum(${net()}), 0)::float8 as used_1y`
const inYear = () => sql`t.type in ('debit', 'refund') and t.created_at >= now() - interval '1 year'`

const openHolds = () => sql`
  select billing_account_id, sum(coalesce(held_allocation, 0) + coalesce(held_top_up, 0) + coalesce(held_sponsored, 0))::float8 as held
    from public.gateway_jobs where alias_of is null and status in ${sql([...RELEASABLE])} group by 1`

/** What was paid, per currency, after refunds: [{"currency": "USD", "minor": 2900}]. */
const paidBy = (by: 'user_id' | 'billing_account_id') => sql`
  select owner, jsonb_agg(jsonb_build_object('currency', currency, 'minor', minor) order by currency) as total_paid
    from (select ${sql(by)} as owner, currency, sum(amount_minor - refunded_minor)::float8 as minor
            from public.payments where status in ('paid', 'part_refunded', 'refunded') and ${sql(by)} is not null group by 1, 2) p
   group by 1`

/**
 * What one gateway job costs at the vendor's full price, in USD. A media job: from its bill, else our price table for
 * the finished files, else the quote; a failed one only what we absorbed. Chat and search: the
 * bill, once per request (a charge can be split over several ledger rows).
 */
export const jobCost = () => sql`
  case when m.id is not null then
         case m.state
           when 'completed' then coalesce(m.settled_cost_usd, (m.price_lines #>> '{final,costUsd}')::numeric, m.quoted_cost_usd, 0)
                                 + coalesce((select sum(a.billed_usd) from public.media_job_attempts a where a.hold_id = m.id and a.status in ('abandoned', 'failed')), 0)
           when 'failed' then coalesce(m.absorbed_usd, 0)
         end
       else coalesce(g.captured_fal_usd, l.price_usd, 0) + coalesce(g.resend_cost_usd, 0)
  end`
/** What we really paid for it: the vendor's bill, after its sale. Null for a media job without a bill yet. */
export const jobPaid = () => sql`
  case when m.state = 'completed' then g.captured_fal_usd
                                       + coalesce((select sum(a.billed_usd) from public.media_job_attempts a where a.hold_id = m.id and a.status in ('abandoned', 'failed')), 0)
       else ${jobCost()} end`
/** The ledger of one job. */
export const jobLedger = () => sql`
  select sum(${net()})::float8 as charged, max(t.price_usd) filter (where t.type = 'debit') as price_usd, max(t.model) as model
    from public.credit_transactions t where t.request_id = g.id and t.type in ('debit', 'refund')`

export const jobs = () => sql`
  select g.id, g.created_at, g.user_id, coalesce(nullif(u.email, ''), nullif(u.display_name, ''), g.user_id) as user_label,
         o.name as company, o.id::text as org_id,
         case when m.id is not null then initcap(mm.type)
              when g.provider = 'tavily' then 'Search'
              when g.provider in ('fal', 'higgsfield') then 'Media'
              else 'Chat' end as kind,
         coalesce(mm.display_name, nullif(g.requested_model, ''), l.model, g.endpoint) as model,
         coalesce(m.payload ->> 'endpoint', l.model, g.endpoint) as vendor_model,
         coalesce(m.vendor, g.provider) as vendor,
         m.price_lines -> 'usage' as settings,
         coalesce(m.quoted_price_credits, g.estimated_credits)::float8 as estimate,
         coalesce(l.charged, 0) as charged,
         (${jobCost()})::float8 as vendor_cost,
         (${jobPaid()})::float8 as paid,
         case when m.state in ('completed', 'failed') then m.state
              when g.cancel_requested and g.status = 'released' then 'stopped'
              when g.status = 'settled' then 'completed'
              when g.status = 'released' then 'failed'
              when g.status in ('reserved', 'queued') then 'waiting'
              else 'running' end as state,
         coalesce(m.error ->> 'message', g.client_message, m.error ->> 'code', g.client_code, g.release_reason) as reason,
         m.absorbed_credits::float8 as absorbed
    from public.gateway_jobs g
    left join public.media_jobs m on m.id = g.id
    left join public.media_models mm on mm.id = m.model_id
    left join public.users u on u.id = g.user_id
    left join public.organizations o on o.id = g.org_id
    left join lateral (${jobLedger()}) l on true
   where g.alias_of is null`

// ponytail: adds up the whole year for every account on each page; a daily summary table when this passes a second.
const users = () => sql`
  select u.id, u.display_name as name, u.email, u.phone_number as phone, u.created_at as joined,
         case when mem.super then 'Parent company' when mem.orgs is not null then 'Company' else 'Individual' end as account_type,
         mem.orgs as companies,
         coalesce(b.plan_name, b.plan, mem.plan) as plan,
         coalesce(${planState('b')}, mem.plan_status) as plan_status,
         coalesce(b.billing_cycle, mem.billing_cycle) as billing_cycle,
         coalesce(b.current_period_end, mem.current_period_end) as renews_on,
         case when b.id is null then 'Company' else 'Own' end as wallet,
         b.allocation_balance::float8 as left_plan, (b.top_up_balance + b.sponsored_balance)::float8 as left_extra,
         case when b.id is not null then coalesce(h.held, 0) end as held,
         coalesce(l.used_24h, 0) as used_24h, coalesce(l.used_7d, 0) as used_7d, coalesce(l.used_30d, 0) as used_30d, coalesce(l.used_1y, 0) as used_1y,
         p.total_paid, j.last_job
    from public.users u
    left join public.billing_accounts b on b.owner_user_id = u.id
    left join lateral (
      select string_agg(o.name || ' (' || m.role || ')', ', ' order by o.name) as orgs, bool_or(o.kind = 'super_org') as super,
             (array_agg(coalesce(w.plan_name, w.plan) order by o.created_at))[1] as plan, (array_agg(${planState('w')} order by o.created_at))[1] as plan_status,
             (array_agg(w.billing_cycle order by o.created_at))[1] as billing_cycle, (array_agg(w.current_period_end order by o.created_at))[1] as current_period_end
        from public.memberships m join public.organizations o on o.id = m.org_id
        left join public.billing_accounts w on w.owner_org_id = o.id
       where m.user_id = u.id and m.status = 'active'
    ) mem on true
    left join (${openHolds()}) h on h.billing_account_id = b.id
    left join (select t.user_id, ${usedPeriods()} from public.credit_transactions t where ${inYear()} group by 1) l on l.user_id = u.id
    left join (${paidBy('user_id')}) p on p.owner = u.id
    left join (select user_id, max(created_at) as last_job from public.gateway_jobs where alias_of is null group by 1) j on j.user_id = u.id`

const organisations = () => sql`
  with own as (
    select t.billing_account_id, ${usedPeriods()} from public.credit_transactions t where ${inYear()} group by 1
  ), org as (
    select o.id, o.public_id, o.name, o.kind, o.parent_id, o.created_at, b.id as wallet_id, coalesce(b.plan_name, b.plan) as plan, ${planState('b')} as plan_status,
           b.allocation_balance, b.top_up_balance, b.sponsored_balance, own.used_24h, own.used_7d, own.used_30d, own.used_1y
      from public.organizations o
      left join public.billing_accounts b on b.owner_org_id = o.id
      left join own on own.billing_account_id = b.id
  )
  select o.id::text as id, o.public_id, o.name, case o.kind when 'super_org' then 'Parent company' else 'Company' end as type,
         o.parent_id::text as parent_id, parent.name as parent, coalesce(o.parent_id, o.id)::text as root_id, (o.parent_id is not null)::int as depth,
         coalesce(parent.name, o.name) as root_name,
         owner.email as owner, coalesce(owner.people, 0)::float8 as people, coalesce(kids.n, 0)::float8 as companies, o.created_at,
         o.plan, o.plan_status,
         o.allocation_balance::float8 as left_plan, (o.top_up_balance + greatest(o.sponsored_balance, 0))::float8 as left_extra, coalesce(h.held, 0) as held,
         greatest(-o.sponsored_balance, 0)::float8 as owed,
         coalesce(tr.sent, 0) as sent, coalesce(tr.received, 0) as received,
         coalesce(o.used_24h, 0) + coalesce(kids.used_24h, 0) as used_24h, coalesce(o.used_7d, 0) + coalesce(kids.used_7d, 0) as used_7d,
         coalesce(o.used_30d, 0) + coalesce(kids.used_30d, 0) as used_30d, coalesce(o.used_1y, 0) + coalesce(kids.used_1y, 0) as used_1y,
         p.total_paid
    from org o
    left join org parent on parent.id = o.parent_id
    left join (select parent_id, count(*) as n, sum(used_24h) as used_24h, sum(used_7d) as used_7d, sum(used_30d) as used_30d, sum(used_1y) as used_1y
                 from org where parent_id is not null group by 1) kids on kids.parent_id = o.id
    left join lateral (
      select count(*) as people, string_agg(coalesce(nullif(u.email, ''), u.display_name, u.id), ', ' order by u.email) filter (where m.role = 'owner') as email
        from public.memberships m join public.users u on u.id = m.user_id where m.org_id = o.id and m.status = 'active'
    ) owner on true
    left join (${openHolds()}) h on h.billing_account_id = o.wallet_id
    left join (select billing_account_id, sum(amount) filter (where type = 'transfer_out')::float8 as sent, sum(amount) filter (where type = 'transfer_in')::float8 as received
                 from public.credit_transactions where type in ('transfer_out', 'transfer_in') group by 1) tr on tr.billing_account_id = o.wallet_id
    left join (${paidBy('billing_account_id')}) p on p.owner = o.wallet_id`

/** The people of a company, with what each used there. */
const people = () => sql`
  select m.org_id::text as org_id, u.id, u.display_name as name, u.email, m.role, m.created_at as joined,
         coalesce(l.used_24h, 0) as used_24h, coalesce(l.used_7d, 0) as used_7d, coalesce(l.used_30d, 0) as used_30d, coalesce(l.used_1y, 0) as used_1y
    from public.memberships m
    join public.users u on u.id = m.user_id
    left join (select t.org_id, t.user_id, ${usedPeriods()} from public.credit_transactions t where ${inYear()} group by 1, 2) l on l.org_id = m.org_id and l.user_id = m.user_id
   where m.status = 'active'`

const payments = () => sql`
  select p.id, p.paid_at, p.user_id, coalesce(nullif(u.email, ''), nullif(u.display_name, ''), p.user_id) as user_label, o.name as company, o.id::text as org_id,
         p.kind, p.status, jsonb_build_array(jsonb_build_object('currency', p.currency, 'minor', p.amount_minor)) as amount,
         case when p.refunded_minor > 0 then jsonb_build_array(jsonb_build_object('currency', p.currency, 'minor', p.refunded_minor)) end as refunded,
         (p.refunded_minor > 0)::text as has_refund, p.method, p.failure_reason, p.subscription_id
    from public.payments p
    left join public.users u on u.id = p.user_id
    left join public.billing_accounts b on b.id = p.billing_account_id
    left join public.organizations o on o.id = b.owner_org_id`

const subscriptions = () => sql`
  select s.id, s.created_at, b.owner_user_id as user_id, coalesce(nullif(u.email, ''), nullif(u.display_name, ''), o.name) as account, o.id::text as org_id,
         s.plan_type as plan, case when b.razorpay_subscription_id = s.id and s.status = 'active' then ${planState('b')} else s.status end as status, b.billing_cycle, s.charge_count::float8 as charges, s.last_payment_at, b.current_period_end as renews_on,
         (coalesce(s.cancel_at_cycle_end, false) or (b.razorpay_subscription_id = s.id and b.cancel_at_period_end))::text as ends, (s.last_payment_failure ->> 'failedAt')::timestamptz as failed_at,
         case when s.last_payment_failure is not null then coalesce(s.last_payment_failure ->> 'errorDescription',
           (select p.failure_reason from public.payments p where p.subscription_id = s.id and p.status = 'failed' order by p.paid_at desc limit 1)) end as failure
    from public.razorpay_subscriptions s
    left join public.billing_accounts b on b.id = s.billing_account_id
    left join public.users u on u.id = b.owner_user_id
    left join public.organizations o on o.id = b.owner_org_id`

const credits = () => sql`
  select t.id, t.created_at, t.user_id, coalesce(nullif(u.email, ''), nullif(u.display_name, ''), o.name, t.user_id) as account, coalesce(o.name, used_in.name) as company,
         coalesce(o.id, t.org_id)::text as org_id, t.billing_account_id::text as wallet_id,
         case when t.type = 'grant' and t.bucket = 'top_up' then 'Top-up' when t.type = 'grant' then 'Grant' when t.type like 'transfer%' then 'Transfer'
              when t.type = 'refund' then 'Refund' when t.type = 'debit' then 'Charge' when t.type = 'expire' then 'Expired' else 'Debt paid back' end as kind,
         case when t.type in ('debit', 'transfer_out', 'expire', 'debt_recovery') then -t.amount else t.amount end::float8 as credits,
         t.bucket, coalesce(nullif(t.requested_model, ''), t.model) as model, t.reason, other.name as other_company, t.request_id, t.expires_at
    from public.credit_transactions t
    left join public.users u on u.id = t.user_id
    left join public.billing_accounts b on b.id = t.billing_account_id
    left join public.organizations o on o.id = b.owner_org_id
    left join public.organizations used_in on used_in.id = t.org_id
    left join public.billing_accounts ob on ob.id = t.counterparty_billing_account_id
    left join public.organizations other on other.id = ob.owner_org_id`

const messages = () => sql`
  select c.id::text as id, c.created_at, case when c.category = 'super_org_application' then 'Company application' else 'Contact form' end as type, c.category, c.email, c.whatsapp,
         c.message, c.requested_name, o.name as company,
         case when c.category <> 'super_org_application' then null when c.approved_at is null then 'waiting' else 'approved' end as state, c.approved_at
    from public.contact_submissions c left join public.organizations o on o.id = c.subject_org_id`

const alerts = () => sql`
  select id, created_at, data ->> 'severity' as severity, data ->> 'condition' as condition, data ->> 'text' as text, data ->> 'id' as about from public.ops_alerts`

const attempts = () => sql`
  select a.hold_id || '-' || a.attempt_n as id, a.hold_id, a.attempt_n::float8 as attempt, a.created_at, a.vendor, a.vendor_model_id as vendor_model, a.status,
         a.vendor_request_id, coalesce(a.error_message, a.failure_reason) as reason, a.billed_usd::float8 as billed_extra
    from public.media_job_attempts a`

const audit = () => sql`
  select a.id::text as id, a.org_id::text as org_id, a.created_at, a.action, coalesce(nullif(u.email, ''), a.actor_user_id) as by, a.target_type as target, a.metadata
    from public.audit_log a left join public.users u on u.id = a.actor_user_id`

/** Last sign-in and the way in are only known to Firebase: 100 people per call. */
async function signIns(rows: Row[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 100) {
    const some = rows.slice(i, i + 100)
    try {
      const { users: found } = await auth.getUsers(some.map((r) => ({ uid: String(r.id) })))
      const by = new Map(found.map((u) => [u.uid, u]))
      for (const r of some) {
        const u = by.get(String(r.id))
        r.last_sign_in = u?.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime) : null
        r.sign_in_method = u?.providerData.map((p) => ({ 'google.com': 'Google', password: 'E-mail', phone: 'Phone', 'apple.com': 'Apple' })[p.providerId] ?? p.providerId).join(', ') || null
      }
    } catch (err) {
      console.error('admin: sign-in facts not read', err instanceof Error ? err.message : err)
      return
    }
  }
}

const PLAN_STATUS = ['active', 'ended', 'cancelled', 'halted', 'paused', 'pending', 'completed']

export const TABLES: Record<string, Table> = {
  users: {
    from: users, search: ['name', 'email', 'phone', 'id', 'companies'], sort: ['joined', 'desc'], date: 'joined', enrich: signIns,
    filters: { account_type: ['Individual', 'Company', 'Parent company'], plan: ['Starter', 'Pro', 'Max'], plan_status: PLAN_STATUS },
    cols: [
      col('name', 'Name'), col('email', 'E-mail', 'copy'), col('phone', 'Phone', 'copy'), col('account_type', 'Type'), col('companies', 'Company and role'),
      col('plan', 'Plan'), col('plan_status', 'Plan status', 'status'), col('billing_cycle', 'Billing'), col('renews_on', 'Renews on', 'day'),
      col('wallet', 'Credits from', 'text', { hint: 'Own: a personal account. Company: this person uses the credits of the company.' }),
      col('left_plan', 'Left: plan', 'number'), col('left_extra', 'Left: extra', 'number'), col('held', 'Held', 'number', { hint: 'Set aside for jobs that are still running. Not part of what is left.' }),
      ...used(), col('total_paid', 'Total paid', 'money', { sort: false, hint: 'All payments of this person, after refunds.' }), col('last_job', 'Last job', 'date'),
      col('joined', 'Joined', 'date'), col('last_sign_in', 'Last sign-in', 'date', { sort: false }), col('sign_in_method', 'Sign-in', 'text', { sort: false }), col('id', 'User ID', 'copy'),
    ],
  },
  organisations: {
    from: organisations, search: ['name', 'owner', 'public_id', 'parent'], sort: ['root_name', 'asc'], date: 'created_at',
    filters: { type: ['Company', 'Parent company'], plan: ['Starter', 'Pro', 'Max'], plan_status: PLAN_STATUS, parent_id: [], id: [] },
    cols: [
      col('name', 'Company'), col('type', 'Type'), col('owner', 'Owner', 'copy'), col('people', 'People', 'number'), col('companies', 'Companies', 'number'),
      col('plan', 'Plan'), col('plan_status', 'Plan status', 'status'), col('left_plan', 'Left: plan', 'number'), col('left_extra', 'Left: extra', 'number', { hint: 'Top-ups and credits received.' }),
      col('held', 'Held', 'number'), col('owed', 'Owed', 'number', { hint: 'Used beyond what the parent company sent.' }), col('sent', 'Sent', 'number'), col('received', 'Received', 'number'),
      ...used('A parent company counts the use of all its companies.'), col('total_paid', 'Total paid', 'money', { sort: false }), col('created_at', 'Since', 'date'), col('public_id', 'ID', 'copy'),
    ],
  },
  people: {
    from: people, search: ['name', 'email', 'id'], sort: ['used_30d', 'desc'], filters: { org_id: [] },
    cols: [col('name', 'Name'), col('email', 'E-mail', 'copy'), col('role', 'Role'), ...used(), col('joined', 'Joined', 'date')],
  },
  jobs: {
    from: jobs, search: ['id', 'user_label', 'model', 'vendor_model', 'reason'], sort: ['created_at', 'desc'], date: 'created_at',
    filters: { kind: ['Chat', 'Search', 'Image', 'Video', 'Media'], state: ['waiting', 'running', 'completed', 'failed', 'stopped'], user_id: [], org_id: [] },
    cols: [
      col('created_at', 'Time', 'date'), col('user_label', 'User', 'copy'), col('company', 'Company'), col('kind', 'Kind'), col('model', 'Model'), col('settings', 'Settings', 'settings', { sort: false }),
      col('estimate', 'Estimate', 'number'), col('charged', 'Charged', 'number', { hint: 'Charges minus refunds in the ledger.' }), col('vendor_cost', 'Vendor cost', 'usd', { hint: "The vendor's full price, before its sale." }),
      col('paid', 'We paid', 'usd', { hint: "After the vendor's sale: its bill, or its price less the sale we last saw when it sends no bill. Empty: not known." }),
      col('state', 'State', 'status'), col('reason', 'Reason', 'long'), col('vendor', 'Vendor'), col('vendor_model', "Vendor's model"), col('absorbed', 'Not charged', 'number', { hint: 'Credits above the price shown that the user did not pay.' }), col('id', 'Job ID', 'copy'),
    ],
  },
  payments: {
    from: payments, search: ['id', 'user_label', 'company', 'subscription_id'], sort: ['paid_at', 'desc'], date: 'paid_at',
    filters: { kind: ['subscription', 'top_up', 'other'], status: ['paid', 'failed', 'part_refunded', 'refunded', 'pending'], has_refund: [], user_id: [], org_id: [] },
    cols: [
      col('paid_at', 'Time', 'date'), col('user_label', 'Paid by', 'copy'), col('company', 'Company'), col('kind', 'For', 'status'), col('amount', 'Amount', 'money', { sort: false }), col('status', 'Status', 'status'),
      col('refunded', 'Refunded', 'money', { sort: false }), col('method', 'Method'), col('failure_reason', 'Reason', 'long'), col('subscription_id', 'Subscription', 'copy'), col('id', 'Payment ID', 'copy'),
    ],
  },
  subscriptions: {
    from: subscriptions, search: ['id', 'account'], sort: ['created_at', 'desc'], date: 'created_at', filters: { status: [...PLAN_STATUS, 'authenticated', 'created'], user_id: [], org_id: [] },
    cols: [
      col('created_at', 'Started', 'date'), col('account', 'Account', 'copy'), col('plan', 'Plan'), col('status', 'Status', 'status'), col('billing_cycle', 'Billing'), col('charges', 'Payments', 'number'),
      col('last_payment_at', 'Last payment', 'date'), col('renews_on', 'Renews on', 'day'), col('ends', 'Ends then', 'status'), col('failed_at', 'Last failure', 'date'), col('failure', 'Reason', 'long'), col('id', 'Subscription', 'copy'),
    ],
  },
  credits: {
    from: credits, search: ['account', 'company', 'reason', 'request_id', 'id'], sort: ['created_at', 'desc'], date: 'created_at',
    filters: { kind: ['Grant', 'Top-up', 'Transfer', 'Refund', 'Charge', 'Expired', 'Debt paid back'], bucket: ['allocation', 'top_up', 'sponsored'], user_id: [], org_id: [], wallet_id: [] },
    cols: [
      col('created_at', 'Time', 'date'), col('account', 'Account', 'copy'), col('company', 'Company'), col('kind', 'What'), col('credits', 'Credits', 'number'), col('bucket', 'From', 'status'),
      col('model', 'Model'), col('other_company', 'Other company'), col('reason', 'Reason'), col('expires_at', 'Expires', 'day'), col('request_id', 'Job or payment', 'copy'),
    ],
  },
  messages: {
    from: messages, search: ['email', 'message', 'requested_name', 'company'], sort: ['created_at', 'desc'], date: 'created_at', filters: { type: ['Contact form', 'Company application'], state: ['waiting', 'approved'] },
    cols: [
      col('created_at', 'Time', 'date'), col('type', 'Type'), col('category', 'Topic', 'status'), col('email', 'E-mail', 'copy'), col('whatsapp', 'WhatsApp', 'copy'), col('message', 'Message', 'long'),
      col('company', 'Company'), col('requested_name', 'Wanted name'), col('state', 'State', 'status'),
    ],
  },
  alerts: {
    from: alerts, search: ['condition', 'text', 'about'], sort: ['created_at', 'desc'], date: 'created_at', filters: { severity: ['HIGH', 'INFO'] },
    cols: [col('created_at', 'Time', 'date'), col('severity', 'Level', 'status'), col('condition', 'What', 'status'), col('text', 'Text', 'long'), col('about', 'About', 'copy')],
  },
  attempts: {
    from: attempts, search: ['vendor_model'], sort: ['attempt', 'asc'], filters: { hold_id: [] },
    cols: [col('attempt', 'Try', 'number'), col('created_at', 'Time', 'date'), col('vendor', 'Vendor'), col('vendor_model', "Vendor's model"), col('status', 'Status', 'status'), col('reason', 'Reason', 'long'), col('billed_extra', 'Billed for nothing', 'usd'), col('vendor_request_id', 'Request', 'copy')],
  },
  audit: {
    from: audit, search: ['action', 'by'], sort: ['created_at', 'desc'], filters: { org_id: [] },
    cols: [col('created_at', 'Time', 'date'), col('action', 'What', 'status'), col('by', 'By'), col('target', 'On', 'status'), col('metadata', 'Details', 'settings', { sort: false })],
  },
}

export type ListResult = { columns: Col[]; filters: Record<string, string[]>; hasDate: boolean; rows: Row[]; total: number; page: number }

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** One page of a table. Unknown columns, filters and dates are ignored, never put into the query. */
export async function listTable(name: string, q: URLSearchParams, all = false): Promise<ListResult | null> {
  const t = Object.hasOwn(TABLES, name) ? TABLES[name]! : null
  if (!t) return null
  const sortable = new Set(t.cols.filter((c) => c.sort !== false).map((c) => c.key).concat(t.sort[0]))
  const key = sortable.has(q.get('sort') ?? '') ? q.get('sort')! : t.sort[0]
  const dir = key === q.get('sort') ? q.get('dir') : t.sort[1]
  const page = Math.max(1, Math.trunc(Number(q.get('page'))) || 1)
  const words = (q.get('q') ?? '').trim().slice(0, 200)
  const like = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

  let where = sql`true`
  if (words) where = sql`${where} and concat_ws(' ', ${t.search.flatMap((c, i) => (i ? [sql`, `, sql`${sql(c)}`] : [sql`${sql(c)}`]))}) ilike ${like}`
  for (const f of Object.keys(t.filters)) {
    const v = q.get(f)
    if (v) where = sql`${where} and ${sql(f)}::text = ${v}`
  }
  // A day is a day in India, like every time on the page.
  for (const [edge, value] of [['from', q.get('from')], ['to', q.get('to')]] as const) {
    if (!t.date || !value || !DAY.test(value) || Number.isNaN(Date.parse(value))) continue
    where = edge === 'from'
      ? sql`${where} and ${sql(t.date)} >= (${value}::date::timestamp at time zone 'Asia/Kolkata')`
      : sql`${where} and ${sql(t.date)} < ((${value}::date + 1)::timestamp at time zone 'Asia/Kolkata')`
  }
  // A parent company is always directly above its companies.
  const order = name === 'organisations' && key === 'root_name' ? sql`root_name, root_id, depth, name` : sql`${sql(key)} ${dir === 'asc' ? sql`asc` : sql`desc`} nulls last, id`
  const rows = await sql<(Row & { full_count: number })[]>`
    select x.*, count(*) over ()::int as full_count from (${t.from()}) x
     where ${where} order by ${order} limit ${all ? CSV_ROWS : PAGE} offset ${all ? 0 : (page - 1) * PAGE}
  `
  const total = rows[0]?.full_count ?? 0
  const out = rows.map(({ full_count: _n, ...r }) => r as Row)
  await t.enrich?.(out)
  return { columns: t.cols, filters: Object.fromEntries(Object.entries(t.filters).filter(([, v]) => v.length)), hasDate: !!t.date, rows: out, total, page }
}

const IST = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' })
function cell(c: Col, v: unknown): string {
  if (v == null) return csvCell('')
  if (c.type === 'number' || c.type === 'usd') return csvCell(v as number, 'number')
  if (v instanceof Date) return csvCell(IST.format(v))
  if (c.type === 'money') return csvCell((v as { currency: string; minor: number }[]).map((m) => `${m.currency} ${(m.minor / 100).toFixed(2)}`).join(' + '))
  return csvCell(typeof v === 'object' ? JSON.stringify(v) : String(v))
}
export const tableCsv = (r: ListResult): string =>
  [csvLine(r.columns.map((c) => csvCell(c.label))), ...r.rows.map((row) => csvLine(r.columns.map((c) => cell(c, row[c.key]))))].join('')
