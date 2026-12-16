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
    'PixVerse',
    'Bria',
    'Mureka'
  ],
  90,
  300
)
on conflict (id) do nothing;

-- Karan approved Bria and Mureka (2026-12-17). Idempotent if the row already existed.
update public.media_catalog_policy
set makers = (
      select array_agg(distinct name)
      from unnest(makers || array['Bria', 'Mureka']) as name
    ),
    updated_at = now()
where id = 'default'
  and not (makers @> array['Bria', 'Mureka']);

alter table public.media_catalog_policy enable row level security;
