-- Phase 2 (Railway -> Edge Functions): database -> api function calls.
--
-- 1. private.call_api(path, body, timeout_ms): POSTs to the `api` Edge
--    Function with the x-webhook-secret header. URL and secret come from
--    Supabase Vault, so neither is stored in plain text in a trigger or job:
--      streamrotate_api_url         e.g. https://<ref>.supabase.co/functions/v1
--      streamrotate_webhook_secret  must equal the function's WEBHOOK_SECRET
--    Create them BEFORE relying on this (see the PR's manual steps):
--      select vault.create_secret('<value>', 'streamrotate_webhook_secret');
--      select vault.create_secret('https://<ref>.supabase.co/functions/v1', 'streamrotate_api_url');
-- 2. Replaces the "notify-signup" webhook on auth.users. The old one was a
--    dashboard Database Webhook (supabase_functions.http_request) pointing at
--    Railway with the secret in plain text; the new one calls the api
--    function through private.call_api and sends only the new user's email.
--
-- Safe to re-run. Roll back with supabase/rollbacks/20261201120000_*.down.sql

create extension if not exists pg_net with schema extensions;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create or replace function private.call_api(path text, body jsonb default '{}'::jsonb, timeout_ms integer default 5000)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  secret text;
begin
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'streamrotate_api_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'streamrotate_webhook_secret';
  if base_url is null or secret is null then
    raise warning 'private.call_api(%): vault secret streamrotate_api_url or streamrotate_webhook_secret is missing; request not sent', path;
    return null;
  end if;
  return net.http_post(
    url := rtrim(base_url, '/') || path,
    body := body,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    timeout_milliseconds := timeout_ms
  );
end;
$$;

revoke all on function private.call_api(text, jsonb, integer) from public, anon, authenticated;

create or replace function private.notify_signup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Same payload shape the route reads (body.record.email); nothing else.
  perform private.call_api('/api/notify/signup', jsonb_build_object('record', jsonb_build_object('email', new.email)));
  return new;
exception when others then
  -- Never block a sign-up because the notification failed.
  raise warning 'notify_signup failed: %', sqlerrm;
  return new;
end;
$$;

revoke all on function private.notify_signup() from public, anon, authenticated;

-- Replace the old Railway webhook (same trigger name, so there is exactly one).
drop trigger if exists "notify-signup" on auth.users;
create trigger "notify-signup"
  after insert on auth.users
  for each row execute function private.notify_signup();
