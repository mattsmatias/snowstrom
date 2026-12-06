-- Accounts + server-side economy. Everything that is worth crowns lives here and changes only through these
-- functions (called by the game server with the service key). Each one is idempotent through its reference.

alter table public.players add column email citext unique;
alter table public.players add column save jsonb not null default '{}'::jsonb;      -- non-valuable game settings/progress kept for the player
alter table public.players add column unlocked jsonb not null default '[]'::jsonb;  -- 'hero:<id>' and 'char:skin'
alter table public.players add column fx jsonb not null default '[]'::jsonb;        -- owned avatar effects
alter table public.players add column fx_on text;
alter table public.players add column skins jsonb not null default '{}'::jsonb;     -- selected skin per hero
alter table public.players add column ball_boost integer not null default 0 check (ball_boost >= 0);
alter table public.players add column best integer not null default 0;
alter table public.players drop constraint players_name_check;
alter table public.players add constraint players_name_check check (char_length(name) between 3 and 16 and name ~ '^[A-Za-z0-9_ -]+$');

-- buy a hero / effect / snowball pouch. Price is decided by the server; raises 'owned' or 'insufficient_crowns';
-- returns the new balance, or null if this ref was already used (a retried request).
create or replace function public.buy_item(p_player bigint, p_kind text, p_id text, p_cost integer, p_ref text)
returns integer language plpgsql security definer set search_path = public as $$
declare bal integer; has boolean;
begin
  perform 1 from players where id = p_player for update;
  if p_kind = 'hero' then select unlocked ? ('hero:' || p_id) into has from players where id = p_player;
  elsif p_kind = 'fx' then select fx ? p_id into has from players where id = p_player;
  elsif p_kind = 'pouch' then select ball_boost > 0 into has from players where id = p_player;
  else raise exception 'bad_kind'; end if;
  if has then raise exception 'owned'; end if;
  bal := award(p_player, -p_cost, 'buy_' || p_kind, p_ref);
  if bal is null then return null; end if;
  if p_kind = 'hero' then update players set unlocked = unlocked || to_jsonb('hero:' || p_id) where id = p_player;
  elsif p_kind = 'fx' then update players set fx = fx || to_jsonb(p_id), fx_on = p_id where id = p_player;
  else update players set ball_boost = ball_boost + p_id::integer where id = p_player; end if;
  return bal;
end $$;

-- the server's match result for one player: stored once, points + win crown + win count added once
create or replace function public.match_reward(p_match text, p_mode text, p_s0 integer, p_s1 integer, p_player bigint, p_team smallint,
  p_result text, p_hits integer, p_kos integer, p_char text, p_week text)
returns json language plpgsql security definer set search_path = public as $$
declare pts integer; cr integer;
begin
  insert into matches (id, mode, score0, score1) values (p_match, p_mode, p_s0, p_s1) on conflict (id) do nothing;
  pts := p_hits * 10 + p_kos * 25 + case p_result when 'win' then 50 when 'draw' then 20 else 0 end + 5;
  cr := case when p_result = 'win' then 1 else 0 end;
  insert into match_players (match_id, player_id, team, result, hits, kos, points, crowns)
    values (p_match, p_player, p_team, p_result, p_hits, p_kos, pts, cr) on conflict do nothing;
  if not found then return null; end if;
  update players set matches = matches + 1, score_all = score_all + pts,
    score_week = case when week_key = p_week then score_week + pts else pts end, week_key = p_week, best = greatest(best, pts),
    wins = case when p_result = 'win' then jsonb_set(wins, array[p_char], to_jsonb(coalesce((wins ->> p_char)::integer, 0) + 1)) else wins end
  where id = p_player;
  if cr > 0 then perform award(p_player, cr, 'match_win', 'match:' || p_match); end if;
  return json_build_object('points', pts, 'crowns', cr);
end $$;

-- a 5-ball pouch is used when a match starts
create or replace function public.use_pouch(p_player bigint) returns integer language sql security definer set search_path = public as $$
  update players set ball_boost = ball_boost - 1 where id = p_player and ball_boost > 0 returning ball_boost;
$$;

revoke all on function public.buy_item(bigint, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.match_reward(text, text, integer, integer, bigint, smallint, text, integer, integer, text, text) from public, anon, authenticated;
revoke all on function public.use_pouch(bigint) from public, anon, authenticated;
