-- ROLLBACK for supabase/migrations/20261130120000_lock_down_users_updates.sql
-- Restores the pre-migration grants and policy exactly as found in production
-- on 2026-11-30. This re-opens the hole (users can write plan,
-- stripe_customer_id, email and id on their own row), so use it only if the
-- lockdown breaks something, and re-apply the fix once that is resolved.
--
-- Kept outside supabase/migrations/ on purpose so `supabase db push` never
-- runs it.

begin;

drop policy if exists "Users can update their own email_reminders" on public.users;
drop policy if exists "Users can update their own record" on public.users;
create policy "Users can update their own record"
  on public.users
  for update
  using (auth.uid() = id);

revoke update (email_reminders) on table public.users from authenticated;
grant insert, update, delete, truncate on table public.users to anon, authenticated;

commit;
