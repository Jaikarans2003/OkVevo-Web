-- Curated catalog policy (plan r5). Editable without a deploy.
-- Does not alter 20261216130000_media_registry.sql.

create table if not exists public.media_catalog_policy (
  id text primary key,
  makers text[] not null,
  new_release_days integer not null default 90,
  max_models integer not null default 300,
  last_report jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.media_catalog_policy (id, makers, new_release_days, max_models)
values (
  'default',
  array[
    'OpenAI',
    'Google',
    'ByteDance',
    'Black Forest Labs',
    'Meta',
    'MiniMax',
    'Kling',
    'Alibaba',
    'Sync Labs',
    'LatentSync',
    'HeyGen',
    'xAI',
    'PixVerse'
  ],
  90,
  300
)
on conflict (id) do nothing;

alter table public.media_catalog_policy enable row level security;
