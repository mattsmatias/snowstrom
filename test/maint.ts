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
const M = await conn(); M.send({ h: 'login_guest', name: 'Modi', modKey: 'testkey-123456789' }); await M.wait('auth_ok');
const P = await conn(); P.send({ h: 'acc_register', name: 'Pelaaja', email: 'p@t.fi', pass: '123456', char: 'ruska' }); const pa = await P.wait('auth_ok');
P.send({ h: 'cmd', c: 'maint_on' }); ok('players cannot start maintenance', (await P.wait('notice')).key === 'no_rights');
M.send({ h: 'cmd', c: 'maint_on' }); ok('mod starts maintenance', (await M.wait('notice')).key === 'maint_on');
const k = await P.wait('kicked'); await sleep(500); ok('players are sent out', k.why === 'maint' && P.ws.readyState !== 1);
const P2 = await conn(); P2.send({ h: 'acc_resume', token: pa.token }); ok('no login during maintenance', (await P2.wait('auth_fail')).why === 'maintenance');
ok('the moderator stays', M.ws.readyState === 1);
M.send({ h: 'cmd', c: 'maint_off' }); await M.wait('notice');
const P3 = await conn(); P3.send({ h: 'acc_resume', token: pa.token }); ok('login works again', !!(await P3.wait('auth_ok')));
process.exit(0);
