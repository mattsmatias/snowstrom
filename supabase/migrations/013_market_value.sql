-- 013: Rare & LTD market value and price history.
-- Only ADDS tables, settings, a permission and functions. Nothing existing is changed or deleted: coins, the coin
-- ledger, owners, LTD editions, serial numbers, listings and the market fee stay exactly as they are.
--
-- What counts:
--   * Only RARE and LTD types have a market value. COMMON has none.
--   * The value comes only from FINISHED, ACCEPTED trades (listings with status 'sold'). Open listings, gifts, admin
--     issues/transfers and cancelled listings never count (they are not sold listings at all).
--   * No invented history and no start value: with too few trades the answer is "not enough trade data".
--
-- Formula (numbers in pixel.economy_settings, so they can be tuned without code):
--   window      value_window_days  (30)  accepted trades of the type in the last 30 days
--   minimum     value_min_trades   (5)   at least 5 accepted trades
--               value_min_pairs    (3)   at least 3 different buyer–seller pairs (unordered)
--   value       median price of those trades (even count: the two middle prices averaged, rounded down)
--   too few     the latest earlier value is shown as STALE; if there never was one: INSUFFICIENT (no value)
--   change      for 24 h / 7 d / 30 d / 90 d: compared with the latest OK value recorded at least that long ago;
--               no such value = no percentage (never an invented one)
--
-- Excluded from the value (trade_flags, excluded = true), each with its reason, the trade itself stays in the books:
--   self_trade    seller and buyer are the same account
--   roundtrip     the same copy went back between the same two accounts within 30 days
--   wash_cycle    the same copy sold 3+ times within 7 days
--   pair_repeat   3rd+ trade of this type between the same two accounts within 30 days
--   pair_network  the same two accounts traded in BOTH directions (any item) within 30 days
--   coin_funnel   an account younger than 3 days paid at least double the earlier median, with most of its coins
--   test / manipulation   marked by staff (permission market_review, reason of 10+ characters, audit-logged)
-- Only marked for review, still counted (a high price alone is not abuse; the median absorbs single outliers):
--   price_outlier more than 3x or less than 1/3 of the median of the earlier accepted trades
--
-- History: every recalculated value is kept in pixel.market_values (append-only), so the curve survives restarts.

-- ---------- settings ----------
insert into pixel.economy_settings (key, value, note) values
  ('value_window_days', 30, 'markkina-arvon aikaikkuna päivinä'),
  ('value_min_trades', 5, 'markkina-arvoon vaadittavat hyväksyttävät kaupat'),
  ('value_min_pairs', 3, 'markkina-arvoon vaadittavat erilliset ostaja–myyjä-parit')
on conflict (key) do nothing;

-- ---------- new staff permission: market_review (mark trades as test / manipulation, read the flags) ----------
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'pixel.staff_permissions'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%perm%' loop
    execute format('alter table pixel.staff_permissions drop constraint %I', c);
  end loop;
end $$;
alter table pixel.staff_permissions add constraint staff_permissions_perm_check
  check (perm in ('item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin', 'market_review'));

-- ---------- tables ----------
create table pixel.trade_flags (
  listing_id bigint not null references pixel.listings(id),
  kind       text not null check (kind in ('self_trade', 'roundtrip', 'wash_cycle', 'pair_repeat', 'pair_network', 'coin_funnel', 'price_outlier', 'test', 'manipulation')),
  excluded   boolean not null,
  note       text not null,
  actor_name text,                                  -- null = automatic check
  at         timestamptz not null default now(),
  primary key (listing_id, kind)
);
create table pixel.market_values (
  id       bigint generated always as identity primary key,
  def_id   text not null references pixel.item_definitions(id),
  at       timestamptz not null default now(),
  value    integer check (value > 0),
  status   text not null check (status in ('ok', 'stale', 'insufficient')),
  trades   integer not null check (trades >= 0),   -- accepted trades in the window
  pairs    integer not null check (pairs >= 0),
  check ((status = 'insufficient') = (value is null))
);
create index market_values_def_at on pixel.market_values (def_id, at desc, id desc);
create index listings_sold_closed on pixel.listings (closed_at) where status = 'sold';
create index listings_item on pixel.listings (item_id);
alter table pixel.trade_flags enable row level security;
alter table pixel.market_values enable row level security;
revoke all on pixel.trade_flags, pixel.market_values from public, anon, authenticated, service_role, pixel_server;
create trigger trade_flags_ro before update or delete on pixel.trade_flags for each row execute function pixel.append_only();
create trigger trade_flags_nt before truncate on pixel.trade_flags execute function pixel.append_only();
create trigger market_values_ro before update or delete on pixel.market_values for each row execute function pixel.append_only();
create trigger market_values_nt before truncate on pixel.market_values execute function pixel.append_only();

-- ---------- helpers ----------
create or replace function pixel.median_int(p integer[]) returns integer language sql immutable set search_path = pixel, pg_temp as $$
  select case when n = 0 then null when n % 2 = 1 then a[(n + 1) / 2] else ((a[n / 2]::bigint + a[n / 2 + 1]) / 2)::integer end
  from (select array_agg(x order by x) a, count(*)::int n from unnest(p) x) s
$$;

-- accepted = sold and not excluded by any flag
create or replace function pixel.trade_accepted(p_listing bigint) returns boolean language sql stable set search_path = pixel, pg_temp as $$
  select not exists (select 1 from trade_flags f where f.listing_id = p_listing and f.excluded)
$$;

-- automatic checks for the recent trades of one type; a flag, once written, stays (append-only)
create or replace function pixel.market_flag_scan(p_def text) returns integer
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare r record; n integer := 0; k integer; med integer; prior integer[]; win interval := make_interval(days => coalesce(setting('value_window_days'), 30));
  sb integer := coalesce(setting('start_balance'), 100); young boolean;
begin
  for r in select l.id, l.item_id, l.seller_id s, l.buyer_id b, l.price, l.closed_at t
           from listings l join item_instances i on i.id = l.item_id
           where i.def_id = p_def and l.status = 'sold' and l.closed_at > now() - win - interval '5 days' order by l.closed_at, l.id loop
    if r.s = r.b then
      insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'self_trade', true, 'Sama tili myyjänä ja ostajana') on conflict do nothing;
      get diagnostics k = row_count; n := n + k;
    end if;
    if exists (select 1 from listings x where x.item_id = r.item_id and x.status = 'sold' and x.id <> r.id and x.seller_id = r.b and x.buyer_id = r.s
               and x.closed_at between r.t - win and r.t + win) then
      insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'roundtrip', true, 'Sama kappale kulki edestakaisin samojen tilien välillä') on conflict do nothing;
      get diagnostics k = row_count; n := n + k;
    end if;
    if (select count(*) from listings x where x.item_id = r.item_id and x.status = 'sold' and x.id <> r.id
        and (x.closed_at, x.id) < (r.t, r.id) and x.closed_at >= r.t - interval '7 days') >= 2 then
      insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'wash_cycle', true, 'Sama kappale myyty yli kaksi kertaa 7 päivässä') on conflict do nothing;
      get diagnostics k = row_count; n := n + k;
    end if;
    if (select count(*) from listings x join item_instances xi on xi.id = x.item_id where xi.def_id = p_def and x.status = 'sold'
        and (x.closed_at, x.id) < (r.t, r.id) and x.closed_at >= r.t - win
        and least(x.seller_id, x.buyer_id) = least(r.s, r.b) and greatest(x.seller_id, x.buyer_id) = greatest(r.s, r.b)) >= 2 then
      insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'pair_repeat', true, 'Samojen tilien välinen toistuva kauppa') on conflict do nothing;
      get diagnostics k = row_count; n := n + k;
    end if;
    if exists (select 1 from listings x where x.status = 'sold' and x.id <> r.id and x.seller_id = r.b and x.buyer_id = r.s
               and x.closed_at between r.t - win and r.t + win) then
      insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'pair_network', true, 'Tilit käyvät kauppaa keskenään molempiin suuntiin') on conflict do nothing;
      get diagnostics k = row_count; n := n + k;
    end if;
    -- earlier accepted trades of this type (same window) as the reference price
    select array_agg(x.price) into prior from listings x join item_instances xi on xi.id = x.item_id
      where xi.def_id = p_def and x.status = 'sold' and (x.closed_at, x.id) < (r.t, r.id) and x.closed_at >= r.t - win and trade_accepted(x.id);
    if coalesce(array_length(prior, 1), 0) >= 3 then
      med := median_int(prior);
      if r.price > med * 3 or r.price * 3 < med then
        insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'price_outlier', false, format('Poikkeava hinta %s (aiempi mediaani %s) – tarkistettavaksi, ei automaattisesti väärinkäyttöä', r.price, med)) on conflict do nothing;
        get diagnostics k = row_count; n := n + k;
      end if;
      select coalesce((select w.started_at > r.t - interval '3 days' from wallets w where w.player_id = r.b), false)
          or coalesce((select w.started_at > r.t - interval '3 days' from wallets w where w.player_id = r.s), false) into young;
      if young and r.price >= med * 2 and r.price * 10 >= sb * 8 then
        insert into trade_flags (listing_id, kind, excluded, note) values (r.id, 'coin_funnel', true, format('Uusi tili, hinta %s on moninkertainen aiempaan mediaaniin %s', r.price, med)) on conflict do nothing;
        get diagnostics k = row_count; n := n + k;
      end if;
    end if;
  end loop;
  return n;
end $$;

-- the value right now from the accepted trades of the window
create or replace function pixel.market_value_calc(p_def text, out value integer, out trades integer, out pairs integer)
language plpgsql stable security definer set search_path = pixel, pg_temp as $$
declare prices integer[];
begin
  select array_agg(l.price), count(*), count(distinct (least(l.seller_id, l.buyer_id), greatest(l.seller_id, l.buyer_id)))
    into prices, trades, pairs
    from listings l join item_instances i on i.id = l.item_id
    where i.def_id = p_def and l.status = 'sold' and l.closed_at > now() - make_interval(days => coalesce(setting('value_window_days'), 30)) and trade_accepted(l.id);
  trades := coalesce(trades, 0); pairs := coalesce(pairs, 0);
  value := case when trades >= coalesce(setting('value_min_trades'), 5) and pairs >= coalesce(setting('value_min_pairs'), 3) then median_int(prices) end;
end $$;

-- ---------- the value card of one type (recalculates and records the value) ----------
create or replace function pixel.market_value(p_def text) returns jsonb
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare d item_definitions; c record; st text; v integer; last market_values; okv integer; res jsonb; ch jsonb := '{}'::jsonb; p record; base integer;
  s90 jsonb; sall jsonb; lt record; hi integer; low integer; cnt integer; excl integer; nlive integer;
begin
  select * into d from item_definitions where id = p_def; if not found then raise exception 'no_item'; end if;
  if d.rarity = 'common' then return jsonb_build_object('def', d.id, 'rarity', d.rarity, 'status', 'none'); end if;
  perform pg_advisory_xact_lock(hashtext('pixel.market_value:' || p_def));   -- one recalculation per type at a time
  perform market_flag_scan(p_def);
  select * into c from market_value_calc(p_def);
  if c.value is not null then st := 'ok'; v := c.value;
  else
    select mv.value into okv from market_values mv where mv.def_id = p_def and mv.status = 'ok' order by mv.at desc, mv.id desc limit 1;
    if okv is not null then st := 'stale'; v := okv; else st := 'insufficient'; v := null; end if;
  end if;
  select * into last from market_values where def_id = p_def order by at desc, id desc limit 1;
  if last.id is null or last.status <> st or last.value is distinct from v or last.trades <> c.trades or last.pairs <> c.pairs or last.at < now() - interval '24 hours' then
    insert into market_values (def_id, value, status, trades, pairs) values (p_def, v, st, c.trades, c.pairs) returning * into last;
  end if;
  -- changes against the latest OK value at least that long ago (none = null, never invented)
  for p in select * from (values ('24h', interval '24 hours'), ('7d', interval '7 days'), ('30d', interval '30 days'), ('90d', interval '90 days')) x(k, i) loop
    select mv.value into base from market_values mv where mv.def_id = p_def and mv.status = 'ok' and mv.at <= now() - p.i order by mv.at desc, mv.id desc limit 1;
    ch := ch || jsonb_build_object(p.k, case when base is null or v is null then null else round((v - base) * 100.0 / base, 1) end);
  end loop;
  -- curves: last 90 days (with the value just before it as the starting point) and all time, each at most 240 points
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from at)::bigint, value, status) order by at, id), '[]') into s90 from (
    select *, row_number() over (order by at, id) rn, count(*) over () n from (
      (select * from market_values where def_id = p_def and value is not null and at > now() - interval '90 days')
      union all (select * from market_values where def_id = p_def and value is not null and at <= now() - interval '90 days' order by at desc, id desc limit 1)) z) y
    where n <= 240 or rn = n or rn % ceil(n / 240.0)::int = 1;
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from at)::bigint, value, status) order by at, id), '[]') into sall from (
    select *, row_number() over (order by at, id) rn, count(*) over () n from market_values where def_id = p_def and value is not null) y
    where n <= 240 or rn = n or rn % ceil(n / 240.0)::int = 1;
  -- facts (accepted trades only; the asking price is the cheapest open listing)
  select l.price, l.closed_at into lt from listings l join item_instances i on i.id = l.item_id
    where i.def_id = p_def and l.status = 'sold' and trade_accepted(l.id) order by l.closed_at desc, l.id desc limit 1;
  select max(l.price), count(*) filter (where trade_accepted(l.id)), count(*) filter (where not trade_accepted(l.id)) into hi, cnt, excl
    from listings l join item_instances i on i.id = l.item_id where i.def_id = p_def and l.status = 'sold';
  select max(l.price) into hi from listings l join item_instances i on i.id = l.item_id where i.def_id = p_def and l.status = 'sold' and trade_accepted(l.id);
  select min(l.price) into low from listings l join item_instances i on i.id = l.item_id where i.def_id = p_def and l.status = 'open' and i.location = 'listing';
  select count(*) into nlive from item_instances where def_id = p_def and location <> 'removed';
  return jsonb_build_object('def', d.id, 'rarity', d.rarity, 'value', v, 'status', st, 'trades', c.trades, 'pairs', c.pairs,
    'minTrades', coalesce(setting('value_min_trades'), 5), 'minPairs', coalesce(setting('value_min_pairs'), 3), 'windowDays', coalesce(setting('value_window_days'), 30),
    'change', ch, 'updated', last.at, 'series90', s90, 'seriesAll', sall,
    'lastPrice', lt.price, 'lastAt', lt.closed_at, 'lowAsk', low, 'high', hi, 'count', cnt, 'excluded', excl,
    'maxEdition', d.max_edition, 'existing', nlive);
end $$;

-- ---------- short values for the market list (refreshes a type whose value is older than 6 hours) ----------
create or replace function pixel.market_value_brief(p_defs text[]) returns jsonb
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare dd text; last market_values; base integer; res jsonb := '{}'::jsonb; sp jsonb;
begin
  for dd in select distinct x from unnest(p_defs[1:60]) x join item_definitions d on d.id = x where d.rarity <> 'common' loop
    select * into last from market_values where def_id = dd order by at desc, id desc limit 1;
    if last.id is null or last.at < now() - interval '6 hours' then
      perform market_value(dd);
      select * into last from market_values where def_id = dd order by at desc, id desc limit 1;
    end if;
    select mv.value into base from market_values mv where mv.def_id = dd and mv.status = 'ok' and mv.at <= now() - interval '30 days' order by mv.at desc, mv.id desc limit 1;
    select coalesce(jsonb_agg(value order by at, id), '[]') into sp from (
      select value, at, id, row_number() over (order by at, id) rn, count(*) over () n from market_values
      where def_id = dd and value is not null and at > now() - interval '30 days') y where n <= 24 or rn = n or rn % ceil(n / 24.0)::int = 1;
    res := res || jsonb_build_object(dd, jsonb_build_object('value', last.value, 'status', last.status,
      'pct30', case when base is null or last.value is null then null else round((last.value - base) * 100.0 / base, 1) end, 'spark', sp));
  end loop;
  return res;
end $$;

-- ---------- staff: mark a trade as a test or as manipulation (kept in the books, left out of the value) ----------
create or replace function pixel.market_flag(p_actor bigint, p_reason text, p_listing bigint, p_kind text) returns boolean
language plpgsql security definer set search_path = pixel, pg_temp as $$
declare n text; l listings; it item_instances;
begin
  n := staff_check(p_actor, 'market_review', p_reason);
  if char_length(btrim(p_reason)) < 10 then raise exception 'reason_too_short'; end if;
  if p_kind not in ('test', 'manipulation') then raise exception 'bad_def'; end if;
  select * into l from listings where id = p_listing; if not found then raise exception 'no_listing'; end if;
  if l.status <> 'sold' then raise exception 'listing_closed'; end if;
  select * into it from item_instances where id = l.item_id;
  insert into trade_flags (listing_id, kind, excluded, note, actor_name) values (p_listing, p_kind, true, btrim(p_reason), n) on conflict do nothing;
  if not found then return false; end if;
  insert into economy_audit_log (actor_id, actor_name, action, reason, def_id, instance_id, new, ref)
    values (p_actor, n, 'market_flag', p_reason, it.def_id, l.item_id, jsonb_build_object('listing', p_listing, 'kind', p_kind), 'flag:' || p_listing || ':' || p_kind);
  perform market_value(it.def_id);
  return true;
end $$;

create or replace function pixel.market_flags_read(p_actor bigint, p_limit integer) returns table (listing_id bigint, def_id text, serial integer, price integer, closed_at timestamptz, kind text, excluded boolean, note text, actor_name text, at timestamptz)
language plpgsql stable security definer set search_path = pixel, pg_temp as $$
begin
  if not exists (select 1 from staff_permissions where player_id = p_actor and perm in ('market_review', 'audit_read')) then raise exception 'no_permission'; end if;
  return query select f.listing_id, i.def_id, i.serial, l.price, l.closed_at, f.kind, f.excluded, f.note, f.actor_name, f.at
    from trade_flags f join listings l on l.id = f.listing_id join item_instances i on i.id = l.item_id
    order by f.at desc limit least(greatest(coalesce(p_limit, 50), 1), 200);
end $$;

revoke all on function pixel.median_int(integer[]), pixel.trade_accepted(bigint), pixel.market_flag_scan(text), pixel.market_value_calc(text) from public;
grant execute on function pixel.market_value(text), pixel.market_value_brief(text[]), pixel.market_flag(bigint, text, bigint, text),
  pixel.market_flags_read(bigint, integer) to pixel_server;
