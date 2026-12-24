-- W2: the unit an approved manual price is quoted in. A per-request price is never
-- scaled by duration; a row with no unit is not a price. Add-only.
alter table public.media_vendor_cost_overrides
  add column if not exists unit text
  check (unit in ('second', 'image', 'layer', 'request'));
