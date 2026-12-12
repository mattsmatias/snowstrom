-- 007 (Pixeltown cleanup, step 2): the Snowstorm game is gone, this database is Pixeltown's.
-- Run ONLY after the server version 2026-12-13.1 or newer is live (check https://snowstrom.fly.dev/health "ver"):
-- older servers still write crowns, heroes and match results and would break when the columns below are gone.
--
-- Nothing is destroyed outright. Before anything is dropped, Snowstorm's data is kept in the schema snowstorm_archive:
--   * the tables matches, match_players, crown_ledger and week_prizes are MOVED there whole (rows, keys and all);
--   * players' Snowstorm values (crowns, heroes, wins, scores, effects, …) are COPIED to snowstorm_archive.player_stats.
-- The archive is not reachable from the browser or by the game server: no role but the owner (postgres) can read it.
-- Then the four Snowstorm functions and the Snowstorm columns of players are dropped.
-- Kept for Pixeltown: players (id, name, email, pass_hash, mod, rank, save, created_at, last_seen), sessions,
-- friends, messages, bans, reports, mod_log, room_state.
-- Safe to run twice: every step checks whether it has already been done. Runs as one transaction: all or nothing.

begin;

create schema if not exists snowstorm_archive;
revoke all on schema snowstorm_archive from public, anon, authenticated, service_role;

-- 1) Move Snowstorm's own tables into the archive (keeps every row).
do $$
declare t text;
begin
  foreach t in array array['matches', 'match_players', 'crown_ledger', 'week_prizes'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I set schema snowstorm_archive', t);
      raise notice '% moved to snowstorm_archive', t;
    end if;
  end loop;
end $$;

-- The archive must not change when a Pixeltown player is deleted later: cut its links to public.players
-- (they were 'on delete cascade', which would quietly delete archived rows).
do $$
declare c record;
begin
  for c in select conrelid::regclass as tbl, conname from pg_constraint
            where contype = 'f' and confrelid = 'public.players'::regclass
              and connamespace = 'snowstorm_archive'::regnamespace loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;

-- 2) Copy players' Snowstorm values into the archive, once (only the columns that still exist).
do $$
declare cols text;
begin
  if to_regclass('snowstorm_archive.player_stats') is not null then raise notice 'player_stats already archived'; return; end if;
  select string_agg(format('%I', column_name), ', ' order by ordinal_position) into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'players'
     and column_name in ('crowns', 'char', 'skin', 'effect', 'wins', 'matches', 'score_all', 'score_week', 'week_key',
                         'best', 'unlocked', 'fx', 'fx_on', 'skins', 'ball_boost');
  if cols is null then raise notice 'no Snowstorm columns left in players: nothing to copy'; return; end if;
  execute format('create table snowstorm_archive.player_stats as select id as player_id, name::text as name, %s, now() as archived_at from public.players', cols);
  alter table snowstorm_archive.player_stats add primary key (player_id);
  raise notice 'player_stats archived: % rows', (select count(*) from snowstorm_archive.player_stats);
end $$;

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'snowstorm_archive' loop
    execute format('revoke all on snowstorm_archive.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;

-- 3) Drop Snowstorm's functions (crowns, shop, match rewards, ball pouch).
drop function if exists public.award(bigint, integer, text, text);
drop function if exists public.buy_item(bigint, text, text, integer, text);
drop function if exists public.match_reward(text, text, integer, integer, bigint, smallint, text, integer, integer, text, text);
drop function if exists public.use_pouch(bigint);

-- 4) Drop Snowstorm's columns from players (their values are in snowstorm_archive.player_stats).
alter table public.players
  drop column if exists crowns, drop column if exists char, drop column if exists skin, drop column if exists effect,
  drop column if exists wins, drop column if exists matches, drop column if exists score_all, drop column if exists score_week,
  drop column if exists week_key, drop column if exists best, drop column if exists unlocked, drop column if exists fx,
  drop column if exists fx_on, drop column if exists skins, drop column if exists ball_boost;

commit;

-- What is left (run separately if you want to see it):
-- select table_schema, table_name from information_schema.tables where table_schema in ('public', 'snowstorm_archive') order by 1, 2;
