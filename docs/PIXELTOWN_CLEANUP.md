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

## Step 1 — now, no server change (`supabase/maintenance/cleanup_step1_unused.sql`)

`badges`, `owned_skins`, `owned_effects`: nothing in the server code or in any database function uses them.
The script drops a table only if it is empty; a table with rows is reported and kept. Safe to run again.
Before running: export their rows (if any) and record row counts of every table.

## Step 2 — only after a server release that removes the Snowstorm game code (own approval)

The running server still calls these (Snowstorm matches, shop, weekly prizes), so they cannot go before that release:
- tables `matches`, `match_players`, `crown_ledger`, `week_prizes`
- functions `award`, `buy_item`, `match_reward`, `use_pouch`
- Snowstorm-only `players` columns: `crowns`, `char`, `skin`, `effect`, `wins`, `matches`, `score_all`, `score_week`,
  `week_key`, `best`, `unlocked`, `fx`, `fx_on`, `skins`, `ball_boost`

Order: backup → server release without Snowstorm (Pixeltown + accounts + friends + moderation stay, tested) → a week of
normal running → step 2 SQL → tests again.

## Backup before each step

The Free plan has no downloadable Supabase backups, so before each step: a full `pg_dump` (verified TLS) taken by the
GitHub Actions job, plus row counts of every table, kept privately (it contains e-mail addresses and password hashes:
never in the repository).
