-- 011: Rare Market 2.0, work package 1 hardening. Only changes function bodies and adds a read-only check; no data changes.
-- 1. An admin cannot grant or revoke their OWN permissions (self_grant). Only another admin with staff_admin, or the
--    database owner by hand in the SQL editor, can change someone's permissions.
-- 2. Significant actions (permissions, issuing, transfers, removals) need a reason of at least 10 characters.
-- 3. Removing an item locks its open listing BEFORE the item (same order as buying and cancelling: listing, then item),
--    so an admin removal and a purchase at the same moment cannot deadlock; one of them simply waits for the other.
-- 4. pixel.economy_check(): read-only integrity report for the database owner (not callable by the game server).

create or replace function pixel.staff_check(p_actor bigint, p_perm text, p_reason text) returns text
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text;
begin
  if p_reason is null or char_length(btrim(p_reason)) < 3 then raise exception 'reason_required'; end if;
  if p_perm in ('staff_admin', 'item_issue', 'item_transfer', 'item_remove') and char_length(btrim(p_reason)) < 10 then raise exception 'reason_too_short'; end if;
  select name into n from public.players where id = p_actor;
  if n is null or not exists (select 1 from staff_permissions where player_id = p_actor and perm = p_perm) then raise exception 'no_permission'; end if;
  perform set_config('pixel.actor', n, true);
  return n;
end $$;

create or replace function pixel.staff_grant(p_actor bigint, p_reason text, p_player bigint, p_perm text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text;
begin
  n := staff_check(p_actor, 'staff_admin', p_reason);
  if p_player = p_actor then raise exception 'self_grant'; end if;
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
  if p_player = p_actor then raise exception 'self_grant'; end if;
  delete from staff_permissions where player_id = p_player and perm = p_perm;
  if not found then return false; end if;
  insert into economy_audit_log (actor_id, actor_name, action, reason, player_id, old) values (p_actor, n, 'staff_revoke', p_reason, p_player, jsonb_build_object('perm', p_perm));
  return true;
end $$;

create or replace function pixel.item_remove(p_actor bigint, p_reason text, p_item bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_remove', p_reason);
  if ref_claim(p_ref, p_actor, 'item_remove', jsonb_build_object('item', p_item)) is not null then return null; end if;
  perform 1 from listings where item_id = p_item and status = 'open' for update;      -- listing first (see 3. above)
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  update listings set status = 'cancelled', closed_at = now() where item_id = p_item and status = 'open';
  update item_instances set location = 'removed', room = null, x = null, y = null, rot = null, removed_at = now(), removed_reason = p_reason where id = p_item;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, ref) values (p_item, it.owner_id, null, 'remove', p_ref);
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, player_id, old, new, ref)
    values (p_actor, n, 'remove', p_reason, it.def_id, p_item, it.owner_id, jsonb_build_object('location', it.location, 'room', it.room), jsonb_build_object('location', 'removed'), p_ref);
  perform ref_done(p_ref, 'true'::jsonb);
  return true;
end $$;

-- read-only integrity report: every row should say ok = true
create or replace function pixel.economy_check() returns table (tarkistus text, ok boolean, tieto text)
language sql stable security definer set search_path = pixel, pg_temp as $$
  select 'lompakko = kirjanpidon summa', not exists (select 1 from wallets w where w.balance <> coalesce((select sum(delta) from coin_ledger c where c.player_id = w.player_id), 0)),
         (select count(*) || ' lompakkoa' from wallets)
  union all
  select 'kirjanpidon rivit ilman lompakkoa', not exists (select 1 from coin_ledger c where not exists (select 1 from wallets w where w.player_id = c.player_id)), ''
  union all
  select 'ei negatiivisia saldoja', not exists (select 1 from wallets where balance < 0), coalesce((select min(balance)::text from wallets), '-')
  union all
  select 'aloitussaldo enintään kerran per tili', not exists (select player_id from coin_ledger where reason = 'start' group by player_id having count(*) > 1), (select count(*) || ' aloitusta' from coin_ledger where reason = 'start')
  union all
  select 'kolikot: aloitukset − palkkiot = saldot yhteensä',
         (select coalesce(sum(delta), 0) from coin_ledger where reason = 'start') - (select coalesce(sum(fee), 0) from listings where status = 'sold') = (select coalesce(sum(balance), 0) from wallets),
         (select coalesce(sum(balance), 0) || ' kolikkoa, palkkioina poistunut ' || (select coalesce(sum(fee), 0) from listings where status = 'sold') from wallets)
  union all
  select 'LTD: jaettu ≤ painos', not exists (select 1 from item_definitions where max_edition is not null and issued > max_edition), (select count(*) || ' LTD-tyyppiä' from item_definitions where rarity = 'ltd')
  union all
  select 'LTD: kappaleita = jaettu', not exists (select 1 from item_definitions d where (select count(*) from item_instances i where i.def_id = d.id) <> d.issued), ''
  union all
  select 'LTD: sarjanumerot 1..jaettu ilman aukkoja', not exists (select 1 from item_definitions d where d.rarity = 'ltd' and
         (select count(distinct serial) from item_instances i where i.def_id = d.id and i.serial between 1 and d.issued) <> d.issued), ''
  union all
  select 'avoin ilmoitus ⇔ esine myynnissä', not exists (select 1 from listings l join item_instances i on i.id = l.item_id where l.status = 'open' and (i.location <> 'listing' or i.owner_id <> l.seller_id))
         and not exists (select 1 from item_instances i where i.location = 'listing' and not exists (select 1 from listings l where l.item_id = i.id and l.status = 'open')),
         (select count(*) || ' avointa' from listings where status = 'open')
  union all
  select 'omistaja = viimeisin omistushistoria', not exists (select 1 from item_instances i where i.location <> 'removed' and i.owner_id is distinct from
         (select h.to_id from item_ownership_history h where h.instance_id = i.id order by h.id desc limit 1)), (select count(*) || ' kappaletta' from item_instances)
  union all
  select 'kauppa: ostajan veloitus = hinta, myyjän tulo = hinta − palkkio', not exists (select 1 from listings l where l.status = 'sold' and (
         coalesce((select -sum(delta) from coin_ledger c where c.listing_id = l.id and c.reason = 'purchase'), -1) <> l.price or
         coalesce((select sum(delta) from coin_ledger c where c.listing_id = l.id and c.reason = 'sale'), -1) <> l.price - l.fee)), (select count(*) || ' kauppaa' from listings where status = 'sold');
$$;
revoke all on function pixel.economy_check() from public, anon, authenticated, service_role, pixel_server;
