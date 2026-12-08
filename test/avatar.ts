// Avatar figure in the lobby state: a valid figure reaches the other players, an invalid / rare one is dropped.
// npx tsx test/avatar.ts [url]
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8080/ws';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ok = (c: boolean, what: string) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${what}`); if (!c) process.exitCode = 1; };
function client(name: string): Promise<{ ws: WebSocket; id: number; st: Map<number, any>; send: (o: object) => void }> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(URL); const st = new Map<number, any>(); const send = (o: object) => ws.send(JSON.stringify(o));
    const c = { ws, id: 0, st, send };
    ws.on('open', () => send({ h: 'hello', v: 1 })); ws.on('error', rej);
    ws.on('message', d => { const m = JSON.parse(d.toString());
      if (m.h === 'welcome') send({ h: 'login_guest', name });
      else if (m.h === 'auth_ok') send({ h: 'room_enter', room: 'lobby' });
      else if (m.h === 'room') { c.id = m.you; for (const p of m.players) st.set(p.id, p.st || {}); res(c); }
      else if (m.h === 'player_in') st.set(m.p.id, m.p.st || {});
      else if (m.h === 'st') st.set(m.id, m.s); });
  });
}
const a = await client('AvA'); const b = await client('AvB'); await sleep(200);
const good = 'hd-pl_base-4.lg-pl_pants-7.sh-pl_shoes-3.ch-pl_jacket-2.hr-pl_hair-3.hat-pl_beanie-6';
a.send({ h: 'st', s: { fig: good, dir: 2 } }); await sleep(250);
ok(b.st.get(a.id)?.fig === good, 'valid figure reaches the other player');
a.send({ h: 'st', s: { fig: 'hd-pl_base-1.ch-pl_jacket-12' } }); await sleep(250);
ok(b.st.get(a.id)?.fig === good, 'rare colour (12) is refused, the old figure stays');
a.send({ h: 'st', s: { fig: 'hd-pl_base-1.ch-fake_item' } }); await sleep(250);
ok(b.st.get(a.id)?.fig === good, 'unknown set is refused');
a.send({ h: 'st', s: { fig: '<script>' } }); await sleep(250);
ok(b.st.get(a.id)?.fig === good, 'malformed string is refused');
a.send({ h: 'st', s: { fig: null } }); await sleep(250);
ok(b.st.get(a.id)?.fig === null, 'null switches back to the hero');
a.send({ h: 'st', s: { fig: good } }); await sleep(250);
const c = await client('AvC'); await sleep(250);
ok(c.st.get(a.id)?.fig === good, 'a player who joins later gets the figure in the room snapshot');
for (const x of [a, b, c]) x.ws.close();
await sleep(100); process.exit(process.exitCode ?? 0);
