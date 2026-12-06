# Snowstorm Emulator

The game server for Snowstorm. It serves **only the client** (WebSocket `/ws` + `/health`);
the website (sign up, news, profiles) is a separate Vercel project that shares the same Supabase database.

```
Website (Vercel) ──SSO ticket──► Client (Vercel) ──WebSocket──► Emulator (Fly.io, Stockholm) ──► Supabase
```

## Run locally
```
npm install
npm run dev                      # ws://localhost:8080/ws, guests only (no database)
npm run bots -- ws://localhost:8080/ws 10    # 10 bot clients check the lobby
npx tsx test/load.ts             # 100 players walking (load test, port 8090)
```

## Environment
| Variable | Meaning |
|---|---|
| `PORT` | default 8080 |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | database; without them the server runs in test mode (guests only) |
| `ALLOW_GUESTS` | `1` = players may join without an account |
| `ALLOWED_ORIGINS` | comma list of client addresses allowed to connect, e.g. `https://snowstorm.vercel.app` |

Secrets go to Fly with `fly secrets set` (or the Fly dashboard), never into this repo.

## Packets
All packets are JSON `{ "h": header, ... }`, listed in `src/net/protocol.ts` (version `PROTOCOL`).
Flow: `hello` → `welcome` → `login` (SSO ticket) or `login_guest` → `auth_ok` → `room_enter` → `room` → `walk` / `chat` / `typing` / `emote` / `look`.

## Layout
```
src/server.ts        connections, login, heartbeat, restart notice on deploy
src/net/protocol.ts  packet list
src/net/session.ts   one client: packet checks + flood limit
src/rooms/lobby.ts   lobby: players, paths, chat, emotes, looks
src/game/grid.ts     walk grid + path finding (same as the client)
src/game/chat.ts     chat rules (same as the client)
src/db/db.ts         Supabase: SSO tickets, users, chat log
data/lobby_grid.json lobby walk grid (from the client's hallmap14.json)
supabase/migrations  database tables + row-level security
```
