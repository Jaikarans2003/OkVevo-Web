-- v1.0.2 W3b: webhooks save the raw vendor result on its attempt; the timer finishes it.
-- Add only. Rollback: drop the columns and the index below.

alter table public.media_job_attempts
  add column result jsonb,
  add column result_state text,
  add column result_at timestamptz,
  add column billed_usd numeric check (billed_usd >= 0);

create index media_jobs_open_checked_idx
  on public.media_jobs (last_checked_at)
  where state in ('queued', 'running', 'finalizing');
