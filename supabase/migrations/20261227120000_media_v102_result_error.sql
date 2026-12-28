-- v1.0.2 stuck jobs: when a finished vendor job's result first answered HTTP 5xx.
-- It is tried for 2 minutes from here, then the job fails and the credits go back.
-- Add only. Rollback: drop the column.

alter table public.gateway_jobs add column result_error_at timestamptz;
