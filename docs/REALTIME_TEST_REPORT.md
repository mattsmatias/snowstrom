# Snowstorm – realtime test report

Date: 2026-12-06 · Server 2026-12-06.14

## Automated tests (local server, memory store; each against a fresh server)
| Test | Checks | Result |
|---|---|---|
| `test/accounts.ts` | register, duplicate name/e-mail, wrong password, shop (prices, owned, same ref, not enough crowns, client price ignored), resume token, one session, hero ownership, match rewards | 19 / 19 |
| `test/party.ts` | invite, pending, accept, member cannot invite, decline, expired invite, no join without invite, queue together, same team, after match, member leaves by queueing, kick, leader offline | 15 / 15 |
| `test/tour.ts` | bracket, no re-roll, 3 rounds, no double start, bracket before result, crowns +1 / +2 / +4, finish, new tournament | all OK |
| `test/partytour.ts` | party plays the tournament together, both get the result, member's win crown and final bonus | 4 / 4 |
| `test/leave.ts` | connection lost → character gone for others and from snapshots, not put back after login, no result / reward; quit → gone at once; last player leaves → match closed | 7 / 7 |
| `test/social.ts` | friend request / accept / remove, presence, messages (links blocked, only friends, offline delivery, history, read), report, weekly prizes (places, crowns, counter, paid once) | 18 / 18 |
| `test/maint.ts` | only moderators, players sent out, no login, moderator stays, login again after | 6 / 6 |

## Two-browser tests (Playwright, local server)
- Same match: same id, same score, positions within 5 px.
- Tournament from the gate to the champion screen.
- Party: invite window → Join → shared queue window → same team.
- A player closes the game mid-match: the other player sees the character disappear (6 → 5 characters), match goes on.
- Friends: add from profile → request badge → accept → private chat both ways.
- Gate walk-in: the other player is seen walking into the 3v3 gate.
No page errors in any run.

## Production (Fly.io arn, from the user's network in a browser)
Ping (`ping`/`pong`) over WSS, clients connected at the same time from one browser:

| Clients | Connected | Connect p50 | RTT p50 | RTT p95 | RTT max |
|---|---|---|---|---|---|
| 1 | 1 / 1 | 150 ms | 22 ms | 30 ms | 47 ms |
| 20 | 20 / 20 | 1.7 s | 28 ms | 56 ms | 269 ms |
| 50 | 50 / 50 | 2.8 s | 28 ms | 69 ms | 164 ms |
| 100 | 100 / 100 | 3.8 s | 35 ms | 250 ms | 785 ms |

The connect time grows because one browser opens all TLS connections at once; real players connect from their own
devices. RTT p95 stays under the 150 ms target up to 50 simultaneous clients from a single machine; at 100 the tail
comes mostly from the one test browser handling 100 sockets. Server-side processing per message is about 1 ms
(see PERFORMANCE_REPORT.md).

## Not tested
- Artificial latency / packet loss (50–200 ms, loss %) – the client tolerates late snapshots by extrapolating and
  easing, but this was not measured with a network shaper.
- Phone FPS during matches with many players on screen.
- 100+ real accounts playing matches on Fly at the same time (the test above only connects and pings).
