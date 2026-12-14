// Pikselihuone (src/rooms/pixel.ts) against a local server: two players see each other, walk, chat, typing, motto, furniture.
// npx tsx test/pixel.ts [ws://localhost:8090/ws]
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8090/ws';
type C = { ws: WebSocket; msgs: any[]; wait: (h: string, ms?: number, f?: (m: any) => boolean) => Promise<any>; send: (o: any) => void };
function conn(): Promise<C> {
  return new Promise(res => {
    const ws = new WebSocket(URL), msgs: any[] = [], waiters: { h: string; f?: (m: any) => boolean; r: (m: any) => void }[] = [];
    ws.on('message', d => { const m = JSON.parse(d.toString()); msgs.push(m); for (const w of waiters.splice(0)) if (w.h === m.h && !m._used && (!w.f || w.f(m))) w.r(m); else waiters.push(w); });
    const c: C = { ws, msgs, send: o => ws.send(JSON.stringify(o)),
      wait: (h, ms = 5000, f) => new Promise((r, j) => { const x = msgs.find(m => m.h === h && !m._used && (!f || f(m))); if (x) { x._used = 1; return r(x); }
        const t = setTimeout(() => j(new Error('timeout ' + h)), ms); waiters.push({ h, f, r: m => { clearTimeout(t); m._used = 1; r(m); } }); }) };
    ws.on('open', async () => { c.send({ h: 'hello', v: 1 }); await c.wait('welcome'); res(c); });
  });
}
let fails = 0;
const ok = (name: string, cond: boolean, extra = '') => { if (!cond) fails++; console.log((cond ? 'OK   ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); };
const clear = (...cs: C[]) => cs.forEach(c => c.msgs.forEach(m => m._used = 1));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tag = Date.now().toString(36).slice(-5);
async function reg(n: string) { const c = await conn(); c.send({ h: 'acc_register', name: n, email: n.toLowerCase() + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); return { c, a }; }

const X0 = 0, Y0 = 3;   // the lobby's test corner: spawn at X0,Y0+2, statue at X0+4,Y0
const A = await reg('Aatu' + tag), B = await reg('Bea' + tag);
A.c.send({ h: 'px_walk', x: 1, y: 1 }); await sleep(150); ok('no room before entering: walk ignored', !A.c.msgs.some(m => m.h.startsWith('px_')));
A.c.send({ h: 'px_enter' }); const ra = await A.c.wait('px_room');
ok('room arrives', ra.room.id === 'aula' && ra.room.heightmap.length === 8 && ra.room.heightmap[0].length === 9 && ra.me === A.a.user.id, JSON.stringify(ra.room.spawn));
ok('cat statue in the room', ra.furni.length === 1 && ra.furni[0].id === 'kissapatsas' && ra.furni[0].x === X0 + 4 && ra.furni[0].y === Y0);
ok('cat statue is a public exhibit: no owner, no serial', ra.furni[0].kind === 'exhibit' && Object.keys(ra.furni[0]).sort().join() === 'i,id,kind,rot,x,y');
ok('I am at the door', ra.users.length === 1 && ra.users[0].x === X0 && ra.users[0].y === Y0 + 2 && ra.users[0].name === 'Aatu' + tag);
B.c.send({ h: 'px_enter' }); const rb = await B.c.wait('px_room');
ok('second player sees the first', rb.users.length === 2 && rb.users.some((u: any) => u.id === A.a.user.id));
const j = await A.c.wait('px_join'); ok('first player sees the second come in', j.u.id === B.a.user.id && j.u.name === 'Bea' + tag);

// walking: the same steps to both, at Habbo speed
const t0 = Date.now(); A.c.send({ h: 'px_walk', x: X0 + 3, y: Y0 + 2 });
const s1a = await A.c.wait('px_step'), s1b = await B.c.wait('px_step');
ok('step to both players', s1a.id === A.a.user.id && s1b.nx === X0 + 1 && s1b.ny === Y0 + 2 && s1b.x === X0 + 0 && s1b.dir === 2, JSON.stringify(s1b));
await B.c.wait('px_step', 2000, m => m.nx === X0 + 2); const s3 = await B.c.wait('px_step', 2000, m => m.nx === X0 + 3);
const stop = await B.c.wait('px_stop', 2000); const took = Date.now() - t0;
ok('three straight steps, then stop at 3,2', s3.nx === X0 + 3 && stop.x === X0 + 3 && stop.y === Y0 + 2, JSON.stringify(stop));
ok('0.5 s per straight step', took >= 1450 && took < 1800, took + ' ms');
// the statue blocks: a path round it, never onto it
clear(A.c, B.c); A.c.send({ h: 'px_walk', x: X0 + 4, y: Y0 + 0 }); const blocked = await A.c.wait('px_stop', 2000);
ok('statue tile: no walking there', blocked.x === X0 + 3 && blocked.y === Y0 + 2 && !A.c.msgs.some(m => m.h === 'px_step' && !m._used));
// other player in the way: walk round
clear(A.c, B.c); B.c.send({ h: 'px_walk', x: X0 + 4, y: Y0 + 2 });
const bSteps: any[] = []; for (;;) { const m = await A.c.wait('px_step', 4000, x => x.id === B.a.user.id).catch(() => null); if (!m) break; bSteps.push(m); if (m.nx === X0 + 4 && m.ny === Y0 + 2) break; }
ok('walks round the other player', bSteps.length > 0 && !bSteps.some(m => m.nx === X0 + 3 && m.ny === Y0 + 2) && bSteps.at(-1)?.nx === X0 + 4, bSteps.map(m => m.nx + ',' + m.ny).join(' '));
await A.c.wait('px_stop', 3000, m => m.id === B.a.user.id);
// new goal mid-walk: the step finishes, then the new route
clear(A.c, B.c); A.c.send({ h: 'px_walk', x: X0 + 2, y: Y0 + 4 }); await A.c.wait('px_step', 1000, m => m.id === A.a.user.id); A.c.send({ h: 'px_walk', x: X0 + 0, y: Y0 + 2 });
const st2 = await B.c.wait('px_stop', 6000, m => m.id === A.a.user.id); ok('new goal mid-walk', st2.x === X0 + 0 && st2.y === Y0 + 2, JSON.stringify(st2));

// chat
A.c.send({ h: 'px_typing', on: true }); const ty = await B.c.wait('px_typing'); ok('typing bubble to the other', ty.id === A.a.user.id && ty.on === true);
ok('typing not echoed to myself', !A.c.msgs.some(m => m.h === 'px_typing'));
A.c.send({ h: 'px_chat', text: 'Moi kaikki :D' });
const ca = await A.c.wait('px_chat'), cb = await B.c.wait('px_chat'); ok('chat to everyone', ca.text === 'Moi kaikki :D' && cb.id === A.a.user.id && cb.text === 'Moi kaikki :D');
A.c.send({ h: 'px_chat', text: 'toinen' }); ok('too fast is refused', (await A.c.wait('px_fail')).why.includes('Slow'));
await sleep(1300); A.c.send({ h: 'px_chat', text: '<script>alert(1)</script>' }); ok('code is refused', (await A.c.wait('px_fail')).why.includes('Code'));
await sleep(1300); A.c.send({ h: 'px_chat', text: 'x'.repeat(101) }); ok('over 100 characters refused', (await A.c.wait('px_fail')).why.includes('100'));
const C2 = await reg('Dora' + tag); C2.c.send({ h: 'px_enter' }); const rd = await C2.c.wait('px_room');
ok('newcomer gets the chat history', Array.isArray(rd.history) && rd.history.some((m: any) => m.text === 'Moi kaikki :D' && m.name === 'Aatu' + tag && m.t > 0), JSON.stringify(rd.history));
ok('refused messages are not in the history', !rd.history.some((m: any) => /toinen|script/.test(m.text)));
C2.c.ws.close(); await A.c.wait('px_left');
// looks: no ready outfits any more; a newcomer is the plain own character (tone 2, no clothes)
ok('newcomer is the plain own character', ra.users[0].skin === 'pd:2', ra.users[0].skin);
A.c.send({ h: 'px_skin', skin: 'neulepaita' }); A.c.send({ h: 'px_skin', skin: 'pd:4.top=liekkicollege' });
const sk = await B.c.wait('px_skin'); ok('ready outfit refused, own look accepted', sk.skin === 'pd:4.top=liekkicollege', sk.skin);
await sleep(450);
// motto, turning, furniture
A.c.send({ h: 'px_motto', text: 'Pixeltown <3' }); const mo = await B.c.wait('px_motto'); ok('motto to others', mo.motto === 'Pixeltown 3' && mo.id === A.a.user.id, mo.motto);
A.c.send({ h: 'px_dir', dir: 6 }); ok('turning to others', (await B.c.wait('px_dir')).dir === 6);
B.c.send({ h: 'px_rot', i: 0 }); await sleep(300); ok('a normal player cannot rotate the statue', !A.c.msgs.some(m => m.h === 'px_rot'));
const M = await conn(); M.send({ h: 'acc_register', name: 'Maestro', email: 'maestro@t.fi', pass: '123456', char: 'ruska' });
let ma = await M.wait('auth_fail', 1500).then(() => null).catch(() => 1);
if (!ma) { M.send({ h: 'acc_login', email: 'maestro@t.fi', pass: '123456' }); }
await M.wait('auth_ok'); M.send({ h: 'px_enter' }); await M.wait('px_room');
M.send({ h: 'px_rot', i: 0 }); const r1 = await A.c.wait('px_rot'), r2 = await B.c.wait('px_rot'); ok('Maestro rotates the statue for everyone', r1.rot === 1 && r2.rot === 1);
M.ws.close(); await A.c.wait('px_left');
// someone new sees the current state
const C3 = await reg('Cecil' + tag); C3.c.send({ h: 'px_enter' }); const rc = await C3.c.wait('px_room');
const ua = rc.users.find((u: any) => u.id === A.a.user.id);
ok('newcomer sees positions, motto and rotated statue', rc.users.length === 3 && ua.motto === 'Pixeltown 3' && ua.dir === 6 && rc.furni[0].rot === 1);
// leaving
B.c.ws.close(); const lf = await A.c.wait('px_left'); ok('closing the game leaves the room', lf.id === B.a.user.id);
// motto saved with the account: log in again
A.c.ws.close(); await sleep(3500);
const A2 = await conn(); A2.send({ h: 'acc_login', email: ('aatu' + tag) + '@t.fi', pass: '123456' }); await A2.wait('auth_ok');
A2.send({ h: 'px_enter' }); const ra2 = await A2.wait('px_room'); ok('motto kept on the account', ra2.users.find((u: any) => u.id === A.a.user.id)?.motto === 'Pixeltown 3');
console.log(fails ? `pixel: ${fails} FAIL` : 'pixel: all ok'); process.exit(fails ? 1 : 0);
