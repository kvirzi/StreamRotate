-- Phase 2 (Railway -> Edge Functions): the two daily jobs that ran inside the
-- Express process (node-cron) now run from pg_cron.
--
--   03:00 US Eastern  refresh TMDB show metadata  (POST /api/notify/refresh-shows)
--   09:00 US Eastern  billing reminder emails     (POST /api/notify/billing-reminders)
--
-- pg_cron uses UTC and US Eastern shifts between UTC-5 and UTC-4, so each job
-- is scheduled at both candidate UTC hours; the function skips the call unless
-- it is the target hour in America/New_York (?onlyAtEasternHour=N). Exactly
-- one of the two calls does the work, all year round.
--
-- Requires 20261201120000_api_caller_and_signup_trigger.sql (private.call_api).
-- cron.schedule() with a job name is an upsert, so this is safe to re-run.
-- Roll back with supabase/rollbacks/20261201120100_*.down.sql

create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'streamrotate-refresh-shows',
  '0 7,8 * * *',   -- 07:00 UTC = 3am EDT, 08:00 UTC = 3am EST
  $$select private.call_api('/api/notify/refresh-shows?onlyAtEasternHour=3', '{}'::jsonb, 150000)$$
);

select cron.schedule(
  'streamrotate-billing-reminders',
  '0 13,14 * * *', -- 13:00 UTC = 9am EDT, 14:00 UTC = 9am EST
  $$select private.call_api('/api/notify/billing-reminders?onlyAtEasternHour=9', '{}'::jsonb, 150000)$$
);
