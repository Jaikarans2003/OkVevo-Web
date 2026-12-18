-- B5 pgTAP: one run, many attempts.
begin;
select plan(5);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.media_job_attempts'::regclass),
  'media_job_attempts has RLS on'
);

select throws_ok(
  $$insert into public.media_job_attempts
      (hold_id, attempt_n, run_id, idempotency_key, vendor, vendor_model_id, args, price_snapshot)
    values ('h1', 1, 'run-1', 'run-1:2', 'fal', 'a/b', '{}', '{}')$$,
  '23514',
  null,
  'idempotency key must be run_id:attempt_n'
);

insert into public.media_job_attempts
  (hold_id, attempt_n, run_id, idempotency_key, vendor, vendor_model_id, args, price_snapshot, status, vendor_request_id)
values
  ('h1', 1, 'run-1', 'run-1:1', 'fal', 'a/b', '{}', '{}', 'submitted', 'req-1'),
  ('h1', 2, 'run-1', 'run-1:2', 'higgsfield', 'c/d', '{}', '{}', 'planned', null);

select throws_ok(
  $$update public.media_job_attempts set status = 'submitting' where hold_id = 'h1' and attempt_n = 2$$,
  '23505',
  null,
  'only one live attempt per hold'
);

update public.media_job_attempts set status = 'failed' where hold_id = 'h1' and attempt_n = 1;
select lives_ok(
  $$update public.media_job_attempts set status = 'submitting' where hold_id = 'h1' and attempt_n = 2$$,
  'next attempt goes live once the first failed'
);

select throws_ok(
  $$insert into public.media_job_attempts
      (hold_id, attempt_n, run_id, idempotency_key, vendor, vendor_model_id, args, price_snapshot, vendor_request_id)
    values ('h2', 1, 'run-2', 'run-2:1', 'fal', 'a/b', '{}', '{}', 'req-1')$$,
  '23505',
  null,
  'a vendor request id maps to one attempt'
);

select * from finish();
rollback;
