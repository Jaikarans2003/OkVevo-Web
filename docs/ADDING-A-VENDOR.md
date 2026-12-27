# Adding a media vendor

A new vendor is **one vendor file** plus **one small migration** that adds its
name to the existing CHECK lists. There is no vendor table; keep the CHECKs.
`src/lib/media/vendors/fakeVendor.ledgercheck.ts` proves it: it adds a vendor
this way and runs a paid job end to end (quote, hold, submit, result, saved
file, one charge, clean ledger) without touching shared code.

## 1. The vendor file

`src/lib/media/vendors/<name>.ts` exports a `MediaVendor` (see `index.ts`):

- `submit`, `getResult`, `cancel`, `cancelAndConfirm`, `readWebhook`, `readError`,
  `estimateCost`, `holdUsd`, `chargesUpTo`, `prepareArgs`, `listModels`;
- the flags `resendSafe` (a resend can't charge twice at the vendor),
  `quoteIsFinal`, `billsSourceClip`, `falQueue`, `settleKey`.

Every vendor URL, header, error text and webhook signature lives in this file
only. CI (`scripts/check-vendor-names.mjs`) fails on `if (vendor === '<name>')`
anywhere else.

Then register it in `src/lib/media/vendors/index.ts`: one import, one entry in
`vendors`, and the name in the `Vendor` type.

## 2. The migration

`supabase/migrations/<timestamp>_vendor_<name>.sql`. Each list is every vendor
so far; replace `<name>`, and update the lists below when you add one.

```sql
alter table public.media_vendor_models drop constraint media_vendor_models_vendor_check,
  add constraint media_vendor_models_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_model_routes drop constraint media_model_routes_vendor_check,
  add constraint media_model_routes_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_jobs drop constraint media_jobs_vendor_check,
  add constraint media_jobs_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_job_attempts drop constraint media_job_attempts_vendor_check,
  add constraint media_job_attempts_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_vendor_cost_history drop constraint media_vendor_cost_history_vendor_check,
  add constraint media_vendor_cost_history_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_vendor_cost_overrides drop constraint media_vendor_cost_overrides_vendor_check,
  add constraint media_vendor_cost_overrides_vendor_check check (vendor in ('fal', 'higgsfield', '<name>'));
alter table public.media_price_promotions drop constraint media_price_promotions_applies_vendor_check,
  add constraint media_price_promotions_applies_vendor_check check (applies_vendor in ('fal', 'higgsfield', '<name>'));
```

Run `npm run db:types` after it.

## 3. Outside the code

- Its API key: Secret Manager, then `apphosting.staging.yaml` and
  `apphosting.production.yaml` (same shape as `FAL_KEY`).
- If it calls back when a job finishes: `src/app/api/webhooks/<name>/route.ts`,
  a copy of `webhooks/higgsfield/route.ts` with the vendor swapped. Without
  webhooks the every-minute timer polls `getResult`; nothing else changes.
- Its models and prices: `docs/ADD-A-MODEL.md`. The price load needs the
  vendor's settings list (`vendorSchema` in `scripts/media-price-load.ts`), or
  the data file describes the settings itself (`properties`).
- Before it goes live: run the cheapest model once on staging and check the
  charge in billing history.
