// Accounts + shop + match rewards against a local server (memory store, same rules as the database).
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8090/ws';
type C = { ws: WebSocket; msgs: any[]; wait: (h: string, ms?: number) => Promise<any>; send: (o: any) => void };
function conn(): Promise<C> {
  return new Promise(res => {
    const ws = new WebSocket(URL), msgs: any[] = [], waiters: { h: string; r: (m: any) => void }[] = [];
    ws.on('message', d => { const m = JSON.parse(d.toString()); msgs.push(m); for (const w of waiters.splice(0)) if (w.h === m.h) w.r(m); else waiters.push(w); });
    const c: C = { ws, msgs, send: o => ws.send(JSON.stringify(o)),
      wait: (h, ms = 5000) => new Promise((r, j) => { const f = msgs.find(m => m.h === h && !m._used); if (f) { f._used = 1; return r(f); } const t = setTimeout(() => j(new Error('timeout ' + h)), ms); waiters.push({ h, r: m => { clearTimeout(t); m._used = 1; r(m); } }); }) };
    ws.on('open', async () => { setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ h: 'ping', t: Date.now() })); }, 10000); c.send({ h: 'hello', v: 1 }); await c.wait('welcome'); res(c); });
  });
}
const ok = (name: string, cond: boolean, extra = '') => console.log((cond ? 'OK   ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function reg(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); return { c, a }; }
async function resume(token: string) { const c = await conn(); c.send({ h: 'acc_resume', token }); const a = await c.wait('auth_ok'); return { c, a }; }
const evs = (c: C, kind: string) => c.msgs.filter(m => m.h === 'ms').flatMap(m => m.ev).filter((e: any) => e[0] === kind);
const A = await reg('Lahtija'), B = await reg('Jaaja'), C2 = await reg('Kolmas');
// 1) connection lost: the character leaves the match, coming back does not put it back
A.c.send({ h: 'q_join', mode: '3v3' }); B.c.send({ h: 'q_join', mode: '3v3' });
const ma = await A.c.wait('m_start', 15000); await B.c.wait('m_start'); await sleep(7000);
const aId = ma.you.team * 5 + ma.you.slot;
A.c.ws.close(); await sleep(800);
ok('others see the character leave', evs(B.c, 'gone').some((e: any) => e[1] === aId));
const last = B.c.msgs.filter(m => m.h === 'ms').pop(); ok('character no longer in the match', !last.c.some((c: any) => c[0] === aId), `chars ${last.c.length}`);
const A2 = await resume(A.a.token); ok('coming back: not put back in', !!(await A2.c.wait('m_none', 3000)));
const end = await B.c.wait('m_end', 60000); ok('no result for the one who left', !end.stats.some((s: any) => s.uid === A.a.user.id));
await sleep(1500); const pa = (A2.c.msgs.filter(m => m.h === 'prof').pop() ?? { p: { matches: 0 } }).p; ok('no reward for the one who left', pa.matches === 0);
// 2) quit to the lobby: same
B.c.send({ h: 'room_enter', room: 'lobby' }); A2.c.send({ h: 'room_enter', room: 'lobby' }); C2.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(300);
B.c.send({ h: 'q_join', mode: '3v3' }); C2.c.send({ h: 'q_join', mode: '3v3' });
const mb = await B.c.wait('m_start', 15000); await C2.c.wait('m_start'); await sleep(7000);
const bId = mb.you.team * 5 + mb.you.slot;
B.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(800);
ok('quitting: the character leaves at once', evs(C2.c, 'gone').some((e: any) => e[1] === bId) && !C2.c.msgs.filter(m => m.h === 'ms').pop().c.some((c: any) => c[0] === bId));
// 3) last player leaves: the match ends without results
C2.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(1500);
const h = await (await fetch(URL.replace('ws://', 'http://').replace('/ws', '/health'))).json(); ok('empty match closed', h.matches === 0, `matches ${h.matches}`);
process.exit(0);
