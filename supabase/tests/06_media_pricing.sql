-- pgTAP: the price settings (markup), and that the old price tables are gone.
begin;
select plan(13);

select ok(
  (
    select count(*) = 2 and bool_and(c.relrowsecurity)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in ('media_pricing_settings', 'media_pricing_audit_log')
  ),
  'both pricing tables exist with RLS on'
);
select is(
  (select markup from public.media_pricing_settings where valid_to is null),
  2.0,
  'seed markup is 2.0'
);

select is(
  (
    select count(*)::int from pg_tables
    where schemaname = 'public'
      and tablename in (
        'media_model_routes', 'media_model_overrides', 'admin_rollups', 'media_vendor_cost_overrides',
        'media_vendor_cost_history', 'media_price_promotions', 'media_catalog_policy', 'media_sync_runs'
      )
  ),
  0,
  'the 8 old tables are gone'
);
select is(
  (
    select count(*)::int from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prosrc ~ 'media_model_(routes|overrides)|admin_rollups|media_vendor_cost_|media_price_promotions|media_catalog_policy|media_sync_runs|resolve_media_price'
  ),
  0,
  'no function names an old table'
);
select has_column('public', 'media_jobs', 'cost_row_id', 'old jobs keep their cost row id');
select has_column('public', 'media_jobs', 'promotion_id', 'old jobs keep their promotion id');

-- Append-only.
select throws_like(
  $$update public.media_pricing_settings set markup = 3 where valid_to is null$$,
  '%append-only%',
  'changing the markup of a saved row is rejected'
);
select throws_like(
  $$delete from public.media_pricing_settings$$,
  '%cannot be deleted%',
  'DELETE on settings is rejected'
);

-- A new markup is a new row; the one before it is closed at that moment.
insert into public.media_pricing_settings (markup, credits_per_usd, valid_from)
values (3.0, 1000, now() + interval '10 days');
select results_eq(
  $$select markup, valid_to from public.media_pricing_settings order by valid_from$$,
  $$values (2.0, now() + interval '10 days'), (3.0, null::timestamptz)$$,
  'a new markup closes the row before it'
);
select is(
  (select count(*)::int from public.media_pricing_audit_log where table_name = 'media_pricing_settings' and at = now()),
  2,
  'audit: one row for the new markup, one for closing the old'
);
select throws_like(
  $$update public.media_pricing_settings set valid_to = null where markup = 2.0$$,
  '%already closed%',
  'a closed row cannot be opened again'
);

-- anon / authenticated.
set local role anon;
select throws_ok(
  $$select * from public.media_pricing_settings$$,
  '42501',
  null,
  'anon cannot read the settings'
);
reset role;
set local role authenticated;
select throws_ok(
  $$insert into public.media_pricing_settings (markup) values (1)$$,
  '42501',
  null,
  'authenticated cannot write the settings'
);
reset role;

select * from finish();
rollback;
