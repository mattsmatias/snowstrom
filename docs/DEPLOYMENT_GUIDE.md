# Snowstorm – deployment guide

## Pieces
| What | Where | How it updates |
|---|---|---|
| Game client | GitHub `mattsmatias/snowstrom-client` → Vercel `snowstrom-client.vercel.app` | push to main = automatic deploy; no notice to players (they get it on their next load) |
| Game server | GitHub `mattsmatias/snowstrom` → Fly.io app `snowstrom` | Fly dashboard → app → **Deploy app** → **Start Deploy** (builds the Dockerfile from main); every game shows the update window and reloads |
| Database | Supabase project `snowstorm` (org Snowstrom) | SQL editor: run `supabase/migrations/00N_*.sql` in order, **before** deploying a server that needs them |

## Fly.io
* Keep **one machine running** (`fly scale count 1`). Two machines would split players into two lobbies.
* Secrets (Fly → app → Secrets): `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `MOD_KEY` (≥ 12 characters).
  Optional: `ALLOWED_ORIGINS`, `CLIENT_URL`.
* Health: `https://snowstrom.fly.dev/health` → `{ok, ver, mods, online, lobby, matches}`. `ver` tells which code runs.
* During a deploy Fly stops the old machine: every game shows "server restarting" and reconnects by itself.
  A running match is lost at that moment (players are not charged; no reward is paid for it).

## Database migrations
1. `001_init.sql` – players, sessions, ledger + `award()`, matches, bans, mod log, reports, room state
2. `002_accounts.sql` – account columns, `buy_item()`, `match_reward()`, `use_pouch()`
3. `003_grants.sql` – grants for the server role only
4. `004_social.sql` – friends, messages, weekly prizes
5. `005_ranks.sql` – ranks (1 player, 2 moderator, 3 admin)

All five are applied in production.

## Moderator commands (chat)
* `/modkey <key>` – the owner's key (`MOD_KEY`): makes the logged-in account an admin, stored in the database (needed once; the key is not kept in the browser)
* `/arvo <name> moderaattori|pelaaja` (also `/rank`) – admins only: make a player a moderator or a player again
* `/restart [seconds]` – restart the server with a countdown on every screen
* `/huolto on` / `/huolto off` (also `/maint`) – maintenance break: only moderators can log in

## Local development
```
npm install
PORT=8090 npx tsx src/server.ts          # memory store (no database), guests off
# open the client with ?server=ws://localhost:8090/ws
```
Useful env: `MATCH_SECONDS=8` (short matches), `ALLOW_GUESTS=1`, `TOUR_TEST_WIN=1`, `TEST_HOOKS=1`, `PERF_LOG=1`.

Tests (each against a fresh local server): `npx tsx test/accounts.ts`, `party.ts`, `tour.ts` (`TOUR_TEST_WIN=1`),
`partytour.ts`, `leave.ts` (`MATCH_SECONDS=25`), `social.ts` (`TEST_HOOKS=1`), `maint.ts` (`ALLOW_GUESTS=1 MOD_KEY=…`),
`match.ts`, `load2.ts`.
