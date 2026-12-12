// Market value and price history (migration 013) on a REAL PostgreSQL 17, through the server's production code
// (PgItems as pixel_server). Time is moved by backdating rows as the database owner (only in this test database).
//   cd test/pg && ../../node_modules/.bin/tsx value.ts
import pg from 'pg';
import { startPg, supabaseLike } from './server.js';
import { PgItems, actorOf, type Actor } from '../../src/db/items.js';
import type { Session } from '../../src/net/session.js';
process.env.PIXEL_TEST = '1';

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const section = (s: string) => console.log('--', s);
const code = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e: any) { return String(e.message); } };
const srv = await startPg(25351);
const own = await srv.client('postgres');
const q = async (sql: string, p: unknown[] = []) => (await own.query(sql, p)).rows as any[];
let refN = 0; const ref = () => 'r' + (++refN) + '_' + Math.random().toString(36).slice(2, 8);
try {
  section('migraatiot 001–013');
  await supabaseLike(own);
  const names = ['Maestro', 'Aaro', 'Bella', 'Cecil', 'Daniel', 'Eeva', 'Fanni', 'Gabi', 'Heikki', 'Iiris', 'Jere', 'Kaisa', 'Lauri', 'Mira', 'Niko', 'Oona', 'Pekka', 'Riina', 'Sami', 'Tuuli', 'Ulla', 'Ville', 'Wilma', 'Xenia'];
  for (const n of names) await q(`insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n.toLowerCase() + '@e.fi']);
  const M = 1;
  for (const p of ['item_define', 'item_release', 'item_issue', 'audit_read']) await q(`insert into pixel.staff_permissions (player_id, perm) values ($1, $2)`, [M, p]);
  const pool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'pixel_server', database: 'postgres', max: 20 });
  let it = new PgItems(pool);
  const act = (id: number): Actor => actorOf({ user: { id, name: names[id - 1], guest: false } } as unknown as Session);
  const P = names.map((_, i) => act(i + 1)); const aM = P[0];
  await q(`update pixel.economy_settings set value = 1000 where key = 'start_balance'`);   // testitileille varaa kauppoihin (vain testikannassa)
  for (const a of P) await it.coins(a);
  await q(`update pixel.wallets set started_at = now() - interval '10 days' where player_id <> 12`);   // Kaisa (12) on ainoa uusi tili
  const coinsBefore = (await q(`select sum(balance)::int s from pixel.wallets`))[0].s;
  const ledgerBefore = (await q(`select count(*)::int n from pixel.coin_ledger`))[0].n;
  ok((await q(`select count(*)::int n from pixel.market_values`))[0].n === 0 && (await q(`select count(*)::int n from pixel.trade_flags`))[0].n === 0, 'migraatio ei luo arvoja eikä merkintöjä');
  ok((await q(`select value from pixel.economy_settings where key = 'value_min_trades'`))[0].value === 5, 'asetukset: 5 kauppaa / 3 paria / 30 pv');

  const mkDef = async (id: string, rarity: 'common' | 'rare' | 'ltd', max: number | null = null) => {
    await it.define(aM, 'arvotesti', { id, name: id, rarity, maxEdition: max }); await it.release(aM, 'arvotesti', id);
  };
  /** one finished trade: a new copy to the seller (admin issue), listed and bought */
  const trade = async (def: string, s: number, b: number, price: number) => {
    const c = await it.issue(aM, 'arvotestin esinejako', def, s, ref());
    const l = await it.sell(P[s - 1], c.id, price, ref()); await it.buy(P[b - 1], l, ref(), price); return { item: c.id, listing: l, serial: c.serial };
  };
  const resell = async (item: number, s: number, b: number, price: number) => { const l = await it.sell(P[s - 1], item, price, ref()); await it.buy(P[b - 1], l, ref(), price); return l; };
  const ago = async (listing: number, days: number) => q(`update pixel.listings set closed_at = now() - make_interval(secs => $2 * 86400) where id = $1`, [listing, days]);
  const snap = async (def: string, days: number, value: number | null, status = 'ok') =>
    q(`insert into pixel.market_values (def_id, at, value, status, trades, pairs) values ($1, now() - make_interval(secs => $2 * 86400), $3, $4, 5, 3)`, [def, days, value, status]);

  section('COMMON ja tyhjä historia');
  await mkDef('tavis', 'common');
  const vc = await it.value('tavis');
  ok(vc.status === 'none' && vc.value === undefined, 'COMMON: ei markkina-arvoa');
  ok((await q(`select count(*)::int n from pixel.market_values where def_id = 'tavis'`))[0].n === 0, 'COMMON: ei arvohistoriaa');
  await mkDef('kultakissa', 'ltd', 500);
  let v = await it.value('kultakissa');
  ok(v.status === 'insufficient' && v.value === null && v.trades === 0, 'ei kauppoja: ei riittävästi kauppatietoja, ei arvoa');
  ok(Object.values(v.change!).every(x => x === null), 'ei kauppoja: ei prosenttimuutoksia');
  ok(v.series90!.length === 0 && v.seriesAll!.length === 0, 'ei kauppoja: ei keksittyä käyrää');
  ok(v.maxEdition === 500 && v.existing === 0, 'LTD: painos 500, olemassa 0');

  section('liian vähän kauppoja');
  const L = [] as { item: number; listing: number; serial: number | null }[];
  L.push(await trade('kultakissa', 2, 3, 40)); L.push(await trade('kultakissa', 2, 3, 42)); L.push(await trade('kultakissa', 2, 3, 41)); L.push(await trade('kultakissa', 4, 5, 44));
  v = await it.value('kultakissa');
  ok(v.status === 'insufficient' && v.trades === 3 && v.value === null, '4 kauppaa (1 toistuva pari jätetty pois): ei vielä arvoa');
  ok((await q(`select count(*)::int n from pixel.trade_flags where kind = 'pair_repeat'`))[0].n === 1, 'samojen tilien 3. kauppa merkitty (pair_repeat)');
  ok(v.lowAsk === null && v.lastPrice === 44 && v.high === 42 + 2 && v.count === 3 && v.excluded === 1, 'kortin tiedot: viimeisin 44, korkein 44, 3 hyväksyttyä, 1 pois');

  section('riittävästi kauppoja: mediaani');
  L.push(await trade('kultakissa', 6, 7, 50)); L.push(await trade('kultakissa', 8, 9, 46));
  v = await it.value('kultakissa');
  ok(v.status === 'ok' && v.trades === 5 && v.pairs === 4 && v.value === 44, '5 kauppaa, 4 paria: mediaani 44 (40 42 44 46 50)');
  ok(v.existing === 6 && v.maxEdition === 500, 'LTD: 6 kappaletta olemassa');
  ok(L.map(x => x.serial).join() === '1,2,3,4,5,6', 'sarjanumerot 1–6 jaon mukaan');

  section('aktiivinen ilmoitus ei muuta arvoa');
  const cAsk = await it.issue(aM, 'arvotestin esinejako', 'kultakissa', 10, ref());
  await it.sell(P[9], cAsk.id, 999, ref());
  v = await it.value('kultakissa');
  ok(v.value === 44 && v.lowAsk === 999, 'ilmoitus 999: arvo yhä 44, halvin ilmoitus 999');

  section('nouseva, laskeva ja muuttumaton arvo');
  await snap('kultakissa', 8, 40); await snap('kultakissa', 2, 44);
  await mkDef('sininen', 'rare'); await mkDef('vihrea', 'rare');
  for (const [s, b, p] of [[2, 3, 30], [4, 5, 30], [6, 7, 30], [8, 9, 30], [10, 11, 30]]) await trade('sininen', s, b, p);
  for (const [s, b, p] of [[2, 4, 20], [3, 5, 20], [6, 8, 20], [7, 9, 20], [10, 12, 20]]) await trade('vihrea', s, b, p);
  await snap('sininen', 8, 30); await snap('vihrea', 8, 25); await snap('vihrea', 31, 10);
  v = await it.value('kultakissa'); const vs = await it.value('sininen'), vg = await it.value('vihrea');
  ok(v.change!['7d'] === 10 && v.change!['24h'] === 0, 'nouseva: 40 → 44 = +10 % (7 pv), 24 h 0 %');
  ok(v.change!['30d'] === null && v.change!['90d'] === null, 'ei 30/90 pv vertailuarvoa: ei prosenttia');
  ok(vs.change!['7d'] === 0, 'muuttumaton: 30 → 30 = 0 %');
  ok(vg.change!['7d'] === -20 && vg.change!['30d'] === 100, 'laskeva: 25 → 20 = −20 % (7 pv); 30 pv: 10 → 20 = +100 %');

  section('yksittäinen poikkeuksellisen kallis kauppa');
  const big = await trade('sininen', 11, 24, 300);
  v = await it.value('sininen');
  const fl = await q(`select kind, excluded from pixel.trade_flags where listing_id = $1`, [big.listing]);
  ok(fl.length === 1 && fl[0].kind === 'price_outlier' && fl[0].excluded === false, 'kallis kauppa merkitään tarkistettavaksi, ei jätetä pois');
  ok(v.value === 30 && v.high === 300 && v.trades === 6, 'mediaani pysyy 30, korkein toteutunut 300');

  section('manipuloitu kauppaketju');
  await mkDef('punainen', 'rare');
  const chain = await trade('punainen', 13, 14, 20);
  const back = await resell(chain.item, 14, 13, 80);   // sama kappale takaisin
  const again = await resell(chain.item, 13, 14, 90);  // ja taas eteenpäin: 3. myynti 7 päivässä
  const kinds = async (l: number) => (await q(`select kind from pixel.trade_flags where listing_id = $1 and excluded order by kind`, [l])).map(r => r.kind).join(',');
  await it.value('punainen');
  ok((await kinds(back)).includes('roundtrip') && (await kinds(back)).includes('pair_network'), 'edestakainen myynti: roundtrip + pair_network');
  ok((await kinds(again)).includes('wash_cycle') && (await kinds(chain.listing)).includes('roundtrip'), '3. myynti 7 päivässä: wash_cycle; alkuperäinenkin kauppa merkitty');
  for (const [s, b] of [[4, 5], [6, 7], [8, 9]]) await trade('punainen', s, b, 20);
  v = await it.value('punainen');
  ok(v.status === 'insufficient' && v.trades === 3, 'ketjun 3 kauppaa eivät kelpaa: 3 hyväksyttyä, ei arvoa');
  await mkDef('verkko', 'rare');   // eri esine, samat tilit eri suuntiin: verkko
  const n1 = await trade('verkko', 15, 16, 25);
  ok((await kinds(n1.listing)) === '', 'yksi kauppa: ei merkintää');
  const n2 = await trade('verkko', 16, 15, 25);
  await it.value('verkko');
  ok((await kinds(n1.listing)) === 'pair_network' && (await kinds(n2.listing)) === 'pair_network', 'samat tilit molempiin suuntiin (eri kappaleet): pair_network');

  section('uusi tili maksaa moninkertaisesti (kolikoiden siirto)');
  await mkDef('kulta2', 'rare');
  for (const [s, b] of [[17, 18], [19, 20], [21, 22]]) await trade('kulta2', s, b, 20);
  const fun = await trade('kulta2', 23, 12, 850);   // Kaisa: tili alle 3 vrk vanha, käyttää suurimman osan kolikoistaan
  await it.value('kulta2');
  ok((await kinds(fun.listing)).includes('coin_funnel'), 'uusi tili, 850 vs mediaani 20: coin_funnel');

  section('lahjoitukset ja ylläpidon jaot eivät vaikuta');
  const before = await it.value('vihrea');
  const g = await it.issue(aM, 'arvotestin esinejako', 'vihrea', 2, ref());
  await it.gift(P[1], g.id, 3, ref());
  const after = await it.value('vihrea');
  ok(after.value === before.value && after.trades === before.trades && after.count === before.count, 'lahja ja jako: arvo ja kauppamäärä ennallaan');

  section('ylläpidon merkintä: testikauppa');
  const vihrL = Number((await q(`select l.id from pixel.listings l join pixel.item_instances i on i.id = l.item_id where i.def_id = 'vihrea' and l.status = 'sold' order by l.id limit 1`))[0].id);
  ok(await code(it.flagTrade(aM, 'testikauppa ennen julkaisua', vihrL, 'test')) === 'no_permission', 'ilman market_review-oikeutta: no_permission');
  await q(`insert into pixel.staff_permissions (player_id, perm) values ($1, 'market_review')`, [M]);
  ok(await code(it.flagTrade(aM, 'testi', vihrL, 'test')) === 'reason_too_short', 'syy alle 10 merkkiä: reason_too_short');
  ok(await it.flagTrade(aM, 'testikauppa ennen julkaisua', vihrL, 'test') === true, 'merkitty testikaupaksi');
  ok(await it.flagTrade(aM, 'testikauppa ennen julkaisua', vihrL, 'test') === false, 'toinen merkintä samaan: ei muutosta');
  v = await it.value('vihrea');
  ok(v.trades === 4 && v.status === 'stale' && v.value === 20, 'testikauppa pois: 4 kauppaa → viimeisin arvo 20 vanhentuneena');
  ok((await q(`select count(*)::int n from pixel.economy_audit_log where action = 'market_flag'`))[0].n === 1, 'merkintä audit-lokissa');
  const fls = await it.flags(aM, 10);
  ok(fls.some(f => f.listing === vihrL && f.kind === 'test' && f.by === 'Maestro'), 'merkinnät luettavissa ylläpidolle');
  ok(await code(q(`update pixel.trade_flags set excluded = false`)) !== '' && await code(q(`delete from pixel.market_values`)) !== '', 'merkinnät ja arvohistoria: muokkaus ja poisto estetty');

  section('vanhentunut arvo');
  await mkDef('vanha', 'rare');
  const old = [] as number[];
  for (const [s, b, p] of [[2, 3, 60], [4, 5, 62], [6, 7, 64], [8, 9, 66], [10, 11, 68]]) old.push((await trade('vanha', s, b, p)).listing);
  ok((await it.value('vanha')).value === 64, 'arvo 64');
  for (const l of old) await ago(l, 40);
  v = await it.value('vanha');
  ok(v.status === 'stale' && v.value === 64 && v.trades === 0, 'ei kauppoja 30 päivään: 64 merkitään vanhentuneeksi');

  section('useat samanaikaiset ostot');
  await mkDef('ryntays', 'ltd', 100);
  const ls = [] as number[];
  for (let i = 0; i < 10; i++) { const c = await it.issue(aM, 'arvotestin esinejako', 'ryntays', 2 + (i % 5), ref()); ls.push(await it.sell(P[1 + (i % 5)], c.id, 10 + i, ref())); }
  const res = await Promise.allSettled(ls.map((l, i) => it.buy(P[6 + (i % 5)], l, ref()).then(() => it.value('ryntays'))));
  ok(res.every(r => r.status === 'fulfilled'), '10 rinnakkaista ostoa + arvon päivitys: ei virheitä');
  v = await it.value('ryntays');
  ok(v.count! + v.excluded! === 10 && v.existing === 10, 'kaikki 10 kauppaa mukana kirjanpidossa');
  ok((await q(`select count(*)::int n from (select listing_id, kind from pixel.trade_flags group by 1, 2 having count(*) > 1) x`))[0].n === 0, 'ei päällekkäisiä merkintöjä');
  ok((await q(`select array_agg(serial order by serial)::text s from pixel.item_instances where def_id = 'ryntays'`))[0].s === '{1,2,3,4,5,6,7,8,9,10}', 'LTD-sarjanumerot 1–10 ennallaan');

  section('palvelimen uudelleenkäynnistys');
  const pre = await it.value('kultakissa');
  await pool.end();
  const pool2 = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'pixel_server', database: 'postgres', max: 5 });
  it = new PgItems(pool2);
  const post = await it.value('kultakissa');
  ok(post.value === pre.value && post.seriesAll!.length === pre.seriesAll!.length && JSON.stringify(post.change) === JSON.stringify(pre.change), 'uusi yhteys: sama arvo, historia ja muutokset');

  section('pitkä hintahistoria');
  await q(`insert into pixel.market_values (def_id, at, value, status, trades, pairs) select 'sininen', now() - make_interval(secs => g * 3600), 25 + (g % 10), 'ok', 5, 3 from generate_series(1, 4000) g`);
  const t0 = Date.now(); v = await it.value('sininen'); const ms = Date.now() - t0;
  ok(v.seriesAll!.length <= 241 && v.series90!.length <= 241 && v.series90!.length > 100, `4000 arvoa: käyrät karsittu (${v.series90!.length} / ${v.seriesAll!.length} pistettä)`);
  ok(ms < 1500, `laskenta nopea (${ms} ms)`);
  const br = await it.valueBrief(['sininen', 'kultakissa', 'tavis', 'eiole']);
  ok(br.sininen && br.sininen.spark.length <= 25 && br.kultakissa.value === 44 && !br.tavis && !br.eiole, 'lyhyet arvot listalle (COMMON ja tuntematon pois)');

  section('palvelimen oikeudet');
  const sv = await pool2.connect();
  try {
    ok(await code(sv.query(`select * from pixel.market_values`)) !== '' && await code(sv.query(`select * from pixel.trade_flags`)) !== '', 'pixel_server ei lue tauluja suoraan');
    ok(await code(sv.query(`insert into pixel.market_values (def_id, value, status, trades, pairs) values ('sininen', 1, 'ok', 5, 3)`)) !== '', 'pixel_server ei voi kirjoittaa arvoa');
    ok(await code(sv.query(`select pixel.market_flag_scan('sininen')`)) !== '', 'pixel_server ei voi ajaa sisäistä tarkistusta');
  } finally { sv.release(); }

  section('kirjanpito ennallaan');
  const chk = await q(`select * from pixel.economy_check()`);
  ok(chk.every(r => r.ok), 'economy_check: kaikki ok ' + chk.filter(r => !r.ok).map(r => r.tarkistus).join('; '));
  const fees = (await q(`select coalesce(sum(fee), 0)::int f from pixel.listings where status = 'sold'`))[0].f;
  ok((await q(`select sum(balance)::int s from pixel.wallets`))[0].s === coinsBefore - fees, 'kolikoita ei syntynyt: saldot = alku − kauppamaksut');
  ok((await q(`select count(*)::int n from pixel.coin_ledger where reason not in ('purchase', 'sale')`))[0].n === ledgerBefore, 'arvolaskenta ei kirjoittanut kolikkokirjanpitoon');
  await pool2.end();
} finally { await own.end(); await srv.stop(); }
console.log(`markkina-arvo (postgres 17): ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
