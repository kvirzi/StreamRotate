-- Lock down public.users so signed-in users can change ONLY email_reminders.
--
-- Problem (found in the 2026-11-30 audit of production):
--   * "Users can update their own record" lets a user update their own row
--     with no column restriction, and the anon/authenticated roles hold a
--     table-wide UPDATE grant (Supabase's default). Anyone with the public anon
--     key could set their own plan = 'pro', change stripe_customer_id (and so
--     open another customer's billing portal), or rewrite email/id.
--
-- Fix:
--   1. Revoke every write privilege on public.users from anon and
--      authenticated, at table AND column level.
--   2. Grant UPDATE on the single column email_reminders to authenticated.
--   3. Replace the update policy with one that also has a WITH CHECK.
--   4. Assert the result and abort the whole transaction if anything is off.
--
-- Not affected:
--   * service_role (the Express backend and Stripe webhook) keeps full access
--     and bypasses RLS.
--   * public.handle_new_user() is SECURITY DEFINER, owned by postgres, so new
--     sign-ups still create their profile row.
--   * The app's only user-facing write to this table is
--     PATCH /api/account/preferences, which already runs as service_role.
--   * SELECT ("Users can view their own record") is unchanged.
--
-- Roll back with supabase/rollbacks/20261130120000_lock_down_users_updates.down.sql

begin;

-- 1. Remove all write access for client roles. Revoking at table level also
--    revokes column-level grants; the explicit column REVOKE is belt and braces.
revoke insert, update, delete, truncate on table public.users from anon, authenticated;
revoke insert (id, email, created_at, stripe_customer_id, plan, email_reminders),
       update (id, email, created_at, stripe_customer_id, plan, email_reminders)
  on table public.users from anon, authenticated;

-- 2. The one column a signed-in user may change.
grant update (email_reminders) on table public.users to authenticated;

-- 3. Row restriction for that update (column restriction comes from step 2).
drop policy if exists "Users can update their own record" on public.users;
drop policy if exists "Users can update their own email_reminders" on public.users;
create policy "Users can update their own email_reminders"
  on public.users
  for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- 4. Self-check. Any failure raises, rolling back everything above.
do $$
declare
  r text;
  c text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if has_table_privilege(r, 'public.users', 'INSERT')
       or has_table_privilege(r, 'public.users', 'DELETE')
       or has_table_privilege(r, 'public.users', 'TRUNCATE') then
      raise exception 'lockdown failed: % can still INSERT/DELETE/TRUNCATE public.users', r;
    end if;
    foreach c in array array['id', 'email', 'created_at', 'stripe_customer_id', 'plan'] loop
      if has_column_privilege(r, 'public.users', c, 'UPDATE')
         or has_column_privilege(r, 'public.users', c, 'INSERT') then
        raise exception 'lockdown failed: % can still write public.users.%', r, c;
      end if;
    end loop;
  end loop;

  if has_column_privilege('anon', 'public.users', 'email_reminders', 'UPDATE') then
    raise exception 'lockdown failed: anon can update email_reminders';
  end if;
  if not has_column_privilege('authenticated', 'public.users', 'email_reminders', 'UPDATE') then
    raise exception 'lockdown failed: authenticated lost UPDATE on email_reminders';
  end if;
  if not has_column_privilege('service_role', 'public.users', 'plan', 'UPDATE') then
    raise exception 'lockdown failed: service_role lost UPDATE on plan (Stripe webhook would break)';
  end if;
end
$$;

commit;
