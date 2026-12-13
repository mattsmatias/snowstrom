-- 015: Bug log, part 2 (needs 014). Two more kinds: 'net' (connection drops, reconnect failures, timeouts, failed
-- logins or room entries because of the connection) and 'perf' (the game runs very slowly on a player's device).
-- For these the same message is one row however the details differ (each drop has its own duration).
-- Only replaces the kind check and the bug_report function. Nothing else changes; existing rows stay as they are.

alter table pixel.bug_reports drop constraint if exists bug_reports_kind_check;
alter table pixel.bug_reports add constraint bug_reports_kind_check check (kind in ('js', 'promise', 'resource', 'server', 'ui', 'net', 'perf'));

create or replace function pixel.bug_report(p_player bigint, p_kind text, p_message text, p_detail text, p_page text, p_client text, p_room text) returns jsonb
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare fp text; r bug_reports; n text;
begin
  if p_kind not in ('js', 'promise', 'resource', 'server', 'ui', 'net', 'perf') or p_message is null or char_length(btrim(p_message)) = 0 then raise exception 'bad_def'; end if;
  fp := md5(coalesce(p_kind, '') || '|' || btrim(p_message) || case when p_kind in ('net', 'perf') then '' else '|' || left(coalesce(p_detail, ''), 300) end);
  if p_player is not null then select name into n from public.players where id = p_player; end if;
  perform pg_advisory_xact_lock(hashtext('pixel.bug:' || fp));
  select * into r from bug_reports where fingerprint = fp and status <> 'fixed';
  if found then
    update bug_reports set count = count + 1, last_at = now(), status = case when status = 'seen' then 'seen' else 'new' end,
      players = players + case when p_player is not null and p_player is distinct from player_id then 1 else 0 end,
      player_id = coalesce(p_player, player_id), player_name = coalesce(n, player_name),
      detail = coalesce(left(p_detail, 2000), detail),
      page = coalesce(left(p_page, 200), page), client = coalesce(left(p_client, 200), client), room = coalesce(left(p_room, 40), room)
    where id = r.id;
    return jsonb_build_object('id', r.id, 'new', false);
  end if;
  insert into bug_reports (kind, message, detail, page, client, room, player_id, player_name, fingerprint)
    values (p_kind, left(btrim(p_message), 300), left(p_detail, 2000), left(p_page, 200), left(p_client, 200), left(p_room, 40), p_player, n, fp) returning * into r;
  return jsonb_build_object('id', r.id, 'new', true);
end $$;
grant execute on function pixel.bug_report(bigint, text, text, text, text, text, text) to pixel_server;
