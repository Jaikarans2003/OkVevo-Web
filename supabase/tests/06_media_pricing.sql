-- r6 pgTAP: media pricing data layer (Decisions 16–18).
begin;
select plan(38);

select ok(
  (
    select count(*) = 5 and bool_and(c.relrowsecurity)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (
        'media_pricing_settings',
        'media_vendor_cost_history',
        'media_vendor_cost_overrides',
        'media_price_promotions',
        'media_pricing_audit_log'
      )
  ),
  'five pricing tables exist with RLS on'
);

select is(
  (select markup from public.media_pricing_settings where valid_to is null),
  2.0,
  'seed markup is 2.0'
);

-- Manual cost: $0.05 → ceil(0.05 × 2 × 1000) = 100 credits.
insert into public.media_vendor_cost_overrides (vendor, model_path, cost_usd, note)
values ('fal', 'tap/model', 0.05, 'pgtap');

select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model')),
  100,
  'manual cost prices at cost × markup × credits_per_usd'
);
select is(
  (select cost_source from public.resolve_media_price('fal', 'tap/model')),
  'manual',
  'manual cost is the source when there is no live estimate'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model', 'default', 0.04)),
  80,
  'a live estimate overrides the manual cost'
);
select ok(
  (select price_credits is null from public.resolve_media_price('fal', 'tap/unpriced')),
  'no live estimate and no manual cost → hidden (null price)'
);

-- Future promotion: no effect before starts_at, active inside, normal after ends_at.
insert into public.media_price_promotions (name, percent_off, applies_to, starts_at, ends_at)
values ('tap-20', 20, 'all', now() + interval '1 day', now() + interval '2 days');

select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model')),
  100,
  'future promotion has no effect before starts_at'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model', 'default', null, now() + interval '25 hours')),
  80,
  'active promotion drops the price'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model', 'default', null, now() + interval '3 days')),
  100,
  'after ends_at the price is normal again'
);

insert into public.media_price_promotions (name, percent_off, applies_to, starts_at, ends_at)
values ('tap-30', 30, 'all', now() + interval '1 day', now() + interval '2 days');

select is(
  (select percent_off_applied from public.resolve_media_price('fal', 'tap/model', 'default', null, now() + interval '25 hours')),
  30,
  'overlapping promotions: only the biggest applies'
);

select throws_like(
  $$insert into public.media_price_promotions (name, percent_off, applies_to, starts_at, ends_at)
    values ('tap-60', 60, 'all', now() + interval '10 days', now() + interval '11 days')$$,
  '%below cost%',
  '60% off with markup 2 is rejected'
);
select lives_ok(
  $$insert into public.media_price_promotions
      (name, percent_off, applies_to, model_paths, starts_at, ends_at, allow_below_cost)
    values ('tap-60-ok', 60, 'models', array['tap/other'], now() + interval '10 days', now() + interval '11 days', true)$$,
  '60% off is accepted with allow_below_cost'
);

-- Started promotion is locked except ended_early_at.
insert into public.media_price_promotions (name, percent_off, applies_to, model_paths, starts_at, ends_at)
values ('tap-started', 10, 'models', array['tap/started'], now() - interval '1 hour', now() + interval '1 day');

select throws_like(
  $$update public.media_price_promotions set percent_off = 15 where name = 'tap-started'$$,
  '%only ended_early_at%',
  'changing percent_off of a started promotion is rejected'
);
select lives_ok(
  $$update public.media_price_promotions set ended_early_at = now() where name = 'tap-started'$$,
  'setting ended_early_at on a started promotion works'
);
select throws_like(
  $$delete from public.media_price_promotions where name = 'tap-started'$$,
  '%cannot be deleted%',
  'promotions cannot be deleted'
);

-- Append-only price rows.
select throws_like(
  $$update public.media_vendor_cost_overrides set cost_usd = 0.06 where model_path = 'tap/model'$$,
  '%append-only%',
  'price-field UPDATE on overrides is rejected'
);
select throws_like(
  $$update public.media_vendor_cost_history set cost_usd = 0.06 where model_path = 'tap/model'$$,
  '%append-only%',
  'price-field UPDATE on history is rejected'
);
select throws_like(
  $$update public.media_pricing_settings set markup = 3 where valid_to is null$$,
  '%append-only%',
  'price-field UPDATE on settings is rejected'
);
select throws_like(
  $$delete from public.media_vendor_cost_history where model_path = 'tap/model'$$,
  '%cannot be deleted%',
  'DELETE on history is rejected'
);

-- Audit: exactly one row per insert/update.
select is(
  (
    select count(*)::int from public.media_pricing_audit_log a
    join public.media_vendor_cost_overrides o on o.id = a.row_id
    where o.model_path = 'tap/model'
  ),
  1,
  'override insert writes exactly one audit row'
);
update public.media_vendor_cost_overrides set valid_to = now() + interval '1 hour' where model_path = 'tap/model';
select is(
  (
    select count(*)::int from public.media_pricing_audit_log a
    join public.media_vendor_cost_overrides o on o.id = a.row_id
    where o.model_path = 'tap/model'
  ),
  2,
  'closing an override writes exactly one more audit row'
);

-- Markup change: new row; earlier moments keep the old settings row.
insert into public.media_pricing_settings (markup, credits_per_usd, valid_from)
values (3.0, 1000, now() + interval '10 days');
select isnt(
  (select settings_row_id from public.resolve_media_price('fal', 'tap/model', 'default', 0.05)),
  (select settings_row_id from public.resolve_media_price('fal', 'tap/model', 'default', 0.05, now() + interval '11 days')),
  'markup change is a new row; quotes before it keep the old settings row'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model', 'default', 0.05, now() + interval '11 days')),
  150,
  'new markup applies from its valid_from'
);

-- Honoured vendor sale (HappyWan fixture): list $0.10, sale 50% = $0.05.
insert into public.media_vendor_cost_history
  (vendor, model_path, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source,
   vendor_sale_ends_at, honour_vendor_sale_end, valid_from)
values ('fal', 'tap/happy-wan', 0.10, 0.05, 50, true, 'manual',
        now() + interval '20 days', true, now() - interval '1 hour');

select throws_like(
  $$insert into public.media_vendor_cost_history
      (vendor, model_path, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source,
       vendor_sale_ends_at, honour_vendor_sale_end)
    values ('fal', 'tap/deep-sale', 0.10, 0.04, 60, true, 'manual', now() + interval '5 days', true)$$,
  '%honour_vendor_sale_end rejected%',
  'honour with markup × (1 − discount) < 1 is rejected'
);
select throws_like(
  $$insert into public.media_pricing_settings (markup, valid_from) values (1.5, now() + interval '1 day')$$,
  '%honoured vendor sale%',
  'a lower markup that breaks an active honoured sale is rejected'
);
select throws_like(
  $$insert into public.media_vendor_cost_history
      (vendor, model_path, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source,
       vendor_sale_ends_at)
    values ('fal', 'tap/happy-wan', 0.10, 0.05, 50, true, 'manual', now() + interval '30 days')$$,
  '%cannot move later%',
  'a later vendor_sale_ends_at is rejected'
);

-- Vendor ended the sale early: live cost back at $0.10, users keep 100 credits.
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/happy-wan', 'default', 0.10)),
  100,
  'honoured sale keeps the sale price after the vendor ends it early'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/happy-wan', 'default', 0.10, now() + interval '21 days')),
  300,
  'after vendor_sale_ends_at the live cost returns (markup 3 from day 10)'
);

-- Stored honoured sale (manual path): sale cost until the date, list after.
insert into public.media_vendor_cost_history
  (vendor, model_path, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source,
   vendor_sale_ends_at, honour_vendor_sale_end)
values ('fal', 'tap/hw-manual', 0.10, 0.05, 50, true, 'manual', now() + interval '20 days', true);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/hw-manual', 'default', null, now() + interval '21 days')),
  300,
  'a stored sale row past its end date reverts to list cost'
);
select is(
  (select price_credits from public.resolve_media_price('fal', 'tap/model', 'default', null, now(), null, 2)),
  200,
  'p_scale converts a reference-job cost to this job (10 s = 2 × 5 s)'
);

-- Price floor: honoured 50% sale + 20% promotion → floored at live cost.
insert into public.media_price_promotions (name, percent_off, applies_to, model_paths, starts_at, ends_at)
values ('tap-hw-20', 20, 'models', array['tap/happy-wan'], now() - interval '1 hour', now() + interval '1 day');
select results_eq(
  $$select price_credits, floor_applied from public.resolve_media_price('fal', 'tap/happy-wan', 'default', 0.10)$$,
  $$values (100, true)$$,
  'floor: honoured sale + promotion never goes below live vendor cost'
);
insert into public.media_price_promotions
  (name, percent_off, applies_to, model_paths, starts_at, ends_at, allow_below_cost)
values ('tap-hw-25', 25, 'models', array['tap/happy-wan'], now() - interval '1 hour', now() + interval '1 day', true);
select results_eq(
  $$select price_credits, floor_applied from public.resolve_media_price('fal', 'tap/happy-wan', 'default', 0.10)$$,
  $$values (75, false)$$,
  'floor is skipped when the applied promotion allows below cost'
);

-- Higgsfield range row → manual_estimate; a live estimate overrides it.
insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source)
values ('higgsfield', 'hf:tap', '1080p', 0.30, 'manual_estimate');
select is(
  (select cost_source from public.resolve_media_price('higgsfield', 'hf:tap', '1080p')),
  'manual_estimate',
  'range row prices as manual_estimate'
);
select is(
  (select cost_source from public.resolve_media_price('higgsfield', 'hf:tap', '1080p', 0.25)),
  'live',
  'a working live estimate overrides manual_estimate'
);

-- Sale badge: price drop below the 30-day low (both rows priced after the switch).
update public.media_catalog_policy set sale_history_since = now() - interval '30 days' where id = 'default';
insert into public.media_vendor_cost_history (vendor, model_path, cost_usd, source, valid_from)
values ('fal', 'tap/drop', 0.10, 'api', now() - interval '10 days');
insert into public.media_vendor_cost_history (vendor, model_path, cost_usd, vendor_sale, source, valid_from)
values ('fal', 'tap/drop', 0.05, true, 'api', now() - interval '1 hour');
select results_eq(
  $$select was_price_credits, now_price_credits, ends_at, show_countdown
      from public.media_price_sale('fal', 'tap/drop')$$,
  $$values (200, 100, null::timestamptz, false)$$,
  'sale badge: was = 30-day low, no end date for an unhonoured vendor sale'
);

-- anon / authenticated cannot read pricing tables.
set local role anon;
select throws_ok(
  $$select * from public.media_price_promotions$$,
  '42501',
  null,
  'anon cannot read promotions'
);
reset role;
set local role authenticated;
select throws_ok(
  $$insert into public.media_vendor_cost_overrides (vendor, model_path, cost_usd) values ('fal', 'x', 1)$$,
  '42501',
  null,
  'authenticated cannot write overrides'
);
reset role;

select ok(
  (select makers @> array['Recraft'] and not (makers @> array['Topaz'])
     from public.media_catalog_policy where id = 'default'),
  'Recraft is a maker, Topaz is not'
);

select * from finish();
rollback;
