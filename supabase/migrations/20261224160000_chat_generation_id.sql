-- v1.0.2 W4: the OpenRouter generation id on a chat hold, so a stopped reply is
-- charged from OpenRouter's generation record. Add only.
-- Rollback: alter table public.gateway_jobs drop column generation_id;

alter table public.gateway_jobs add column generation_id text;
