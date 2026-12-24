-- Sale label: cost history before this point priced a 5 s reference job under the same tier
-- key as today's default-length rows, so the 30-day window starts at the first row after it.
alter table public.media_catalog_policy
  add column if not exists sale_history_since timestamptz not null default now();

create or replace function public.media_price_sale(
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
  -- First row priced the new way for this key; older rows are another request's price, so no window until one exists.
  since timestamptz := greatest(
    p_at - interval '30 days',
    coalesce((select min(h.valid_from) from public.media_vendor_cost_history h
      where h.vendor = p_vendor and h.model_path = p_model_path and h.tier_key = p_tier_key
        and h.valid_from >= (select sale_history_since from public.media_catalog_policy where id = 'default')), p_at)
  );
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
        select since as t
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
     where points.t >= since and points.t <= p_at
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
