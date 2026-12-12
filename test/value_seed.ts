// Local screenshots only: builds real price history on a local test server (in-memory registry) by moving its clock
// back and doing real trades over ~90 days. Needs TEST_HOOKS=1 MARKET_TEST_ADMIN=Ad<tag> MARKET_TEST_START=1234567.
//   npx tsx test/value_seed.ts <tag>   → prints the item ids as JSON
import WebSocket from 'ws';
const URL = 'ws://localhost:8090/ws', tag = process.argv[2];
type C = { send: (o: any) => void; ask: (o: any) => Promise<any>; wait: (h: string) => Promise<any> };
function conn(): Promise<C> {
  return new Promise(res => {
    const ws = new WebSocket(URL), q: any[] = [], w: ((m: any) => boolean)[] = [];
    ws.on('message', d => { const m = JSON.parse(d.toString()); const i = w.findIndex(f => f(m)); if (i >= 0) w.splice(i, 1); else q.push(m); });
    const wait = (f: (m: any) => boolean) => new Promise<any>((r, j) => { const i = q.findIndex(f); if (i >= 0) return r(q.splice(i, 1)[0]);
      const t = setTimeout(() => j(new Error('timeout ' + f.toString().slice(0, 80) + ' ' + JSON.stringify(q.slice(-3)).slice(0, 300))), 8000); w.push(m => { if (!f(m)) return false; clearTimeout(t); r(m); return true; }); });
    const c: C = { send: o => ws.send(JSON.stringify(o)), wait: h => wait(m => m.h === h),
      ask: async o => { await new Promise(r => setTimeout(r, 60)); c.send(o); const m = await wait(x => (x.h === 'mk_ok' || x.h === 'mk_err') && x.op === o.h); if (m.h === 'mk_err') throw new Error(o.h + ': ' + m.code); return m; } };
    ws.on('open', async () => { c.send({ h: 'hello', v: 1 }); await wait(m => m.h === 'welcome'); res(c); });
  });
}
const reg = async (nm: string) => { const c = await conn(); c.send({ h: 'acc_register', name: nm, email: nm.toLowerCase() + '@t.fi', pass: 'salasana1', char: 'ruska' }); await c.wait('auth_ok'); c.send({ h: 'mk_me' }); await c.wait('mk_me'); return c; };
let n = 0; const ref = () => 'seed' + (++n) + Math.random().toString(36).slice(2, 10);
const M = await reg('Ad' + tag);
const P: Record<string, C> = {}; for (const k of ['Aino', 'Eino', 'Iida', 'Otto', 'Ukko', 'Ylva']) P[k] = await reg(k + tag);
const clock = (hours: number) => M.ask({ h: 'mk_test_clock', price: 100000 + hours });
const def = async (id: string, name: string, rarity: string, max?: number) => { await M.ask({ h: 'adm_define', id, name, rarity, max, reason: 'kuvakaappausten esine' }); await M.ask({ h: 'adm_release', id, reason: 'kuvakaappausten esine' }); };
const deal = async (d: string, s: string, b: string, price: number) => {
  const x = await M.ask({ h: 'adm_issue', def: d, to: s + tag, reason: 'kuvakaappausten esinejako', ref: ref() });
  const l = await P[s].ask({ h: 'mk_sell', item: x.id, price, ref: ref() }); await P[b].ask({ h: 'mk_buy', listing: l.listing, price, ref: ref() }); return x.id as number;
};
const pairs: [string, string][] = [['Aino', 'Eino'], ['Iida', 'Otto'], ['Ukko', 'Ylva']];
const up = 'kissapatsas_juhla' + tag, down = 'kissapatsas_sini' + tag, few = 'kissapatsas_uusi' + tag, com = 'kissapatsas_tavis' + tag, flat = 'kissapatsas_tasa' + tag;
await def(up, 'Kultainen juhlakissapatsas aulan suurista avajaisista', 'ltd', 500);
await def(down, 'Sininen kissapatsas', 'rare'); await def(flat, 'Hopeinen kissapatsas', 'rare'); await def(few, 'Uusi kissapatsas', 'ltd', 50); await def(com, 'Tavallinen kissapatsas', 'common');
const ids: Record<string, number> = {};
// 90 päivää: kauppa 5,5 päivän välein (3 paria); nouseva, laskeva ja tasainen sarja
for (let i = 0, hours = -90 * 24; hours <= -24; i++, hours += 132) {   // 5,5 päivän välein: 5–6 kauppaa / 30 pv, sama pari 16,5 pv välein
  await clock(hours);
  const [s, b] = pairs[i % 3];
  ids[up] = await deal(up, s, b, Math.round(40 + i * 3 + (i % 2) * 2));
  ids[down] = await deal(down, s, b, Math.max(20, 120 - i * 6));
  ids[flat] = await deal(flat, s, b, 60);
}
await clock(0);
ids[few] = await deal(few, 'Aino', 'Eino', 300); await deal(few, 'Iida', 'Otto', 320);
const c = await M.ask({ h: 'adm_issue', def: com, to: 'Aino' + tag, reason: 'kuvakaappausten esinejako', ref: ref() }); ids[com] = c.id;
// myyntiin kauppaan: pyyntöhinnat eri kuin arvo
for (const [d, s, p] of [[up, 'Ukko', 140], [down, 'Iida', 35], [flat, 'Otto', 64], [few, 'Aino', 450]] as [string, string, number][]) {
  const x = await M.ask({ h: 'adm_issue', def: d, to: s + tag, reason: 'kuvakaappausten esinejako', ref: ref() }); await P[s].ask({ h: 'mk_sell', item: x.id, price: p, ref: ref() }); ids[d + ':ask'] = x.id;
}
console.log(JSON.stringify(ids)); process.exit(0);
