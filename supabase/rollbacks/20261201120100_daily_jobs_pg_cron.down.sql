-- ROLLBACK for supabase/migrations/20261201120100_daily_jobs_pg_cron.sql
-- Removes the two StreamRotate jobs. Leaves the pg_cron extension installed
-- (harmless; drop it yourself if nothing else uses it).
select cron.unschedule(jobid) from cron.job
 where jobname in ('streamrotate-refresh-shows', 'streamrotate-billing-reminders');
