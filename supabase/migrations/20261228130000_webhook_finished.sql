-- v1.0.2 payment messages: when a Razorpay message was fully handled. A message whose handling broke
-- off half-way (the server died) is taken up again when Razorpay repeats it, instead of being skipped.
-- Add only. Rollback: drop the column.

alter table public.razorpay_webhook_events add column finished_at timestamptz;
update public.razorpay_webhook_events set finished_at = received_at;
