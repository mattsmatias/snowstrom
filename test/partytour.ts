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
async function player(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); c.send({ h: 'room_enter', room: 'lobby' }); await c.wait('room'); return { c, id: a.user.id as number }; }
const A = await player('Kapu'), B = await player('Kamu');
A.c.send({ h: 'p_invite', to: B.id }); await B.c.wait('p_inv'); B.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(200);
A.c.send({ h: 't_get' }); await A.c.wait('t_state');
A.c.send({ h: 't_play' }); const [ma, mb] = await Promise.all([A.c.wait('m_start', 4000), B.c.wait('m_start', 4000)]);
ok('party plays the tournament match together', ma.id === mb.id && ma.mode === 'tour' && mb.you.team === 0 && ma.slots.filter((x: any) => x.uid).length === 2);
const [sa, sb] = await Promise.all([A.c.wait('t_state', 90000), B.c.wait('t_state', 90000)]);
ok('both get the bracket result', sa.match === ma.id && sb.match === ma.id && sb.party === true);
await Promise.all([A.c.wait('m_end'), B.c.wait('m_end')]); await sleep(1500);
const pb = B.c.msgs.filter(m => m.h === 'prof').pop().p; ok('member gets the win crown', pb.crowns === 71, `crowns ${pb.crowns}`);
A.c.send({ h: 'room_enter', room: 'lobby' }); B.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(300);
A.c.send({ h: 't_play' }); await Promise.all([A.c.wait('m_start', 4000), B.c.wait('m_start', 4000)]);
const sb2 = await B.c.wait('t_state', 90000); await B.c.wait('m_end'); await sleep(1500);
const pb2 = B.c.msgs.filter(m => m.h === 'prof').pop().p; ok('member gets the final bonus too', sb2.bonus === 1 && pb2.crowns === 73, `bonus ${sb2.bonus} crowns ${pb2.crowns}`);
process.exit(0);
