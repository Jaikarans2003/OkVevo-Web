-- v1.0.2 W3a: file saved before the charge, one charge per run.
-- Add only, so the previous website keeps reading and settling these rows.
-- Rollback: drop the columns and the index below.

alter table public.media_jobs
  add column client_ref jsonb,
  add column outputs jsonb,
  add column error jsonb,
  add column last_checked_at timestamptz,
  add column finalizing_until timestamptz,
  add column absorbed_credits integer check (absorbed_credits >= 0),
  add column absorbed_usd numeric check (absorbed_usd >= 0),
  add column absorbed_reason text;

create index media_jobs_user_updated_idx
  on public.media_jobs (user_id, updated_at, id);
