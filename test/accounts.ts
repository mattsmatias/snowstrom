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
A.send({ h: 'login_guest', name: 'x' }); const g = await A.wait('auth_fail'); ok('guests refused when not allowed', g.why === 'login_needed' || g.why === 'guests_off', g.why);
A.send({ h: 'acc_register', name: 'Pelaaja A', email: 'a@test.fi', pass: '123456', char: 'usva' }); const ra = await A.wait('auth_ok');
ok('register', !!ra.token && ra.prof.crowns === 70 && ra.prof.char === 'usva', `crowns ${ra.prof.crowns}`);
const B = await conn(); B.send({ h: 'acc_register', name: 'pelaaja a', email: 'b@test.fi', pass: '123456', char: 'ruska' }); ok('name taken (case-insensitive)', (await B.wait('auth_fail')).why === 'name_taken');
B.send({ h: 'acc_register', name: 'Pelaaja B', email: 'A@TEST.fi', pass: '123456', char: 'ruska' }); ok('email taken', (await B.wait('auth_fail')).why === 'email_taken');
B.send({ h: 'acc_register', name: 'Pelaaja B', email: 'b@test.fi', pass: '123456', char: 'ruska' }); const rb = await B.wait('auth_ok'); ok('register B', !!rb.token);
const W = await conn(); W.send({ h: 'acc_login', email: 'a@test.fi', pass: 'wrong1' }); ok('wrong password refused', (await W.wait('auth_fail')).why === 'wrong_login');
// shop
A.send({ h: 'buy', kind: 'fx', id: 'revontuli', ref: 'ref-aaaaaaaa1' }); let p = (await A.wait('prof')).p; ok('buy effect 50', p.crowns === 20 && p.fx.includes('revontuli'), `crowns ${p.crowns}`);
A.send({ h: 'buy', kind: 'fx', id: 'revontuli', ref: 'ref-aaaaaaaa2' }); const n1 = await A.wait('notice'); p = (await A.wait('prof')).p; ok('cannot buy twice', n1.key === 'buy_owned' && p.crowns === 20);
A.send({ h: 'buy', kind: 'hero', id: 'kaiku', ref: 'ref-aaaaaaaa3' }); p = (await A.wait('prof')).p; ok('buy hero 15', p.crowns === 5 && p.unlocked.includes('hero:kaiku'));
A.send({ h: 'buy', kind: 'hero', id: 'kaiku', ref: 'ref-aaaaaaaa3' }); await A.wait('notice'); p = (await A.wait('prof')).p; ok('same purchase ref not charged twice', p.crowns === 5);
A.send({ h: 'buy', kind: 'hero', id: 'sammal', ref: 'ref-aaaaaaaa4' }); const n2 = await A.wait('notice'); p = (await A.wait('prof')).p; ok('not enough crowns', n2.key === 'buy_no_crowns' && p.crowns === 5);
A.send({ h: 'buy', kind: 'hero', id: 'kaiku', ref: 'ref-aaaaaaaa5', price: 0 }); await A.wait('notice'); p = (await A.wait('prof')).p; ok('client price ignored', p.crowns === 5);
// login elsewhere + resume
const A2 = await conn(); A2.send({ h: 'acc_resume', token: ra.token }); const r2 = await A2.wait('auth_ok'); ok('resume with token', r2.user.name === 'Pelaaja A' && r2.prof.crowns === 5);
await new Promise(r => setTimeout(r, 300)); ok('older session closed (no duplicate)', A.ws.readyState !== 1);
// look: hero not owned
A2.send({ h: 'room_enter', room: 'lobby' }); await A2.wait('room'); A2.send({ h: 'look', char: 'sammal', skin: 'perus' }); ok('cannot wear hero not owned', (await A2.wait('notice')).key === 'not_owned');
// match rewards
B.send({ h: 'q_join', mode: '3v3' }); A2.send({ h: 'q_join', mode: '3v3' });
const [ma, mb] = await Promise.all([A2.wait('m_start', 15000), B.wait('m_start', 15000)]); ok('same match', ma.id === mb.id);
const [ea] = await Promise.all([A2.wait('m_end', 60000), B.wait('m_end', 60000)]);
const pa = (await A2.wait('prof', 5000)).p, pb = (await B.wait('prof', 5000)).p;
const ta = ma.you.team, wa = ea.win === -1 ? 'draw' : ea.win === ta ? 'win' : 'loss';
ok('reward A from server result', pa.matches === 1 && pa.crowns === 5 + (wa === 'win' ? 1 : 0), `${wa} crowns ${pa.crowns} score ${pa.score.all}`);
ok('reward B', pb.matches === 1, `crowns ${pb.crowns} score ${pb.score.all}`);
B.send({ h: 'top', kind: 'all' }); const t = await B.wait('top'); ok('leaderboard from server', t.rows.length === 2, t.rows.map((r: any) => r.name + ':' + r.score).join(', '));
process.exit(0);
