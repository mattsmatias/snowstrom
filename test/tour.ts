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
const A = await conn();
A.send({ h: 'acc_register', name: 'Turnaaja', email: 't@test.fi', pass: '123456', char: 'usva' }); const ra = await A.wait('auth_ok');
A.send({ h: 'room_enter', room: 'lobby' }); await A.wait('room');
A.send({ h: 't_get' }); const t0 = (await A.wait('t_state')).t;
ok('bracket: 8 teams, 4 quarter-finals', t0.teams.length === 8 && t0.rounds[0].length === 4 && t0.teams.filter((x: any) => x.n === -1).length === 1);
A.send({ h: 't_new' }); const t1 = (await A.wait('t_state')).t; ok('no re-roll while running', t1.id === t0.id);
let crowns = ra.prof.crowns, round = 0, last: any = t0;
for (;;) {
  A.send({ h: 't_play' }); const ms = await A.wait('m_start', 5000);
  ok(`round ${round}: match starts (tour, 1 player + 5 bots)`, ms.mode === 'tour' && ms.slots.filter((s: any) => s.uid === null).length === 5 && ms.round === round);
  A.send({ h: 't_play' }); await new Promise(r => setTimeout(r, 300));
  ok('no second match while playing', !A.msgs.some(m => m.h === 'm_start' && !m._used));
  const st = await A.wait('t_state', 90000), end = await A.wait('m_end', 5000);
  ok('bracket decided before the result', st.match === ms.id && end.win !== -1, `score ${end.sc} win ${end.win} tb ${end.tb}`);
  last = st.t; const won = end.win === 0;
  await new Promise(r => setTimeout(r, 1500));
  const profs = A.msgs.filter(m => m.h === 'prof'); const p = profs.length ? profs[profs.length - 1].p : { crowns };
  const expect = (won ? 1 : 0) + (st.bonus || 0);
  ok(`crowns: +${expect}`, p.crowns === crowns + expect, `${crowns} -> ${p.crowns}`); crowns = p.crowns;
  A.send({ h: 'room_enter', room: 'lobby' }); await A.wait('room');
  if (last.done || last.out) break; round++;
}
ok('tournament finished', last.done, `place ${last.place}`);
A.send({ h: 't_play' }); const st2 = await A.wait('t_state'); ok('nothing to play after the end', st2.t.id === last.id && !A.msgs.some(m => m.h === 'm_start' && !m._used));
A.send({ h: 't_new' }); const t2 = (await A.wait('t_state')).t; ok('new tournament after the end', t2.id !== last.id && t2.round === 0);
process.exit(0);
