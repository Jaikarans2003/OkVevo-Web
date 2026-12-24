-- v1.0.2 W4: a chat reply freed by an identical resend (at most one per request
-- per 15 min) records when it was freed and what OpenRouter billed us for it,
-- for the daily admin total. Add only.
-- Rollback: alter table public.gateway_jobs drop column resend_freed_at, drop column resend_cost_usd;

alter table public.gateway_jobs
  add column resend_freed_at timestamptz,
  add column resend_cost_usd numeric;
