-- 010: Pixeltown coins (Kolikot / Coins) and the player market. Only adds; no coins exist until a player opens the game.
-- Approved economy: start balance 100 once per account, 5 % fee on a sale (the fee leaves the economy), no daily reward,
-- no real money. All numbers are in pixel.economy_settings (change them there; nothing is hard-coded in the server).
-- Coins and items change only inside these functions, in one transaction each, with row locks:
--   coins_start   gives the start balance once (a second call only reads the balance)
--   market_list   puts an item of the seller's inventory up for sale at a price
--   market_cancel takes it back
--   market_buy    buyer pays the price, seller gets price - fee, the item moves to the buyer (history kind 'trade')
-- Every change is written to coin_ledger and economy_audit_log, both append-only. Requests with a ref are bound to
-- actor + action + content (pixel.ref_claim), so a retried request is done once.

-- ---------- settings ----------
create table pixel.economy_settings (
  key        text primary key,
  value      integer not null check (value >= 0),
  note       text,
  updated_at timestamptz not null default now()
);
insert into pixel.economy_settings (key, value, note) values
  ('start_balance', 100, 'coins given once per account'),
  ('fee_pct', 5, 'percent of the price kept by the game on a sale (rounded down)'),
  ('market_on', 1, '1 = players can list and buy, 0 = market closed'),
  ('max_price', 1000000, 'highest allowed price')
on conflict (key) do nothing;

create or replace function pixel.setting(p_key text) returns integer
language sql stable security definer set search_path = pixel, pg_temp as $$
  select value from pixel.economy_settings where key = p_key;
$$;

-- ---------- wallets and the coin ledger ----------
create table pixel.wallets (
  player_id  bigint primary key references public.players(id),
  balance    integer not null check (balance >= 0),
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table pixel.coin_ledger (
  id         bigint generated always as identity primary key,
  player_id  bigint not null references public.players(id),
  delta      integer not null,
  reason     text not null check (reason in ('start', 'purchase', 'sale')),
  listing_id bigint,
  balance    integer not null check (balance >= 0),        -- balance after this row
  ref        text not null,
  at         timestamptz not null default now(),
  unique (player_id, ref)
);
create index coin_ledger_player on pixel.coin_ledger (player_id, id);
create trigger coin_ledger_ro before update or delete on pixel.coin_ledger for each row execute function pixel.append_only();
create trigger coin_ledger_nt before truncate on pixel.coin_ledger execute function pixel.append_only();
create trigger wallets_nt before truncate on pixel.wallets execute function pixel.append_only();

-- ---------- listings ----------
create table pixel.listings (
  id         bigint generated always as identity primary key,
  item_id    bigint not null references pixel.item_instances(id),
  seller_id  bigint not null references public.players(id),
  price      integer not null check (price > 0),
  status     text not null default 'open' check (status in ('open', 'sold', 'cancelled')),
  buyer_id   bigint references public.players(id),
  fee        integer check (fee >= 0),
  created_at timestamptz not null default now(),
  closed_at  timestamptz,
  check ((status = 'open') = (closed_at is null)),
  check ((status = 'sold') = (buyer_id is not null and fee is not null))
);
create unique index listings_one_open on pixel.listings (item_id) where status = 'open';
create index listings_open on pixel.listings (created_at) where status = 'open';
create trigger listings_nt before truncate on pixel.listings execute function pixel.append_only();

-- ---------- functions ----------
-- the start balance, once per account; afterwards only returns the balance
create or replace function pixel.coins_start(p_player bigint) returns integer
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare b integer; s integer := coalesce(setting('start_balance'), 0);
begin
  if not exists (select 1 from public.players where id = p_player) then raise exception 'no_player'; end if;
  insert into wallets (player_id, balance) values (p_player, s) on conflict (player_id) do nothing;
  if found then
    insert into coin_ledger (player_id, delta, reason, balance, ref) values (p_player, s, 'start', s, 'start');
    insert into economy_audit_log (actor_id, actor_name, action, player_id, new, ref)
      values (null, 'game', 'coins_start', p_player, jsonb_build_object('balance', s), 'start:' || p_player);
    return s;
  end if;
  select balance into b from wallets where player_id = p_player;
  return b;
end $$;

create or replace function pixel.market_list(p_seller bigint, p_item bigint, p_price integer, p_ref text) returns bigint
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare it item_instances; n text; lid bigint; prev jsonb;
begin
  if coalesce(setting('market_on'), 0) <> 1 then raise exception 'market_closed'; end if;
  select name into n from public.players where id = p_seller; if n is null then raise exception 'no_player'; end if;
  if p_price is null or p_price < 1 or p_price > coalesce(setting('max_price'), 1000000) then raise exception 'bad_price'; end if;
  prev := ref_claim(p_ref, p_seller, 'market_list', jsonb_build_object('item', p_item, 'price', p_price));
  if prev is not null then return (prev->>'listing')::bigint; end if;
  select * into it from item_instances where id = p_item for update;
  if not found then raise exception 'no_item'; end if;
  if it.location = 'removed' then raise exception 'item_removed'; end if;
  if it.owner_id <> p_seller then raise exception 'not_owner'; end if;
  if it.location <> 'inventory' then raise exception 'item_busy'; end if;
  update item_instances set location = 'listing' where id = p_item;
  insert into listings (item_id, seller_id, price) values (p_item, p_seller, p_price) returning id into lid;
  insert into economy_audit_log (actor_id, actor_name, action, def_id, instance_id, player_id, new, ref)
    values (p_seller, n, 'market_list', it.def_id, p_item, p_seller, jsonb_build_object('listing', lid, 'price', p_price), p_ref);
  perform ref_done(p_ref, jsonb_build_object('listing', lid));
  return lid;
end $$;

create or replace function pixel.market_cancel(p_seller bigint, p_listing bigint) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare l listings; n text; it item_instances;
begin
  select * into l from listings where id = p_listing for update;
  if not found then raise exception 'no_listing'; end if;
  if l.seller_id <> p_seller then raise exception 'not_owner'; end if;
  if l.status <> 'open' then return false; end if;
  select * into it from item_instances where id = l.item_id for update;
  update listings set status = 'cancelled', closed_at = now() where id = p_listing;
  if it.location = 'listing' then update item_instances set location = 'inventory' where id = l.item_id; end if;
  select name into n from public.players where id = p_seller;
  insert into economy_audit_log (actor_id, actor_name, action, def_id, instance_id, player_id, old, ref)
    values (p_seller, n, 'market_cancel', it.def_id, l.item_id, p_seller, jsonb_build_object('listing', p_listing, 'price', l.price), 'cancel:' || p_listing);
  return true;
end $$;

create or replace function pixel.market_buy(p_buyer bigint, p_listing bigint, p_ref text) returns json
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare l listings; it item_instances; nb text; ns text; prev jsonb; v_fee integer; bb integer; sb integer; res jsonb;
begin
  if coalesce(setting('market_on'), 0) <> 1 then raise exception 'market_closed'; end if;
  select name into nb from public.players where id = p_buyer; if nb is null then raise exception 'no_player'; end if;
  prev := ref_claim(p_ref, p_buyer, 'market_buy', jsonb_build_object('listing', p_listing));
  if prev is not null then return prev::json; end if;
  select * into l from listings where id = p_listing for update;
  if not found then raise exception 'no_listing'; end if;
  if l.status <> 'open' then raise exception 'listing_closed'; end if;
  if l.seller_id = p_buyer then raise exception 'own_listing'; end if;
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

-- an admin removing an item also closes its open listing (the item goes nowhere else)
create or replace function pixel.item_remove(p_actor bigint, p_reason text, p_item bigint, p_ref text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; it item_instances;
begin
  n := staff_check(p_actor, 'item_remove', p_reason);
  if ref_claim(p_ref, p_actor, 'item_remove', jsonb_build_object('item', p_item)) is not null then return null; end if;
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

-- ---------- access ----------
alter table pixel.economy_settings enable row level security;
alter table pixel.wallets enable row level security;
alter table pixel.coin_ledger enable row level security;
alter table pixel.listings enable row level security;
revoke all on pixel.economy_settings, pixel.wallets, pixel.coin_ledger, pixel.listings from public, anon, authenticated, service_role;
revoke all on function pixel.setting(text), pixel.coins_start(bigint), pixel.market_list(bigint, bigint, integer, text),
  pixel.market_cancel(bigint, bigint), pixel.market_buy(bigint, bigint, text) from public, anon, authenticated, service_role;
-- the Pixeltown server reads settings, wallets and listings (not the ledger) and changes them only through the functions
grant select on pixel.economy_settings, pixel.wallets, pixel.listings to pixel_server;
create policy pixel_server_read on pixel.economy_settings for select to pixel_server using (true);
create policy pixel_server_read on pixel.wallets for select to pixel_server using (true);
create policy pixel_server_read on pixel.listings for select to pixel_server using (true);
grant execute on function pixel.coins_start(bigint), pixel.market_list(bigint, bigint, integer, text),
  pixel.market_cancel(bigint, bigint), pixel.market_buy(bigint, bigint, text) to pixel_server;
