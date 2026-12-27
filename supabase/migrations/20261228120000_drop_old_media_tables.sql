-- v1.0.2: media_vendor_models and media_prices decide every price. The old price path, its
-- catalog sync and the old daily admin numbers go. Nothing reads these tables any more.
-- No cascade: if something still depends on one of them, this file must fail, not take it along.
-- Every row and column of media_jobs stays. cost_row_id and promotion_id stay as plain ids.

alter table public.media_jobs
  drop constraint media_jobs_cost_row_id_fkey,
  drop constraint media_jobs_promotion_id_fkey;

-- It only checked a new markup against old promotions and old vendor sales.
drop trigger media_pricing_settings_guard on public.media_pricing_settings;
drop function public.media_settings_guard();

drop function public.media_price_sale(text, text, text, timestamptz);
drop function public.resolve_media_price(text, text, text, numeric, timestamptz, numeric, numeric);

drop table public.media_vendor_cost_overrides;
drop table public.media_vendor_cost_history;
drop table public.media_price_promotions;
drop table public.media_model_routes;
drop table public.media_model_overrides;
drop table public.media_catalog_policy;
drop table public.media_sync_runs;
drop table public.admin_rollups;

drop function public.media_override_mirror();
drop function public.media_cost_history_guard();
drop function public.media_promotion_guard();

-- Now only for media_pricing_settings: a new row closes the one before it.
create or replace function public.media_pricing_close_previous()
returns trigger
language plpgsql
as $$
begin
  update public.media_pricing_settings
     set valid_to = new.valid_from
   where id <> new.id and valid_to is null and valid_from < new.valid_from;
  return null;
end $$;
