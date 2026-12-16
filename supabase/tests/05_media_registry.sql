-- B1 pgTAP: media registry tables, lease seed, unique settlement per run_id.
begin;
select plan(8);

select has_table('public', 'media_models', 'media_models exists');
select has_table('public', 'media_model_routes', 'media_model_routes exists');
select has_table('public', 'media_sync_runs', 'media_sync_runs exists');
select has_table('public', 'media_jobs', 'media_jobs exists');
select has_table('public', 'media_settlements', 'media_settlements exists');

select ok(
  (
    select bool_and(c.relrowsecurity)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and c.relname in (
        'media_models',
        'media_model_routes',
        'media_model_overrides',
        'media_sync_runs',
        'media_jobs',
        'media_settlements'
      )
  ),
  'RLS enabled on all media_* tables'
);

select is(
  (select count(*)::int from public.media_sync_runs where id = 'global'),
  1,
  'media_sync_runs seeded with global lease row'
);

insert into public.users (id) values ('_pgtap_media');
insert into public.billing_accounts (id, owner_user_id)
values ('00000000-0000-4000-8000-0000000000a1', '_pgtap_media');
insert into public.media_models (id, display_name, type, kind, status)
values ('_pgtap_model', 'Tap Model', 'image', 'model', 'active');
insert into public.media_jobs (
  id, run_id, user_id, billing_account_id, model_id, state
) values (
  '_pgtap_job',
  '_pgtap_run',
  '_pgtap_media',
  '00000000-0000-4000-8000-0000000000a1',
  '_pgtap_model',
  'completed'
);
insert into public.media_settlements (run_id, job_id, credits, kind)
values ('_pgtap_run', '_pgtap_job', 10, 'exact');

select throws_ok(
  $$insert into public.media_settlements (run_id, job_id, credits, kind)
    values ('_pgtap_run', '_pgtap_job', 5, 'exact')$$,
  '23505',
  null,
  'media_settlements rejects duplicate run_id'
);

select * from finish();
rollback;
