# Pixeltown and Snowstorm as two separate games — separation plan (stage 1.3, PLAN ONLY)

Nothing in this plan has been carried out in production. Every production step needs its own approval.

## Today (what is shared)

| | today |
|---|---|
| server process | one Fly app `snowstrom` runs both games (Snowstorm emulator + Pixeltown room `aula`) |
| database | one Supabase project (Snowstorm's) |
| player accounts | Pixeltown logs in with **Snowstorm accounts** (`players`: name, e-mail, password hash, rank) and Snowstorm's login tokens (`sessions`) |
| social | one friends list and private messages for both games (`friends`, `messages`) |
| moderation | shared bans, reports, mod log, ranks (`MOD_KEY`, `PX_ADMINS`) |
| Pixeltown data | the motto (`players.save.pxMotto`); the room and chat history live in the server's memory |
| client | separate: Vercel project `pixeltow` (repo `pixeltown`), connects to `wss://snowstrom.fly.dev` |
| item registry | built on branch `rare-market` only, for **Pixeltown's own database** (`supabase/pixeltown`), not deployed |

## Target (nothing shared)

| | Snowstorm | Pixeltown |
|---|---|---|
| server process | Fly app `snowstrom` (unchanged) | new Fly app `pixeltown-server`, new repo `pixeltown-server` |
| Supabase production | current project (unchanged) | new project `pixeltown-prod` |
| Supabase staging | (own, optional) | new project `pixeltown-staging` (prepared, see RARE_MARKET.md) |
| database credentials | Supabase secret key (Data API) | own login `pixel_server` (verified TLS); its own Supabase keys only for the dashboard |
| player data | its own accounts | its own accounts (`supabase/pixeltown/001_players.sql` + login/sessions) |
| item registry / coins | — (crowns stay Snowstorm's) | `pixel` schema in `pixeltown-prod`; Kolikot / Coins |
| release | Fly deploy of `snowstrom` main | Fly deploy of `pixeltown-server` main; Vercel `pixeltow` main |
| backups | Supabase backups of the current project | Supabase backups of `pixeltown-prod` + a scheduled encrypted `pg_dump` (see below) |
| secrets | Fly secrets of `snowstrom` | Fly secrets of `pixeltown-server`, GitHub environment `pixel-staging` |

No code, table, currency, item, account or graphic is shared. The two servers never talk to each other.

## Moving there safely (phases; each one needs approval)

**Phase 0 — preparation, no effect on players**
1. New repo `pixeltown-server`: the Pixeltown room code (`src/rooms/pixel.ts`), the registry (`src/db/items.ts`,
   `pgtls.ts`), and its own login, sessions, friends and moderation (copied and cut down, not shared).
2. Supabase `pixeltown-staging` and `pixeltown-prod`; migrations `supabase/pixeltown/*` (+ accounts / sessions / social
   tables written for Pixeltown). Fly app `pixeltown-server` (empty, not public yet).
3. All tests (registry, TLS, staging) against `pixeltown-staging`. Snowstorm is not touched.

**Phase 1 — accounts (decision needed)**
- Option A (simplest, no data copy): Pixeltown players register again in Pixeltown. Nothing is copied from Snowstorm.
- Option B (smoother for players): a one-time copy of the accounts **that have used Pixeltown** (name, e-mail,
  password hash — the same scrypt format works, so the old password keeps working), their Pixeltown motto, and their
  friendships with other copied players. Players are told before the move. Snowstorm's data is only read, never changed.
  To know who has used Pixeltown, the current server first starts marking Pixeltown logins (a small, separately
  approved change) — or option A is used.
- Recommendation: B if there are already real Pixeltown players worth keeping, otherwise A.

**Phase 2 — switch-over**
1. `pixeltown-server` deployed; the Pixeltown client gets the new server address in a separate approved release.
2. Rollback: the client release is reverted (one Vercel rollback); the old room on `snowstrom` stays available until
   the end of phase 3, so no player is ever without a working Pixeltown.
3. Copies (option B) are checked: counts and a sample of accounts compared before the switch.

**Phase 3 — cleaning up Snowstorm (after a stable period, e.g. 2 weeks)**
- The Pixeltown room is removed from the Snowstorm server in its own release, with the full Snowstorm test suite.
- Snowstorm's database keeps its data; `players.save.pxMotto` can stay (harmless) or be removed in a later approved step.

**Why nothing is lost**
- Snowstorm's database is never written to by any phase (only read once in option B).
- Every copy is verified before switching; the old room stays until the new one is proven.
- Backups of both projects exist before each phase.

## Backups (Pixeltown)

- Supabase's own daily backups of `pixeltown-prod` (on the Free plan there is no point-in-time recovery; Pro is
  recommended once real collectibles or coins exist).
- In addition, a scheduled GitHub Actions job: `pg_dump` (verified TLS) → encrypted file → private storage, kept 30 days,
  with a monthly restore test into an empty database (the same check as `test/pg/backup.ts` / staging).

## Snowstorm stays as it is

- No phase changes Snowstorm's game mechanics, database schema or data.
- The Snowstorm test suite runs before and after every phase (accounts, leave, maint, social, ranks, pixelping, pixel);
  `partytour` has a known test-design issue (fix task PT-1).
