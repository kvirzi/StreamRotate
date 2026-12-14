-- Phase 2 end-to-end test, run in the SQL Editor of a project where the api
-- function, both Phase 2 migrations and the Vault secrets are in place.
-- STAGING ONLY: it creates and deletes test rows and an auth user.
-- Everything runs inside the database, so the webhook secret never leaves it.
-- Set EMAIL_DRY_RUN=true on the function first, then check the function logs
-- for the [EMAIL_DRY_RUN] lines.
--
-- Usage: replace :uid with a test user's id, run PART 1, wait ~10 seconds,
-- run PART 2, then PART 3 to clean up.

-- ===== PART 1: create data and fire every path ===========================
update public.users set email_reminders = true where id = ':uid';
insert into public.services (id, user_id, name, cost_monthly, billing_date, is_free, active) values
  ('e2e00000-0000-0000-0000-000000000001', ':uid', 'Netflix', 15.49, extract(day from (now() at time zone 'utc')::date + 3)::int, false, true),
  ('e2e00000-0000-0000-0000-000000000002', ':uid', 'Peacock', 7.99, null, false, false)
on conflict (id) do update set billing_date = excluded.billing_date, active = excluded.active;
insert into public.shows (id, user_id, service_id, title, status, tmdb_id) values
  ('e2e00000-0000-0000-0000-0000000000a1', ':uid', 'e2e00000-0000-0000-0000-000000000002', 'Poker Face', 'queued', 120998)
on conflict (id) do nothing;

-- signup trigger
insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, email_change, email_change_token_new, recovery_token)
values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
        'e2e-signup-' || extract(epoch from now())::bigint || '@example.test', '', now(), '{}', '{}', now(), now(), '', '', '', '');

with s as (
  select (select decrypted_secret from vault.decrypted_secrets where name = 'streamrotate_api_url') as base,
         (select decrypted_secret from vault.decrypted_secrets where name = 'streamrotate_webhook_secret') as secret
)
select
  private.call_api('/api/notify/billing-reminders?days=3', '{}'::jsonb, 150000)              as reminders,        -- expect usersEmailed 1
  private.call_api('/api/notify/billing-reminders?days=3&debug=1', '{}'::jsonb, 150000)      as reminders_debug,  -- expect next-up Peacock
  private.call_api('/api/notify/refresh-shows', '{}'::jsonb, 150000)                          as refresh,          -- expect checked >= 1
  private.call_api('/api/notify/billing-reminders?onlyAtEasternHour=' ||
    ((extract(hour from now() at time zone 'America/New_York')::int + 1) % 24), '{}'::jsonb, 150000) as guard, -- expect skipped
  net.http_get(s.base || '/api/notify/unsubscribe?u=:uid&t=' ||
    substr(encode(extensions.hmac(':uid', s.secret, 'sha256'), 'hex'), 1, 32))              as unsubscribe_ok,   -- expect 200
  net.http_get(s.base || '/api/notify/unsubscribe?u=:uid&t=' || repeat('0', 32))            as unsubscribe_forged -- expect 400
from s;

-- ===== PART 2: results (signup trigger request is the one just before) ===
select id, status_code, left(content, 300) as body from net._http_response order by id desc limit 7;
select email_reminders as should_be_false from public.users where id = ':uid';

-- ===== PART 3: clean up ====================================================
update public.users set email_reminders = true where id = ':uid';
delete from public.shows where id = 'e2e00000-0000-0000-0000-0000000000a1';
delete from public.services where id in ('e2e00000-0000-0000-0000-000000000001', 'e2e00000-0000-0000-0000-000000000002');
delete from auth.users where email like 'e2e-signup-%@example.test';
