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
async function reg(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); c.send({ h: 'room_enter', room: 'lobby' }); await c.wait('room'); return { c, a }; }
const lastP = (c: C) => c.msgs.filter(m => m.h === 'prof').pop()?.p;
const O = await reg('Omistaja'), P = await reg('Pelaaja1');
ok('new account is a player', O.a.user.mod === false && O.a.prof.rank === 1 && P.a.prof.rank === 1);
P.c.send({ h: 'mod', c: 'warn', who: 'Omistaja' }); await sleep(200); ok('player cannot use mod tools', !O.c.msgs.some(m => m.h === 'modded')); P.c.msgs.forEach(m => { if (m.h === 'notice') m._used = 1; });
P.c.send({ h: 'cmd', c: 'rank', who: 'Omistaja', rank: 2 }); ok('player cannot give ranks', (await P.c.wait('notice')).key === 'no_rights');
O.c.send({ h: 'mod_auth', key: 'wrong-key-1234567' }); ok('wrong key', (await O.c.wait('notice')).key === 'mod_bad');
O.c.send({ h: 'mod_auth', key: 'testkey-123456789' }); ok('owner key: admin', (await O.c.wait('notice')).key === 'mod_ok'); await sleep(300);
ok('admin rank stored', lastP(O.c)?.rank === 3 && lastP(O.c)?.mod === true);
O.c.send({ h: 'cmd', c: 'rank', who: 'pelaaja1', rank: 2 }); ok('admin makes a moderator', (await O.c.wait('notice')).key === 'rank_set_mod');
ok('the player hears it', (await P.c.wait('notice')).key === 'rank_now_mod'); await sleep(300); ok('moderator rank', lastP(P.c)?.rank === 2 && lastP(P.c)?.mod === true);
ok('others see the MOD flag', O.c.msgs.some(m => m.h === 'modflag' && m.id === P.a.user.id && m.mod === true));
P.c.send({ h: 'cmd', c: 'rank', who: 'Omistaja', rank: 1 }); ok('moderator cannot give ranks', (await P.c.wait('notice')).key === 'no_rights');
// a new account on the same device does not inherit anything
const N2 = await reg('Uusi2'); ok('another new account is a player', N2.a.prof.rank === 1 && N2.a.user.mod === false);
O.c.send({ h: 'cmd', c: 'rank', who: 'Pelaaja1', rank: 1 }); await O.c.wait('notice'); await sleep(300);
ok('back to player', lastP(P.c)?.rank === 1 && lastP(P.c)?.mod === false && (P.c.msgs.filter(m => m.h === 'notice').pop().key === 'rank_now_player'));
P.c.send({ h: 'pub', name: 'Omistaja' }); ok('profile card shows the rank', (await P.c.wait('pub')).p.rank === 3);
const P2 = await conn(); P2.send({ h: 'acc_login', email: 'Pelaaja1@t.fi', pass: '123456' }); ok('rank after a new login', (await P2.wait('auth_ok')).prof.rank === 1);
process.exit(0);
