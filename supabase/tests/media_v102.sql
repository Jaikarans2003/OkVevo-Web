-- v1.0.2 W3a pgTAP: add-only job columns the previous website can ignore.
begin;
select plan(5);

select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'public' and table_name = 'media_jobs'
      and column_name in ('client_ref', 'outputs', 'error', 'last_checked_at', 'finalizing_until',
                          'absorbed_credits', 'absorbed_usd', 'absorbed_reason')),
  8,
  'media_jobs has the eight W3a columns'
);

select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'public' and table_name = 'media_jobs'
      and column_name in ('client_ref', 'outputs', 'error', 'last_checked_at', 'finalizing_until',
                          'absorbed_credits', 'absorbed_usd', 'absorbed_reason')
      and is_nullable = 'YES' and column_default is null),
  8,
  'every W3a column is optional, so old inserts still work after a rollback'
);

select ok(
  exists (select 1 from pg_indexes
           where schemaname = 'public' and tablename = 'media_jobs'
             and indexdef like '%(user_id, updated_at, id)%'),
  'media_jobs has the (user_id, updated_at, id) index'
);

select ok(
  (select pg_get_constraintdef(c.oid) like '%absorbed_credits >= 0%'
     from pg_constraint c
    where c.conrelid = 'public.media_jobs'::regclass and c.contype = 'c'
      and pg_get_constraintdef(c.oid) like '%absorbed_credits%'),
  'absorbed credits cannot be negative'
);

select is(
  (select pg_get_constraintdef(c.oid)
     from pg_constraint c
    where c.conrelid = 'public.media_jobs'::regclass and c.conname = 'media_jobs_state_check'),
  'CHECK ((state = ANY (ARRAY[''queued''::text, ''running''::text, ''finalizing''::text, ''completed''::text, ''failed''::text])))',
  'job states are unchanged, so the previous website reads every row'
);

select * from finish();
rollback;
