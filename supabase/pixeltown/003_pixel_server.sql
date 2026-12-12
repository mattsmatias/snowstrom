-- Pixeltown 003 (was "007"): Pixeltown's own least-privilege server login, and idempotency references bound to who/what/content.
-- (006 is the approved stage 1.1 checkpoint and stays as it is; this migration only adds and narrows.)
--
-- 1. pixel_server: the ONLY database login that can use Pixeltown's economy (schema "pixel").
--    - It can run the 12 registry functions and read the registry; it can write nothing directly.
--    - It has no rights to Snowstorm's data: no players table, no crowns, no crown_ledger, no award() / buy_item() /
--      match_reward() / use_pouch().
--    - The password is NOT set here (never in source code): the database owner sets it once in the Supabase SQL editor
--      (alter role pixel_server with password '...') and it goes only into the game server's secret (Fly).
--    - It connects directly / through the Supabase pooler as user  pixel_server.<project-ref>.
-- 2. Snowstorm's key (service_role, used by the Data API) loses every right to schema "pixel": the Snowstorm side of the
--    server cannot change Pixeltown's collectibles. Schema "pixel" is not exposed in the Data API at all.
-- 3. Each request reference (ref) is bound to the actor, the action and the request's content: the same ref repeated
--    by the same actor for the same thing returns the first result; any other use is refused (ref_used) and returns
--    nothing about the earlier request.
--
-- Honest limit (unchanged): the database owner (Supabase dashboard / postgres) can still change anything.

-- ---------- 1. the Pixeltown server login ----------
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'pixel_server') then
    create role pixel_server login noinherit nosuperuser nocreatedb nocreaterole nobypassrls connection limit 40;
  end if;
end $$;
alter role pixel_server set search_path = pixel, pg_temp;
alter role pixel_server set statement_timeout = '15s';
alter role pixel_server set idle_in_transaction_session_timeout = '30s';

grant usage on schema pixel to pixel_server;
grant select on pixel.item_definitions, pixel.item_instances, pixel.item_ownership_history, pixel.item_stats, pixel.staff_permissions to pixel_server;
-- RLS is on for every pixel table and pixel_server does not bypass it: it gets read-only row policies for exactly the
-- tables it may read (writes happen only inside the functions, which run as the table owner). No policy = no rows,
-- so the audit log and the request references stay invisible to it.
create policy pixel_server_read on pixel.item_definitions for select to pixel_server using (true);
create policy pixel_server_read on pixel.item_instances for select to pixel_server using (true);
create policy pixel_server_read on pixel.item_ownership_history for select to pixel_server using (true);
create policy pixel_server_read on pixel.staff_permissions for select to pixel_server using (true);

-- ---------- 2. Snowstorm's key out of Pixeltown ----------
revoke all on all tables in schema pixel from service_role;
revoke all on all functions in schema pixel from service_role;
revoke all on all sequences in schema pixel from service_role;
revoke all on schema pixel from service_role;
-- (and new objects in "pixel" never get default rights for anyone)
alter default privileges in schema pixel revoke all on tables from public;
alter default privileges in schema pixel revoke all on functions from public;
alter default privileges in schema pixel revoke all on sequences from public;

-- ---------- 3. request references bound to actor + action + content ----------
create table pixel.request_refs (
  ref          text primary key check (char_length(ref) between 1 and 120),
  actor_id     bigint not null references public.players(id),
  action       text not null,
  payload_hash text not null,                    -- md5 of the request's content (action + arguments)
  result       jsonb,                            -- the first answer, given again to a true retry
  at           timestamptz not null default now()
);
alter table pixel.request_refs enable row level security;
revoke all on pixel.request_refs from public, anon, authenticated, service_role, pixel_server;

-- a ref row is written once; only its result may be filled in once
create or replace function pixel.request_refs_guard() returns trigger language plpgsql set search_path = pixel, pg_temp as $$
begin
  if tg_op <> 'UPDATE' or old.result is not null or new.ref <> old.ref or new.actor_id <> old.actor_id
     or new.action <> old.action or new.payload_hash <> old.payload_hash or new.at <> old.at then raise exception 'append_only'; end if;
  return new;
end $$;
create trigger request_refs_ro before update or delete on pixel.request_refs for each row execute function pixel.request_refs_guard();
create trigger request_refs_nt before truncate on pixel.request_refs execute function pixel.append_only();

-- claim a ref: null = new (the caller does the work and then stores the result); a json = the same actor already did
-- this same request (the stored answer). Anything else raises ref_used without revealing the earlier request.
-- A parallel duplicate waits on the first one's insert and then sees its result.
create or replace function pixel.ref_claim(p_ref text, p_actor bigint, p_action text, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare h text := md5(p_action || ':' || p_payload::text); r request_refs;
begin
  if p_ref is null or char_length(p_ref) not between 1 and 120 then raise exception 'bad_ref'; end if;
  insert into request_refs (ref, actor_id, action, payload_hash) values (p_ref, p_actor, p_action, h) on conflict (ref) do nothing;
  if found then return null; end if;
  select * into r from request_refs where ref = p_ref;
  if r.actor_id <> p_actor or r.action <> p_action or r.payload_hash <> h or r.result is null then raise exception 'ref_used'; end if;
  return r.result;
end $$;
create or replace function pixel.ref_done(p_ref text, p_result jsonb) returns void
language sql security definer set search_path = pixel, pg_temp as $$
  update pixel.request_refs set result = p_result where ref = p_ref and result is null;
$$;

-- the four functions that take a ref, now bound (same arguments and answers as in 006)
create or replace function pixel.item_issue(p_actor bigint, p_reason text, p_def text, p_owner bigint, p_ref text) returns json
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; d item_definitions; iid bigint; ser integer; prev jsonb; out json;
begin
  n := staff_check(p_actor, 'item_issue', p_reason);
  prev := ref_claim(p_ref, p_actor, 'item_issue', jsonb_build_object('def', p_def, 'owner', p_owner));
  if prev is not null then return prev::json; end if;
  select * into d from item_definitions where id = p_def for update;   -- one issue at a time per type
  if not found then raise exception 'no_item'; end if;
  if d.released_at is null or d.released_at > now() then raise exception 'not_released'; end if;
  if not exists (select 1 from public.players where id = p_owner) then raise exception 'no_player'; end if;
  if d.max_edition is not null and d.issued >= d.max_edition then raise exception 'edition_full'; end if;
  update item_definitions set issued = issued + 1 where id = p_def returning case when rarity = 'ltd' then issued end into ser;
  insert into item_instances (def_id, serial, owner_id) values (p_def, ser, p_owner) returning id into iid;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (iid, null, p_owner, 'issue', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, new, ref)
    values (p_actor, n, 'issue', p_reason, p_def, iid, p_owner, jsonb_build_object('serial', ser, 'owner', p_owner, 'issued', d.issued + 1), p_ref);
  out := json_build_object('id', iid, 'serial', ser);
  perform ref_done(p_ref, out::jsonb);
  return out;
end $$;

create or replace function pixel.item_admin_transfer(p_actor bigint, p_reason text, p_item bigint, p_from bigint, p_to bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_transfer', p_reason);
  if ref_claim(p_ref, p_actor, 'item_admin_transfer', jsonb_build_object('item', p_item, 'from', p_from, 'to', p_to)) is not null then return null; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_from then raise exception 'not_owner'; end if;
  if it.location <> 'inventory' then raise exception 'item_busy'; end if;
  if p_to = p_from then raise exception 'same_owner'; end if;
  if not exists (select 1 from public.players where id = p_to) then raise exception 'no_player'; end if;
  update item_instances set owner_id = p_to where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, p_from, p_to, 'admin', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, old, new, ref)
    values (p_actor, n, 'transfer', p_reason, it.def_id, p_item, p_to, jsonb_build_object('owner', p_from), jsonb_build_object('owner', p_to), p_ref);
  perform ref_done(p_ref, 'true'::jsonb);
  return true;
end $$;

create or replace function pixel.item_remove(p_actor bigint, p_reason text, p_item bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_remove', p_reason);
  if ref_claim(p_ref, p_actor, 'item_remove', jsonb_build_object('item', p_item)) is not null then return null; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  update item_instances set location = 'removed', room = null, x = null, y = null, rot = null, removed_at = now(), removed_reason = p_reason where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, it.owner_id, null, 'remove', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, old, new, ref)
    values (p_actor, n, 'remove', p_reason, it.def_id, p_item, it.owner_id, jsonb_build_object('location', it.location, 'room', it.room), jsonb_build_object('location', 'removed'), p_ref);
  perform ref_done(p_ref, 'true'::jsonb);
  return true;
end $$;

create or replace function pixel.item_gift(p_item bigint, p_from bigint, p_to bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare it item_instances; n text;
begin
  if not exists (select 1 from public.players where id = p_from) then raise exception 'no_player'; end if;
  if ref_claim(p_ref, p_from, 'item_gift', jsonb_build_object('item', p_item, 'to', p_to)) is not null then return null; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_from then raise exception 'not_owner'; end if;
  if it.location <> 'inventory' then raise exception 'item_busy'; end if;
  if p_to = p_from then raise exception 'same_owner'; end if;
  if not exists (select 1 from public.players where id = p_to) then raise exception 'no_player'; end if;
  select name into n from public.players where id = p_from;
  update item_instances set owner_id = p_to where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, p_from, p_to, 'gift', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, def_id, instance_id, player_id, old, new, ref)
    values (p_from, n, 'gift', it.def_id, p_item, p_to, jsonb_build_object('owner', p_from), jsonb_build_object('owner', p_to), p_ref);
  perform ref_done(p_ref, 'true'::jsonb);
  return true;
end $$;

-- internal helpers: nobody but the owner calls them
revoke all on function pixel.ref_claim(text, bigint, text, jsonb), pixel.ref_done(text, jsonb), pixel.request_refs_guard() from public, anon, authenticated, service_role, pixel_server;
revoke all on all functions in schema pixel from public, anon, authenticated, service_role;
-- the 12 functions the Pixeltown server may call
grant execute on function
  pixel.staff_grant(bigint, text, bigint, text), pixel.staff_revoke(bigint, text, bigint, text),
  pixel.item_define(bigint, text, text, text, text, integer, integer, integer, integer),
  pixel.item_update_draft(bigint, text, text, text, integer, integer, integer, integer),
  pixel.item_release(bigint, text, text), pixel.item_issue(bigint, text, text, bigint, text),
  pixel.item_admin_transfer(bigint, text, bigint, bigint, bigint, text), pixel.item_remove(bigint, text, bigint, text),
  pixel.item_gift(bigint, bigint, bigint, text), pixel.item_place(bigint, bigint, text, smallint, smallint, smallint),
  pixel.item_pickup(bigint, bigint), pixel.audit_read(bigint, integer)
to pixel_server;
