-- r6 media pricing data layer (plan Decisions 16–18, 20).
-- cost = what a vendor charges OkVevo (USD); price = what a user pays (credits);
-- markup = price ÷ cost. Rules live here, not in app code. Edit rows in the
-- Supabase Table Editor (staging first). RLS on, no policies, revoke anon/authenticated.

create table public.media_pricing_settings (
  id uuid primary key default gen_random_uuid(),
  markup numeric not null default 2.0 check (markup > 0),
  credits_per_usd integer not null default 1000 check (credits_per_usd > 0),
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  created_at timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from)
);

create table public.media_vendor_cost_history (
  id uuid primary key default gen_random_uuid(),
  vendor text not null check (vendor in ('fal', 'higgsfield')),
  model_path text not null,
  tier_key text not null default 'default',
  list_cost_usd numeric check (list_cost_usd is null or list_cost_usd >= 0),
  cost_usd numeric not null check (cost_usd >= 0),
  vendor_discount_pct numeric not null default 0 check (vendor_discount_pct >= 0 and vendor_discount_pct < 100),
  vendor_sale boolean not null default false,
  source text not null check (source in ('api', 'manual', 'manual_estimate')),
  vendor_sale_ends_at timestamptz,
  honour_vendor_sale_end boolean not null default false,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  created_at timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from)
);

create index media_vendor_cost_history_key_idx
  on public.media_vendor_cost_history (vendor, model_path, tier_key, valid_from desc);

create table public.media_vendor_cost_overrides (
  id uuid primary key default gen_random_uuid(),
  vendor text not null check (vendor in ('fal', 'higgsfield')),
  model_path text not null,
  tier_key text not null default 'default',
  cost_usd numeric not null check (cost_usd > 0),
  source text not null default 'manual' check (source in ('manual', 'manual_estimate')),
  note text,
  screenshot_url text,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  created_at timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from)
);

create index media_vendor_cost_overrides_key_idx
  on public.media_vendor_cost_overrides (vendor, model_path, tier_key, valid_from desc);

create table public.media_price_promotions (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  percent_off integer not null check (percent_off between 1 and 100),
  applies_to text not null check (applies_to in ('all', 'vendor', 'category', 'models')),
  applies_vendor text check (applies_vendor in ('fal', 'higgsfield')),
  applies_category text check (applies_category in ('image', 'video')),
  model_paths text[] not null default '{}',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  show_countdown boolean not null default false,
  allow_below_cost boolean not null default false,
  ended_early_at timestamptz,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (applies_to <> 'vendor' or applies_vendor is not null),
  check (applies_to <> 'category' or applies_category is not null),
  check (applies_to <> 'models' or cardinality(model_paths) > 0)
);

create table public.media_pricing_audit_log (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id uuid not null,
  op text not null check (op in ('INSERT', 'UPDATE', 'DELETE')),
  actor text not null,
  at timestamptz not null default now(),
  old_row jsonb,
  new_row jsonb
);

create index media_pricing_audit_log_row_idx
  on public.media_pricing_audit_log (table_name, row_id, at);

insert into public.media_pricing_settings (markup, credits_per_usd, valid_from)
values (2.0, 1000, 'epoch');

-- Audit: one row per insert/update/delete on the four pricing tables.
create function public.media_pricing_audit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  claims text := nullif(current_setting('request.jwt.claims', true), '');
begin
  insert into public.media_pricing_audit_log (table_name, row_id, op, actor, old_row, new_row)
  values (
    tg_table_name,
    coalesce(new.id, old.id),
    tg_op,
    current_user || coalesce(':' || (claims::jsonb ->> 'sub'), ''),
    case when tg_op <> 'INSERT' then to_jsonb(old) end,
    case when tg_op <> 'DELETE' then to_jsonb(new) end
  );
  return null;
end $$;

-- Settings / history / overrides are append-only: the only allowed UPDATE
-- closes an open row (valid_to); DELETE is never allowed.
create function public.media_pricing_append_only() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception '% rows cannot be deleted; close them with valid_to', tg_table_name;
  end if;
  if (to_jsonb(new) - 'valid_to') is distinct from (to_jsonb(old) - 'valid_to') then
    raise exception '% rows are append-only; insert a new row instead', tg_table_name;
  end if;
  if old.valid_to is not null and new.valid_to is distinct from old.valid_to then
    raise exception '% row is already closed', tg_table_name;
  end if;
  return new;
end $$;

-- A new row closes the open row it replaces (same key). History keeps api
-- rows and manual rows as separate timelines so a live cost always wins.
create function public.media_pricing_close_previous() returns trigger
language plpgsql as $$
begin
  if tg_table_name = 'media_pricing_settings' then
    update public.media_pricing_settings
       set valid_to = new.valid_from
     where id <> new.id and valid_to is null and valid_from < new.valid_from;
  elsif tg_table_name = 'media_vendor_cost_overrides' then
    update public.media_vendor_cost_overrides
       set valid_to = new.valid_from
     where id <> new.id and valid_to is null and valid_from < new.valid_from
       and vendor = new.vendor and model_path = new.model_path and tier_key = new.tier_key;
  else
    update public.media_vendor_cost_history
       set valid_to = new.valid_from
     where id <> new.id and valid_to is null and valid_from < new.valid_from
       and vendor = new.vendor and model_path = new.model_path and tier_key = new.tier_key
       and (source = 'api') = (new.source = 'api');
  end if;
  return null;
end $$;

-- Manual costs are mirrored into history so the 30-day low and cost_row_id
-- read one timeline.
create function public.media_override_mirror() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    insert into public.media_vendor_cost_history (
      vendor, model_path, tier_key, list_cost_usd, cost_usd, source, valid_from
    ) values (
      new.vendor, new.model_path, new.tier_key, new.cost_usd, new.cost_usd, new.source, new.valid_from
    );
  elsif new.valid_to is not null and old.valid_to is null then
    update public.media_vendor_cost_history
       set valid_to = new.valid_to
     where valid_to is null and source <> 'api' and valid_from < new.valid_to
       and vendor = new.vendor and model_path = new.model_path and tier_key = new.tier_key;
  end if;
  return null;
end $$;

-- Honour a vendor sale end date only while markup × (1 − discount) ≥ 1 for
-- every markup row in force before the end date. The end date never moves later.
create function public.media_cost_history_guard() returns trigger
language plpgsql as $$
declare
  prev public.media_vendor_cost_history;
begin
  if new.honour_vendor_sale_end then
    if not new.vendor_sale or new.vendor_sale_ends_at is null then
      raise exception 'honour_vendor_sale_end needs vendor_sale and vendor_sale_ends_at';
    end if;
    if exists (
      select 1 from public.media_pricing_settings s
       where (s.valid_to is null or s.valid_to > now())
         and s.valid_from < new.vendor_sale_ends_at
         and s.markup * (1 - new.vendor_discount_pct / 100.0) < 1
    ) then
      raise exception 'honour_vendor_sale_end rejected: markup × (1 − vendor_discount_pct/100) < 1';
    end if;
  end if;
  if new.vendor_sale and new.vendor_sale_ends_at is not null then
    select * into prev
      from public.media_vendor_cost_history h
     where h.vendor = new.vendor and h.model_path = new.model_path and h.tier_key = new.tier_key
     order by h.valid_from desc
     limit 1;
    if found and prev.vendor_sale and prev.vendor_sale_ends_at > now()
       and new.vendor_sale_ends_at > prev.vendor_sale_ends_at then
      raise exception 'vendor_sale_ends_at cannot move later (was %)', prev.vendor_sale_ends_at;
    end if;
  end if;
  return new;
end $$;

-- Promotions: below-cost insert rejected unless allow_below_cost; a started
-- promotion is locked except ended_early_at (≤ now()).
create function public.media_promotion_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'promotions cannot be deleted; set ended_early_at';
  end if;
  if new.ended_early_at is not null and new.ended_early_at > now() then
    raise exception 'ended_early_at must be <= now()';
  end if;
  if tg_op = 'UPDATE' and now() >= old.starts_at then
    if (to_jsonb(new) - 'ended_early_at') is distinct from (to_jsonb(old) - 'ended_early_at') then
      raise exception 'promotion has started; only ended_early_at can change';
    end if;
    if old.ended_early_at is not null and new.ended_early_at is distinct from old.ended_early_at then
      raise exception 'promotion already ended early';
    end if;
    return new;
  end if;
  if not new.allow_below_cost and exists (
    select 1 from public.media_pricing_settings s
     where (s.valid_to is null or s.valid_to > greatest(new.starts_at, now()))
       and s.valid_from < new.ends_at
       and s.markup * (1 - new.percent_off / 100.0) < 1
  ) then
    raise exception 'promotion rejected: below cost, markup × (1 − percent_off/100) < 1 (set allow_below_cost to override)';
  end if;
  return new;
end $$;

-- A new markup row re-checks every live or future promotion and honoured sale.
create function public.media_settings_guard() returns trigger
language plpgsql as $$
declare
  from_at timestamptz := greatest(new.valid_from, now());
begin
  if exists (
    select 1 from public.media_price_promotions p
     where not p.allow_below_cost
       and coalesce(p.ended_early_at, p.ends_at) > from_at
       and new.markup * (1 - p.percent_off / 100.0) < 1
  ) then
    raise exception 'markup rejected: an active or future promotion would sell below cost';
  end if;
  if exists (
    select 1 from public.media_vendor_cost_history h
     where h.honour_vendor_sale_end
       and h.vendor_sale_ends_at > from_at
       and new.markup * (1 - h.vendor_discount_pct / 100.0) < 1
  ) then
    raise exception 'markup rejected: an honoured vendor sale would sell below cost';
  end if;
  return new;
end $$;

create trigger media_pricing_settings_guard before insert on public.media_pricing_settings
  for each row execute function public.media_settings_guard();
create trigger media_pricing_settings_append_only before update or delete on public.media_pricing_settings
  for each row execute function public.media_pricing_append_only();
create trigger media_pricing_settings_close after insert on public.media_pricing_settings
  for each row execute function public.media_pricing_close_previous();
create trigger media_pricing_settings_audit after insert or update or delete on public.media_pricing_settings
  for each row execute function public.media_pricing_audit();

create trigger media_vendor_cost_history_guard before insert on public.media_vendor_cost_history
  for each row execute function public.media_cost_history_guard();
create trigger media_vendor_cost_history_append_only before update or delete on public.media_vendor_cost_history
  for each row execute function public.media_pricing_append_only();
create trigger media_vendor_cost_history_close after insert on public.media_vendor_cost_history
  for each row execute function public.media_pricing_close_previous();
create trigger media_vendor_cost_history_audit after insert or update or delete on public.media_vendor_cost_history
  for each row execute function public.media_pricing_audit();

create trigger media_vendor_cost_overrides_append_only before update or delete on public.media_vendor_cost_overrides
  for each row execute function public.media_pricing_append_only();
create trigger media_vendor_cost_overrides_close after insert on public.media_vendor_cost_overrides
  for each row execute function public.media_pricing_close_previous();
create trigger media_vendor_cost_overrides_mirror after insert or update on public.media_vendor_cost_overrides
  for each row execute function public.media_override_mirror();
create trigger media_vendor_cost_overrides_audit after insert or update or delete on public.media_vendor_cost_overrides
  for each row execute function public.media_pricing_audit();

create trigger media_price_promotions_guard before insert or update or delete on public.media_price_promotions
  for each row execute function public.media_promotion_guard();
create trigger media_price_promotions_audit after insert or update or delete on public.media_price_promotions
  for each row execute function public.media_pricing_audit();

-- Price for one route at one moment. vendor_cost_usd = live per-job estimate →
-- active api history row → active manual cost → null (hidden). Stored costs
-- are one reference job (1 image / 5 s video); p_scale converts them to this
-- job. A stored sale row past its end date reverts to its list cost. Single
-- biggest promotion, no stacking. Honoured vendor sale: basis stays at list ×
-- (1 − sale %) until its end date. Floor: never below today's vendor cost
-- unless the applied promotion allows it.
create function public.resolve_media_price(
  p_vendor text,
  p_model_path text,
  p_tier_key text default 'default',
  p_live_cost_usd numeric default null,
  p_at timestamptz default now(),
  p_live_list_cost_usd numeric default null,
  p_scale numeric default 1
) returns table (
  vendor_cost_usd numeric,
  cost_source text,
  cost_row_id uuid,
  settings_row_id uuid,
  promotion_id uuid,
  percent_off_applied integer,
  price_credits integer,
  floor_applied boolean
)
language plpgsql stable set search_path = public as $$
declare
  s public.media_pricing_settings;
  h public.media_vendor_cost_history;
  honoured public.media_vendor_cost_history;
  promo public.media_price_promotions;
  model_id text;
  category text;
  basis numeric;
  list_cost numeric;
  floor_credits integer;
begin
  select * into s from public.media_pricing_settings
   where valid_from <= p_at and (valid_to is null or valid_to > p_at)
   order by valid_from desc limit 1;
  settings_row_id := s.id;
  floor_applied := false;
  percent_off_applied := 0;

  select * into h from public.media_vendor_cost_history x
   where x.vendor = p_vendor and x.model_path = p_model_path and x.tier_key = p_tier_key
     and x.source = 'api' and x.valid_from <= p_at and (x.valid_to is null or x.valid_to > p_at)
   order by x.valid_from desc limit 1;
  if not found then
    select * into h from public.media_vendor_cost_history x
     where x.vendor = p_vendor and x.model_path = p_model_path and x.tier_key = p_tier_key
       and x.source <> 'api' and x.valid_from <= p_at and (x.valid_to is null or x.valid_to > p_at)
     order by x.valid_from desc limit 1;
  end if;
  cost_row_id := h.id;

  if p_live_cost_usd is not null and p_live_cost_usd > 0 then
    vendor_cost_usd := p_live_cost_usd;
    list_cost := coalesce(p_live_list_cost_usd, p_live_cost_usd);
    cost_source := 'live';
  elsif h.id is not null then
    if h.vendor_sale and h.vendor_sale_ends_at <= p_at then
      vendor_cost_usd := coalesce(h.list_cost_usd, h.cost_usd) * p_scale;
    else
      vendor_cost_usd := h.cost_usd * p_scale;
    end if;
    list_cost := coalesce(h.list_cost_usd, h.cost_usd) * p_scale;
    cost_source := h.source;
  else
    return next;
    return;
  end if;

  select * into honoured from public.media_vendor_cost_history x
   where x.vendor = p_vendor and x.model_path = p_model_path and x.tier_key = p_tier_key
     and x.honour_vendor_sale_end and x.valid_from <= p_at and x.vendor_sale_ends_at > p_at
   order by x.valid_from desc limit 1;

  basis := vendor_cost_usd;
  if honoured.id is not null then
    basis := least(vendor_cost_usd, list_cost * (1 - honoured.vendor_discount_pct / 100.0));
  end if;
  if s.id is null or not (basis > 0) then
    return next;
    return;
  end if;

  select r.model_id, m.type into model_id, category
    from public.media_model_routes r
    join public.media_models m on m.id = r.model_id
   where r.vendor = p_vendor and r.vendor_model_id = p_model_path
   limit 1;

  select * into promo from public.media_price_promotions p
   where p.starts_at <= p_at and p_at < coalesce(p.ended_early_at, p.ends_at)
     and (
       p.applies_to = 'all'
       or (p.applies_to = 'vendor' and p.applies_vendor = p_vendor)
       or (p.applies_to = 'category' and p.applies_category = category)
       or (p.applies_to = 'models' and (p_model_path = any (p.model_paths) or model_id = any (p.model_paths)))
     )
   order by p.percent_off desc, p.starts_at asc, p.id
   limit 1;
  promotion_id := promo.id;
  percent_off_applied := coalesce(promo.percent_off, 0);

  price_credits := ceil(basis * s.markup * (1 - percent_off_applied / 100.0) * s.credits_per_usd);
  floor_credits := ceil(vendor_cost_usd * s.credits_per_usd);
  if price_credits < floor_credits and not coalesce(promo.allow_below_cost, false) then
    price_credits := floor_credits;
    floor_applied := true;
  end if;
  return next;
end $$;

-- Sale display (Decision 18): badge when today's price is below the lowest
-- price of the previous 30 days, reconstructed from the effective-dated tables.
create function public.media_price_sale(
  p_vendor text,
  p_model_path text,
  p_tier_key text default 'default',
  p_at timestamptz default now()
) returns table (
  was_price_credits integer,
  now_price_credits integer,
  ends_at timestamptz,
  show_countdown boolean
)
language plpgsql stable set search_path = public as $$
declare
  cur record;
  low integer;
  pt record;
  in_run boolean := true;
  promo public.media_price_promotions;
  honoured_end timestamptz;
begin
  select * into cur from public.resolve_media_price(p_vendor, p_model_path, p_tier_key, null, p_at);
  if cur.price_credits is null then
    return;
  end if;

  -- Walk change points newest → oldest; skip the current run at today's
  -- price, then take the lowest earlier price inside the 30-day window.
  for pt in
    select points.t, r.price_credits as credits
      from (
        select p_at - interval '30 days' as t
        union select valid_from from public.media_vendor_cost_history
          where vendor = p_vendor and model_path = p_model_path and tier_key = p_tier_key
        union select valid_to from public.media_vendor_cost_history
          where vendor = p_vendor and model_path = p_model_path and tier_key = p_tier_key
        union select vendor_sale_ends_at from public.media_vendor_cost_history
          where vendor = p_vendor and model_path = p_model_path and tier_key = p_tier_key
        union select valid_from from public.media_pricing_settings
        union select pr.starts_at from public.media_price_promotions pr
        union select coalesce(pr.ended_early_at, pr.ends_at) from public.media_price_promotions pr
      ) points
      cross join lateral public.resolve_media_price(p_vendor, p_model_path, p_tier_key, null, points.t) r
     where points.t >= p_at - interval '30 days' and points.t <= p_at
     order by points.t desc
  loop
    if in_run and pt.credits is not distinct from cur.price_credits then
      continue;
    end if;
    in_run := false;
    if pt.credits is not null then
      low := least(low, pt.credits);
    end if;
  end loop;

  if low is null or cur.price_credits >= low then
    return;
  end if;

  was_price_credits := low;
  now_price_credits := cur.price_credits;
  show_countdown := false;
  if cur.promotion_id is not null then
    select * into promo from public.media_price_promotions where id = cur.promotion_id;
    if promo.show_countdown then
      ends_at := coalesce(promo.ended_early_at, promo.ends_at);
      show_countdown := true;
    end if;
  end if;
  if ends_at is null then
    select min(x.vendor_sale_ends_at) into honoured_end
      from public.media_vendor_cost_history x
     where x.vendor = p_vendor and x.model_path = p_model_path and x.tier_key = p_tier_key
       and x.honour_vendor_sale_end and x.valid_from <= p_at and x.vendor_sale_ends_at > p_at;
    ends_at := honoured_end;
  end if;
  return next;
end $$;

-- media_jobs: quote/settle columns (Decision 3). settled_credits → settled_price_credits.
alter table public.media_jobs rename column settled_credits to settled_price_credits;
alter table public.media_jobs
  add column quoted_cost_usd numeric,
  add column quoted_price_credits integer check (quoted_price_credits is null or quoted_price_credits >= 0),
  add column cost_row_id uuid references public.media_vendor_cost_history (id),
  add column settings_row_id uuid references public.media_pricing_settings (id),
  add column promotion_id uuid references public.media_price_promotions (id),
  add column percent_off_applied integer not null default 0 check (percent_off_applied between 0 and 100),
  add column settle_state text check (settle_state in ('provisional', 'final')),
  add column settled_cost_usd numeric;

-- Recraft approved (r6, 2026-12-18); Topaz not added. Idempotent.
update public.media_catalog_policy
set makers = (
      select array_agg(distinct name)
      from unnest(makers || array['Recraft']) as name
    ),
    updated_at = now()
where id = 'default'
  and not (makers @> array['Recraft']);

alter table public.media_pricing_settings enable row level security;
alter table public.media_vendor_cost_history enable row level security;
alter table public.media_vendor_cost_overrides enable row level security;
alter table public.media_price_promotions enable row level security;
alter table public.media_pricing_audit_log enable row level security;

revoke all on table public.media_pricing_settings from anon, authenticated;
revoke all on table public.media_vendor_cost_history from anon, authenticated;
revoke all on table public.media_vendor_cost_overrides from anon, authenticated;
revoke all on table public.media_price_promotions from anon, authenticated;
revoke all on table public.media_pricing_audit_log from anon, authenticated;
revoke execute on function public.resolve_media_price(text, text, text, numeric, timestamptz, numeric, numeric) from public, anon, authenticated;
revoke execute on function public.media_price_sale(text, text, text, timestamptz) from public, anon, authenticated;

-- Price sync lease (Decision 19): own row so it never blocks catalog sync or its checkpoint.
insert into public.media_sync_runs (id) values ('price') on conflict (id) do nothing;
