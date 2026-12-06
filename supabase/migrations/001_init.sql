-- Snowstorm database. Only the game server (service key) reads and writes these tables:
-- row level security is on everywhere and there are no policies, so browsers can't touch anything directly.
-- Money-like things (crowns) only change through award(), which is idempotent (same ref twice = once) and never
-- lets a balance go below zero.

create extension if not exists citext;

-- ---------- players ----------
create table public.players (
  id          bigint generated always as identity primary key,
  name        citext not null unique check (char_length(name) between 3 and 14 and name ~ '^[A-Za-z0-9_]+$'),
  pass_hash   text not null,                              -- scrypt, made by the game server
  crowns      integer not null default 70 check (crowns >= 0),
  char        text not null default 'ruska',
  skin        text not null default 'perus',
  effect      text,
  mod         boolean not null default false,
  wins        jsonb not null default '{}'::jsonb,         -- per hero
  matches     integer not null default 0,
  score_all   integer not null default 0,
  score_week  integer not null default 0,
  week_key    text,
  created_at  timestamptz not null default now(),
  last_seen   timestamptz
);

create table public.sessions (                            -- "remember me" tokens (stored hashed)
  token_hash  text primary key,
  player_id   bigint not null references public.players(id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index on public.sessions (player_id);

-- ---------- ownership ----------
create table public.owned_skins (
  player_id bigint not null references public.players(id) on delete cascade,
  char      text not null,
  skin      text not null,
  got_at    timestamptz not null default now(),
  primary key (player_id, char, skin)
);
create table public.owned_effects (
  player_id bigint not null references public.players(id) on delete cascade,
  effect    text not null,
  got_at    timestamptz not null default now(),
  primary key (player_id, effect)
);
create table public.badges (
  player_id bigint not null references public.players(id) on delete cascade,
  badge     text not null,
  level     integer not null default 1,
  got_at    timestamptz not null default now(),
  primary key (player_id, badge)
);

-- ---------- crowns ledger: every change, with a unique reference so nothing is paid twice ----------
create table public.crown_ledger (
  id         bigint generated always as identity primary key,
  player_id  bigint not null references public.players(id) on delete cascade,
  delta      integer not null,
  reason     text not null,                               -- 'match_win', 'treasure', 'buy_skin', …
  ref        text not null,                               -- e.g. 'match:<id>', 'treasure:<id>', 'buy:<uuid>'
  balance    integer not null,
  at         timestamptz not null default now(),
  unique (player_id, ref)
);

-- add (or spend, with a negative delta) crowns once per ref. Returns the new balance,
-- or null if this ref was already used, or raises 'insufficient_crowns'.
create or replace function public.award(p_player bigint, p_delta integer, p_reason text, p_ref text)
returns integer language plpgsql security definer set search_path = public as $$
declare bal integer;
begin
  if exists (select 1 from crown_ledger where player_id = p_player and ref = p_ref) then return null; end if;
  update players set crowns = crowns + p_delta where id = p_player and crowns + p_delta >= 0 returning crowns into bal;
  if bal is null then raise exception 'insufficient_crowns'; end if;
  insert into crown_ledger (player_id, delta, reason, ref, balance) values (p_player, p_delta, p_reason, p_ref, bal);
  return bal;
end $$;

-- ---------- matches ----------
create table public.matches (
  id         text primary key,                            -- the server's match id
  mode       text not null,
  score0     integer not null,
  score1     integer not null,
  ended_at   timestamptz not null default now()
);
create table public.match_players (
  match_id   text not null references public.matches(id) on delete cascade,
  player_id  bigint not null references public.players(id) on delete cascade,
  team       smallint not null,
  result     text not null check (result in ('win', 'loss', 'draw')),
  hits       integer not null default 0,
  kos        integer not null default 0,
  points     integer not null default 0,
  crowns     integer not null default 0,
  primary key (match_id, player_id)                       -- one reward per player per match
);
create index on public.match_players (player_id);

-- ---------- moderation ----------
create table public.bans (
  id         bigint generated always as identity primary key,
  name       citext,
  ip         text,
  until      timestamptz,                                 -- null = permanent
  by_name    text not null,
  reason     text,
  at         timestamptz not null default now()
);
create table public.mod_log (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  mod_name   text not null,
  action     text not null,
  target     text,
  detail     jsonb
);
create table public.reports (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  by_name    text not null,
  target     text not null,
  kind       text,
  text       text,
  handled    text
);

-- ---------- rooms ----------
create table public.room_state (
  room       text primary key,                            -- 'lobby'
  layout     jsonb not null default '{}'::jsonb,          -- furni moved by moderators
  updated_at timestamptz not null default now()
);

-- browsers get nothing: RLS on, no policies; the server uses the service key
alter table public.players       enable row level security;
alter table public.sessions      enable row level security;
alter table public.owned_skins   enable row level security;
alter table public.owned_effects enable row level security;
alter table public.badges        enable row level security;
alter table public.crown_ledger  enable row level security;
alter table public.matches       enable row level security;
alter table public.match_players enable row level security;
alter table public.bans          enable row level security;
alter table public.mod_log       enable row level security;
alter table public.reports       enable row level security;
alter table public.room_state    enable row level security;
revoke all on function public.award(bigint, integer, text, text) from public, anon, authenticated;
