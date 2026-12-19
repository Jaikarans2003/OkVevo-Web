-- Higgsfield Soul ID characters (custom references) trained on OkVevo's HF
-- account. A later Soul job may pass custom_reference_id only when the
-- requesting user owns the row. Server-only: RLS on, no policies.

create table public.media_soul_characters (
  id text primary key,
  user_id text not null references public.users (id),
  name text not null default '',
  model_version text,
  created_at timestamptz not null default now()
);

create index media_soul_characters_user_id_idx on public.media_soul_characters (user_id);

alter table public.media_soul_characters enable row level security;
