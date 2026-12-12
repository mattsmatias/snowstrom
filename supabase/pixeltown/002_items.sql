-- Pixeltown 002 (= the approved stage 1.1 migration "006", unchanged below this header): item ownership registry.
--
-- Separate from Snowstorm: everything lives in its own schema "pixel". Nothing here reads or changes Snowstorm's
-- crowns, crown_ledger, award() or shop; the only shared thing is the player account (public.players.id).
-- Browsers (anon / authenticated) cannot use the schema at all. The game server (service_role) can READ the tables
-- and change things ONLY through the functions below; it cannot insert, update or delete rows directly.
--
-- Every copy of an item is one row in pixel.item_instances: owner + place (inventory / room / sale reservation /
-- removed for good). One row per copy, so nothing is ever counted twice. Every owner change is written to the
-- ownership history; every admin action to the audit log (who, why, when, old and new state). Both are append-only.
-- Admin actions need a named permission (pixel.staff_permissions). Every change is idempotent through its reference.
--
-- Public room exhibits (e.g. the cat statue in the lobby) are NOT in this registry: they are part of the room's
-- layout, have no owner, no serial and no market value, and no function here can touch them.
--
-- Note: the database owner (postgres / supabase_admin, i.e. the Supabase dashboard SQL editor) can technically
-- change anything, triggers and this schema included. These rules protect against the game server and its admins,
-- not against the database owner.
--
-- Nothing here deletes or changes existing player data. No item types or copies are created by this migration.

create schema if not exists pixel;
revoke all on schema pixel from public, anon, authenticated;
grant usage on schema pixel to service_role;

-- ---------- admin permissions: one row per (player, permission) ----------
create table pixel.staff_permissions (
  player_id  bigint not null references public.players(id),
  perm       text not null check (perm in ('item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin')),
  granted_by bigint references public.players(id),          -- null = granted by the database owner (first admin)
  granted_at timestamptz not null default now(),
  primary key (player_id, perm)
);

-- ---------- audit log: every admin and economy action, never changed ----------
create table pixel.economy_audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    bigint references public.players(id),         -- null = the game itself (system)
  actor_name  text not null,
  action      text not null,
  reason      text,                                          -- required for admin actions
  def_id      text,
  instance_id bigint,
  player_id   bigint references public.players(id),
  old         jsonb,
  new         jsonb,
  ref         text
);
create index economy_audit_log_at on pixel.economy_audit_log (at);
create index economy_audit_log_def on pixel.economy_audit_log (def_id, at);

-- ---------- item types ----------
create table pixel.item_definitions (
  id            text primary key check (id ~ '^[a-z0-9_]{2,40}$'),
  name          text not null check (char_length(name) between 1 and 60),
  rarity        text not null check (rarity in ('common', 'rare', 'ltd')),
  released_at   timestamptz,                                   -- null = draft: no copies can exist
  release_price integer check (release_price >= 0),            -- coins of Pixeltown's own currency (later stage)
  max_edition   integer check (max_edition > 0),               -- LTD only; locked for good at release
  issued        integer not null default 0 check (issued >= 0),-- copies ever issued = LTD serial counter, never goes down
  ref_price     integer check (ref_price > 0),                 -- value-estimate inputs (stage 4)
  ref_qty       integer check (ref_qty > 0),
  created_at    timestamptz not null default now(),
  check ((rarity = 'ltd') = (max_edition is not null)),
  check (max_edition is null or issued <= max_edition),
  check (released_at is not null or issued = 0)                -- unreleased types have no copies
);

-- every row change of an item type, kept for good (also changes the database owner makes by hand)
create table pixel.item_definition_history (
  id     bigint generated always as identity primary key,
  def_id text not null,
  at     timestamptz not null default now(),
  actor  text,
  old    jsonb,
  new    jsonb
);

-- the rules for item types, whoever changes them:
-- after release nothing about the type itself changes (rarity, edition, release time, prices); only the issued
-- counter grows. The edition of an LTD can never be raised OR lowered once released. Before release: anything.
create or replace function pixel.item_def_guard() returns trigger language plpgsql set search_path = pixel, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old.released_at is not null then raise exception 'released_fixed'; end if;
    insert into item_definition_history (def_id, actor, old) values (old.id, current_setting('pixel.actor', true), to_jsonb(old));
    return old;
  end if;
  if tg_op = 'UPDATE' then
    if new.id <> old.id then raise exception 'item_id_fixed'; end if;
    if new.issued < old.issued then raise exception 'issued_never_drops'; end if;
    if old.released_at is not null then
      if new.max_edition is distinct from old.max_edition then raise exception 'edition_fixed'; end if;
      if new.rarity <> old.rarity then raise exception 'rarity_fixed'; end if;
      if new.released_at is distinct from old.released_at then raise exception 'release_fixed'; end if;
      if new.release_price is distinct from old.release_price or new.ref_price is distinct from old.ref_price
        or new.ref_qty is distinct from old.ref_qty or new.name <> old.name then raise exception 'released_fixed'; end if;
    elsif new.issued <> old.issued then raise exception 'not_released';
    end if;
    if new.issued <> old.issued and (to_jsonb(new) - 'issued') = (to_jsonb(old) - 'issued') then return new; end if;   -- issuing: in the ownership history
  end if;
  insert into item_definition_history (def_id, actor, old, new)
    values (new.id, current_setting('pixel.actor', true), case when tg_op = 'UPDATE' then to_jsonb(old) end, to_jsonb(new));
  return new;
end $$;
create trigger item_def_guard before insert or update or delete on pixel.item_definitions for each row execute function pixel.item_def_guard();

-- ---------- copies ----------
create table pixel.item_instances (
  id             bigint generated always as identity primary key,
  def_id         text not null references pixel.item_definitions(id),
  serial         integer check (serial > 0),                   -- LTD: #007/050; other rarities: null
  owner_id       bigint not null references public.players(id),-- also while in a room or for sale; the last owner if removed
  location       text not null default 'inventory' check (location in ('inventory', 'room', 'listing', 'removed')),
  room           text, x smallint, y smallint, rot smallint,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  removed_at     timestamptz,
  removed_reason text,
  unique (def_id, serial),                                     -- an LTD serial exists once per type, forever
  check ((location = 'room') = (room is not null and x is not null and y is not null)),
  check ((location = 'removed') = (removed_at is not null))
);
create index item_instances_owner on pixel.item_instances (owner_id) where location <> 'removed';
create index item_instances_def on pixel.item_instances (def_id) where location <> 'removed';
create index item_instances_room on pixel.item_instances (room) where location = 'room';

-- a copy's identity (type, serial) never changes; a removed copy never comes back; an LTD copy always has a serial
-- inside its edition, others never; copies are never deleted
create or replace function pixel.item_instance_guard() returns trigger language plpgsql set search_path = pixel, pg_temp as $$
declare d item_definitions;
begin
  if tg_op = 'DELETE' then raise exception 'append_only'; end if;
  if tg_op = 'UPDATE' and (new.def_id <> old.def_id or new.serial is distinct from old.serial) then raise exception 'item_identity_fixed'; end if;
  if tg_op = 'UPDATE' and old.location = 'removed' then raise exception 'item_removed'; end if;
  select * into d from item_definitions where id = new.def_id;
  if d.released_at is null then raise exception 'not_released'; end if;
  if d.rarity = 'ltd' and (new.serial is null or new.serial > d.max_edition or new.serial > d.issued) then raise exception 'bad_serial'; end if;
  if d.rarity <> 'ltd' and new.serial is not null then raise exception 'bad_serial'; end if;
  new.updated_at := now();
  return new;
end $$;
create trigger item_instance_guard before insert or update or delete on pixel.item_instances for each row execute function pixel.item_instance_guard();

-- ---------- ownership history: every owner change ----------
create table pixel.item_ownership_history (
  id          bigint generated always as identity primary key,
  instance_id bigint not null references pixel.item_instances(id),
  from_id     bigint references public.players(id),           -- null = issued by the game
  to_id       bigint references public.players(id),           -- null = removed for good
  kind        text not null check (kind in ('issue', 'gift', 'admin', 'trade', 'remove')),
  price       integer check (price >= 0),                     -- coins, only for a trade (stage 5)
  ref         text not null unique,                           -- idempotency: a retried request finds its own row
  at          timestamptz not null default now()
);
create index item_ownership_history_instance on pixel.item_ownership_history (instance_id, at);

create or replace function pixel.append_only() returns trigger language plpgsql set search_path = pixel, pg_temp as $$
begin raise exception 'append_only'; end $$;
create trigger item_ownership_history_ro before update or delete on pixel.item_ownership_history for each row execute function pixel.append_only();
create trigger economy_audit_log_ro before update or delete on pixel.economy_audit_log for each row execute function pixel.append_only();
create trigger item_definition_history_ro before update or delete on pixel.item_definition_history for each row execute function pixel.append_only();
-- (TRUNCATE skips row triggers, so it is blocked separately)
create trigger item_ownership_history_nt before truncate on pixel.item_ownership_history execute function pixel.append_only();
create trigger economy_audit_log_nt before truncate on pixel.economy_audit_log execute function pixel.append_only();
create trigger item_definition_history_nt before truncate on pixel.item_definition_history execute function pixel.append_only();
create trigger item_instances_nt before truncate on pixel.item_instances execute function pixel.append_only();

-- ---------- helpers ----------
-- checks an admin's permission and a reason; returns the admin's name for the log
create or replace function pixel.staff_check(p_actor bigint, p_perm text, p_reason text) returns text
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text;
begin
  if p_reason is null or char_length(btrim(p_reason)) < 3 then raise exception 'reason_required'; end if;
  select name into n from public.players where id = p_actor;
  if n is null or not exists (select 1 from staff_permissions where player_id = p_actor and perm = p_perm) then raise exception 'no_permission'; end if;
  perform set_config('pixel.actor', n, true);
  return n;
end $$;

-- Errors (raised): no_item, not_released, edition_full, not_owner, item_busy, item_removed, no_player, same_owner,
-- no_permission, reason_required, edition_fixed, rarity_fixed, release_fixed, released_fixed, bad_def, ref_used.

-- ---------- admin: permissions ----------
create or replace function pixel.staff_grant(p_actor bigint, p_reason text, p_player bigint, p_perm text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text;
begin
  n := staff_check(p_actor, 'staff_admin', p_reason);
  if not exists (select 1 from public.players where id = p_player) then raise exception 'no_player'; end if;
  insert into staff_permissions (player_id, perm, granted_by) values (p_player, p_perm, p_actor) on conflict do nothing;
  if not found then return false; end if;
  insert into economy_audit_log (actor_id, actor_name, action, reason, player_id, new) values (p_actor, n, 'staff_grant', p_reason, p_player, jsonb_build_object('perm', p_perm));
  return true;
end $$;
create or replace function pixel.staff_revoke(p_actor bigint, p_reason text, p_player bigint, p_perm text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text;
begin
  n := staff_check(p_actor, 'staff_admin', p_reason);
  delete from staff_permissions where player_id = p_player and perm = p_perm;
  if not found then return false; end if;
  insert into economy_audit_log (actor_id, actor_name, action, reason, player_id, old) values (p_actor, n, 'staff_revoke', p_reason, p_player, jsonb_build_object('perm', p_perm));
  return true;
end $$;

-- ---------- admin: item types ----------
create or replace function pixel.item_define(p_actor bigint, p_reason text, p_id text, p_name text, p_rarity text,
  p_release_price integer, p_max integer, p_ref_price integer, p_ref_qty integer) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; d item_definitions;
begin
  n := staff_check(p_actor, 'item_define', p_reason);
  insert into item_definitions (id, name, rarity, release_price, max_edition, ref_price, ref_qty)
    values (p_id, p_name, p_rarity, p_release_price, p_max, p_ref_price, p_ref_qty) returning * into d;
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, new) values (p_actor, n, 'define', p_reason, p_id, to_jsonb(d));
  return true;
exception when unique_violation then raise exception 'exists';
          when check_violation then raise exception 'bad_def';
end $$;

-- change a draft (not released yet)
create or replace function pixel.item_update_draft(p_actor bigint, p_reason text, p_id text, p_name text,
  p_release_price integer, p_max integer, p_ref_price integer, p_ref_qty integer) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; o item_definitions; d item_definitions;
begin
  n := staff_check(p_actor, 'item_define', p_reason);
  select * into o from item_definitions where id = p_id for update;
  if not found then raise exception 'no_item'; end if;
  if o.released_at is not null then raise exception 'released_fixed'; end if;
  update item_definitions set name = p_name, release_price = p_release_price, max_edition = p_max, ref_price = p_ref_price, ref_qty = p_ref_qty
    where id = p_id returning * into d;
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, old, new) values (p_actor, n, 'update_draft', p_reason, p_id, to_jsonb(o), to_jsonb(d));
  return true;
exception when check_violation then raise exception 'bad_def';
end $$;

-- release: from now on copies can be issued; the type (and an LTD's edition) is locked for good
create or replace function pixel.item_release(p_actor bigint, p_reason text, p_id text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; o item_definitions; d item_definitions;
begin
  n := staff_check(p_actor, 'item_release', p_reason);
  select * into o from item_definitions where id = p_id for update;
  if not found then raise exception 'no_item'; end if;
  if o.released_at is not null then raise exception 'release_fixed'; end if;
  update item_definitions set released_at = now() where id = p_id returning * into d;
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, old, new) values (p_actor, n, 'release', p_reason, p_id, to_jsonb(o), to_jsonb(d));
  return true;
end $$;

-- ---------- copies ----------
-- one new copy to a player (admin). LTD: next serial, never past the edition. Same ref again = the same copy.
create or replace function pixel.item_issue(p_actor bigint, p_reason text, p_def text, p_owner bigint, p_ref text) returns json
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; d item_definitions; iid bigint; ser integer; prev bigint;
begin
  n := staff_check(p_actor, 'item_issue', p_reason);
  select * into d from item_definitions where id = p_def for update;   -- one issue at a time per type
  if not found then raise exception 'no_item'; end if;
  -- (after the lock: a parallel retry of the same request waits here and then finds the first one's row)
  select h.instance_id into prev from item_ownership_history h join item_instances i on i.id = h.instance_id
    where h.ref = p_ref and h.kind = 'issue' and h.to_id = p_owner and i.def_id = p_def;
  if found then return (select json_build_object('id', id, 'serial', serial) from item_instances where id = prev); end if;
  if exists (select 1 from item_ownership_history where ref = p_ref) then raise exception 'ref_used'; end if;   -- same ref, a different request
  if d.released_at is null or d.released_at > now() then raise exception 'not_released'; end if;
  if not exists (select 1 from public.players where id = p_owner) then raise exception 'no_player'; end if;
  if d.max_edition is not null and d.issued >= d.max_edition then raise exception 'edition_full'; end if;
  update item_definitions set issued = issued + 1 where id = p_def returning case when rarity = 'ltd' then issued end into ser;
  insert into item_instances (def_id, serial, owner_id) values (p_def, ser, p_owner) returning id into iid;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (iid, null, p_owner, 'issue', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, new, ref)
    values (p_actor, n, 'issue', p_reason, p_def, iid, p_owner, jsonb_build_object('serial', ser, 'owner', p_owner, 'issued', d.issued + 1), p_ref);
  return json_build_object('id', iid, 'serial', ser);
end $$;

-- move a copy from one player to another (admin), only from the inventory
create or replace function pixel.item_admin_transfer(p_actor bigint, p_reason text, p_item bigint, p_from bigint, p_to bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_transfer', p_reason);
  select * into it from item_instances where id = p_item for update;
  if exists (select 1 from item_ownership_history where ref = p_ref) then return null; end if;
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
  return true;
end $$;

-- remove a copy for good (admin). It stays in the registry as removed; its serial is never given out again.
create or replace function pixel.item_remove(p_actor bigint, p_reason text, p_item bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_remove', p_reason);
  select * into it from item_instances where id = p_item for update;
  if exists (select 1 from item_ownership_history where ref = p_ref) then return null; end if;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  update item_instances set location = 'removed', room = null, x = null, y = null, rot = null, removed_at = now(), removed_reason = p_reason where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, it.owner_id, null, 'remove', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, old, new, ref)
    values (p_actor, n, 'remove', p_reason, it.def_id, p_item, it.owner_id, jsonb_build_object('location', it.location, 'room', it.room), jsonb_build_object('location', 'removed'), p_ref);
  return true;
end $$;

-- ---------- player actions (the server checks who the player is) ----------
-- a player gives their copy to another player, only from the inventory
create or replace function pixel.item_gift(p_item bigint, p_from bigint, p_to bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare it item_instances; n text;
begin
  select * into it from item_instances where id = p_item for update;
  if exists (select 1 from item_ownership_history where ref = p_ref) then return null; end if;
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
  return true;
end $$;

-- put a copy into a room or move it there; it stays the owner's. Not while it is for sale.
create or replace function pixel.item_place(p_item bigint, p_owner bigint, p_room text, p_x smallint, p_y smallint, p_rot smallint) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare it item_instances;
begin
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_owner then raise exception 'not_owner'; end if;
  if it.location not in ('inventory', 'room') then raise exception 'item_busy'; end if;
  update item_instances set location = 'room', room = p_room, x = p_x, y = p_y, rot = coalesce(p_rot, 0) where id = p_item;
  return true;
end $$;

-- take a copy from a room back into the owner's inventory
create or replace function pixel.item_pickup(p_item bigint, p_owner bigint) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare it item_instances;
begin
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_owner then raise exception 'not_owner'; end if;
  if it.location <> 'room' then raise exception 'item_busy'; end if;
  update item_instances set location = 'inventory', room = null, x = null, y = null, rot = null where id = p_item;
  return true;
end $$;

-- the audit log for an admin with audit_read
create or replace function pixel.audit_read(p_actor bigint, p_limit integer) returns setof pixel.economy_audit_log
language plpgsql security definer set search_path = pixel, pg_temp as $$
begin
  if not exists (select 1 from staff_permissions where player_id = p_actor and perm = 'audit_read') then raise exception 'no_permission'; end if;
  return query select * from economy_audit_log order by id desc limit least(greatest(coalesce(p_limit, 100), 1), 1000);
end $$;

-- ---------- registry numbers (RARE and LTD only; COMMON is never part of any market number) ----------
-- issued = ever made, circulating = not removed, removed = gone for good, unissued = LTD copies never made (owned by nobody)
create or replace view pixel.item_stats with (security_invoker = true) as
select d.id as def_id, d.name, d.rarity, d.released_at, d.release_price, d.max_edition, d.issued,
  case when d.max_edition is not null then d.max_edition - d.issued end              as unissued,
  count(i.id) filter (where i.location <> 'removed')                                as circulating,
  count(i.id) filter (where i.location = 'removed')                                 as removed,
  count(distinct i.owner_id) filter (where i.location <> 'removed')                 as owners,
  count(i.id) filter (where i.location = 'listing')                                 as on_sale,
  count(i.id) filter (where i.location = 'room')                                    as in_rooms,
  coalesce((select max(c) from (select count(*) c from pixel.item_instances j where j.def_id = d.id and j.location <> 'removed' group by j.owner_id) t), 0) as top_holder
from pixel.item_definitions d left join pixel.item_instances i on i.def_id = d.id
where d.rarity <> 'common'
group by d.id;

-- ---------- access ----------
alter table pixel.staff_permissions enable row level security;
alter table pixel.economy_audit_log enable row level security;
alter table pixel.item_definitions enable row level security;
alter table pixel.item_definition_history enable row level security;
alter table pixel.item_instances enable row level security;
alter table pixel.item_ownership_history enable row level security;
revoke all on all tables in schema pixel from public, anon, authenticated, service_role;
revoke all on all functions in schema pixel from public, anon, authenticated, service_role;
revoke all on all sequences in schema pixel from public, anon, authenticated, service_role;
-- the server reads everything except the audit log (only through audit_read) and changes nothing directly
grant select on pixel.item_definitions, pixel.item_instances, pixel.item_ownership_history, pixel.item_stats, pixel.staff_permissions to service_role;
grant execute on function
  pixel.staff_grant(bigint, text, bigint, text), pixel.staff_revoke(bigint, text, bigint, text),
  pixel.item_define(bigint, text, text, text, text, integer, integer, integer, integer),
  pixel.item_update_draft(bigint, text, text, text, integer, integer, integer, integer),
  pixel.item_release(bigint, text, text), pixel.item_issue(bigint, text, text, bigint, text),
  pixel.item_admin_transfer(bigint, text, bigint, bigint, bigint, text), pixel.item_remove(bigint, text, bigint, text),
  pixel.item_gift(bigint, bigint, bigint, text), pixel.item_place(bigint, bigint, text, smallint, smallint, smallint),
  pixel.item_pickup(bigint, bigint), pixel.audit_read(bigint, integer)
to service_role;
-- (pixel.staff_check, the trigger functions and append_only are internal: no one but the owner calls them)
