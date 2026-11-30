-- Baseline schema for the STAGING project, reproducing production's public
-- schema as read (read-only) on 2026-11-30. supabase/schema.sql is out of date
-- (no show_dislikes); this file is the accurate copy.
--
-- DO NOT run against production: production already has all of this. It
-- lives outside supabase/migrations/ so `supabase db push` never applies it.
-- Not included (later phases): the notify-signup webhook trigger and pg_cron.

create extension if not exists "uuid-ossp" with schema extensions;

create table if not exists public.users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  created_at timestamptz default now() not null,
  stripe_customer_id text unique,
  plan text default 'free' not null check (plan in ('free', 'pro')),
  email_reminders boolean default true not null
);

create table if not exists public.services (
  id uuid primary key default extensions.uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  name text not null,
  cost_monthly numeric default 0,
  billing_date integer check (billing_date >= 1 and billing_date <= 31),
  is_free boolean default false not null,
  cancel_url text,
  active boolean default true not null,
  created_at timestamptz default now() not null
);

create table if not exists public.shows (
  id uuid primary key default extensions.uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  service_id uuid references public.services(id) on delete set null,
  title text not null,
  episodes_remaining integer default 0,
  status text default 'queued' not null check (status in ('watching', 'queued', 'done')),
  tv_status text,
  next_air_date date,
  tmdb_id integer,
  current_season integer default 1,
  total_seasons integer,
  created_at timestamptz default now() not null
);

create table if not exists public.episodes (
  id uuid primary key default extensions.uuid_generate_v4(),
  show_id uuid not null references public.shows(id) on delete cascade,
  season_number integer not null,
  episode_number integer not null,
  title text not null,
  air_date date,
  watched boolean default false not null,
  created_at timestamptz default now() not null,
  unique (show_id, season_number, episode_number)
);

create table if not exists public.waitlist (
  id uuid primary key default extensions.uuid_generate_v4(),
  email text unique not null,
  created_at timestamptz default now() not null
);

create table if not exists public.show_dislikes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  created_at timestamptz default now(),
  constraint show_dislikes_user_title_unique unique (user_id, title)
);

create index if not exists idx_services_user_id on public.services(user_id);
create index if not exists idx_shows_user_id on public.shows(user_id);
create index if not exists idx_shows_service_id on public.shows(service_id);
create index if not exists idx_episodes_show_id on public.episodes(show_id);
create index if not exists idx_episodes_show_season on public.episodes(show_id, season_number);

alter table public.users enable row level security;
alter table public.services enable row level security;
alter table public.shows enable row level security;
alter table public.episodes enable row level security;
alter table public.waitlist enable row level security;
alter table public.show_dislikes enable row level security;

create policy "Users can view their own record" on public.users for select using (auth.uid() = id);
create policy "Users can update their own record" on public.users for update using (auth.uid() = id);

create policy "Users can view their own services" on public.services for select using (auth.uid() = user_id);
create policy "Users can insert their own services" on public.services for insert with check (auth.uid() = user_id);
create policy "Users can update their own services" on public.services for update using (auth.uid() = user_id);
create policy "Users can delete their own services" on public.services for delete using (auth.uid() = user_id);

create policy "Users can view their own shows" on public.shows for select using (auth.uid() = user_id);
create policy "Users can insert their own shows" on public.shows for insert with check (auth.uid() = user_id);
create policy "Users can update their own shows" on public.shows for update using (auth.uid() = user_id);
create policy "Users can delete their own shows" on public.shows for delete using (auth.uid() = user_id);

create policy "Users can view episodes of their shows" on public.episodes for select
  using (exists (select 1 from public.shows where shows.id = episodes.show_id and shows.user_id = auth.uid()));
create policy "Users can insert episodes for their shows" on public.episodes for insert
  with check (exists (select 1 from public.shows where shows.id = episodes.show_id and shows.user_id = auth.uid()));
create policy "Users can update episodes of their shows" on public.episodes for update
  using (exists (select 1 from public.shows where shows.id = episodes.show_id and shows.user_id = auth.uid()));
create policy "Users can delete episodes of their shows" on public.episodes for delete
  using (exists (select 1 from public.shows where shows.id = episodes.show_id and shows.user_id = auth.uid()));

create policy "Anyone can join waitlist" on public.waitlist for insert with check (true);

create policy "Users can manage their own dislikes" on public.show_dislikes for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer as $$
begin
  insert into public.users (id, email) values (new.id, new.email) on conflict (id) do nothing;
  return new;
exception when others then
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();
