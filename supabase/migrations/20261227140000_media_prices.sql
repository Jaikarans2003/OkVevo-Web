-- v1.0.2 prices: one line per vendor model, meter and setting, plus the vendor models behind
-- each OkVevo product. Add only. The live hourly sync never touches these tables.

create table public.media_vendor_models (
  id uuid primary key default gen_random_uuid(),
  vendor text not null constraint media_vendor_models_vendor_check check (vendor in ('fal', 'higgsfield')),
  vendor_model_id text not null check (vendor_model_id <> ''),
  -- The OkVevo product.
  model_id text not null references public.media_models (id),
  job text not null check (job in ('text', 'picture', 'reference', 'edit', 'extend', 'finish')),
  -- The vendor's own settings list, cut down to what we offer (allowed values, limits, defaults).
  input_schema jsonb not null check (jsonb_typeof(input_schema) = 'object'),
  -- Our settings that the vendor names differently or does not know: null = not sent, or {to, map}.
  send jsonb not null default '{}',
  -- How its units are measured (src/lib/media/usage.ts).
  measure jsonb not null default '{}',
  -- The default request: {settings, usage}. The model list prices it.
  example jsonb not null default '{}',
  always_ask boolean not null default false,
  retires_at timestamptz,
  -- Set when a vendor bill was above our price: the price or the formula is wrong.
  price_problem jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (vendor, vendor_model_id)
);
create index media_vendor_models_model_idx on public.media_vendor_models (model_id);

create table public.media_prices (
  id uuid primary key default gen_random_uuid(),
  vendor text not null,
  vendor_model_id text not null,
  meter text not null check (meter ~ '^[a-z_]+$'),
  when_settings jsonb not null default '{}' check (jsonb_typeof(when_settings) = 'object'),
  -- Vendor cost before any vendor discount, in USD, for `per` units.
  cost_usd numeric not null check (cost_usd >= 0),
  per numeric not null default 1 check (per > 0),
  round_up boolean not null default false,
  included numeric not null default 0 check (included >= 0),
  min_units numeric not null default 0 check (min_units >= 0),
  -- Karan's own price in credits for `per` units, until campaign_ends_at (null = no end).
  campaign_credits numeric check (campaign_credits > 0),
  campaign_ends_at timestamptz,
  source_text text not null default '',
  -- What the vendor charges now (information only: a vendor discount changes no price).
  vendor_cost_now_usd numeric,
  vendor_discount_percent numeric,
  vendor_checked_at timestamptz,
  valid_from timestamptz not null default now(),
  valid_to timestamptz check (valid_to >= valid_from),
  changed_by text not null check (changed_by <> ''),
  created_at timestamptz not null default now(),
  foreign key (vendor, vendor_model_id) references public.media_vendor_models (vendor, vendor_model_id),
  check (campaign_ends_at is null or campaign_credits is not null)
);

-- One open line per vendor + model + meter + settings.
create unique index media_prices_one_open on public.media_prices (vendor, vendor_model_id, meter, when_settings)
  where valid_to is null;

-- Before, not after: the old line must be closed before the unique index sees the new one.
create function public.media_prices_close_previous() returns trigger
language plpgsql as $$
begin
  if new.valid_to is null then
    update public.media_prices
       set valid_to = new.valid_from
     where valid_to is null and vendor = new.vendor and vendor_model_id = new.vendor_model_id
       and meter = new.meter and when_settings = new.when_settings;
  end if;
  return new;
end $$;

-- A line is closed, never edited or deleted. Only the vendor's cost of today may be written on it.
create function public.media_prices_append_only() returns trigger
language plpgsql as $$
declare
  may_change text[] := array['valid_to', 'vendor_cost_now_usd', 'vendor_discount_percent', 'vendor_checked_at'];
begin
  if tg_op = 'DELETE' then
    raise exception 'media_prices rows cannot be deleted; close them with valid_to';
  end if;
  if (to_jsonb(new) - may_change) is distinct from (to_jsonb(old) - may_change) then
    raise exception 'media_prices rows are append-only; insert a new row instead';
  end if;
  if old.valid_to is not null and new.valid_to is distinct from old.valid_to then
    raise exception 'media_prices row is already closed';
  end if;
  return new;
end $$;

create trigger media_prices_close before insert on public.media_prices
  for each row execute function public.media_prices_close_previous();
create trigger media_prices_append_only before update or delete on public.media_prices
  for each row execute function public.media_prices_append_only();
create trigger media_prices_audit after insert or update or delete on public.media_prices
  for each row execute function public.media_pricing_audit();
create trigger media_vendor_models_audit after insert or update or delete on public.media_vendor_models
  for each row execute function public.media_pricing_audit();

-- The exact lines a job was priced with, so a later price edit never touches it.
alter table public.media_jobs add column price_lines jsonb;

alter table public.media_vendor_models enable row level security;
alter table public.media_prices enable row level security;
revoke all on table public.media_vendor_models from anon, authenticated;
revoke all on table public.media_prices from anon, authenticated;
