-- v1.0.2 chat places: when a chat reply ended before its bill was known (stopped, cut off, or
-- its charge failed). From then on it takes no chat place; its credits stay held until the bill.
-- Add only. Rollback: drop the column.

alter table public.gateway_jobs add column reply_ended_at timestamptz;
