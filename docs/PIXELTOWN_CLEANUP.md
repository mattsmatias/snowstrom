# Cleaning Snowstorm out of the "snowstrom" database (Pixeltown keeps it)

The Snowstorm game is no longer in use. The Supabase project "snowstrom" stays and becomes Pixeltown's production
database: it already holds the Pixeltown players' accounts. Only what Pixeltown does not need is removed.
It is NOT a staging/test database (it has real players).

## Pixeltown keeps (used by the live server today)

| table / column | why |
|---|---|
| `players` (id, name, email, pass_hash, rank/mod, created_at, last_seen, save) | Pixeltown login and accounts; `save.pxMotto` = the motto |
| `sessions` | "remember me" login tokens |
| `friends`, `messages` | Pixeltown's friends list and friend requests |
| `bans`, `reports`, `mod_log` | moderation |
| `room_state` | the maintenance switch (`_maint`) |

## Step 1 — done 2026-12-12 (`supabase/migrations/006_remove_unused_tables.sql`)
Dropped the empty tables badges, owned_effects, owned_skins.

## Step 2 — `supabase/migrations/007_remove_snowstorm.sql`
Order matters:
1. Server 2026-12-13.1 live (branch pixeltown-slim merged to main, deployed on Fly, /health shows the version).
   This server no longer reads or writes any Snowstorm column, table or function, and works both before and after step 2.
2. Run 007 in the Supabase SQL editor. One transaction; safe to run twice.
   * matches, match_players, crown_ledger, week_prizes are moved whole into schema `snowstorm_archive`;
   * players' Snowstorm values are copied to `snowstorm_archive.player_stats`;
   * archive tables lose their links to players, so deleting a Pixeltown player never deletes archived rows;
   * nobody but the owner can read the archive (not the browser, not the game server);
   * then the functions award, buy_item, match_reward, use_pouch and the Snowstorm columns of players are dropped.
3. Check /health and log in on pixeltow.vercel.app.

Tested on PostgreSQL 17: migrations 001–007 in order, 007 twice, the server's queries before and after, archive row
counts, deleting a player after the archive, and that service_role cannot read the archive.

Undo: the archive holds every value. A rollback server (2a8c069) would need the columns back; restore them from
`snowstorm_archive.player_stats` only if that is ever needed.

## Backup before each step

The Free plan has no downloadable Supabase backups, so before each step: a full `pg_dump` (verified TLS) taken by the
GitHub Actions job, plus row counts of every table, kept privately (it contains e-mail addresses and password hashes:
never in the repository).
