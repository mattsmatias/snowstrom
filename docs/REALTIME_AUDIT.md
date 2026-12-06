# Snowstorm – realtime audit

Date: 2026-12-06 · Server version 2026-12-06.14 · Client: snowstrom-client (Vercel)

Status legend: **WORKING** (server-authoritative or server-relayed, tested with 2+ clients) · **PARTIAL** · **LOCAL ONLY** · **MISSING**.

## Stack
| Part | What it is |
|---|---|
| Client | One static HTML5 canvas game on Vercel; auto-deploys from `mattsmatias/snowstrom-client` |
| Server | `mattsmatias/snowstrom`: Node 22 + TypeScript + `ws` on Fly.io (`snowstrom`, arn), one machine |
| Transport | WebSocket, JSON `{h:…}`, protocol 1, heartbeat 10 s, 35 s timeout |
| Database | Supabase `snowstorm`: players, sessions, ledger, matches, bans, mod log, reports, room state, friends, messages, weekly prizes |
| Auth | Accounts only (register / login / remember-me token); no guest play |

## Feature status

### Connection, presence, lobby
| Feature | Status | Notes |
|---|---|---|
| Gate (no offline play), reconnect, tab back (`sync`) | WORKING | |
| One session per account | WORKING | a new login closes the old one |
| Lobby movement, facing, chat, typing, emotes, effects, AFK, cocoa | WORKING | server-relayed, same route and speed for everyone |
| Hero / skin change | WORKING | ownership checked on the server |
| Hoop, snowman, cocoa, snowball machine, beacon (use) | WORKING | `act`; hoop hit/miss decided by the shooter (cosmetic, no reward) |
| Hidden treasure | WORKING | server hides it, first one there opens it, crowns paid by the server |
| Gate walk-in for others | WORKING | `player_out.door`: others watch the player walk into the gate |
| Match Board | WORKING | real queue numbers from the server; tournament "open" (starts any time) |
| Collection Vault | WORKING | shows the month's LTD hero (fixed content, not player data) |
| Profile cards of real players | WORKING | `pub`: real matches, wins, points, badges |

### Matches
| Feature | Status | Notes |
|---|---|---|
| 3v3 / 5v5 queues, bots fill after 8 / 10 s | WORKING | |
| Match simulation 30 Hz, snapshots 15 Hz | WORKING | |
| Same clock, score and result for all | WORKING | |
| Snowball pouch online | WORKING | server gives the 5 balls and takes the pouch |
| Player leaves mid-match (quit or connection lost) | WORKING | character leaves at once for everyone, no result, no coming back; empty match closes |
| Tournament | WORKING | server bracket, real server matches, overtime + hits tiebreak, bonuses once |
| Party (beacon) | WORKING | invite / answer / kick / leave / mode; queue together, same team; tournament together |
| Rewards (crowns, wins, points) | WORKING | database functions, once per player per match |

### Economy, social, moderation, operations
| Feature | Status | Notes |
|---|---|---|
| Crowns, heroes, effects, pouches, wins, points, leaderboard | WORKING | database; client values are ignored |
| Weekly prizes | WORKING | top 3 → 10 / 6 / 3 crowns, `week_prizes` makes it once |
| Badges | PARTIAL | evaluated in the client; counters for matches, wins, tournament, finals, party matches, weekly wins, crowns earned and hits come from the server |
| Friends, presence, private messages | WORKING | messages stored, delivered when the friend comes back |
| Moderation (warn, mute, kick, ban, room tools), MOD badge | WORKING | bans and log in the database |
| Reports | WORKING | `reports` table |
| `/restart`, new client version notice | WORKING | |
| Maintenance break | WORKING | `/huolto on|off` |

## Can still be changed from the browser
Badge progress counters other than the server-kept ones (cosmetic collection only), hoop hit/miss (cosmetic),
settings. Nothing that is worth crowns, decides a match, or shows to other players as a fact.

## Issues found and fixed
- Two Fly machines → two lobbies (scaled to one).
- Remote players walked at bot pace; remote typing bubble missing; half-open kicked socket.
- Production server lacked table grants (migration 003).
- Real players' profile cards showed invented numbers (now real data).
- A save from the client could wipe server-held values (protected keys are now kept).
