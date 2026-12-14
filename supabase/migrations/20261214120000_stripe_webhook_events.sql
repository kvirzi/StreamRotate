-- Phase 3: idempotency for the Stripe webhook.
-- The api function records each Stripe event id here before processing it;
-- a repeated delivery hits the primary key and is acknowledged without being
-- processed again (no second plan update, no second payment email).
-- Only the service role (the function) touches this table.

create table if not exists public.stripe_webhook_events (
  event_id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);

alter table public.stripe_webhook_events enable row level security;
-- No policies on purpose: anon/authenticated can never read or write it.
revoke all on table public.stripe_webhook_events from anon, authenticated;
