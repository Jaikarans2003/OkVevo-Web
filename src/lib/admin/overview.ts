/** The first page of /admin, and the credits per day of one person or company. Days are days in India. */
import { sql } from '@/lib/db/client'

import { jobCost, jobLedger, jobPaid, jobs, net, usedPeriods } from './tables'

export type Day = { day: string; credits: number }
export type Overview = {
  counts: { users: number; individuals: number; companies: number; parents: number; new_7d: number }
  plans: { plan: string; people: number; companies: number }[]
  jobs: { running: number; failed_24h: number; failed_7d: number; done_7d: number }
  credits: { used_24h: number; used_7d: number; used_30d: number; used_1y: number }
  /** What the jobs of the last 30 days brought in and cost us. */
  margin: { credits: number; usd: number; cost_usd: number }
  days: Day[]
  models: { model: string; credits: number }[]
}

type Whose = { userId?: string | null; orgId?: string | null }

/** Charges minus refunds per day, also for days without any. A parent company counts its companies. */
export async function creditsPerDay(o: Whose & { days?: number } = {}): Promise<Day[]> {
  const n = Math.min(Math.max(Math.trunc(o.days ?? 30), 1), 366)
  return sql<Day[]>`
    with d as (select generate_series((now() at time zone 'Asia/Kolkata')::date - ${n - 1}::int, (now() at time zone 'Asia/Kolkata')::date, interval '1 day')::date as day)
    select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(l.credits, 0) as credits
      from d left join (
        select (t.created_at at time zone 'Asia/Kolkata')::date as day, sum(${net()})::float8 as credits
          from public.credit_transactions t
         where t.type in ('debit', 'refund') and t.created_at >= now() - make_interval(days => ${n + 1})
           and (${o.userId ?? null}::text is null or t.user_id = ${o.userId ?? null})
           and (${o.orgId ?? null}::text is null or t.billing_account_id in (
                 select b.id from public.billing_accounts b join public.organizations g on g.id = b.owner_org_id where g.id::text = ${o.orgId ?? null} or g.parent_id::text = ${o.orgId ?? null}))
         group by 1
      ) l on l.day = d.day
     order by 1
  `
}

export async function overview(): Promise<Overview> {
  const [[counts], plans, [state], [credits], [margin], days, models] = await Promise.all([
    sql<Overview['counts'][]>`
      select (select count(*) from public.users)::int as users,
             (select count(*) from public.users u where not exists (select 1 from public.memberships m where m.user_id = u.id and m.status = 'active'))::int as individuals,
             (select count(*) from public.organizations where kind = 'org')::int as companies,
             (select count(*) from public.organizations where kind = 'super_org')::int as parents,
             (select count(*) from public.users where created_at >= now() - interval '7 days')::int as new_7d`,
    sql<Overview['plans']>`
      select initcap(coalesce(plan_name, plan)) as plan, count(owner_user_id)::int as people, count(owner_org_id)::int as companies
        from public.billing_accounts
       where plan_status = 'active' and coalesce(plan_name, plan) is not null and current_period_end > now()
       group by 1 order by count(*) desc, 1`,
    sql<Overview['jobs'][]>`
      select (select count(*) from public.gateway_jobs g left join public.media_jobs m on m.id = g.id
               where g.alias_of is null and g.status not in ('settled', 'released') and (m.state is null or m.state not in ('completed', 'failed')))::int as running,
             count(*) filter (where j.state = 'failed' and j.created_at >= now() - interval '24 hours')::int as failed_24h,
             count(*) filter (where j.state = 'failed')::int as failed_7d, count(*) filter (where j.state = 'completed')::int as done_7d
        from (${jobs()}) j where j.created_at >= now() - interval '7 days'`,
    sql<Overview['credits'][]>`select ${usedPeriods()} from public.credit_transactions t where t.type in ('debit', 'refund') and t.created_at >= now() - interval '1 year'`,
    sql<Overview['margin'][]>`
      select coalesce(sum(x.charged), 0)::float8 as credits, coalesce(sum(x.charged), 0)::float8 / (select credits_per_usd from public.media_pricing_settings where valid_from <= now() and (valid_to is null or valid_to > now()) order by valid_from desc limit 1) as usd,
             coalesce(sum(x.cost), 0)::float8 as cost_usd
        from (select l.charged, coalesce(${jobPaid()}, ${jobCost()}) as cost
                from public.gateway_jobs g left join public.media_jobs m on m.id = g.id left join lateral (${jobLedger()}) l on true
               where g.alias_of is null and g.created_at >= now() - interval '30 days') x`,
    creditsPerDay(),
    sql<Overview['models']>`
      select coalesce(mm.display_name, nullif(t.requested_model, ''), t.model, 'Other') as model, sum(${net()})::float8 as credits
        from public.credit_transactions t
        left join public.media_jobs m on m.id = t.request_id
        left join public.media_models mm on mm.id = m.model_id
       where t.type in ('debit', 'refund') and t.created_at >= now() - interval '30 days'
       group by 1 having sum(${net()}) > 0 order by 2 desc, 1 limit 10`,
  ])
  return { counts: counts!, plans: [...plans], jobs: state!, credits: credits!, margin: margin!, days: [...days], models: [...models] }
}
