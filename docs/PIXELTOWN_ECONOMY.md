# Pixeltown's coin economy — design (stage 1.3, PLAN ONLY; nothing built, no coins given)

Currency: **Kolikot / Coins**. Only in Pixeltown's own database (schema `pixel`). No link to Snowstorm's crowns, no
transfers between games, no real money in or out. Collection points are a separate system and never coins.
Settings: `src/game/pixelEconomy.ts` (start 100, fee 5 %, no daily login reward at the start; all configurable).

## Tables (planned)

- `pixel.wallets(player_id pk, balance bigint not null check (balance >= 0), updated_at)`.
- `pixel.coin_ledger(id, player_id, delta, balance_after check (balance_after >= 0), kind, ref, related_id, actor_id, reason, at)`
  — append-only (no update / delete / truncate, like the audit log). Kinds: `start_bonus`, `reward`, `trade_buy`,
  `trade_sell`, `trade_fee`, `admin_adjust`.
- Unique `(player_id)` where `kind = 'start_bonus'`: the 100-coin start balance can exist **once per account**, enforced
  by the database, not only by the code.
- Invariant checked by a scheduled job and by tests: for every wallet, `balance = sum(delta)` of its ledger rows;
  the sum of all coins = coins created (start bonuses, rewards, admin) − coins removed (fees, admin).

## Every coin change is one atomic database function

Same pattern as the registry: SECURITY DEFINER, fixed `search_path`, only `pixel_server` may call, the actor from the
server's login session, request reference bound to actor + action + content (`pixel.request_refs`).
- Lock the wallets involved with `select … for update` in a fixed order (lower player id first) so two trades can never
  deadlock or interleave.
- Check the balance inside the lock; the `check (balance >= 0)` constraint is the last line of defence: a bug can at
  worst refuse a trade, never make a negative balance or create coins.
- Write the wallet change and its ledger row in the same transaction; a failure rolls both back.
- No coin is ever created by a trade: buyer −price, seller +(price − fee), fee to the burn row. A failed or repeated
  request changes nothing.

## Market fee and rounding

- Fee in basis points (500 = 5 %). `fee = ceil(price × 500 / 10 000)` in integer arithmetic
  (`(price × 500 + 9 999) / 10 000`), minimum 1 coin for any price ≥ 1. Seller gets `price − fee`, buyer pays `price`.
  Examples: price 1 → fee 1, seller 0; 19 → 1 / 18; 20 → 1 / 19; 21 → 2 / 19; 100 → 5 / 95; 2 450 → 123 / 2 327.
- Rounding always favours the economy (up), so repeated small trades cannot dodge the fee. Prices are whole coins,
  1 … 10 000 000. The fee is removed from circulation (coin sink) and recorded in the ledger.

## Start balance and many accounts

The start balance is the main target for abuse (many new accounts → coins funnelled to one).
- Given once per account (unique row, above), only after the account is verified (confirmed e-mail).
- Start coins are **bound** for the first 7 days / first N minutes of play: they can be spent in the game's own shop
  but not sent to other players or used to buy from other players' listings.
- New accounts cannot sell on the market for the first 7 days (configurable).
- Rate limits on new accounts per e-mail domain / IP / device per day; above the limit accounts are created but get no
  start balance until a moderator looks.
- Signals recorded (never automatic bans): many young accounts trading with the same buyer, items or coins flowing in a
  circle, trades far from the median price. Moderators see them; the decision is human.

## Market value manipulation

- Market price = median of **accepted** trades only (≥ 5 trades, ≥ 5 different buyers and ≥ 5 different sellers,
  7 days, falling back to 30 days). Listings never move the price.
- Not counted (kept in history, excluded from prices): trades between accounts with the same IP/device, between
  accounts younger than 7 days, repeated trades between the same pair within 30 days, the same copy sold again within
  7 days, and prices outside median × 0.2 … median × 5.
- The estimated collector value (stage 4) is shown separately and never used as a buy price, collateral or coin source.

## Admin actions on coins

- Own permission `coin_adjust` (separate from item permissions), a reason (required), old and new balance in the
  audit log, a daily limit per admin, and a second admin's approval above a set amount.
- No admin can edit the ledger or a wallet directly: only through the audited function.

## Tests before anything goes live

- Start balance twice for one account (also in parallel): exactly once.
- 20 parallel buys of the same listing: one succeeds, balances and ledger match, no negative balance.
- Fee rounding table above; total coins before = after + fees.
- Repeated / reused request references; a failed transaction leaves no trace.
- Many-account funnel scenario: bound start coins cannot leave the accounts.
