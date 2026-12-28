-- v1.0.2 admin page: every payment, on/off for a vendor model, the result of the last
-- vendor price check, and the indexes its lists read by. Add only.

create table public.payments (
  -- Razorpay's payment id.
  id text primary key,
  billing_account_id uuid references public.billing_accounts (id),
  -- Who paid. No foreign key: a payment is kept even when its account row is not there yet.
  user_id text,
  kind text not null default 'other' check (kind in ('subscription', 'top_up', 'other')),
  subscription_id text,
  status text not null check (status in ('pending', 'paid', 'failed', 'part_refunded', 'refunded')),
  -- Smallest unit of the currency (cents, paise).
  amount_minor bigint not null check (amount_minor >= 0),
  refunded_minor bigint not null default 0 check (refunded_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  method text,
  failure_reason text,
  paid_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index payments_paid_idx on public.payments (paid_at desc, id desc);
create index payments_user_idx on public.payments (user_id);
create index payments_account_idx on public.payments (billing_account_id);
alter table public.payments enable row level security;
revoke all on table public.payments from anon, authenticated;

-- Off: not offered, whatever its prices say. The last vendor price check of a model with no
-- free estimate is its base price, which cannot be put on one price line.
alter table public.media_vendor_models
  add column off_at timestamptz,
  add column off_by text,
  add column cost_check jsonb;

-- The price check writes every 6 hours; that is not a price change, so it is not audited.
drop trigger media_prices_audit on public.media_prices;
create trigger media_prices_audit after insert or delete on public.media_prices
  for each row execute function public.media_pricing_audit();
create trigger media_prices_audit_close after update on public.media_prices
  for each row when (old.valid_to is distinct from new.valid_to) execute function public.media_pricing_audit();
drop trigger media_vendor_models_audit on public.media_vendor_models;
create trigger media_vendor_models_audit after insert or delete on public.media_vendor_models
  for each row execute function public.media_pricing_audit();
create trigger media_vendor_models_audit_change after update on public.media_vendor_models
  for each row when ((to_jsonb(old) - array['cost_check', 'updated_at']) is distinct from (to_jsonb(new) - array['cost_check', 'updated_at']))
  execute function public.media_pricing_audit();

create index gateway_jobs_created_idx on public.gateway_jobs (created_at desc, id desc);
create index gateway_jobs_user_created_idx on public.gateway_jobs (user_id, created_at desc);
create index credit_transactions_created_idx on public.credit_transactions (created_at desc, id desc);
create index credit_transactions_request_idx on public.credit_transactions (request_id);
create index ops_alerts_created_idx on public.ops_alerts (created_at desc);
create index contact_submissions_created_idx on public.contact_submissions (created_at desc);
create index users_created_idx on public.users (created_at desc);
