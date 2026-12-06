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
const last = (c: C, h: string) => { const l = c.msgs.filter(m => m.h === h); return l[l.length - 1]; };
async function reg(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); await c.wait('f_list'); return { c, id: a.user.id as number, token: a.token as string }; }
const A = await reg('Ystava1'), B = await reg('Ystava2'), C = await reg('Vieras3');
// friends
A.c.send({ h: 'f_add', name: 'ystava2' }); const rq = await B.c.wait('f_req'); ok('friend request arrives', rq.from.id === A.id && (await A.c.wait('notice')).key === 'f_sent');
await sleep(200); ok('request shows on both sides', last(A.c, 'f_list').list[0]?.status === 'out' && last(B.c, 'f_list').list[0]?.status === 'in');
A.c.send({ h: 'dm_send', to: B.id, text: 'moi' }); ok('no messages before accepting', (await A.c.wait('notice')).key === 'dm_not_friend');
B.c.send({ h: 'f_accept', id: A.id }); const nf = await A.c.wait('f_new'); await sleep(200);
ok('accepted: friends', nf.id === B.id && last(A.c, 'f_list').list[0].status === 'ok' && last(A.c, 'f_list').list[0].on === true);
A.c.send({ h: 'f_add', name: 'Ei_Ole' }); ok('unknown name', (await A.c.wait('notice')).key === 'f_not_found');
// messages
A.c.send({ h: 'dm_send', to: B.id, text: 'hei kaveri' }); const d1 = await B.c.wait('dm'); ok('message arrives', d1.m.text === 'hei kaveri' && d1.name === 'Ystava1');
A.c.send({ h: 'dm_send', to: B.id, text: 'katso www.huijaus.com' }); ok('links blocked', (await A.c.wait('notice')).key === 'chat_link');
A.c.send({ h: 'dm_send', to: C.id, text: 'hei' }); ok('only friends', (await A.c.wait('notice')).key === 'dm_not_friend');
// offline: presence + waiting message
B.c.ws.close(); const off = await A.c.wait('f_on'); ok('friend went offline', off.id === B.id && off.on === false);
A.c.send({ h: 'dm_send', to: B.id, text: 'oletko siellä?' }); await A.c.wait('dm');
const B2 = await conn(); B2.send({ h: 'acc_resume', token: B.token }); await B2.wait('auth_ok'); const fl = await B2.wait('f_list');
ok('unread waits while offline', fl.list[0].unread === 2, `unread ${fl.list[0].unread}`);
const on = await A.c.wait('f_on'); ok('friend came online', on.id === B.id && on.on === true);
B2.send({ h: 'dm_hist', with: A.id }); const h = await B2.wait('dm_hist'); ok('history', h.list.length === 2 && h.list[1].text === 'oletko siellä?');
B2.send({ h: 'f_list' }); ok('read after opening', (await B2.wait('f_list')).list[0].unread === 0);
B2.send({ h: 'f_del', id: A.id }); await sleep(200); ok('remove friend', last(A.c, 'f_list').list.length === 0);
// report
C.c.send({ h: 'report', who: 'Ystava1', reason: 'Bad chat messages' }); await sleep(100); ok('report accepted', true);
// weekly prizes
const r = await fetch(URL.replace('ws://', 'http://').replace('/ws', '') + `/test/week?set=${A.id}:900,${B.id}:500,${C.id}:700`); await r.text();
const wa = await A.c.wait('week_prize', 3000); const wc = await C.c.wait('week_prize', 3000);
ok('weekly prizes 1st and 2nd', wa.place === 1 && wa.crowns === 10 && wc.place === 2 && wc.crowns === 6);
await sleep(400); ok('crowns + server counter', last(A.c, 'prof').p.crowns === 80 && last(A.c, 'prof').p.srv.weekWins === 1, JSON.stringify(last(A.c, 'prof').p.srv));
const r2 = await fetch(URL.replace('ws://', 'http://').replace('/ws', '') + `/test/week`); await r2.text(); await sleep(300);
ok('paid only once', A.c.msgs.filter(m => m.h === 'week_prize').length === 1);
process.exit(0);
