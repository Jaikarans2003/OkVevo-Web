-- B5 failover: one run, many attempts.
-- One hold per run (gateway_jobs.id = hold_id). Each vendor submit is one row
-- here with idempotency key run_id:attempt_n. At most one attempt per hold is
-- live (submitting/submitted/succeeded); results from any other attempt are
-- ignored and never charged. Settlement stays once per run (media_settlements).

create table public.media_job_attempts (
  hold_id text not null,
  attempt_n integer not null check (attempt_n >= 1),
  run_id text not null,
  idempotency_key text not null,
  vendor text not null check (vendor in ('fal', 'higgsfield')),
  vendor_model_id text not null,
  args jsonb not null,
  price_snapshot jsonb not null,
  status text not null default 'planned'
    check (status in ('planned', 'submitting', 'submitted', 'succeeded', 'failed', 'abandoned')),
  vendor_request_id text,
  status_url text,
  response_url text,
  cancel_url text,
  failure_reason text,
  http_status integer,
  error_message text,
  latency_ms integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (hold_id, attempt_n),
  unique (hold_id, idempotency_key),
  check (idempotency_key = run_id || ':' || attempt_n)
);

create unique index media_job_attempts_vendor_request_idx
  on public.media_job_attempts (vendor, vendor_request_id)
  where vendor_request_id is not null;

create unique index media_job_attempts_one_live_idx
  on public.media_job_attempts (hold_id)
  where status in ('submitting', 'submitted', 'succeeded');

alter table public.media_job_attempts enable row level security;
revoke all on public.media_job_attempts from anon, authenticated;
