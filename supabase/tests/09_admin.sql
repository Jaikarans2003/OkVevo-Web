-- v1.0.2 pgTAP: the payments list is closed to users, and the vendor price check leaves no audit noise.
begin;
select plan(12);

select ok((select relrowsecurity from pg_class where oid = 'public.payments'::regclass), 'payments has RLS on');
select ok(not has_table_privilege(r, 'public.payments', p), format('%s cannot %s payments', r, p))
  from unnest(array['anon', 'authenticated']) r, unnest(array['select', 'insert', 'update']) p;
select throws_ok($$insert into public.payments (id, status, amount_minor, currency, paid_at) values ('tap', 'lost', 1, 'USD', now())$$, '23514', null, 'only known states');
select throws_ok($$insert into public.payments (id, status, amount_minor, currency, paid_at) values ('tap', 'paid', 1, 'usd', now())$$, '23514', null, 'a currency is three capitals');

insert into public.media_models (id, display_name, type, kind, status, hidden_reason) values ('tap9', 'Tap', 'video', 'model', 'hidden', 'price_table');
insert into public.media_vendor_models (vendor, vendor_model_id, model_id, job, input_schema) values ('fal', 'tap9/one', 'tap9', 'text', '{}');
insert into public.media_prices (vendor, vendor_model_id, meter, cost_usd, changed_by) values ('fal', 'tap9/one', 'request', 0.1, 'tap');
create temp table seen as select count(*) as n from public.media_pricing_audit_log;
update public.media_prices set vendor_cost_now_usd = 0.2, vendor_checked_at = now() where vendor_model_id = 'tap9/one';
update public.media_vendor_models set cost_check = '{"at":"now"}', updated_at = now() where vendor_model_id = 'tap9/one';
select is((select count(*) from public.media_pricing_audit_log), (select n from seen), 'a vendor price check is not a price change');
update public.media_vendor_models set off_at = now(), off_by = 'tap' where vendor_model_id = 'tap9/one';
select is((select count(*) from public.media_pricing_audit_log), (select n + 1 from seen), 'switching off is kept in the history');
update public.media_prices set valid_to = now() where vendor_model_id = 'tap9/one';
select is((select count(*) from public.media_pricing_audit_log), (select n + 2 from seen), 'closing a price is kept in the history');

select * from finish();
rollback;
