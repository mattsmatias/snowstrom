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
const A = await player('Johtaja'), B = await player('Kaveri'), C = await player('Muu'), D = await player('Neljas');
const last = (c: C, h: string) => { const l = c.msgs.filter(m => m.h === h); return l[l.length - 1]; };
A.c.send({ h: 'p_invite', to: B.id }); const inv = await B.c.wait('p_inv'); ok('invite arrives', inv.from.id === A.id && inv.from.name === 'Johtaja');
await sleep(100); ok('leader sees pending invite', last(A.c, 'p_state').p.pending.includes(B.id));
B.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(200); ok('leader hears the yes', (await A.c.wait('p_ans')).yes === true);
const pa = last(A.c, 'p_state').p, pb = last(B.c, 'p_state').p;
ok('both see the same party', pa.id === pb.id && pa.members.length === 2 && pb.leader === A.id);
B.c.send({ h: 'p_invite', to: C.id }); ok('member cannot invite', (await B.c.wait('notice')).key === 'p_not_leader');
A.c.send({ h: 'p_invite', to: C.id }); await C.c.wait('p_inv'); C.c.send({ h: 'p_answer', from: A.id, yes: false }); const ans = await A.c.wait('p_ans'); ok('decline reaches the leader', ans.who === C.id && !ans.yes, JSON.stringify(ans) + ' C=' + C.id);
C.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(150); ok('old invite cannot be used', last(A.c, 'p_state').p.members.length === 2);
D.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(150); ok('no joining without an invite', last(A.c, 'p_state').p.members.length === 2);
// queue together
A.c.send({ h: 'q_join', mode: '3v3' }); await sleep(200);
ok('the member is queued too', !!last(B.c, 'q') && last(B.c, 'q').players.length === 2);
C.c.send({ h: 'q_join', mode: '3v3' }); D.c.send({ h: 'q_join', mode: '3v3' });
const [ma, mb, mc, md] = await Promise.all([A.c.wait('m_start', 15000), B.c.wait('m_start', 15000), C.c.wait('m_start', 15000), D.c.wait('m_start', 15000)]);
ok('one match for everyone', ma.id === mb.id && mb.id === mc.id && mc.id === md.id);
ok('party on the same team', ma.you.team === mb.you.team, `A ${ma.you.team} B ${mb.you.team} C ${mc.you.team} D ${md.you.team}`);
await Promise.all([A.c.wait('m_end', 60000), B.c.wait('m_end', 60000)]);
await sleep(1500); A.c.send({ h: 'room_enter', room: 'lobby' }); B.c.send({ h: 'room_enter', room: 'lobby' }); await sleep(300);
A.c.send({ h: 'p_get' }); await sleep(150); ok('party still together after the match', last(A.c, 'p_state').p?.members.length === 2);
B.c.send({ h: 'q_join', mode: '3v3' }); await sleep(200); ok('member queuing alone leaves the party', last(A.c, 'p_state').p === null && last(B.c, 'p_state').p === null);
B.c.send({ h: 'q_leave' });
A.c.send({ h: 'p_invite', to: B.id }); await B.c.wait('p_inv'); B.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(150);
A.c.send({ h: 'p_kick', who: B.id }); await sleep(150); ok('kick', last(B.c, 'p_state').p === null && last(B.c, 'p_state').why === 'kicked');
A.c.send({ h: 'p_invite', to: B.id }); await B.c.wait('p_inv'); B.c.send({ h: 'p_answer', from: A.id, yes: true }); await sleep(150);
A.c.ws.close(); await sleep(300); ok('leader goes offline: party ends for the last one', last(B.c, 'p_state').p === null);
process.exit(0);
