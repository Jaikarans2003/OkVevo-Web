-- B1: Gen-AI media registry + jobs + unique settlement per run_id.
-- Service-role only (RLS on, no client policies) — same posture as pr1_init.

-- Canonical catalog (vendor-neutral slug; no fal-ai/ prefix)
create table public.media_models (
  id text primary key,
  display_name text not null,
  description text not null default '',
  type text not null check (type in ('image', 'video')),
  kind text not null check (kind in ('model', 'workflow')),
  modes text[] not null default '{}',
  input_schema jsonb not null default '{}'::jsonb,
  limits jsonb not null default '{}'::jsonb,
  released_at timestamptz,
  status text not null default 'hidden'
    check (status in ('active', 'hidden')),
  hidden_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index media_models_type_status_released_idx
  on public.media_models (type, status, released_at desc nulls last);

-- Per-vendor routes
create table public.media_model_routes (
  id uuid primary key default gen_random_uuid(),
  model_id text not null references public.media_models (id) on delete cascade,
  vendor text not null check (vendor in ('fal', 'higgsfield')),
  vendor_model_id text not null,
  vendor_input_schema jsonb not null default '{}'::jsonb,
  pricing jsonb,
  available boolean not null default false,
  last_checked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (vendor, vendor_model_id)
);

create index media_model_routes_model_available_idx
  on public.media_model_routes (model_id, available);

-- Empty by default; no UI
create table public.media_model_overrides (
  model_id text primary key references public.media_models (id) on delete cascade,
  patch jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Sync lease (survives Supavisor transaction pooler; Decision 6)
create table public.media_sync_runs (
  id text primary key default 'global',
  locked_until timestamptz not null default 'epoch',
  cursor_checkpoint jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.media_sync_runs (id) values ('global');

-- Media jobs (Decision 5 states; separate from gateway_jobs)
create table public.media_jobs (
  id text primary key,
  run_id text not null,
  user_id text not null references public.users (id),
  billing_account_id uuid not null references public.billing_accounts (id),
  model_id text not null references public.media_models (id),
  state text not null default 'queued'
    check (state in ('queued', 'running', 'finalizing', 'completed', 'failed')),
  approved_credits integer,
  held_credits integer,
  settled_credits integer,
  settled_at timestamptz,
  vendor text check (vendor in ('fal', 'higgsfield')),
  vendor_request_id text,
  payload jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (run_id)
);

create index media_jobs_state_updated_idx
  on public.media_jobs (state, updated_at);

create index media_jobs_user_created_idx
  on public.media_jobs (user_id, created_at desc);

-- Unique settlement per run_id (webhook + sweeper cannot double-capture)
create table public.media_settlements (
  run_id text primary key references public.media_jobs (run_id),
  job_id text not null references public.media_jobs (id),
  credits integer not null check (credits >= 0),
  fal_usd numeric,
  kind text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.media_models enable row level security;
alter table public.media_model_routes enable row level security;
alter table public.media_model_overrides enable row level security;
alter table public.media_sync_runs enable row level security;
alter table public.media_jobs enable row level security;
alter table public.media_settlements enable row level security;
