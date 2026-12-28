-- v1.0.2 pgTAP: the price table. Closed to users, one open line per setting, never edited.
begin;
select plan(17);

select ok((select relrowsecurity from pg_class where oid = 'public.media_prices'::regclass), 'media_prices has RLS on');
select ok((select relrowsecurity from pg_class where oid = 'public.media_vendor_models'::regclass), 'media_vendor_models has RLS on');
select ok(
  not has_table_privilege(r, t, p),
  format('%s cannot %s %s', r, p, t)
) from unnest(array['anon', 'authenticated']) r, unnest(array['public.media_prices', 'public.media_vendor_models']) t, unnest(array['select', 'update']) p;

insert into public.media_models (id, display_name, type, kind, status, hidden_reason) values ('tap', 'Tap', 'video', 'model', 'hidden', 'price_table');
insert into public.media_vendor_models (vendor, vendor_model_id, model_id, job, input_schema) values ('fal', 'tap/one', 'tap', 'text', '{}');
insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, changed_by, valid_from)
values ('fal', 'tap/one', 'output_second', '{"resolution":"720p"}', 0.1, 'tap', now() - interval '1 hour'),
       ('fal', 'tap/one', 'output_second', '{"resolution":"1080p"}', 0.2, 'tap', now() - interval '1 hour');
insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, changed_by)
values ('fal', 'tap/one', 'output_second', '{"resolution":"720p"}', 0.3, 'tap');

select is(
  (select array_agg(cost_usd order by cost_usd) from public.media_prices where vendor_model_id = 'tap/one' and valid_to is null),
  array[0.2, 0.3]::numeric[],
  'a new line closes the open one with the same settings, and only that one'
);
select throws_ok($$update public.media_prices set cost_usd = 9 where vendor_model_id = 'tap/one'$$, 'P0001', null, 'a price is never edited');
select throws_ok($$delete from public.media_prices where vendor_model_id = 'tap/one'$$, 'P0001', null, 'a price is never deleted');
select throws_ok($$update public.media_prices set valid_to = null where vendor_model_id = 'tap/one' and valid_to is not null$$, 'P0001', null, 'a closed line stays closed');
select lives_ok($$update public.media_prices set vendor_cost_now_usd = 0.2, vendor_checked_at = now() where vendor_model_id = 'tap/one'$$, 'the vendor cost of today may be noted');
select throws_ok(
  $$insert into public.media_prices (vendor, vendor_model_id, meter, cost_usd, campaign_ends_at, changed_by) values ('fal', 'tap/one', 'request', 1, now(), 'tap')$$,
  '23514', null, 'an end date needs a campaign price'
);
select throws_ok(
  $$insert into public.media_prices (vendor, vendor_model_id, meter, cost_usd, changed_by) values ('fal', 'tap/unknown', 'request', 1, 'tap')$$,
  '23503', null, 'a price belongs to a vendor model we have'
);

select * from finish();
rollback;
