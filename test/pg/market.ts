// Coins and market (migration 010) on a REAL PostgreSQL 17, through the server's production code (PgItems as pixel_server).
//   cd test/pg && ../../node_modules/.bin/tsx market.ts
import pg from 'pg';
import { startPg, supabaseLike } from './server.js';
import { PgItems, actorOf, type Actor } from '../../src/db/items.js';
import type { Session } from '../../src/net/session.js';
process.env.PIXEL_TEST = '1';

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const section = (s: string) => console.log('--', s);
const code = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e: any) { return String(e.message); } };
const srv = await startPg(25341);
const own = await srv.client('postgres');
const q = async (sql: string, p: unknown[] = []) => (await own.query(sql, p)).rows as any[];
try {
  section('migraatiot 001–010');
  await supabaseLike(own);
  for (const n of ['Maestro', 'Aaro', 'Bella', 'Cecil']) await q(`insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n.toLowerCase() + '@e.fi']);
  const [M, A, B, C] = [1, 2, 3, 4];
  for (const p of ['item_define', 'item_release', 'item_issue', 'item_remove', 'audit_read', 'staff_admin']) await q(`insert into pixel.staff_permissions (player_id, perm) values ($1, $2)`, [M, p]);
  ok((await q(`select count(*)::int n from pixel.wallets`))[0].n === 0, 'migraatio ei luo kolikoita');
  const pool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'pixel_server', database: 'postgres', max: 20 });
  const it = new PgItems(pool);
  const act = (id: number, name: string): Actor => actorOf({ user: { id, name, guest: false } } as unknown as Session);
  const [aM, aA, aB, aC] = [act(M, 'Maestro'), act(A, 'Aaro'), act(B, 'Bella'), act(C, 'Cecil')];

  section('asetukset ja aloitussaldo');
  const eco = await it.economy();
  ok(eco.startBalance === 100 && eco.feePct === 5 && eco.marketOn && eco.maxPrice === 1000000, 'asetukset: 100 / 5 % / auki / max 1 000 000');
  ok(await it.coins(aA) === 100, 'Aaro saa 100 kolikkoa');
  ok(await it.coins(aA) === 100, 'toinen kutsu ei anna lisää');
  ok((await q(`select count(*)::int n from pixel.coin_ledger where player_id = $1`, [A]))[0].n === 1, 'aloitussaldo kirjattu kerran');
  await Promise.all(Array.from({ length: 20 }, () => it.coins(aB)));
  ok((await q(`select balance from pixel.wallets where player_id = $1`, [B]))[0].balance === 100 && (await q(`select count(*)::int n from pixel.coin_ledger where player_id = $1`, [B]))[0].n === 1, '20 rinnakkaista kutsua: 100 kolikkoa ja yksi rivi');

  section('esine myyntiin');
  await it.define(aM, 'testi', { id: 'kissapatsas_kulta', name: 'Kultainen kissapatsas', rarity: 'ltd', maxEdition: 10 });
  await it.release(aM, 'testi', 'kissapatsas_kulta');
  const c1 = await it.issue(aM, 'testi', 'kissapatsas_kulta', A, 'iss1');
  const c2 = await it.issue(aM, 'testi', 'kissapatsas_kulta', A, 'iss2');
  ok(await code(it.sell(aB, c1.id, 50, 's0')) === 'not_owner', 'toisen esinettä ei voi myydä');
  ok(await code(it.sell(aA, c1.id, 0, 's0b')) === 'bad_price', 'hinta 0 ei käy');
  ok(await code(it.sell(aA, c1.id, 1000001, 's0c')) === 'bad_price', 'liian suuri hinta ei käy');
  const l1 = await it.sell(aA, c1.id, 60, 's1');
  ok(l1 > 0 && (await it.sell(aA, c1.id, 60, 's1')) === l1, 'myynti-ilmoitus; sama pyyntö uudelleen = sama ilmoitus');
  ok(await code(it.sell(aA, c1.id, 70, 's1')) === 'ref_used', 'sama viite eri hinnalla: ref_used');
  ok(await code(it.sell(aA, c1.id, 70, 's1x')) === 'item_busy', 'jo myynnissä olevaa ei voi myydä toiseen kertaan');
  ok(await code(it.gift(aA, c1.id, B, 'g1')) === 'item_busy', 'myynnissä olevaa ei voi lahjoittaa');
  ok((await it.listings()).length === 1 && (await it.listings())[0].price === 60, 'avoimissa ilmoituksissa 1 (60)');

  section('osto');
  ok(await code(it.buy(aA, l1, 'b0')) === 'own_listing', 'omaa ei voi ostaa');
  const p1 = await it.buy(aB, l1, 'b1');
  ok(p1.price === 60 && p1.fee === 3 && p1.balance === 40, 'Bella maksaa 60, palkkio 3, jää 40');
  ok((await q(`select balance from pixel.wallets where player_id = $1`, [A]))[0].balance === 157, 'Aaro saa 57 (100 + 60 − 3)');
  ok((await it.copy(c1.id))!.owner === B && (await it.copy(c1.id))!.location === 'inventory', 'esine siirtyi Bellalle');
  ok(JSON.stringify(await it.buy(aB, l1, 'b1')) === JSON.stringify(p1), 'sama ostopyyntö uudelleen: sama vastaus, ei toista veloitusta');
  ok((await q(`select balance from pixel.wallets where player_id = $1`, [B]))[0].balance === 40, 'Bellan saldo ennallaan uusinnan jälkeen');
  ok(await code(it.buy(aC, l1, 'b2')) === 'listing_closed', 'myyty ilmoitus on suljettu');
  const h = await it.history(c1.id);
  ok(h.at(-1)!.kind === 'trade' && h.at(-1)!.price === 60, 'omistushistoriassa kauppa ja hinta');
  const sum = (await q(`select sum(balance)::int s from pixel.wallets`))[0].s;
  ok(sum === 100 * 2 - 3 + 0, `kolikoita yhteensä 197 (kaksi aloitusta − palkkio): ${sum}`);

  section('ei katetta, peruutus, poisto');
  const l2 = await it.sell(aA, c2.id, 500, 's2');
  ok(await code(it.buy(aB, l2, 'b3')) === 'no_coins', 'ei tarpeeksi kolikoita');
  ok((await it.copy(c2.id))!.owner === A, 'esine pysyi myyjällä');
  ok(await code(it.unsell(aB, l2)) === 'not_owner', 'toinen ei voi perua');
  ok(await it.unsell(aA, l2) === true && (await it.copy(c2.id))!.location === 'inventory', 'peruutus palauttaa esineen');
  ok(await it.unsell(aA, l2) === false, 'toinen peruutus ei tee mitään');
  const l3 = await it.sell(aA, c2.id, 10, 's3');
  await it.remove(aM, 'testipoisto', c2.id, 'rm1');
  ok((await q(`select status from pixel.listings where id = $1`, [l3]))[0].status === 'cancelled', 'ylläpidon poisto sulkee ilmoituksen');
  ok(await code(it.buy(aC, l3, 'b4')) === 'listing_closed', 'poistettua ei voi ostaa');
  ok((await it.listings()).length === 0, 'ei avoimia ilmoituksia');

  section('rinnakkaiset ostot: vain yksi saa');
  const c3 = await it.issue(aM, 'testi', 'kissapatsas_kulta', B, 'iss3');
  const l4 = await it.sell(aB, c3.id, 30, 's4');
  await it.coins(aC); await it.coins(aM);
  const res = await Promise.allSettled([it.buy(aC, l4, 'pc'), it.buy(aA, l4, 'pa'), it.buy(aM, l4, 'pm')]);
  ok(res.filter(r => r.status === 'fulfilled').length === 1, 'kolmesta rinnakkaisesta ostosta onnistuu yksi');
  const total = (await q(`select sum(balance)::int s from pixel.wallets`))[0].s, fees = (await q(`select coalesce(sum(fee),0)::int s from pixel.listings where status = 'sold'`))[0].s;
  ok(total + fees === 4 * 100, `kolikot täsmäävät: saldot ${total} + palkkiot ${fees} = 400`);

  section('suljettu kauppa ja oikeudet');
  await q(`update pixel.economy_settings set value = 0 where key = 'market_on'`);
  ok(await code(it.sell(aC, c3.id, 5, 's5')) === 'market_closed', 'suljettu kauppa estää myynnin');
  await q(`update pixel.economy_settings set value = 1 where key = 'market_on'`);
  const px = await srv.client('pixel_server' as any);
  for (const [sql, what] of [[`update pixel.wallets set balance = 999999`, 'saldojen muuttamiseen'], [`insert into pixel.coin_ledger (player_id, delta, reason, balance, ref) values (2, 5, 'start', 5, 'x')`, 'kirjanpitoon'],
    [`select * from pixel.coin_ledger`, 'kirjanpidon lukemiseen'], [`update pixel.listings set price = 1`, 'ilmoitusten muuttamiseen'], [`update pixel.economy_settings set value = 99`, 'asetusten muuttamiseen']] as const)
    ok(String(await code(px.query(sql))).includes('permission denied'), `pixel_server: ei suoraa pääsyä ${what}`);
  await px.end();
  ok(String(await code(q(`delete from pixel.coin_ledger`))).includes('append_only'), 'kirjanpito on vain lisättävä (myös omistajalle)');
  for (const r of ['anon', 'authenticated', 'service_role'])
    ok(!(await q(`select has_schema_privilege($1, 'pixel', 'usage') x`, [r]))[0].x, `${r}: ei pääsyä pixel-skeemaan`);
  await pool.end();
} finally { await own.end(); await srv.stop(); }
console.log(`kauppa (postgres 17): ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
