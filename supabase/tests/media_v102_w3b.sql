-- v1.0.2 W3b pgTAP: webhook results saved on the attempt; timer order. Add-only.
begin;
select plan(3);

select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'public' and table_name = 'media_job_attempts'
      and column_name in ('result', 'result_state', 'result_at', 'billed_usd')
      and is_nullable = 'YES' and column_default is null),
  4,
  'media_job_attempts has the four optional W3b columns'
);

select ok(
  exists (select 1 from pg_indexes
           where schemaname = 'public' and tablename = 'media_jobs'
             and indexdef like '%(last_checked_at)%'),
  'media_jobs has the timer index on last_checked_at'
);

select ok(
  (select pg_get_constraintdef(c.oid) like '%billed_usd >= %'
     from pg_constraint c
    where c.conrelid = 'public.media_job_attempts'::regclass and c.contype = 'c'
      and pg_get_constraintdef(c.oid) like '%billed_usd%'),
  'a recorded vendor bill cannot be negative'
);

select * from finish();
rollback;
