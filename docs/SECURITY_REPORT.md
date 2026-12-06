# Snowstorm – security report

Date: 2026-12-06 · Server 2026-12-06.14

## Accounts
* Passwords: scrypt (salted) on the server; never stored or logged in clear text.
* "Remember me": random 32-byte token; only its SHA-256 is stored (`sessions`), 30 days.
* Login rate limit: 10 attempts / 5 min per IP. One session per account (a new login closes the old one).
* Names: 3–14 letters/digits/_ , unique (case-insensitive). No guest play in production (`ALLOW_GUESTS` off).
* Maintenance break: only moderators can log in.

## Database
* Supabase with Row Level Security on every table and **no policies**: the anon / authenticated keys can read or
  write nothing. Table and function grants are for `service_role` only (migration 003, 004).
* The service key is a Fly.io secret (`SUPABASE_SERVICE_KEY`), never in the client or the repository.

## Economy (crowns, heroes, effects, pouches)
* Every change of crowns goes through `award()` / `buy_item()` / `match_reward()` in the database. Each writes a ledger
  row with a unique `(player, ref)`: a retried or replayed packet cannot pay or charge twice.
* `crowns >= 0` is a table constraint: a purchase that would go below zero fails.
* Prices live on the server (`game/accounts.ts`); a price sent by the client is ignored.
* Match rewards come from the server's own match result; a player who quits or drops out gets nothing. Weekly prizes are written to `week_prizes` (primary key week+place): paid once.
* Protected save keys (crowns, heroes, wins, tournament, server counters …) cannot be overwritten by the client's `save`.

## Gameplay
* Matches are simulated only on the server; clients send intentions, which are validated (alive, not in countdown,
  has balls, on snow to pick, throw range). Positions and hits come from the server.
* Lobby routes are checked (start near the last position, on walkable floor, length limit).
* Hero / skin changes are checked against ownership.

## Chat, messages, moderation
* Chat and private messages: no links, no code, rate limits, moderator mutes apply to both. Private messages only
  between accepted friends.
* Ranks in the database: 1 player (every new account), 2 moderator, 3 admin. Only an admin can change ranks; the
  `MOD_KEY` secret makes the logged-in account an admin once and is never stored in the browser (an older client
  that saved it and sent it for every account on the device was fixed). Every moderator action and rank change is
  written to `mod_log`. Bans (name / IP, timed or permanent) are kept in the database.
* Reports are stored in `reports`.

## Transport
* WSS (TLS by Fly.io). Optional origin allow-list (`ALLOWED_ORIGINS`). Max payload 64 KB, per-connection packet budget,
  silent connections dropped after 35 s.

## Known limits
* Badge evaluation still runs in the client; the counters it uses for match / win / tournament / party / weekly / crown
  badges come from the server and cannot be raised by the client, other badge counters are cosmetic and client-side.
* No e-mail verification or password reset by e-mail yet.
* One server machine (by design, see DEPLOYMENT_GUIDE): a machine failure drops everyone until Fly restarts it.
