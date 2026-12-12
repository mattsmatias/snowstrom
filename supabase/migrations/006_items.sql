-- 006: item ownership registry (Rare Market, stage 1).
-- Every copy of a furniture item is one row in item_instances: who owns it and where it is (inventory, a room, a sale
-- reservation, or removed for good). One row per copy, so a copy can never be counted twice (inventory + room).
-- Ownership changes only through the functions below (called by the game server with the service key). Each change
-- is locked row by row, written to the ownership history and is idempotent through its reference (same ref twice = once).
-- Nothing here deletes or changes existing player data.

-- ---------- item types ----------
create table public.item_definitions (
  id            text primary key check (id ~ '^[a-z0-9_]{2,40}$'),
  name          text not null check (char_length(name) between 1 and 60),
  rarity        text not null check (rarity in ('common', 'rare', 'ltd')),
  released_at   timestamptz,                                   -- null = not released yet: no copies can be issued
  release_price integer check (release_price >= 0),            -- original price in the game's coins
  max_edition   integer check (max_edition > 0),               -- LTD only: the edition size (e.g. 50)
  issued        integer not null default 0 check (issued >= 0),-- copies ever issued; also the LTD serial counter (never goes down)
  ref_price     integer check (ref_price > 0),                 -- reference price and quantity for the value estimate (stage 4)
  ref_qty       integer check (ref_qty > 0),
  created_at    timestamptz not null default now(),
  check ((rarity = 'ltd') = (max_edition is not null)),        -- an LTD always has an edition size, other rarities never
  check (max_edition is null or issued <= max_edition)
);

-- every change of an item type, kept for good (who, when, before and after)
create table public.item_definition_history (
  id      bigint generated always as identity primary key,
  def_id  text not null references public.item_definitions(id),
  at      timestamptz not null default now(),
  actor   text,
  old     jsonb,
  new     jsonb not null
);

-- rules for changing a type after the fact: rarity is fixed once copies exist, an LTD edition never grows after
-- release and never drops below the copies issued, the issued counter never goes down (serials are never reused)
create or replace function public.item_def_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.id <> old.id then raise exception 'item_id_fixed'; end if;
    if new.rarity <> old.rarity and old.issued > 0 then raise exception 'rarity_fixed'; end if;
    if new.issued < old.issued then raise exception 'issued_never_drops'; end if;
    if old.rarity = 'ltd' and old.released_at is not null and new.max_edition > old.max_edition then raise exception 'edition_fixed'; end if;
    if old.released_at is not null and new.released_at is distinct from old.released_at then raise exception 'release_fixed'; end if;
  end if;
  if tg_op = 'UPDATE' and (to_jsonb(new) - 'issued') = (to_jsonb(old) - 'issued') then return new; end if;   -- issuing a copy is in the ownership history
  insert into item_definition_history (def_id, actor, old, new)
    values (new.id, current_setting('items.actor', true), case when tg_op = 'UPDATE' then to_jsonb(old) end, to_jsonb(new));
  return new;
end $$;
create trigger item_def_guard after insert or update on public.item_definitions for each row execute function public.item_def_guard();
-- (AFTER: the checks raise before commit either way; the history row sees the final values)

-- ---------- copies ----------
create table public.item_instances (
  id             bigint generated always as identity primary key,
  def_id         text not null references public.item_definitions(id),
  serial         integer check (serial > 0),                   -- LTD: #007/050; other rarities: null
  owner_id       bigint not null references public.players(id),-- the owner (also while in a room or for sale; the last owner if removed)
  location       text not null default 'inventory' check (location in ('inventory', 'room', 'listing', 'removed')),
  room           text, x smallint, y smallint, rot smallint,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  removed_at     timestamptz,
  removed_reason text,
  unique (def_id, serial),                                     -- an LTD serial exists once per item type, forever
  check ((location = 'room') = (room is not null and x is not null and y is not null)),
  check ((location = 'removed') = (removed_at is not null))
);
create index item_instances_owner on public.item_instances (owner_id) where location <> 'removed';
create index item_instances_def on public.item_instances (def_id) where location <> 'removed';
create index item_instances_room on public.item_instances (room) where location = 'room';

-- an LTD copy always has a serial within its edition, other copies never have one; copies change type never
create or replace function public.item_instance_guard() returns trigger language plpgsql set search_path = public as $$
declare d item_definitions;
begin
  if tg_op = 'UPDATE' and (new.def_id <> old.def_id or new.serial is distinct from old.serial) then raise exception 'item_identity_fixed'; end if;
  if tg_op = 'UPDATE' and old.location = 'removed' then raise exception 'item_removed'; end if;
  select * into d from item_definitions where id = new.def_id;
  if d.rarity = 'ltd' and (new.serial is null or new.serial > d.max_edition) then raise exception 'bad_serial'; end if;
  if d.rarity <> 'ltd' and new.serial is not null then raise exception 'bad_serial'; end if;
  new.updated_at := now();
  return new;
end $$;
create trigger item_instance_guard before insert or update on public.item_instances for each row execute function public.item_instance_guard();

-- ---------- ownership history: every owner change, never edited ----------
create table public.item_ownership_history (
  id          bigint generated always as identity primary key,
  instance_id bigint not null references public.item_instances(id),
  from_id     bigint references public.players(id),            -- null = issued by the game
  to_id       bigint references public.players(id),            -- null = removed for good
  kind        text not null check (kind in ('issue', 'gift', 'admin', 'trade', 'remove')),
  price       integer check (price >= 0),                      -- coins, only for a trade with a price (stage 5)
  ref         text not null unique,                            -- idempotency: a retried request finds its own row
  at          timestamptz not null default now()
);
create index item_ownership_history_instance on public.item_ownership_history (instance_id, at);

-- ---------- economy audit log: everything an admin or the economy does ----------
create table public.economy_audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor       text,                                            -- account name, or 'system'
  action      text not null,
  def_id      text references public.item_definitions(id),
  instance_id bigint references public.item_instances(id),
  player_id   bigint references public.players(id),
  detail      jsonb not null default '{}'::jsonb
);
create index economy_audit_log_at on public.economy_audit_log (at);

-- history and audit rows are never changed or deleted
create or replace function public.append_only() returns trigger language plpgsql as $$
begin raise exception 'append_only'; end $$;
create trigger item_ownership_history_ro before update or delete on public.item_ownership_history for each row execute function public.append_only();
create trigger economy_audit_log_ro before update or delete on public.economy_audit_log for each row execute function public.append_only();
create trigger item_definition_history_ro before update or delete on public.item_definition_history for each row execute function public.append_only();

-- ---------- functions (the only way copies change) ----------
-- Errors (raised): no_item, not_released, edition_full, not_owner, item_busy, item_removed, no_player, same_owner, bad_kind.

-- a new item type, not released yet (admin)
create or replace function public.item_define(p_id text, p_name text, p_rarity text, p_release_price integer, p_max integer, p_ref_price integer, p_ref_qty integer, p_actor text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform set_config('items.actor', coalesce(p_actor, 'system'), true);
  insert into item_definitions (id, name, rarity, release_price, max_edition, ref_price, ref_qty) values (p_id, p_name, p_rarity, p_release_price, p_max, p_ref_price, p_ref_qty);
  insert into economy_audit_log (actor, action, def_id, detail) values (coalesce(p_actor, 'system'), 'define', p_id,
    json_build_object('rarity', p_rarity, 'max', p_max, 'release_price', p_release_price, 'ref_price', p_ref_price, 'ref_qty', p_ref_qty)::jsonb);
  return true;
end $$;

-- release a type: from now on copies can be issued. The release time is then fixed.
create or replace function public.item_release(p_id text, p_actor text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform set_config('items.actor', coalesce(p_actor, 'system'), true);
  update item_definitions set released_at = now() where id = p_id and released_at is null;
  if not found then
    if exists (select 1 from item_definitions where id = p_id) then raise exception 'release_fixed'; end if;
    raise exception 'no_item';
  end if;
  insert into economy_audit_log (actor, action, def_id) values (coalesce(p_actor, 'system'), 'release', p_id);
  return true;
end $$;

-- issue one new copy to a player. LTD: takes the next serial; never past the edition. Returns {id, serial};
-- a retried request (same ref) returns the copy it already made.
create or replace function public.item_issue(p_def text, p_owner bigint, p_ref text, p_actor text)
returns json language plpgsql security definer set search_path = public as $$
declare d item_definitions; iid bigint; ser integer;
begin
  select instance_id into iid from item_ownership_history where ref = p_ref and kind = 'issue';
  if found then return (select json_build_object('id', id, 'serial', serial) from item_instances where id = iid); end if;
  select * into d from item_definitions where id = p_def for update;      -- one issue at a time per type
  if not found then raise exception 'no_item'; end if;
  if d.released_at is null or d.released_at > now() then raise exception 'not_released'; end if;
  if not exists (select 1 from players where id = p_owner) then raise exception 'no_player'; end if;
  if d.max_edition is not null and d.issued >= d.max_edition then raise exception 'edition_full'; end if;
  perform set_config('items.actor', coalesce(p_actor, 'system'), true);
  update item_definitions set issued = issued + 1 where id = p_def returning case when rarity = 'ltd' then issued end into ser;
  insert into item_instances (def_id, serial, owner_id) values (p_def, ser, p_owner) returning id into iid;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (iid, null, p_owner, 'issue', p_ref);
  insert into economy_audit_log (actor, action, def_id, instance_id, player_id, detail)
    values (coalesce(p_actor, 'system'), 'issue', p_def, iid, p_owner, json_build_object('serial', ser, 'ref', p_ref)::jsonb);
  return json_build_object('id', iid, 'serial', ser);
end $$;

-- give a copy to another player (gift, or an admin move). Only from the inventory: a copy in a room or for sale
-- cannot move. Returns true, or null for a retried request.
create or replace function public.item_transfer(p_item bigint, p_from bigint, p_to bigint, p_kind text, p_ref text, p_actor text)
returns boolean language plpgsql security definer set search_path = public as $$
declare it item_instances;
begin
  if p_kind not in ('gift', 'admin') then raise exception 'bad_kind'; end if;
  if exists (select 1 from item_ownership_history where ref = p_ref) then return null; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_from then raise exception 'not_owner'; end if;
  if it.location <> 'inventory' then raise exception 'item_busy'; end if;
  if p_to = p_from then raise exception 'same_owner'; end if;
  if not exists (select 1 from players where id = p_to) then raise exception 'no_player'; end if;
  update item_instances set owner_id = p_to where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, p_from, p_to, p_kind, p_ref);
  insert into economy_audit_log (actor, action, def_id, instance_id, player_id, detail)
    values (coalesce(p_actor, 'system'), 'transfer_' || p_kind, it.def_id, p_item, p_to, json_build_object('from', p_from, 'ref', p_ref)::jsonb);
  return true;
end $$;

-- put a copy into a room (or move it within one). The copy stays the owner's. Not while it is for sale.
create or replace function public.item_place(p_item bigint, p_owner bigint, p_room text, p_x smallint, p_y smallint, p_rot smallint)
returns boolean language plpgsql security definer set search_path = public as $$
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
create or replace function public.item_pickup(p_item bigint, p_owner bigint)
returns boolean language plpgsql security definer set search_path = public as $$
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

-- remove a copy for good (admin). It stays in the registry as removed; its LTD serial is never given out again.
create or replace function public.item_remove(p_item bigint, p_reason text, p_ref text, p_actor text)
returns boolean language plpgsql security definer set search_path = public as $$
declare it item_instances;
begin
  if exists (select 1 from item_ownership_history where ref = p_ref) then return null; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  update item_instances set location = 'removed', room = null, x = null, y = null, rot = null, removed_at = now(), removed_reason = p_reason where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, it.owner_id, null, 'remove', p_ref);
  insert into economy_audit_log (actor, action, def_id, instance_id, player_id, detail)
    values (coalesce(p_actor, 'system'), 'remove', it.def_id, p_item, it.owner_id, json_build_object('reason', p_reason, 'ref', p_ref, 'was', it.location)::jsonb);
  return true;
end $$;

-- ---------- registry numbers (RARE and LTD only; COMMON is left out of every market number) ----------
-- issued = ever made, circulating = not removed, removed = gone for good. Copies of banned or inactive players count.
create or replace view public.item_stats with (security_invoker = true) as
select d.id as def_id, d.name, d.rarity, d.released_at, d.release_price, d.max_edition, d.issued,
  count(i.id) filter (where i.location <> 'removed')                         as circulating,
  count(i.id) filter (where i.location = 'removed')                          as removed,
  count(distinct i.owner_id) filter (where i.location <> 'removed')          as owners,
  count(i.id) filter (where i.location = 'listing')                          as on_sale,
  count(i.id) filter (where i.location = 'room')                             as in_rooms,
  coalesce((select max(c) from (select count(*) c from item_instances j where j.def_id = d.id and j.location <> 'removed' group by j.owner_id) t), 0) as top_holder
from item_definitions d left join item_instances i on i.def_id = d.id
where d.rarity <> 'common'
group by d.id;

-- ---------- access: only the game server ----------
alter table public.item_definitions enable row level security;
alter table public.item_definition_history enable row level security;
alter table public.item_instances enable row level security;
alter table public.item_ownership_history enable row level security;
alter table public.economy_audit_log enable row level security;
revoke all on public.item_definitions, public.item_definition_history, public.item_instances, public.item_ownership_history, public.economy_audit_log, public.item_stats from public, anon, authenticated;
-- (003 grants every new table to service_role by default: take back what must go through the functions)
revoke delete on public.item_definitions from service_role;
revoke insert, update, delete on public.item_definition_history, public.item_instances, public.item_ownership_history from service_role;
revoke update, delete on public.economy_audit_log from service_role;
grant select, insert, update on public.item_definitions to service_role;
grant select on public.item_definition_history, public.item_stats to service_role;
grant select on public.item_instances, public.item_ownership_history to service_role;   -- copies change only through the functions
grant select, insert on public.economy_audit_log to service_role;
revoke all on function public.item_issue(text, bigint, text, text) from public, anon, authenticated;
revoke all on function public.item_transfer(bigint, bigint, bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.item_place(bigint, bigint, text, smallint, smallint, smallint) from public, anon, authenticated;
revoke all on function public.item_pickup(bigint, bigint) from public, anon, authenticated;
revoke all on function public.item_remove(bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.item_define(text, text, text, integer, integer, integer, integer, text) from public, anon, authenticated;
revoke all on function public.item_release(text, text) from public, anon, authenticated;
grant execute on function public.item_define(text, text, text, integer, integer, integer, integer, text) to service_role;
grant execute on function public.item_release(text, text) to service_role;
grant execute on function public.item_issue(text, bigint, text, text) to service_role;
grant execute on function public.item_transfer(bigint, bigint, bigint, text, text, text) to service_role;
grant execute on function public.item_place(bigint, bigint, text, smallint, smallint, smallint) to service_role;
grant execute on function public.item_pickup(bigint, bigint) to service_role;
grant execute on function public.item_remove(bigint, text, text, text) to service_role;
