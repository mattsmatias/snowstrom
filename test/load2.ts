// Load test: N clients in the lobby (each walks once a second, some chat), plus M matches of 2 humans + 4 bots.
// Measures how long a walk takes to reach another client (avg / p95), messages, and match snapshot rate.
// Test clients are named TEST… and only ever run against a local / test server.
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8090/ws', N = Number(process.argv[3] ?? 50), MATCHES = Number(process.argv[4] ?? 0), SECS = Number(process.argv[5] ?? 15);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sent = new Map<string, number>(); const lat: number[] = []; let msgs = 0, snaps = 0, errors = 0, connected = 0;
function bot(i: number, queue: boolean) {
  const ws = new WebSocket(URL); let id = 0, x = 652, y = 714, inLobby = false;
  ws.on('open', () => ws.send(JSON.stringify({ h: 'hello', v: 1 })));
  ws.on('error', () => errors++);
  ws.on('message', d => {
    msgs++; const m = JSON.parse(d.toString());
    if (m.h === 'welcome') ws.send(JSON.stringify({ h: 'login_guest', name: 'TEST' + i }));
    if (m.h === 'auth_ok') { id = m.user.id; connected++; if (queue) ws.send(JSON.stringify({ h: 'q_join', mode: '3v3' })); else ws.send(JSON.stringify({ h: 'room_enter', room: 'lobby' })); }
    if (m.h === 'room') { inLobby = true; const me = m.players.find((p: any) => p.id === id); if (me) { x = me.x; y = me.y; } }
    if (m.h === 'moved' && i === 0) { const t = sent.get(m.id + ':' + m.path.length + ':' + Math.round(m.path.at(-1)?.[0] ?? 0)); if (t) lat.push(performance.now() - t); }
    if (m.h === 'ms') snaps++;
  });
  const iv = setInterval(() => {
    if (ws.readyState !== 1 || !inLobby) return;
    const tx = 500 + Math.random() * 400, ty = 560 + Math.random() * 120;
    const path: [number, number][] = [[x, y], [(x + tx) / 2, (y + ty) / 2], [tx, ty]];
    sent.set(id + ':' + (path.length - 1) + ':' + Math.round(tx), performance.now());
    ws.send(JSON.stringify({ h: 'walk', x: tx, y: ty, path })); x = tx; y = ty;
    if (Math.random() < 0.15) ws.send(JSON.stringify({ h: 'chat', text: 'test ' + Math.floor(Math.random() * 1000) }));
  }, 1000 + Math.random() * 200);
  return () => { clearInterval(iv); ws.close(); };
}
const stops: (() => void)[] = [];
for (let i = 0; i < N; i++) { stops.push(bot(i, false)); await sleep(15); }
for (let i = 0; i < MATCHES * 2; i++) stops.push(bot(1000 + i, true));
await sleep(SECS * 1000);
stops.forEach(s => s());
lat.sort((a, b) => a - b);
const p = (q: number) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * q))].toFixed(1) : '-';
console.log(JSON.stringify({ lobbyClients: N, matches: MATCHES, connected, seconds: SECS, msgsReceived: msgs, msgsPerSec: Math.round(msgs / SECS), walkLatencyMs: { n: lat.length, avg: lat.length ? (lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(1) : '-', p50: p(0.5), p95: p(0.95), max: p(1) }, matchSnapshotsPerSecPerClient: MATCHES ? +(snaps / SECS / (MATCHES * 2)).toFixed(1) : 0, errors }));
process.exit(0);
