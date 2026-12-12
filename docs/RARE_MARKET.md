# Pixeltown Rare Market — registry (stages 1, 1.1, 1.2)

Status: built and tested on branch `rare-market`. **Not applied to the production database. Not merged to main.**
No collectibles are released. No coins are given to anyone. No trading.

## What exists

- `supabase/migrations/006_items.sql` — the item registry in its own schema `pixel` (approved checkpoint of stage 1.1, commit 674434c).
- `supabase/migrations/007_pixel_server.sql` — Pixeltown's own least-privilege database login, Snowstorm's key taken out
  of `pixel`, request references bound to actor + action + content.
- `src/db/items.ts` — the server side: `PgItems` (production, connects as `pixel_server`), `MemoryItems` (local, same
  rules), `Actor` / `actorOf(session)`.
- `src/game/pixelEconomy.ts` — settings of the future currency (Kolikot / Coins). Not in use.
- Not connected to game packets yet.

## Two server credentials, two economies

| | Snowstorm | Pixeltown |
|---|---|---|
| credential | Supabase secret key (`service_role`) via the Data API | database login `pixel_server` (direct / pooler), env `PIXEL_DATABASE_URL` |
| can use | Snowstorm tables and functions (crowns, shop, matches) | only schema `pixel`: 12 functions + reading the registry |
| cannot use | schema `pixel` at all (no usage right) | `players`, crowns, `crown_ledger`, `award()`, `buy_item()`, `use_pouch()`, sessions, matches |

Why a database login and not a second API key: Supabase's Data API picks the role from the JWT's `role` claim; a custom
role through the API needs a self-signed JWT and an imported signing key. A plain Postgres login is supported directly
and through the pooler (user `pixel_server.<project-ref>`), so Pixeltown uses that. Schema `pixel` is **not** exposed in
the Data API.

`pixel_server`: login, no superuser, no create role / database, no RLS bypass, no inherited rights, connection limit 40,
`search_path = pixel, pg_temp`, statement timeout 15 s, read-only RLS policies on exactly the tables it may read. Its
password is never in code: set by hand, stored only in the server's secrets (Fly) and in GitHub's staging environment.
TLS: set `PIXEL_DATABASE_CA` (Supabase's CA certificate, from the dashboard) to verify the server's certificate.

The database owner (`postgres`, the Supabase dashboard) can still change anything. These rules protect against the game
server and its admins, not against the database owner.

## Who acts

Every registry action takes an `Actor`. An `Actor` is made only by `actorOf(session)` from the server's own logged-in
`Session` (not a guest); a plain object or a number (for example an `actorId` field sent by a client) is refused at run
time and at compile time (`test/items_types.ts`). Admin actions also need the actor's permission row in the database.

## Request references (idempotency)

Each `ref` is stored with the actor, the action and a hash of the request's content (`pixel.request_refs`, append-only,
not readable by `pixel_server`). The same actor repeating the same request gets the first answer; any other use of the
ref — another actor, another action, other content — is refused with `ref_used` and reveals nothing. A failed request
does not keep its ref.

## Admin permissions

| permission | allows |
|---|---|
| item_define | create / change an item type before release |
| item_release | release a type (locks it, incl. an LTD's edition) |
| item_issue | give out new copies |
| item_transfer | move a copy between players |
| item_remove | remove a copy for good |
| audit_read | read the audit log |
| staff_admin | grant / revoke the permissions above |

Every admin action needs a reason (3+ characters) and goes to `pixel.economy_audit_log` with the admin's id and name,
the reason, the time and the old and new state (append-only). The first admin is granted by the database owner once:

```sql
insert into pixel.staff_permissions (player_id, perm)
select id, p from public.players, unnest(array['staff_admin','audit_read']) p where name = 'Maestro';
```

## Display items (exhibits)

Furniture that belongs to a room (the lobby's cat statue) is a display item: no owner, no serial, no trading, no value,
cannot be picked up. Its card shows **Näyttelyesine / Display Item**, never LTD. The same graphics can later be used by an
owned collectible, which is a registry copy (`copyId`) and shows its rarity. (Client change: pixeltown branch `rare-market`.)

## Currency plan (approved, not built)

Kolikot / Coins, own `pixel.wallets` (no negative balance) and `pixel.coin_ledger`; no link to crowns, no transfers
between games, collection points separate, market values in coins, all changes checked on the server, no real money.
Start 100 coins once per account, market fee 5 %, coins from tasks and events, no daily login reward at the start. All
values in `src/game/pixelEconomy.ts` (override with env `PIXEL_ECONOMY`).

## Staging (real Supabase) — setup

Never paste a password or key into a chat, the code or GitHub files. Use a password manager.

1. Supabase dashboard → **New project**: name `pixeltown-staging`, same region as production, a strong generated
   database password (save it in your password manager).
2. In the **staging** project → SQL Editor, run (marks the database as staging; the tests refuse any database without it):
   ```sql
   create table public.staging_guard (label text primary key);
   insert into public.staging_guard values ('pixeltown-staging');
   ```
3. Same SQL Editor: create the Pixeltown login with a password generated in your password manager:
   ```sql
   create role pixel_server login noinherit nobypassrls connection limit 40 password 'PASTE-GENERATED-PASSWORD-HERE';
   ```
4. Project Settings → **API Keys**: note the publishable key; create / copy a **secret key** (`sb_secret_…`).
   Data API settings: keep *Exposed schemas* as they are (do NOT add `pixel`).
5. **Connect** → *Session pooler* → copy the URI and put the database password in it. Note the project ref.
6. GitHub → `mattsmatias/snowstrom` → Settings → **Environments** → New environment `pixel-staging`
   → Deployment branches: *Selected branches* → `pixel-staging-run`. Then add:
   - Environment secrets: `STAGING_DB_URL` (step 5), `STAGING_PIXEL_PASSWORD` (step 3), `STAGING_SECRET_KEY` (step 4)
   - Environment variables: `STAGING_SUPABASE_URL` (`https://<staging-ref>.supabase.co`), `STAGING_PUBLISHABLE_KEY`,
     `STAGING_PROJECT_REF` (staging ref), `PRODUCTION_PROJECT_REF` (Snowstorm's production ref, so it is refused)
7. Say "staging valmis". The tests run when branch `rare-market` is pushed to `pixel-staging-run`
   (workflow `.github/workflows/pixel-staging.yml`); the results are read from the GitHub run.

The run applies migrations 001–007 to staging (001–005 once, the registry fresh each run), then tests the real Data
API with both keys, `pixel_server`'s rights, the 12 functions through the server's production code, 20 parallel
connections and row locks, and `pg_dump` → restore into an empty PostgreSQL 17 on the runner. Production credentials
are never given to the job.

## Later, for production (not now; each step needs approval)

1. Run `006_items.sql` and `007_pixel_server.sql` in the production SQL editor (only adds; creates no items).
2. Create `pixel_server` with its own password (step 3 above, a different password) — before 007, or set it after.
3. Fly secrets: `PIXEL_DATABASE_URL` (session pooler URI with `pixel_server.<ref>`), `PIXEL_DATABASE_CA`.
4. Grant the first admin (SQL above).

## Tests

| suite | what | run |
|---|---|---|
| test/items_sql.ts | 006 checkpoint rules (PGlite) | `npx tsx test/items_sql.ts` |
| test/items_store.ts | server in-memory registry, actors, bound refs | `npx tsx test/items_store.ts` |
| test/items_types.ts | a number / plain object is not an Actor (compile check) | `npx tsc --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 --skipLibCheck test/items_types.ts` |
| test/pg/registry.ts | real PostgreSQL 17, migrations 001–007 | `cd test/pg && npm i && ../../node_modules/.bin/tsx registry.ts` |
| test/pg/backup.ts | pg_dump / pg_restore round trip | `cd test/pg && ../../node_modules/.bin/tsx backup.ts` |
| test/pg/staging.ts | the real Supabase staging run (GitHub Actions) | workflow `pixel-staging` |
| test/pg/staging_dryrun.ts | local rehearsal of staging.ts (no Data API) | `cd test/pg && ../../node_modules/.bin/tsx staging_dryrun.ts` |

## Old Snowstorm tests

- `accounts` 19/19 and `leave` 7/7 pass on a fresh server with `TEST_HOOKS=1 MOD_KEY=testkey-123456789 MATCH_SECONDS=15`
  (without `ALLOW_GUESTS`); `maint` 6/6 with `ALLOW_GUESTS=1` added.

### Fix task PT-1 (separate, not done): `test/partytour.ts`

- Problem: the test assumes that a party of two idle test players wins a tournament match against bots. They usually
  lose (e.g. 2–6): no win crown (70, expected 71), the party is out of the bracket and the next match never starts
  (`timeout m_start`). Same result before and after the registry work.
- Not a game bug: a test design issue. Fix idea (needs approval, does not change game mechanics): a test-only server
  hook that decides the tournament match result, or a test that accepts both outcomes and checks the crown and the
  bracket for the actual result.
