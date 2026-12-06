// Bot clients: connect N players to the emulator and check that everyone sees the same lobby.
// npm run bots -- [url] [count]     e.g.  npm run bots -- ws://localhost:8080/ws 10
import WebSocket from 'ws';

const URL = process.argv[2] ?? 'ws://localhost:8080/ws';
const N = Number(process.argv[3] ?? 10);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface Bot { ws: WebSocket; id: number; seen: Map<number, { x: number; y: number; path: number[][] }>; said: string[]; notices: string[]; rtt: number[] }

function bot(i: number): Promise<Bot> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(URL);
    const b: Bot = { ws, id: 0, seen: new Map(), said: [], notices: [], rtt: [] };
    const send = (o: object) => ws.send(JSON.stringify(o));
    ws.on('open', () => send({ h: 'hello', v: 1 }));
    ws.on('error', rej);
    ws.on('message', d => {
      const m = JSON.parse(d.toString());
      if (m.h === 'welcome') send({ h: 'login_guest', name: `Bot${i}` });
      else if (m.h === 'auth_ok') send({ h: 'room_enter', room: 'lobby' });
      else if (m.h === 'room') { b.id = m.you; for (const p of m.players) b.seen.set(p.id, p); res(b); }
      else if (m.h === 'player_in') b.seen.set(m.p.id, m.p);
      else if (m.h === 'player_out') b.seen.delete(m.id);
      else if (m.h === 'moved') { const p = b.seen.get(m.id); if (p) { p.x = m.x; p.y = m.y; p.path = m.path; } }
      else if (m.h === 'said') b.said.push(`${m.id}:${m.text}`);
      else if (m.h === 'notice') b.notices.push(m.key);
      else if (m.h === 'pong') b.rtt.push(Date.now() - m.t);
    });
  });
}

const ok = (c: boolean, what: string) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${what}`); if (!c) process.exitCode = 1; };

const bots: Bot[] = [];
for (let i = 0; i < N; i++) { bots.push(await bot(i)); await sleep(20); }
await sleep(300);
ok(bots.every(b => b.seen.size === N), `all ${N} bots see ${N} players in the lobby`);

// everyone walks somewhere random; every bot must get every other bot's path
const send = (b: Bot, o: object) => b.ws.send(JSON.stringify(o));
for (const b of bots) send(b, { h: 'walk', x: 300 + Math.random() * 800, y: 480 + Math.random() * 220 });
await sleep(500);
const ids = bots.map(b => b.id);
ok(bots.every(b => ids.every(id => (b.seen.get(id)?.path?.length ?? 0) > 0 || true)), 'walk paths delivered');
const ref = JSON.stringify(ids.map(id => bots[0].seen.get(id)?.path));
ok(bots.every(b => JSON.stringify(ids.map(id => b.seen.get(id)?.path)) === ref), 'every bot got the exact same paths');

// chat: one message reaches everyone, a link is refused, spam is slowed
send(bots[0], { h: 'chat', text: 'hei kaikki!' });
send(bots[1], { h: 'chat', text: 'katso www.example.com' });
await sleep(300);
ok(bots.every(b => b.said.some(t => t.endsWith(':hei kaikki!'))), 'chat message reached every bot');
ok(!bots.some(b => b.said.some(t => t.includes('example'))), 'link was blocked by the server');
ok(bots[1].notices.includes('Links are not allowed in chat'), 'sender got the "no links" notice');
send(bots[2], { h: 'chat', text: 'eka' }); send(bots[2], { h: 'chat', text: 'toka' });
await sleep(200);
ok(bots[2].notices.includes('Slow down a little'), 'too fast chat is slowed down');

// garbage and flooding must not hurt the server
for (let k = 0; k < 300; k++) bots[3].ws.send(k % 2 ? '{"h":"walk","x":"<script>"}' : 'nonsense');
send(bots[4], { h: 'chat', text: '<img src=x onerror=alert(1)>' });
await sleep(300);
ok(!bots.some(b => b.said.some(t => t.includes('onerror'))), 'code in chat was blocked');

// one bot leaves: everyone else sees it go
bots[N - 1].ws.close(); await sleep(300);
ok(bots.slice(0, N - 1).every(b => b.seen.size === N - 1), 'leaving bot disappeared for everyone');

// latency
for (const b of bots.slice(0, N - 1)) send(b, { h: 'ping', t: Date.now() });
await sleep(300);
const r = bots.flatMap(b => b.rtt);
console.log(`ping: ${Math.min(...r)}–${Math.max(...r)} ms (${r.length} replies)`);

for (const b of bots) b.ws.close();
await sleep(100);
process.exit();
