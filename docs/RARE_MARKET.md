# Pixeltown Rare Market — registry (stage 1 / 1.1)

Status: built and tested on branch `rare-market`. **Not applied to the production database. Not merged to main.**

## What exists

- `supabase/migrations/006_items.sql` — Pixeltown's item registry in its own database schema `pixel`.
- `src/db/items.ts` — the server's access to it (Supabase in production, an in-memory copy with the same rules for local runs).
- Not connected to the game yet: no packets, no UI.

## Separation from Snowstorm

- All Pixeltown economy data lives in schema `pixel`. Snowstorm's `players.crowns`, `crown_ledger`, `award()`, the shop
  and match rewards are untouched (tested: identical before and after the migration).
- No `pixel` function refers to crowns or Snowstorm's functions (tested). The only shared thing is the account id.
- Browsers (anon / authenticated keys) cannot use schema `pixel` at all.

## Permissions (admin)

Each admin action needs its own permission in `pixel.staff_permissions`:

| permission      | allows                                         |
|-----------------|------------------------------------------------|
| item_define     | create / change an item type before release    |
| item_release    | release a type (locks it, incl. LTD edition)   |
| item_issue      | give out new copies                            |
| item_transfer   | move a copy between players                    |
| item_remove     | remove a copy for good                         |
| audit_read      | read the audit log                             |
| staff_admin     | grant / revoke the permissions above           |

Every admin action needs a reason (3+ characters) and is written to `pixel.economy_audit_log` with the admin's id and
name, the reason, the time and the old and new state. The log, the ownership history and the type history are
append-only (no update, delete or truncate) and the game server cannot read the log directly (only `audit_read`).

The first admin is granted by the database owner in the Supabase SQL editor (one time):

```sql
insert into pixel.staff_permissions (player_id, perm)
select id, p from public.players, unnest(array['staff_admin','audit_read']) p where name = 'Maestro';
```

Honest limit: the database owner (Supabase dashboard / `postgres`) can technically change anything, including
switching these rules off. The rules protect against the game server and its admins, not against the database owner.

## Before applying to production

1. Supabase dashboard → Project Settings → API → *Exposed schemas*: add `pixel` (without it the server's calls fail
   with a clear "schema must be one of" error; browsers still cannot use it because they have no rights to it).
2. Run `006_items.sql` in the SQL editor (it only adds; it creates no items).
3. Grant the first admin (above).

## Tests

| suite | what | how to run |
|---|---|---|
| test/items_sql.ts | rules in SQL (PGlite) | `npx tsx test/items_sql.ts` |
| test/items_store.ts | server in-memory registry | `npx tsx test/items_store.ts` |
| test/pg/registry.ts | real PostgreSQL 17: permissions, locks, 20 parallel connections, server's Supabase code | `cd test/pg && npm i && ../../node_modules/.bin/tsx registry.ts` |
| test/pg/backup.ts | pg_dump / pg_restore round trip (PostgreSQL 16 tools) | `cd test/pg && ../../node_modules/.bin/tsx backup.ts` |

`test/pg/postgrest_shim.ts` is **not** the real PostgREST: it stands in for it because PostgREST cannot be installed
in the build environment. A final check against a real Supabase staging project is still needed.

## Old Snowstorm tests (not caused by the registry)

- `accounts`, `leave`: pass (19/19, 7/7) when the server runs with the settings they need:
  `TEST_HOOKS=1 MOD_KEY=testkey-123456789 MATCH_SECONDS=15` and **without** `ALLOW_GUESTS`, on a fresh server per test.
- `maint`: passes (6/6) with `ALLOW_GUESTS=1 TEST_HOOKS=1 MOD_KEY=testkey-123456789` (it logs in as a guest moderator).
- `partytour`: fails the same way before and after the registry. The test expects the two idle test players' team
  to win a tournament match against bots; they usually lose (e.g. 2–6), so no win crown (70, expected 71), the team is
  out of the bracket and the next match never starts (`timeout m_start`). A test design issue, not fixed (needs approval).
