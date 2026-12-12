-- Pixeltown's OWN database (its own Supabase project — never Snowstorm's). 001: Pixeltown's player accounts.
-- Pixeltown and Snowstorm are two separate games: no tables, currencies, items or accounts are shared. This is the
-- minimal account table the item registry (002, 003) refers to; the full account system (login, sessions) comes with
-- the separation of the games (docs/PIXELTOWN_SEPARATION.md) and needs its own approval.
create extension if not exists citext;

create table public.players (
  id         bigint generated always as identity primary key,
  name       citext not null unique check (char_length(name) between 3 and 16 and name ~ '^[A-Za-z0-9_ -]+$'),
  email      citext unique,
  pass_hash  text not null,                     -- made by the game server (scrypt); never sent to a browser
  created_at timestamptz not null default now(),
  last_seen  timestamptz
);
alter table public.players enable row level security;
-- browsers get nothing; the API's server key gets nothing either (Pixeltown's server uses its own login, 003)
revoke all on public.players from public, anon, authenticated, service_role;
