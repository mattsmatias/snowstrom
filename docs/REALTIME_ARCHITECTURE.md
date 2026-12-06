# Snowstorm – realtime architecture

Server version 2026-12-06.14 · Protocol 1

## Parts

```
 Browser (snowstrom-client.vercel.app)          Fly.io: snowstrom (1 machine, region arn)          Supabase (snowstorm)
 ┌──────────────────────────────┐   WebSocket   ┌───────────────────────────────────────┐  service key  ┌───────────────┐
 │ index.html (canvas game)     │ ───────────── │ src/server.ts   sessions, auth, routing│ ───────────── │ players       │
 │  net.js       lobby, gate    │  JSON {h:…}   │ rooms/lobby.ts  lobby room (truth)     │   RPC + REST  │ sessions      │
 │  account.js   login, profile │               │ rooms/matches.ts queues + match rooms  │               │ crown_ledger  │
 │  netmatch.js  online matches │               │ game/battle.ts  30 Hz match engine     │               │ matches, …    │
 │  nettour.js   tournament     │               │ rooms/tour.ts   brackets               │               │ friends       │
 │  netparty.js  party beacon   │               │ rooms/party.ts  parties                │               │ messages      │
 │  netfriends.js friends + DMs │               │ rooms/social.ts friends, DMs, reports  │               │ week_prizes   │
 │  autoupdate.js update notice │               │ game/weekly.ts  weekly prizes          │               │ bans, mod_log │
 └──────────────────────────────┘               └───────────────────────────────────────┘               └───────────────┘
```

* **The server is the only source of truth** for everything that matters: who is in the lobby and where they walk,
  chat, object use (hoop, snowman, cocoa, vending machine, beacon), the treasure, moderator actions, queues,
  every match (positions, snowballs, hits, knockouts, clock, score), tournament brackets, parties, friends,
  messages, crowns, heroes, effects, pouches, wins, points and weekly prizes.
* The client draws what the server says. It only predicts its own walk so input feels instant; the server corrects it.
* The database holds everything worth keeping. Crowns can only change through database functions that write a ledger
  row with a unique reference, so a payment or purchase can never happen twice and a balance can never go below 0.
* Browsers cannot reach the database at all (RLS on, no policies, no grants for anon/authenticated). Only the game
  server's service key can.

## Lobby

* `room_enter` → full room snapshot (`room`): players, layout, room state (snowman, lock, treasure).
* Walking: the client sends its exact route; the server checks it (on the floor, near the last position, length) and
  relays it (`moved`). Everyone walks the same route at the same speed (90 px/s).
* Chat, typing, emotes, facing, effects, cocoa cup, object animations: relayed with the server's checks (rate limit,
  links, code, mutes).
* Tab back from the background → `sync` returns the full room again.

## Matches

* Queues per mode (3v3, 5v5). A party is queued as one group and always lands on one team.
* The match starts when the teams are full, or after 8 s / 10 s with clearly named bots (🤖) in the empty places.
* Each match is a `MatchRoom` with one `Battle`: simulation at **30 Hz**, snapshot (`ms`) at **15 Hz** with events
  (puffs, hits, knockouts, pick-ups, respawns, overtime).
* Clients send intentions (`bi`: move / throw / pick); the server validates them against the simulation.
* Other players are interpolated between snapshots with a short extrapolation; my own walk is predicted.
* Result (`m_end`) comes from the server; rewards go through `match_reward()` once per player per match.
* A player who quits or loses the connection leaves the match at once: their character disappears for everyone
  (`gone` event), nobody plays it, they get no result and cannot come back into that match. If no players are left
  the match ends without results. In the tournament, the team leader leaving loses the round.

## Tournament

* 8 teams of three, knockout (quarter-finals → semi-finals → final). The bracket lives in the player's saved data.
* My team's matches are real server matches (party members play with me). Other bracket matches are decided by the
  server from team strength.
* Draw → 45 s overtime, next knockout wins → still level: more hits → coin toss.
* Bonus crowns (final +1, champion +3) paid once each via the ledger.

## Social

* Party Beacon: invite → the invited player answers (20 s) → everyone in the party sees the same party.
* Friends: request → accept. Presence (online/offline) is pushed to friends. Private messages only between
  friends, stored in the database (an offline friend gets them later), same chat rules as the lobby.
* Reports go to the `reports` table.

## Operations

* `/restart [s]` (moderators): countdown on every screen, then the server restarts and every game reconnects.
* `/huolto on|off` (moderators): maintenance break, only moderators can log in; everyone else sees a maintenance screen
  that retries every 30 s.
* Updates: only an update of the game server shows the update window. After a server deploy every game reconnects, sees
  a new server version in `welcome.ver`, shows the update window (10 s) and reloads. A change of the website alone shows
  nothing; players get it the next time they load the game. (`CLIENT_WATCH=1` turns the old website watcher back on.)
* Weekly prizes: when the week changes (Monday 00:00 UTC) the top 3 get 10 / 6 / 3 crowns, paid once.
