-- ROLLBACK for supabase/migrations/20261214120000_stripe_webhook_events.sql
-- Deploy a function version without the stripe routes first (or revert), as
-- the webhook returns 500 while this table is missing.
drop table if exists public.stripe_webhook_events;
