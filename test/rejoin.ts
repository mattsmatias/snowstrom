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
    ws.on('open', async () => { c.send({ h: 'hello', v: 1 }); await c.wait('welcome'); res(c); });
  });
}
const ok = (name: string, cond: boolean, extra = '') => console.log((cond ? 'OK   ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function reg(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); return { c, a }; }
async function resume(token: string) { const c = await conn(); c.send({ h: 'acc_resume', token }); const a = await c.wait('auth_ok'); return { c, a }; }
const A = await reg('Katkeaja'), B = await reg('Pysyja');
ok('normal login: no match running', !!(await A.c.wait('m_none')));
A.c.send({ h: 'q_join', mode: '3v3' }); B.c.send({ h: 'q_join', mode: '3v3' });
const ma = await A.c.wait('m_start', 15000); await B.c.wait('m_start');
await sleep(7000);
A.c.ws.close(); await sleep(1500);
const A2 = await resume(A.a.token); const rj = await A2.c.wait('m_start', 3000);
ok('back in the same match', rj.rejoin === true && rj.id === ma.id && rj.you.team === ma.you.team && rj.you.slot === ma.you.slot, `time left ${rj.time}`);
const s1 = await A2.c.wait('ms', 2000); ok('snapshots flow again', s1.id === ma.id);
A2.c.send({ h: 'bi', a: 'move', x: 800, y: 500 }); await sleep(800);
const me = ma.you.team * 5 + ma.you.slot, snaps = A2.c.msgs.filter(m => m.h === 'ms'), lastS = snaps[snaps.length - 1];
ok('my moves count again', lastS.c.find((c: any) => c[0] === me)[3] !== undefined);
const end = await A2.c.wait('m_end', 60000); const st = end.stats.find((x: any) => x.id === me);
ok('result names me', st.uid === A.a.user.id);
await sleep(1500); const pr = A2.c.msgs.filter(m => m.h === 'prof'); ok('reward paid after the comeback', pr.length > 0 && pr[pr.length - 1].p.matches === 1);
// quitting is different: no coming back, no reward
A2.c.send({ h: 'room_enter', room: 'lobby' }); B.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(300);
A2.c.send({ h: 'q_join', mode: '3v3' }); B.c.send({ h: 'q_join', mode: '3v3' });
await A2.c.wait('m_start', 15000); await sleep(7000);
A2.c.send({ h: 'room_enter', room: 'lobby' }); await A2.c.wait('room'); A2.c.ws.close(); await sleep(500);
const A3 = await resume(A.a.token); ok('after quitting: not put back', !!(await A3.c.wait('m_none', 3000)));
await B.c.wait('m_end', 60000); await sleep(1500);
A3.c.send({ h: 'top', kind: 'all' }); await A3.c.wait('top');
A3.c.send({ h: 'buy', kind: 'fx', id: 'hiutale', ref: 'ref-zzzzzzzzz1' }); const p3 = (await A3.c.wait('prof')).p; ok('no reward for the quit match', p3.matches === 1, `matches ${p3.matches}`);
process.exit(0);
