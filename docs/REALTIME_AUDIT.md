# Snowstorm – realtime audit

Date: 2026-12-06 · Server version 2026-12-06.9 · Client: snowstrom-client (Vercel)

Status legend: **WORKING** (server-authoritative or server-relayed, tested with 2+ clients) · **PARTIAL** · **LOCAL ONLY** (only on the player's own device) · **BROKEN** · **MISSING** · **NOT TESTED**.

## Stack found

| Part | What it is |
|---|---|
| Client | One static HTML5 canvas game (`index.html`, ~760 KB JS inline) on Vercel; auto-deploys from `mattsmatias/snowstrom-client` |
| Server | `mattsmatias/snowstrom`: Node 22 + TypeScript + `ws` WebSocket server ("emulator") on Fly.io (`snowstrom`, region arn), one machine |
| Transport | Raw WebSocket, JSON packets `{h:…}`, protocol version 1, heartbeat 10 s, 35 s timeout |
| Database | Supabase client code and SQL migration exist, **not connected** (no project / keys yet) |
| Auth | Guests only (`login_guest`), SSO-ticket login implemented but unused; moderators by `MOD_KEY` secret |
| Accounts / progress | `localStorage` on each device |

## Feature status

### Connection, presence, lobby
| Feature | Status | Notes |
|---|---|---|
| Connect / gate (no offline play) | WORKING | "Can't reach the server" / "Connection lost" screens, retry ≤ 8 s |
| Reconnect after server restart / network loss | WORKING | tested by killing the server; no duplicate character |
| Tab in background → back | WORKING | `sync` returns the full room snapshot |
| Online count | WORKING | real sessions in the lobby |
| One machine only | WORKING | two Fly machines split the lobby; scaled to 1 (doc in DEPLOYMENT_GUIDE) |
| Same account on two devices | PARTIAL | the older session is closed, but guests get a new id per connection |
| Lobby movement | WORKING | client sends its exact route; server checks it is on the floor area and near the last position, falls back to its own A*; everyone walks the same route at 90 px/s (A vs B < 4 px in tests) |
| Movement anti-cheat | PARTIAL | start ≤ 160 px from the server position, length < 4000 px, points on/near walkable cells; per-segment wall check is not strict (lobby only, no gameplay effect) |
| Facing direction, idle | WORKING | `st.dir/fx` |
| Chat bubbles, typing bubble, emote faces | WORKING | server stamps the sender; flood limit; bad-word filter |
| Habbo-style rising chat | WORKING | client-side layout of server messages |
| Skin / hero change + outfit animation | WORKING | `look` (ownership **not** checked on the server yet – see economy) |
| Effects, AFK, cocoa cup | WORKING | `st` |
| Arrival animation | WORKING | |
| Lobby furni layout (move / turn / pick up) | WORKING | moderators only, server keeps it (memory; restored by the first moderator after a restart) |
| Basketball, snowman, cocoa machine, snowball machine, party beacon (use) | WORKING | `act` relay; shooter decides hit/miss (cosmetic, no reward) |
| Snowman state for newcomers | WORKING | |
| Hidden treasure | WORKING | server hides it, first player there opens it; **prize crowns still added locally** |
| Arena doors (walk-in animation) | PARTIAL | shown for my own player when my match starts; others see me leave the lobby, not the door animation |
| Party beacon party (invite / join) | LOCAL ONLY | still with lobby bots; there are no bots online, so no party yet |
| Collection Vault, Match Board | LOCAL ONLY | show local data / fixed numbers |

### Matches
| Feature | Status | Notes |
|---|---|---|
| 3v3 / 5v5 queue | WORKING | server queues; real players first, bots (named `🤖 …`) fill empty places after 8 s / 10 s |
| Match simulation | WORKING | server engine (port of the client rules: walk speed, A*, snowballs, cover, range, hit radius, HP, knockouts, respawn, bot AI) at 30 Hz |
| Snapshots | WORKING | 15 Hz + events (puff, hit, ko, pick, up); client interpolates others, predicts its own walk |
| Same clock, score, result for all | WORKING | tested: same match id, same score, A sees B within 5 px |
| Quit mid-match | WORKING | a bot takes over the place |
| Reconnect into a running match | MISSING | after a reconnect you return to the lobby |
| Snowball pouch (5 balls) online | MISSING | the pouch is given back, not used |
| Tournament | LOCAL ONLY | still the single-player bracket against bots |
| Rewards (crowns, wins, unlocks, badges) | LOCAL ONLY | computed on the device after the server's result |

### Economy, social, moderation, operations
| Feature | Status | Notes |
|---|---|---|
| Crowns, skins, effects, inventory, badges, XP, ranks | LOCAL ONLY | `localStorage`; manipulable in the browser. Needs the database (Phase 6) |
| Friends, private messages, profiles from server | MISSING | |
| Mute / unmute / kick / ban / warn / room message / room mute / close room | WORKING | server checks moderator rights; ban by name + IP (memory) |
| MOD badge for others | WORKING | |
| Moderator audit log | PARTIAL | server console only; local log in the mod tool |
| Reports | LOCAL ONLY | |
| `/restart` with shared countdown (also for late joiners), no new matches during it | WORKING | needs `MOD_KEY` on Fly |
| New client version → same countdown for all | WORKING | server watches the site ETag |
| Maintenance mode | MISSING | |

## Can be manipulated from the browser today
Crowns, owned skins/effects, wins, badges (all `localStorage`); treasure prize amount (server decides who, the device adds the crowns); basketball hit/miss (cosmetic). Not manipulable: position in matches, snowball count, hits, knockouts, score, match result, moderator rights, chat sender.

## Issues found and fixed during this audit
- Two Fly machines → players split into two lobbies (scaled to one).
- Remote players walked at bot pace (58 px/s) while you walk at 90 → fixed.
- Remote typing bubble never drawn (only bots had one) → fixed.
- Kicked/banned socket stayed half-open, "try again" did nothing → fixed.
- Update notice arrived up to 20 s apart between players → server-driven.

## Next phases
Phase 6 (database: accounts, crowns, skins, badges, match rewards with idempotent server transactions) is the biggest open item, then tournament online, party online, reconnect into matches.
