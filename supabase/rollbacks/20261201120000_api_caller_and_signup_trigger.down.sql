-- ROLLBACK for supabase/migrations/20261201120000_api_caller_and_signup_trigger.sql
-- Run the cron rollback first (the jobs call private.call_api).
--
-- This removes the new trigger and functions. It does NOT recreate the old
-- Railway webhook, because that would put the secret back in plain text in SQL.
-- To restore it (only while Railway is still running): Dashboard → Database →
-- Webhooks → Create: name "notify-signup", table auth.users, event INSERT,
-- type HTTP Request, POST https://streamrotate-production.up.railway.app/api/notify/signup,
-- headers Content-type: application/json and x-webhook-secret: <WEBHOOK_SECRET>.
begin;
drop trigger if exists "notify-signup" on auth.users;
drop function if exists private.notify_signup();
drop function if exists private.call_api(text, jsonb, integer);
commit;
