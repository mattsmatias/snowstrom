# Snowstorm – performance report

Measured 2026-12-06 on the build machine (server and test clients on the same host, so no internet latency is included).
Tool: `npx tsx test/load2.ts ws://localhost:8090/ws <lobbyClients> <matches> 15`. Matches = 2 real test clients + 4 bots each.

| Lobby clients | Matches | Messages/s delivered | Walk → other client, p50 / p95 | Server RAM | Server CPU | Errors |
|---|---|---|---|---|---|---|
| 10 | 0 | 107 | 0.6 / 0.9 ms | 98 MB | 5 % | 0 |
| 25 | 0 | 661 | 0.5 / 0.7 ms | 99 MB | 3 % | 0 |
| 50 | 0 | 2 673 | 0.6 / 1.1 ms | 101 MB | 3 % | 0 |
| 100 | 0 | 10 843 | 0.4 / 1.4 ms | 107 MB | 4 % | 0 |
| 50 | 6 | 2 807 | 0.3 / 0.6 ms | 109 MB | 5 % | 0 |

- Match server tick (30 Hz, 6 bots/players each): avg 0.09 ms, p95 0.24 ms, max 0.68 ms (`PERF_LOG=1`).
- Match snapshots: 14.7 per second per client (target 15).
- Outliers: single max values of 1.1 s and 7.7 s appeared while 50–100 clients were connecting in a burst (event loop busy with the joins); p95 was not affected. To be re-measured on Fly.
- Real network: ping from Finland to Fly arn measured 28 ms in the browser; expected p95 for an action = server time (~1 ms) + one round trip.

## Fly.io (production, 2026-12-06)
100 simultaneous WebSocket clients from one browser to `wss://snowstrom.fly.dev/ws`: 100 / 100 connected, 2 000 pings,
RTT p50 35 ms, p95 250 ms (one browser running 100 sockets); with 50 clients RTT p50 28 ms, p95 69 ms. Details in
REALTIME_TEST_REPORT.md.

Not measured yet: client FPS on phones during matches, artificial latency / packet loss.
