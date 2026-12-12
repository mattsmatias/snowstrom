// Market value (013) in the in-memory registry: the same rules as the database functions, with a movable clock so the
// value history is built for real over days (no backdated rows).   PIXEL_TEST=1 npx tsx test/value_mem.ts
import { MemoryItems, actorOf, type Actor } from '../src/db/items.js';
import type { Session } from '../src/net/session.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const code = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e: any) { return String(e.message); } };
const DAY = 86400000; let now = Date.parse('2026-11-01T12:00:00Z');
const it = new MemoryItems(async id => (id >= 1 && id <= 30 ? { name: 'P' + id } : null)); it.clock = () => now;
it.settings.startBalance = 1000;
const act = (id: number): Actor => actorOf({ user: { id, name: 'P' + id, guest: false } } as unknown as Session);
const M = act(1); for (const p of ['item_define', 'item_release', 'item_issue', 'audit_read'] as const) it.ownerGrant(1, p);
for (let i = 2; i <= 30; i++) if (i !== 12) await it.coins(act(i));
let n = 0; const ref = () => 'ref' + (++n) + 'xxxxxx';
const def = async (id: string, rarity: 'common' | 'rare' | 'ltd', max: number | null = null) => { await it.define(M, 'arvotesti', { id, name: id, rarity, maxEdition: max }); await it.release(M, 'arvotesti', id); };
const trade = async (d: string, s: number, b: number, price: number) => { const c = await it.issue(M, 'arvotestin esinejako', d, s, ref()); const l = await it.sell(act(s), c.id, price, ref()); await it.buy(act(b), l, ref(), price); return { item: c.id, listing: l }; };
const resell = async (item: number, s: number, b: number, price: number) => { const l = await it.sell(act(s), item, price, ref()); await it.buy(act(b), l, ref(), price); return l; };
const kinds = (l: number) => it.book.flags.filter(f => f.listing === l && f.excluded).map(f => f.kind).sort().join(',');

await def('tavis', 'common'); ok((await it.value('tavis')).status === 'none', 'COMMON: ei arvoa');
await def('kissa', 'ltd', 50);
let v = await it.value('kissa');
ok(v.status === 'insufficient' && v.value === null && Object.values(v.change!).every(x => x === null) && v.seriesAll!.length === 0, 'ei kauppoja: ei arvoa, ei muutoksia, ei käyrää');
for (const [s, b, p] of [[2, 3, 40], [4, 5, 42], [6, 7, 44], [8, 9, 46]]) await trade('kissa', s, b, p);
ok((await it.value('kissa')).status === 'insufficient', '4 kauppaa: ei vielä arvoa');
await trade('kissa', 10, 11, 50);
v = await it.value('kissa'); ok(v.status === 'ok' && v.value === 44 && v.pairs === 5, '5 kauppaa: mediaani 44');

// nousu päivien yli: uusia kauppoja 8 päivän päästä
now += 8 * DAY;
for (const [s, b, p] of [[13, 14, 60], [15, 16, 62], [17, 18, 64], [19, 20, 66], [21, 22, 68]]) await trade('kissa', s, b, p);
v = await it.value('kissa');
ok(v.value === 55 && v.change!['7d'] === 25 && v.change!['24h'] === 25 && v.change!['30d'] === null, 'nouseva: 44 → 55 (+25 %), 30 pv ei vertailua');
// lasku: halpoja kauppoja
now += 2 * DAY;
for (const [s, b, p] of [[23, 24, 20], [25, 26, 21], [27, 28, 22], [29, 30, 23], [2, 4, 24], [3, 5, 25]]) await trade('kissa', s, b, p);
v = await it.value('kissa');
ok(v.value! < 55 && v.change!['24h']! < 0, `laskeva: ${v.value} (${v.change!['24h']} %)`);
const flat = v.value; now += 2 * DAY; v = await it.value('kissa'); ok(v.value === flat && v.change!['24h'] === 0, 'muuttumaton: 0 %');
ok(v.series90!.length >= 3 && v.series90!.every(p => p[1] > 0), 'käyrässä todelliset arvot');

// poikkeava hinta
await def('sini', 'rare');
for (const [s, b] of [[2, 3], [4, 5], [6, 7], [8, 9], [10, 11]]) await trade('sini', s, b, 30);
const big = await trade('sini', 13, 15, 300); v = await it.value('sini');
ok(it.book.flags.some(f => f.listing === big.listing && f.kind === 'price_outlier' && !f.excluded) && v.value === 30 && v.high === 300, 'kallis kauppa: tarkistettavaksi, mediaani 30');

// manipulointi
await def('pun', 'rare');
const ch = await trade('pun', 14, 16, 20); const back = await resell(ch.item, 16, 14, 80); const again = await resell(ch.item, 14, 16, 90);
await it.value('pun');
ok(kinds(back).includes('roundtrip') && kinds(again).includes('wash_cycle') && kinds(ch.listing).includes('roundtrip'), 'edestakainen ketju jätetty pois');
// uusi tili (12) ostaa moninkertaisesti
await it.coins(act(12)); await def('k2', 'rare');
for (const [s, b] of [[17, 19], [21, 23], [25, 27]]) await trade('k2', s, b, 20);
const fun = await trade('k2', 29, 12, 850); await it.value('k2');
ok(kinds(fun.listing).includes('coin_funnel'), 'uusi tili: coin_funnel');
// lahja ja jako
const pre = await it.value('sini'); const g = await it.issue(M, 'arvotestin esinejako', 'sini', 2, ref()); await it.gift(act(2), g.id, 3, ref());
const post = await it.value('sini'); ok(post.value === pre.value && post.count === pre.count, 'lahja ja jako eivät vaikuta');
// ylläpidon merkintä
const first = it.book.flags.length; const lst = (await it.recentTrades(200)).filter(t => t.def === 'sini').pop()!.listing;
ok(await code(it.flagTrade(M, 'testikauppa ennen julkaisua', lst, 'test')) === 'no_permission', 'ilman oikeutta: no_permission');
it.ownerGrant(1, 'market_review');
ok(await code(it.flagTrade(M, 'lyhyt', lst, 'test')) === 'reason_too_short', 'lyhyt syy: reason_too_short');
ok(await it.flagTrade(M, 'testikauppa ennen julkaisua', lst, 'test') === true && it.book.flags.length === first + 1, 'testikauppa merkitty');
v = await it.value('sini'); ok(v.trades === 5 && v.value === 30, 'testikauppa pois arvosta');
ok((await it.flags(M, 5)).some(f => f.kind === 'test' && f.by === 'P1'), 'merkinnät luettavissa');
// vanhentuminen
now += 40 * DAY; v = await it.value('sini');
ok(v.status === 'stale' && v.value === 30 && v.trades === 0, '40 pv ilman kauppoja: vanhentunut 30');
const br = await it.valueBrief(['sini', 'tavis', 'kissa']);
ok(br.sini.status === 'stale' && !br.tavis && br.kissa.value !== null, 'lyhyet arvot listalle');
console.log(`markkina-arvo (muisti): ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
