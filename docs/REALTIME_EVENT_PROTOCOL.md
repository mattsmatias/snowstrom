# Snowstorm – event protocol

WebSocket at `wss://snowstrom.fly.dev/ws`. Every message is one JSON object `{ "h": <header>, ...fields }`.
The full typed list is `src/net/protocol.ts`; every incoming packet is checked by `parsePacket()` in
`src/net/session.ts` (shape, types, lengths) and rate-limited per connection. Unknown or malformed packets are dropped.

Protocol version: **1** (`hello.v`). A client on another version is asked to refresh.

## Connection and account

| Client → server | Server → client | Meaning |
|---|---|---|
| `hello {v}` | `welcome {v, server}` | first packet |
| `acc_register {name,email,pass,char}` / `acc_login {email,pass}` / `acc_resume {token}` | `auth_ok {user, prof, save, token}` or `auth_fail {why}` | log in (no guests in production) |
| | `m_none` | after login: I am not in any match (a lost connection takes the player out of the match) |
| `acc_logout` | (socket closes) | forget the token on the server |
| `save {data}` | | non-valuable progress (settings, badge view); protected keys are ignored |
| | `prof {p}` | the server's crowns, heroes, effects, wins, points, counters |
| `buy {kind,id,ref}` | `prof` / `notice {key}` | purchase at server prices; same `ref` is never charged twice |
| `ping {t}` | `pong {t}` | every 10 s; silent 35 s → dropped |

## Lobby

| Client → server | Server → client |
|---|---|
| `room_enter {x?,y?}` | `room {you, players, layout, rs}` |
| `walk {x,y,path?}` | `moved {id,x,y,path}` (to everyone) |
| `chat {text}`, `typing {on}`, `emote {e}` | `said`, `typing`, `emoted` |
| `st {s}` (effect, afk, cocoa, facing) | `st {id,s}` |
| `look {char,skin}` | `looked` |
| `act {a,d}` (hoop, snow, cocoa, vend, beacon) | `acted {id,a,d}` |
| `tr_open` | `tr {t}` |
| `sync` | `room` (full state again) |
| | `player_in {p}`, `player_out {id, door?}` (door = went into that match gate) |
| | `board {q3,q5,m}` (Match Board) |

## Matches

| Client → server | Server → client |
|---|---|
| `q_join {mode}`, `q_leave` | `q {mode, players, need, startIn}` (startIn −1 = left the queue) |
| | `m_start {id, mode, arena, size, you, slots, time}` |
| `bi {a:'move'|'throw'|'pick', x?, y?}` | `ms {id, time, cd, sc, ot, c[], b[], ev[]}` 15×/s |
| | `m_end {id, sc, win, tb, stats[]}` |

`ms.c[i]` = `[id,x,y,state,dir,faceX,hp,balls,alive,t,flash,inv,hitT,upT,maxB,moving]`,
`ms.b[i]` = `[id,owner,team,x,y,dx,dy,dist,range]`, events: `['puff',x,y,n,col]`, `['hit',victim,by]`,
`['ko',victim,by]`, `['pick',id]`, `['up',id]`, `['ot']`, `['gone',id]` (a player left the match).

## Tournament

| Client → server | Server → client |
|---|---|
| `t_get`, `t_new` | `t_state {t}` |
| `t_play` | `m_start {mode:'tour', opp, round}` … then `t_state {t, bonus, match}` before `m_end` |

## Party

| Client → server | Server → client |
|---|---|
| `p_invite {to}` | to the invited: `p_inv {from, mode}` |
| `p_answer {from, yes}` | to the leader: `p_ans {who, yes, why?}`; to all members: `p_state {p}` |
| `p_mode {mode}`, `p_kick {who}`, `p_leave`, `p_get` | `p_state {p | null, why?}` |

## Friends, messages, reports, profiles

| Client → server | Server → client |
|---|---|
| `f_list` | `f_list {list}` (`status`: ok / in / out, `on`, `unread`) |
| `f_add {id? , name?}` | to them: `f_req {from}`; when accepted: `f_new {id,name}` |
| `f_accept {id}`, `f_del {id}` | `f_list` to both |
| | `f_on {id, on}` (friend online / offline) |
| `dm_send {to, text}` | `dm {m, name}` to both |
| `dm_hist {with}`, `dm_read {from}` | `dm_hist {with, list}` |
| `pub {name}` | `pub {p}` (public profile card) |
| `report {who, reason, text?}` | |
| | `week_prize {place, crowns, week}` |

## Moderators and operations

| Client → server | Server → client |
|---|---|
| `mod_auth {key}` | `notice mod_ok / mod_bad` |
| `mod {c, who?, min?, text?}` (warn, mute, kick, ban, unban, roommsg, lock, shut, kickall, close …) | `modded {…}` to everyone, `kicked {why, min}` to the target |
| `layout {L}` | `layout {L, by}` |
| `cmd {c:'restart', sec}` | `restart_soon {inSec, by}` → `restart` |
| `cmd {c:'maint_on'|'maint_off'}` | `kicked {why:'maint'}` to players; logins refused with `auth_fail maintenance` |
| | `update {inSec}` (new client version on the website) |

## Pikselihuone / Pixeltown (src/rooms/pixel.ts)
Habbo-style isometric tile room ("Aula", 5x5, door at the left wall tile 0,2, cat statue at 4,0, max 25 players). Needs a logged-in account.
The server owns the positions: the path is computed here with the client's own algorithm (src/movement.js) and every step goes to everyone.

Client -> server: `px_enter` · `px_walk {x,y}` · `px_chat {text}` (max 100, same rules as the lobby chat) · `px_typing {on}` · `px_dir {dir 0-7}` · `px_motto {text}` (max 38, saved on the account as save.pxMotto) · `px_rot {i}` (furniture index; only accounts in Fly secret PX_ADMINS, default "maestro", and moderators)
Server -> client: `px_room {room, furni, me, users}` · `px_join {u}` · `px_left {id}` · `px_step {id,x,y,nx,ny,dir}` (a step starts now; 0.5 s straight, same on-screen speed every way) · `px_stop {id,x,y,dir}` · `px_chat {id,text}` · `px_typing {id,on}` · `px_dir {id,dir}` · `px_motto {id,motto}` · `px_rot {i,rot}` · `px_fail {why}`
Chat history: `px_room.history` = the room's latest 100 messages `{id,name,text,t}`; `px_chat` carries `t`.
Keep-alive: the server sends WebSocket ping frames every 10 s (a background tab answers them even when its timers are slowed).
Tests: `npx tsx test/pixel.ts`, `npx tsx test/pixelping.ts` against a local server.
