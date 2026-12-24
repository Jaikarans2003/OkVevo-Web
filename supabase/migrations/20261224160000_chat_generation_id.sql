-- v1.0.2 W4: the OpenRouter generation id on a chat hold, so a stopped reply is
-- charged from OpenRouter's generation record, and a hash of the messages, so a
-- resend after a dropped connection is charged once. Add only.
-- Rollback: alter table public.gateway_jobs drop column generation_id, drop column request_hash;

alter table public.gateway_jobs
  add column generation_id text,
  add column request_hash text;
