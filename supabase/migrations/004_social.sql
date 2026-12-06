-- 004: friends, private messages and weekly prizes.
-- One row per friendship request; status 'ok' once the other one accepts.
create table public.friends (
  from_id    bigint not null references public.players(id) on delete cascade,
  to_id      bigint not null references public.players(id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'ok')),
  at         timestamptz not null default now(),
  primary key (from_id, to_id),
  check (from_id <> to_id)
);
create index friends_to on public.friends (to_id);

-- private messages between friends
create table public.messages (
  id         bigint generated always as identity primary key,
  from_id    bigint not null references public.players(id) on delete cascade,
  to_id      bigint not null references public.players(id) on delete cascade,
  text       text not null check (char_length(text) between 1 and 300),
  at         timestamptz not null default now(),
  read       boolean not null default false
);
create index messages_pair on public.messages (to_id, from_id, at desc);
create index messages_from on public.messages (from_id, to_id, at desc);

-- weekly prizes paid (one row per week and place: paying twice is impossible)
create table public.week_prizes (
  week       text not null,
  place      smallint not null check (place between 1 and 3),
  player_id  bigint not null references public.players(id) on delete cascade,
  score      integer not null,
  crowns     integer not null,
  at         timestamptz not null default now(),
  primary key (week, place)
);

alter table public.friends     enable row level security;
alter table public.messages    enable row level security;
alter table public.week_prizes enable row level security;
grant select, insert, update, delete on public.friends, public.messages, public.week_prizes to service_role;
grant usage, select on all sequences in schema public to service_role;
revoke all on public.friends, public.messages, public.week_prizes from anon, authenticated;
