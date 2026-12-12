-- 014: Automatic bug log. The game reports its own errors (browser errors, failed server requests, UI timeouts and
-- server-side failures); staff with audit_read or staff_admin read them in the game's settings and mark them fixed.
-- Only ADDS a table and functions. Nothing existing changes. No passwords, tokens or chat messages are stored: only the
-- error text, a shortened stack trace, the page path, the game version / browser in short, the room and who saw it.
-- The same error (same kind + message + start of the stack) is one row with a counter while it is open.

create table pixel.bug_reports (
  id          bigint generated always as identity primary key,
  first_at    timestamptz not null default now(),
  last_at     timestamptz not null default now(),
  kind        text not null check (kind in ('js', 'promise', 'resource', 'server', 'ui')),
  message     text not null check (char_length(message) between 1 and 300),
  detail      text check (char_length(detail) <= 2000),
  page        text check (char_length(page) <= 200),
  client      text check (char_length(client) <= 200),
  room        text check (char_length(room) <= 40),
  player_id   bigint references public.players(id),
  player_name text,
  players     integer not null default 1 check (players >= 1),   -- different players who hit it (approximate)
  count       integer not null default 1 check (count >= 1),
  fingerprint text not null,
  status      text not null default 'new' check (status in ('new', 'seen', 'fixed')),
  status_by   text,
  status_at   timestamptz
);
create unique index bug_reports_open on pixel.bug_reports (fingerprint) where status <> 'fixed';
create index bug_reports_last on pixel.bug_reports (last_at desc);
alter table pixel.bug_reports enable row level security;
revoke all on pixel.bug_reports from public, anon, authenticated, service_role, pixel_server;
create trigger bug_reports_nt before truncate on pixel.bug_reports execute function pixel.append_only();
create trigger bug_reports_nd before delete on pixel.bug_reports for each row execute function pixel.append_only();

-- record one occurrence (p_player null = the server itself); returns the row id and whether it is new
create or replace function pixel.bug_report(p_player bigint, p_kind text, p_message text, p_detail text, p_page text, p_client text, p_room text) returns jsonb
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare fp text := md5(coalesce(p_kind, '') || '|' || coalesce(p_message, '') || '|' || left(coalesce(p_detail, ''), 300)); r bug_reports; n text;
begin
  if p_kind not in ('js', 'promise', 'resource', 'server', 'ui') or p_message is null or char_length(btrim(p_message)) = 0 then raise exception 'bad_def'; end if;
  if p_player is not null then select name into n from public.players where id = p_player; end if;
  perform pg_advisory_xact_lock(hashtext('pixel.bug:' || fp));
  select * into r from bug_reports where fingerprint = fp and status <> 'fixed';
  if found then
    update bug_reports set count = count + 1, last_at = now(), status = case when status = 'seen' then 'seen' else 'new' end,
      players = players + case when p_player is not null and p_player is distinct from player_id then 1 else 0 end,
      player_id = coalesce(p_player, player_id), player_name = coalesce(n, player_name),
      page = coalesce(left(p_page, 200), page), client = coalesce(left(p_client, 200), client), room = coalesce(left(p_room, 40), room)
    where id = r.id;
    return jsonb_build_object('id', r.id, 'new', false);
  end if;
  insert into bug_reports (kind, message, detail, page, client, room, player_id, player_name, fingerprint)
    values (p_kind, left(btrim(p_message), 300), left(p_detail, 2000), left(p_page, 200), left(p_client, 200), left(p_room, 40), p_player, n, fp) returning * into r;
  return jsonb_build_object('id', r.id, 'new', true);
end $$;

create or replace function pixel.bug_list(p_actor bigint, p_open boolean, p_limit integer) returns table (id bigint, first_at timestamptz, last_at timestamptz, kind text, message text, detail text,
  page text, client text, room text, player_name text, players integer, count integer, status text, status_by text, status_at timestamptz)
language plpgsql stable security definer set search_path = pixel, pg_temp as $$
begin
  if not exists (select 1 from staff_permissions where player_id = p_actor and perm in ('audit_read', 'staff_admin')) then raise exception 'no_permission'; end if;
  return query select b.id, b.first_at, b.last_at, b.kind, b.message, b.detail, b.page, b.client, b.room, b.player_name, b.players, b.count, b.status, b.status_by, b.status_at
    from bug_reports b where (p_open and b.status <> 'fixed') or (not p_open and b.status = 'fixed')
    order by b.last_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200);
end $$;

create or replace function pixel.bug_mark(p_actor bigint, p_id bigint, p_status text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; r bug_reports;
begin
  if not exists (select 1 from staff_permissions where player_id = p_actor and perm in ('audit_read', 'staff_admin')) then raise exception 'no_permission'; end if;
  if p_status not in ('new', 'seen', 'fixed') then raise exception 'bad_def'; end if;
  select name into n from public.players where id = p_actor;
  select * into r from bug_reports where id = p_id for update; if not found then raise exception 'no_item'; end if;
  if r.status = p_status then return false; end if;
  -- reopening a fixed bug is refused if the same error is already open again (it has its own new row)
  if p_status <> 'fixed' and r.status = 'fixed' and exists (select 1 from bug_reports where fingerprint = r.fingerprint and status <> 'fixed') then raise exception 'exists'; end if;
  update bug_reports set status = p_status, status_by = n, status_at = now() where id = p_id;
  insert into economy_audit_log (actor_id, actor_name, action, new, ref) values (p_actor, n, 'bug_mark', jsonb_build_object('bug', p_id, 'status', p_status), 'bug:' || p_id || ':' || p_status || ':' || extract(epoch from clock_timestamp()));
  return true;
end $$;

grant execute on function pixel.bug_report(bigint, text, text, text, text, text, text), pixel.bug_list(bigint, boolean, integer), pixel.bug_mark(bigint, bigint, text) to pixel_server;
