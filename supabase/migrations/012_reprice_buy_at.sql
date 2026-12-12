-- 012: changing the price of an item for sale, and buying only at the price the buyer confirmed.
-- market_reprice: the seller changes the price of their open listing (one step, the item stays for sale; logged).
-- market_buy_at:  like market_buy, but refuses with price_changed if the price is no longer what the buyer saw and
--                 confirmed (a seller raising the price at the same moment cannot make a buyer pay more).
-- Only adds functions; no data changes. market_buy stays for older clients.

create or replace function pixel.market_reprice(p_seller bigint, p_listing bigint, p_price integer) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare l listings; n text; it item_instances;
begin
  if coalesce(setting('market_on'), 0) <> 1 then raise exception 'market_closed'; end if;
  if p_price is null or p_price < 1 or p_price > coalesce(setting('max_price'), 1000000) then raise exception 'bad_price'; end if;
  select * into l from listings where id = p_listing for update;
  if not found then raise exception 'no_listing'; end if;
  if l.seller_id <> p_seller then raise exception 'not_owner'; end if;
  if l.status <> 'open' then raise exception 'listing_closed'; end if;
  if l.price = p_price then return false; end if;
  select * into it from item_instances where id = l.item_id;
  update listings set price = p_price where id = p_listing;
  select name into n from public.players where id = p_seller;
  insert into economy_audit_log (actor_id, actor_name, action, def_id, instance_id, player_id, old, new, ref)
    values (p_seller, n, 'market_reprice', it.def_id, l.item_id, p_seller, jsonb_build_object('listing', p_listing, 'price', l.price),
            jsonb_build_object('listing', p_listing, 'price', p_price), 'reprice:' || p_listing || ':' || extract(epoch from clock_timestamp()));
  return true;
end $$;

create or replace function pixel.market_buy_at(p_buyer bigint, p_listing bigint, p_price integer, p_ref text) returns json
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare l listings; it item_instances; nb text; ns text; prev jsonb; v_fee integer; bb integer; sb integer; res jsonb;
begin
  if coalesce(setting('market_on'), 0) <> 1 then raise exception 'market_closed'; end if;
  select name into nb from public.players where id = p_buyer; if nb is null then raise exception 'no_player'; end if;
  prev := ref_claim(p_ref, p_buyer, 'market_buy', jsonb_build_object('listing', p_listing, 'price', p_price));
  if prev is not null then return prev::json; end if;
  select * into l from listings where id = p_listing for update;
  if not found then raise exception 'no_listing'; end if;
  if l.status <> 'open' then raise exception 'listing_closed'; end if;
  if l.seller_id = p_buyer then raise exception 'own_listing'; end if;
  if l.price <> p_price then raise exception 'price_changed'; end if;           -- the buyer confirmed another price
  select * into it from item_instances where id = l.item_id for update;
  if it.location <> 'listing' or it.owner_id <> l.seller_id then raise exception 'listing_closed'; end if;
  perform coins_start(p_buyer); perform coins_start(l.seller_id);
  -- both wallets locked in id order (no deadlock between two crossing purchases)
  perform 1 from wallets where player_id in (p_buyer, l.seller_id) order by player_id for update;
  select balance into bb from wallets where player_id = p_buyer;
  if bb < l.price then raise exception 'no_coins'; end if;
  v_fee := (l.price::bigint * coalesce(setting('fee_pct'), 0) / 100)::integer;
  update wallets set balance = balance - l.price, updated_at = now() where player_id = p_buyer returning balance into bb;
  update wallets set balance = balance + (l.price - v_fee), updated_at = now() where player_id = l.seller_id returning balance into sb;
  insert into coin_ledger (player_id, delta, reason, listing_id, balance, ref) values (p_buyer, -l.price, 'purchase', p_listing, bb, p_ref);
  insert into coin_ledger (player_id, delta, reason, listing_id, balance, ref) values (l.seller_id, l.price - v_fee, 'sale', p_listing, sb, 'sale:' || p_listing);
  update item_instances set owner_id = p_buyer, location = 'inventory' where id = l.item_id;
  update listings set status = 'sold', buyer_id = p_buyer, fee = v_fee, closed_at = now() where id = p_listing;
  insert into item_ownership_history (instance_id, from_id, to_id, kind, price, ref) values (l.item_id, l.seller_id, p_buyer, 'trade', l.price, p_ref);
  select name into ns from public.players where id = l.seller_id;
  insert into economy_audit_log (actor_id, actor_name, action, def_id, instance_id, player_id, old, new, ref)
    values (p_buyer, nb, 'market_buy', it.def_id, l.item_id, l.seller_id, jsonb_build_object('owner', l.seller_id, 'seller', ns),
            jsonb_build_object('owner', p_buyer, 'price', l.price, 'fee', v_fee, 'listing', p_listing), p_ref);
  res := jsonb_build_object('item', l.item_id, 'price', l.price, 'fee', v_fee, 'balance', bb);
  perform ref_done(p_ref, res);
  return res::json;
end $$;


revoke all on function pixel.market_reprice(bigint, bigint, integer), pixel.market_buy_at(bigint, bigint, integer, text) from public, anon, authenticated, service_role;
grant execute on function pixel.market_reprice(bigint, bigint, integer), pixel.market_buy_at(bigint, bigint, integer, text) to pixel_server;
