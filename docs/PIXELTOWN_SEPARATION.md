# Pixeltown and Snowstorm — separation (superseded 2026-12-12)

The stage 1.3 plan (two servers, two new Supabase projects) is no longer needed: the owner ended the Snowstorm game.
What was done instead (each step approved by the owner):

| | now |
|---|---|
| server | Fly app `snowstrom` runs Pixeltown only (Snowstorm code removed: commits ae35e5d, b7cb3c8; 1dcdba1 drops the last Snowstorm columns from the code) |
| database | the Supabase project "snowstrom" is Pixeltown's production database |
| Snowstorm data | not deleted: 006 dropped three empty tables; 007 moves Snowstorm's tables and players' Snowstorm values into schema `snowstorm_archive` (owner-only) and drops Snowstorm's functions and columns (docs/PIXELTOWN_CLEANUP.md) |
| accounts | Pixeltown's accounts are the existing ones (`players`, `sessions`, `friends`, `messages`, moderation tables) |
| item registry | `supabase/migrations/008_items.sql` + `009_pixel_server.sql`, schema `pixel`, same database — not applied yet (docs/RARE_MARKET.md) |
| client | Vercel project `pixeltow` (repo `pixeltown`), connects to `wss://snowstrom.fly.dev` |

No currency, item or graphic of Snowstorm is carried into Pixeltown: crowns, heroes and effects stay only in the archive.
Restore points: snowstrom `2a8c069` (before the removal), branch `restore/before-rare-v1`; pixeltown `5324595`.
