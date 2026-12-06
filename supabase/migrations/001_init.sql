-- Snowstorm database: shared by the website (sign up, profiles, news) and the emulator (game).
-- The emulator uses the service key; the website and players only get what the row-level security rules below allow.

create table public.users (
  id            bigint generated always as identity primary key,
  auth_id       uuid unique references auth.users(id) on delete cascade,   -- Supabase Auth account
  name          text not null unique check (char_length(name) between 2 and 14 and name ~ '^[[:alnum:]_]+$'),
  char          text not null default 'kaiku',
  skin          text not null default 'perus',
  crowns        integer not null default 0 check (crowns >= 0),
  mod           boolean not null default false,
  banned_until  timestamptz,
  created_at    timestamptz not null default now(),
  last_online   timestamptz
);

-- one-time login tickets: the website makes one when the player presses Play, the emulator uses it up
create table public.sso_tickets (
  ticket      text primary key,
  user_id     bigint not null references public.users(id) on delete cascade,
  expires_at  timestamptz not null default now() + interval '2 minutes'
);

create table public.inventory (          -- owned skins
  user_id   bigint references public.users(id) on delete cascade,
  char      text not null,
  skin      text not null,
  got_at    timestamptz not null default now(),
  primary key (user_id, char, skin)
);

create table public.badges (
  user_id   bigint references public.users(id) on delete cascade,
  badge     text not null,
  got_at    timestamptz not null default now(),
  primary key (user_id, badge)
);

create table public.room_furni (          -- lobby furniture layout (moved by mods)
  room      text not null,
  item      text not null,
  x         real not null,
  y         real not null,
  rot       smallint not null default 0,
  hidden    boolean not null default false,
  primary key (room, item)
);

create table public.matches (
  id          bigint generated always as identity primary key,
  mode        text not null,            -- 3v3 / 5v5 / tour
  score_a     smallint not null,
  score_b     smallint not null,
  started_at  timestamptz not null,
  ended_at    timestamptz not null default now()
);

create table public.match_players (
  match_id  bigint references public.matches(id) on delete cascade,
  user_id   bigint references public.users(id) on delete set null,
  team      smallint not null,
  hits      smallint not null default 0,
  throws    smallint not null default 0,
  won       boolean not null,
  primary key (match_id, user_id)
);

create table public.bans (
  id          bigint generated always as identity primary key,
  user_id     bigint references public.users(id) on delete cascade,
  by_user     bigint references public.users(id) on delete set null,
  reason      text,
  until       timestamptz,
  created_at  timestamptz not null default now()
);

create table public.chat_log (
  id       bigint generated always as identity primary key,
  user_id  bigint references public.users(id) on delete set null,
  room     text not null,
  text     text not null,
  at       timestamptz not null default now()
);
create index chat_log_at on public.chat_log (at desc);

create table public.news (
  id          bigint generated always as identity primary key,
  title       text not null,
  body        text not null,
  image       text,
  published   timestamptz not null default now()
);

-- weekly ranks for the Ranks page and the lobby board
create view public.weekly_ranks as
  select u.id, u.name, u.char, u.skin,
         sum(mp.hits) * 1 + count(*) filter (where mp.won) * 5 + count(*) as points
  from public.match_players mp
  join public.matches m on m.id = mp.match_id
  join public.users u on u.id = mp.user_id
  where m.ended_at >= date_trunc('week', now())
  group by u.id;

-- row-level security: everything is closed by default; the emulator's service key bypasses it
alter table public.users        enable row level security;
alter table public.sso_tickets  enable row level security;
alter table public.inventory    enable row level security;
alter table public.badges       enable row level security;
alter table public.room_furni   enable row level security;
alter table public.matches      enable row level security;
alter table public.match_players enable row level security;
alter table public.bans         enable row level security;
alter table public.chat_log     enable row level security;
alter table public.news         enable row level security;

-- public read: profiles (no ban info), badges, owned skins, results and news are shown on the website
create policy "read profiles"  on public.users        for select using (true);
create policy "read badges"    on public.badges       for select using (true);
create policy "read inventory" on public.inventory    for select using (true);
create policy "read matches"   on public.matches      for select using (true);
create policy "read players"   on public.match_players for select using (true);
create policy "read news"      on public.news         for select using (true);
-- a signed-in player may only change their own hero and skin from the website (crowns, mod etc. only via the emulator)
create policy "own look" on public.users for update using (auth.uid() = auth_id) with check (auth.uid() = auth_id);
revoke update on public.users from anon, authenticated;
grant update (char, skin) on public.users to authenticated;
-- tickets, bans and the chat log are never readable from the browser: no policies on purpose
