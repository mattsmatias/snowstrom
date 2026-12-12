// Rare Market packets against a local server (in-memory registry, same rules as migrations 008–010):
// TEST_HOOKS=1 MARKET_TEST_ADMIN=Admin<tag> ... npx tsx test/market.ts [ws://localhost:8090/ws]  (the test sets the tag via env MARKET_TAG)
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
let fails = 0, n = 0;
const ok = (name: string, cond: boolean, extra = '') => { n++; if (!cond) fails++; console.log((cond ? 'OK   ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); };
const ref = () => 'r' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
const tag = process.env.MARKET_TAG!;
async function reg(nm: string) { const c = await conn(); c.send({ h: 'acc_register', name: nm, email: nm.toLowerCase() + '@t.fi', pass: '123456', char: 'ruska' }); const a = await c.wait('auth_ok'); return { c, a }; }
const res = async (c: C, op: string) => { const m = await c.wait('mk_ok', 5000, x => x.op === op).catch(() => null) ?? null; if (m) return { ok: true, m }; const e = c.msgs.find(x => x.h === 'mk_err' && x.op === op && !x._used); if (e) e._used = 1; return { ok: false, code: e?.code }; };
async function ask(c: C, p: any) { c.send(p); const t = Date.now(); while (Date.now() - t < 5000) { const o = c.msgs.find(x => x.h === 'mk_ok' && x.op === p.h && !x._used), e = c.msgs.find(x => x.h === 'mk_err' && x.op === p.h && !x._used); if (o) { o._used = 1; return { ok: true, m: o }; } if (e) { e._used = 1; return { ok: false, code: e.code }; } await new Promise(r => setTimeout(r, 20)); } return { ok: false, code: 'timeout' }; }
void res;

const M = await reg('Admin' + tag), A = await reg('Aada' + tag), B = await reg('Bert' + tag);
// guests and strangers
M.c.send({ h: 'mk_me' }); const mm = await M.c.wait('mk_me');
ok('admin gets coins and all permissions', mm.coins === 100 && mm.perms.length === 8 && mm.eco.feePct === 5, JSON.stringify(mm.perms));
A.c.send({ h: 'mk_me' }); const am = await A.c.wait('mk_me'); ok('player: 100 coins, no items, no permissions', am.coins === 100 && am.items.length === 0 && am.perms.length === 0);
A.c.send({ h: 'adm_get' }); ok('player cannot open the admin tool', (await A.c.wait('mk_err')).code === 'no_permission');
let r = await ask(A.c, { h: 'adm_define', id: 'kissapatsas_x', name: 'X', rarity: 'rare', reason: 'hack' }); ok('player cannot define items', !r.ok && r.code === 'no_permission', r.code);
// admin defines, releases, issues
r = await ask(M.c, { h: 'adm_define', id: 'kissapatsas_kulta' + tag, name: 'Kultainen kissapatsas', rarity: 'ltd', max: 3, reason: 'ensimmäinen' }); ok('admin defines an LTD (3)', r.ok, r.code);
r = await ask(M.c, { h: 'adm_define', id: 'kissapatsas_kulta' + tag, name: 'X', rarity: 'rare', reason: 'tupla' }); ok('same id twice: exists', r.code === 'exists', r.code);
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'ennen julkaisua', ref: ref() }); ok('cannot issue before release', r.code === 'not_released', r.code);
r = await ask(M.c, { h: 'adm_release', id: 'kissapatsas_kulta' + tag, reason: 'julkaisu' }); ok('release', r.ok, r.code);
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'testijako Aadalle', ref: ref() }); ok('issue #1 to Aada', r.ok && r.m.serial === 1, JSON.stringify(r));
ok('Aada hears about the new item', !!(await A.c.wait('mk_gift_in').catch(() => null)));
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Ei' + tag, reason: 'testijako tuntemattomalle', ref: ref() }); ok('unknown player: no_player', r.code === 'no_player', r.code);
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'x', ref: ref() }); ok('reason too short', r.code === 'reason_required', r.code);
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'lyhyt', ref: ref() }); ok('significant action needs 10 chars', r.code === 'reason_too_short', r.code);
M.c.send({ h: 'adm_get' }); const ad = await M.c.wait('adm_data', 5000, x => x.defs.some((d: any) => d.id === 'kissapatsas_kulta' + tag && d.issued === 1));
ok('admin data: type, issued 1, audit log', !!ad && ad.audit.some((x: any) => x.action === 'issue'));
// selling and buying
A.c.send({ h: 'mk_me' }); let a2 = await A.c.wait('mk_me', 5000, x => x.items.length === 1); const item = a2.items[0];
ok('Aada has the item with serial and name', item.serial === 1 && item.name === 'Kultainen kissapatsas' && item.rarity === 'ltd' && item.max === 3);
r = await ask(B.c, { h: 'mk_sell', item: item.id, price: 50, ref: ref() }); ok('Bert cannot sell it', r.code === 'not_owner', r.code);
r = await ask(A.c, { h: 'mk_sell', item: item.id, price: 80, ref: ref() }); ok('Aada lists it for 80', r.ok, r.code); const lid = r.m?.listing;
B.c.send({ h: 'mk_list' }); const ml = await B.c.wait('mk_list'); const L = ml.list.find((x: any) => x.id === lid);
ok('market shows it with seller and price', !!L && L.seller === 'Aada' + tag && L.price === 80 && !L.mine);
r = await ask(A.c, { h: 'mk_buy', listing: lid, ref: ref() }); ok('cannot buy own', r.code === 'own_listing', r.code);
const bref = ref();
r = await ask(B.c, { h: 'mk_buy', listing: lid, ref: bref }); ok('Bert buys for 80, has 20 left', r.ok && r.m.coins === 20, JSON.stringify(r));
const sold = await A.c.wait('mk_sold').catch(() => null); ok('Aada hears: sold, got 76', !!sold && sold.got === 76 && sold.buyer === 'Bert' + tag);
r = await ask(B.c, { h: 'mk_buy', listing: lid, ref: bref }); ok('same buy again: same answer, no second charge', r.ok && r.m.coins === 20, JSON.stringify(r));
A.c.send({ h: 'mk_me' }); a2 = await A.c.wait('mk_me', 5000, x => x.coins === 176); ok('Aada has 176 coins and no item', !!a2 && a2.items.length === 0);
// gift and cancel
B.c.send({ h: 'mk_me' }); const b2 = await B.c.wait('mk_me', 5000, x => x.items.length === 1);
r = await ask(B.c, { h: 'mk_sell', item: b2.items[0].id, price: 500, ref: ref() }); const l2 = r.m?.listing;
r = await ask(A.c, { h: 'mk_buy', listing: l2, ref: ref() }); ok('not enough coins', r.code === 'no_coins', r.code);
r = await ask(B.c, { h: 'mk_gift', item: b2.items[0].id, to: 'Aada' + tag, ref: ref() }); ok('listed item cannot be gifted', r.code === 'item_busy', r.code);
r = await ask(B.c, { h: 'mk_unsell', listing: l2 }); ok('Bert cancels', r.ok, r.code);
r = await ask(B.c, { h: 'mk_gift', item: b2.items[0].id, to: 'Aada' + tag, ref: ref() }); ok('Bert gifts it to Aada', r.ok, r.code);
// admin removal
M.c.send({ h: 'adm_items', def: 'kissapatsas_kulta' + tag }); const ai = await M.c.wait('adm_items'); ok('admin sees the copy and its owner', ai.list.length === 1 && ai.list[0].owner === 'Aada' + tag);
r = await ask(M.c, { h: 'adm_remove', item: ai.list[0].id, reason: 'testipoisto kaupasta', ref: ref() }); ok('admin removes it', r.ok, r.code);
A.c.send({ h: 'mk_me' }); a2 = await A.c.wait('mk_me', 5000, x => x.items.length === 0); ok('gone from Aada', !!a2);
// realtime, item card, reprice, buy at confirmed price
r = await ask(M.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Bert' + tag, reason: 'testijako Bertille', ref: ref() }); ok('issue #2 to Bert', r.ok, r.code);
B.c.msgs.forEach(m => m._used = 1); B.c.send({ h: 'mk_me' }); const bme = await B.c.wait('mk_me', 5000, x => x.items.some((i: any) => i.location === 'inventory'));
r = await ask(B.c, { h: 'mk_sell', item: bme.items[0].id, price: 30, ref: ref() }); const l3 = r.m?.listing;
ok('everyone hears the market changed', !!(await A.c.wait('mk_dirty', 3000).catch(() => null)) && !!(await M.c.wait('mk_dirty', 3000).catch(() => null)));
A.c.send({ h: 'mk_item', item: bme.items[0].id }); const card = await A.c.wait('mk_item');
ok('item card: owner, history, for sale', card.item.owner === 'Bert' + tag && card.item.price === 30 && card.hist.length >= 1 && card.hist[0].kind === 'issue' && card.market.last === 80, JSON.stringify(card).slice(0, 300));
r = await ask(B.c, { h: 'mk_reprice', listing: l3, price: 40 }); ok('seller changes price 30 → 40', r.ok, r.code);
r = await ask(A.c, { h: 'mk_buy', listing: l3, price: 30, ref: ref() }); ok('buyer confirmed 30: refused (price_changed)', r.code === 'price_changed', r.code);
r = await ask(B.c, { h: 'mk_unsell', listing: l3 }); ok('cancel', r.ok, r.code);
B.c.msgs.forEach(m => m._used = 1); B.c.send({ h: 'mk_me' }); const bme2 = await B.c.wait('mk_me', 5000, x => x.items.some((i: any) => i.location === 'inventory'));
ok('my items carry market numbers (last sale 80)', bme2.items[0].last === 80 && bme2.items[0].sales === 1);
// history
B.c.send({ h: 'mk_hist' }); const hb = await B.c.wait('mk_hist'); ok('Bert history: bought for 80 from Aada', hb.list.length === 1 && !hb.list[0].sold && hb.list[0].price === 80 && hb.list[0].other === 'Aada' + tag);
A.c.send({ h: 'mk_hist' }); const ha = await A.c.wait('mk_hist'); ok('Aada history: sold, fee 4', ha.list.length === 1 && ha.list[0].sold && ha.list[0].fee === 4);
// permissions: not to self; revoked permission stops working in the open session
r = await ask(M.c, { h: 'adm_grant', name: 'Admin' + tag, perm: 'item_issue', reason: 'oma oikeus testi', off: true }); ok('admin cannot change own permissions', r.code === 'self_grant', r.code);
r = await ask(M.c, { h: 'adm_grant', name: 'Aada' + tag, perm: 'item_issue', reason: 'Aada auttaa jaossa' }); ok('admin grants Aada issue rights', r.ok, r.code);
r = await ask(A.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'Aadan oma testijako', ref: ref() }); ok('Aada can issue', r.ok, r.code);
r = await ask(M.c, { h: 'adm_grant', name: 'Aada' + tag, perm: 'item_issue', reason: 'oikeus pois Aadalta', off: true }); ok('admin revokes it', r.ok, r.code);
r = await ask(A.c, { h: 'adm_issue', def: 'kissapatsas_kulta' + tag, to: 'Aada' + tag, reason: 'Aadan oma testijako', ref: ref() }); ok('revoked right stops at once (same session)', r.code === 'no_permission', r.code);
// bad shapes
r = await ask(A.c, { h: 'mk_sell', item: 1, price: -5, ref: ref() }); ok('negative price refused', !r.ok);
r = await ask(A.c, { h: 'mk_buy', listing: 1, ref: 'short' }); ok('bad ref refused', !r.ok);
// market value (013): from finished accepted trades only, recalculated on the server
{
  const D = 'arvo' + tag;
  r = await ask(M.c, { h: 'adm_define', id: D, name: 'Arvopatsas', rarity: 'rare', reason: 'arvotesti' }); r = await ask(M.c, { h: 'adm_release', id: D, reason: 'arvotesti' });
  const listings: number[] = [];
  const deal = async (S: typeof M, sn: string, Bc: typeof M, price: number) => {
    const x = await ask(M.c, { h: 'adm_issue', def: D, to: sn, reason: 'arvotestin esinejako', ref: ref() });
    const y = await ask(S.c, { h: 'mk_sell', item: x.m.id, price, ref: ref() }); listings.push(y.m.listing);
    const z = await ask(Bc.c, { h: 'mk_buy', listing: y.m.listing, price, ref: ref() }); return { item: x.m.id, ok: z.ok };
  };
  const first = await deal(M, 'Admin' + tag, A, 2);
  A.c.send({ h: 'mk_item', item: first.item }); let c1 = await A.c.wait('mk_item');
  ok('value card: 1 trade = not enough data, no invented value', c1.value.status === 'insufficient' && c1.value.value === null && c1.value.trades === 1 && c1.value.minTrades === 5, JSON.stringify(c1.value).slice(0, 200));
  await deal(M, 'Admin' + tag, B, 3); await deal(A, 'Aada' + tag, B, 4); await deal(M, 'Admin' + tag, A, 5); const last = await deal(A, 'Aada' + tag, B, 6);
  ok('five trades went through', last.ok);
  A.c.msgs.forEach(m => m._used = 1); A.c.send({ h: 'mk_item', item: last.item }); c1 = await A.c.wait('mk_item');
  ok('value card: median 4 from 5 trades / 3 pairs', c1.value.status === 'ok' && c1.value.value === 4 && c1.value.pairs === 3 && c1.value.lastPrice === 6 && c1.value.high === 6 && c1.value.count === 5, JSON.stringify(c1.value).slice(0, 240));
  const x = await ask(M.c, { h: 'adm_issue', def: D, to: 'Admin' + tag, reason: 'arvotestin esinejako', ref: ref() });
  await ask(M.c, { h: 'mk_sell', item: x.m.id, price: 500, ref: ref() });
  B.c.msgs.forEach(m => m._used = 1); B.c.send({ h: 'mk_list' }); const ml = await B.c.wait('mk_list');
  ok('market list carries the type value (not the asking price)', ml.values[D] && ml.values[D].value === 4 && ml.values[D].status === 'ok', JSON.stringify(ml.values[D]));
  r = await ask(A.c, { h: 'adm_flag', listing: listings[0], kind: 'test', reason: 'testikauppa ennen julkaisua' }); ok('player without market_review cannot mark trades', !r.ok && r.code === 'no_permission', r.code);
  r = await ask(M.c, { h: 'adm_flag', listing: listings[0], kind: 'test', reason: 'testikauppa ennen julkaisua' }); ok('staff marks a test trade', r.ok, r.code);
  const ad = await M.c.wait('adm_data', 5000, m => Array.isArray(m.flags) && m.flags.length > 0);
  ok('admin sees flags and recent trades', ad.flags.some((f: any) => f.kind === 'test') && ad.trades.length >= 5);
  A.c.msgs.forEach(m => m._used = 1); A.c.send({ h: 'mk_item', item: last.item }); c1 = await A.c.wait('mk_item');
  ok('test trade left out: 4 trades, last value kept as stale', c1.value.status === 'stale' && c1.value.value === 4 && c1.value.trades === 4 && c1.value.excluded === 1, JSON.stringify(c1.value).slice(0, 200));
  M.c.send({ h: 'mk_item', item: x.m.id }); const own = await M.c.wait('mk_item');
  ok('asking price 500 is the cheapest ask, not the value', own.value.lowAsk === 500 && own.value.value === 4);
}
console.log(`market: ${n - fails}/${n} ok`); process.exit(fails ? 1 : 0);
