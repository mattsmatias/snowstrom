// Rare Market stage 1: the ownership registry in the real migration SQL (Postgres in-process via PGlite).
// Pixeltown's database as in production: supabase/migrations 001–007 (accounts, social, Snowstorm archived) + 008 (= the approved 1.1 checkpoint "006").
// Run: npx tsx test/items_sql.ts
import { freshDb } from './sqlbase.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) { pass++; } else { fail++; console.log('FAIL', m); } };
const db = await freshDb(7);                                   // Pixeltown's database after the Snowstorm cleanup (007)
const q = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows;
const err = async (sql: string, p: unknown[] = []) => { try { await db.query(sql, p); return ''; } catch (e: any) { return String(e.message); } };

// existing players must survive the migration untouched
for (const n of ['Aaro', 'Bella', 'Cecil', 'Daavid']) await q(`insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n.toLowerCase() + '@e.fi']);
const before = JSON.stringify(await q('select * from players order by id'));
await db.exec((await import('node:fs')).readFileSync('supabase/migrations/008_items.sql', 'utf8'));
ok(JSON.stringify(await q('select * from players order by id')) === before, 'pelaajien tiedot ennallaan migraation jälkeen');
ok((await q(`select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname in ('crown_ledger','matches','match_players','week_prizes','owned_skins')`))[0].n === 0, 'public-skeemassa ei ole Snowstormin tauluja (arkistossa)');
const [A, B, C, D] = [1, 2, 3, 4];
for (const p of ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read']) await q(`insert into pixel.staff_permissions (player_id, perm) values (1, $1)`, [p]);

// item types
await q(`select pixel.item_define(1, 'testi', 'tuoli', 'Tuoli', 'common', 5, null, null, null)`);
await q(`select pixel.item_define(1, 'testi', 'lyhty', 'Kultalyhty', 'rare', 150, null, 150, 40)`);
await q(`select pixel.item_define(1, 'testi', 'kissapatsas', 'Obsidiaanikissa', 'ltd', 900, 5, 900, 5)`);
ok((await err(`select pixel.item_define(1, 'testi', 'x1', 'X', 'ltd', null, null, null, null)`)).includes('bad_def'), 'LTD ilman painoskokoa estetään');
ok((await err(`select pixel.item_define(1, 'testi', 'x2', 'X', 'rare', null, 10, null, null)`)).includes('bad_def'), 'RARElla ei painoskokoa');
ok((await err(`select pixel.item_define(1, 'testi', 'X Y', 'X', 'rare', null, null, null, null)`)).includes('bad_def'), 'tunnisteen muoto tarkistetaan');

// nothing before release
ok((await err(`select pixel.item_issue(1, 'testi', 'kissapatsas', $1, 'i:0')`, [A])).includes('not_released'), 'ei kappaleita ennen julkaisua');
for (const d of ['tuoli', 'lyhty', 'kissapatsas']) await q(`select pixel.item_release(1, 'testi', $1)`, [d]);
ok((await err(`select pixel.item_release(1, 'testi', 'lyhty')`)).includes('release_fixed'), 'julkaisu vain kerran');
ok((await err(`select pixel.item_release(1, 'testi', 'eiole')`)).includes('no_item'), 'olemattoman julkaisu estetään');

// LTD serials 1..5, unique, never past the edition
const iss = async (def: string, who: number, ref: string) => (await q(`select pixel.item_issue(1, 'testi', $1, $2, $3) r`, [def, who, ref]))[0].r;
const s1 = await iss('kissapatsas', A, 'i:1'), s2 = await iss('kissapatsas', A, 'i:2'), s3 = await iss('kissapatsas', B, 'i:3');
ok(s1.serial === 1 && s2.serial === 2 && s3.serial === 3, `sarjanumerot juoksevat 1,2,3 (${s1.serial},${s2.serial},${s3.serial})`);
const again = await iss('kissapatsas', A, 'i:1');
ok(again.id === s1.id && (await q(`select issued from pixel.item_definitions where id='kissapatsas'`))[0].issued === 3, 'sama pyyntö kahdesti = yksi kappale (idempotentti)');
const s4 = await iss('kissapatsas', C, 'i:4'), s5 = await iss('kissapatsas', A, 'i:5');
ok(s4.serial === 4 && s5.serial === 5, 'sarjanumerot 4 ja 5');
ok((await err(`select pixel.item_issue(1, 'testi', 'kissapatsas', $1, 'i:6')`, [D])).includes('edition_full'), 'painosraja: 6. kappale estetään');
ok((await err(`update pixel.item_definitions set max_edition = 10 where id = 'kissapatsas'`)).includes('edition_fixed'), 'LTD-painosta ei voi kasvattaa julkaisun jälkeen');
ok((await err(`update pixel.item_definitions set max_edition = 4 where id = 'kissapatsas'`)).includes('edition_fixed'), 'painosta ei voi pienentää (1.1: lukittu julkaisussa)');
ok((await err(`update pixel.item_definitions set issued = 2 where id = 'kissapatsas'`)).includes('issued_never_drops'), 'julkaistu määrä ei laske');
ok((await err(`update pixel.item_definitions set rarity = 'rare', max_edition = null where id = 'kissapatsas'`)).length > 0, 'harvinaisuutta ei voi vaihtaa kun kappaleita on');
ok((await err(`insert into pixel.item_instances (def_id, serial, owner_id) values ('kissapatsas', 3, 1)`)).length > 0, 'sarjanumeroa ei voi käyttää kahdesti (eikä kappaleita voi lisätä suoraan)');
ok((await err(`update pixel.item_definitions set released_at = now() + interval '1 day' where id = 'kissapatsas'`)).includes('release_fixed'), 'julkaisupäivä ei muutu jälkikäteen');

// RARE: no serials, no edition
const r1 = await iss('lyhty', A, 'r:1'); await iss('lyhty', B, 'r:2'); await iss('lyhty', B, 'r:3'); await iss('lyhty', D, 'r:4');
ok(r1.serial === null, 'RARElla ei sarjanumeroa');
await iss('tuoli', A, 'c:1'); await iss('tuoli', B, 'c:2');

// registry numbers
const st = async (def: string) => (await q(`select * from pixel.item_stats where def_id = $1`, [def]))[0];
let k = await st('kissapatsas');
ok(k.issued === 5 && Number(k.circulating) === 5 && Number(k.owners) === 3 && Number(k.top_holder) === 3, `LTD: 5 julkaistu, 5 liikkeellä, 3 omistajaa, suurin 3 (${JSON.stringify(k)})`);
let l = await st('lyhty');
ok(Number(l.circulating) === 4 && Number(l.owners) === 3 && Number(l.top_holder) === 2, 'RARE: 4 liikkeellä, 3 omistajaa, suurin 2');
ok(!(await st('tuoli')), 'COMMON ei ole tilastoissa');

// rooms: the copy stays the owner's and is counted once
ok((await q(`select pixel.item_place($1, $2, 'aula', 2::smallint, 3::smallint, 1::smallint) r`, [s1.id, A]))[0].r === true, 'esine huoneeseen');
k = await st('kissapatsas');
ok(Number(k.circulating) === 5 && Number(k.in_rooms) === 1 && Number(k.owners) === 3, 'huoneessa oleva lasketaan kerran ja kuuluu omistajalle');
ok((await err(`select pixel.item_place($1, $2, 'aula', 1::smallint, 1::smallint, 0::smallint)`, [s1.id, B])).includes('not_owner'), 'toisen esinettä ei voi siirtää');
ok((await err(`select pixel.item_gift($1, $2, $3, 'g:x')`, [s1.id, A, B])).includes('item_busy'), 'huoneessa olevaa ei voi antaa pois');
ok((await err(`select pixel.item_pickup($1, $2)`, [s1.id, B])).includes('not_owner'), 'toinen ei voi nostaa omistajan esinettä');
ok((await q(`select pixel.item_pickup($1, $2) r`, [s1.id, A]))[0].r === true, 'esine takaisin inventaarioon');
ok((await q(`select location, room from pixel.item_instances where id = $1`, [s1.id]))[0].location === 'inventory', 'sijainti inventaario');
ok((await err(`select pixel.item_pickup($1, $2)`, [s1.id, A])).includes('item_busy'), 'inventaariosta ei voi nostaa');

// ownership changes move the owner numbers; history keeps every step
ok((await q(`select pixel.item_gift($1, $2, $3, 'g:1') r`, [s2.id, A, D]))[0].r === true, 'lahjoitus');
ok((await q(`select pixel.item_gift($1, $2, $3, 'g:1') r`, [s2.id, A, D]))[0].r === null, 'sama lahjoitus kahdesti = kerran');
k = await st('kissapatsas');
ok(Number(k.owners) === 4 && Number(k.top_holder) === 2, `omistajia 4, suurin 2 (${k.owners}, ${k.top_holder})`);
ok((await err(`select pixel.item_gift($1, $2, $3, 'g:2')`, [s2.id, A, B])).includes('not_owner'), 'entinen omistaja ei voi antaa');
ok((await err(`select pixel.item_gift($1, $2, $2, 'g:3')`, [s2.id, D])).includes('same_owner'), 'itselle ei voi antaa');
ok((await err(`select pixel.item_gift($1, $2, 999, 'g:4')`, [s2.id, D])).includes('no_player'), 'olematon vastaanottaja');
ok((await err(`select pixel.item_admin_transfer($1, 'testi', $2, $3, $4, 'g:5')`, [B, s2.id, D, A])).includes('no_permission'), 'siirto vaatii ylläpito-oikeuden (kauppaa ei voi tehdä siirtona)');
const h = await q(`select kind, from_id, to_id from pixel.item_ownership_history where instance_id = $1 order by id`, [s2.id]);
ok(h.length === 2 && h[0].kind === 'issue' && h[1].kind === 'gift' && Number(h[1].to_id) === D, 'omistajuushistoria: julkaisu + lahja');

// removal: gone for good, serial never reused, edition stays full
ok((await q(`select pixel.item_remove(1, 'testi', $1, 'rm:1') r`, [s5.id]))[0].r === true, 'kappale poistetaan pysyvästi');
k = await st('kissapatsas');
ok(Number(k.circulating) === 4 && Number(k.removed) === 1 && k.issued === 5, 'poisto: liikkeellä 4, poistettu 1, julkaistu 5');
ok((await err(`select pixel.item_issue(1, 'testi', 'kissapatsas', $1, 'i:7')`, [D])).includes('edition_full'), 'poistetun tilalle ei tule uutta (sarjanumeroa ei käytetä uudelleen)');
ok((await err(`select pixel.item_place($1, $2, 'aula', 1::smallint, 1::smallint, 0::smallint)`, [s5.id, A])).includes('item_removed'), 'poistettua ei voi sijoittaa');
ok((await err(`select pixel.item_gift($1, $2, $3, 'g:6')`, [s5.id, A, B])).includes('item_removed'), 'poistettua ei voi antaa');

// banned or inactive players' copies still count
await q(`update players set last_seen = now() - interval '2 years' where name = 'Cecil'`);
ok(Number((await st('kissapatsas')).circulating) === 4, 'epäaktiivisen pelaajan kappaleet pysyvät mukana');

// the server role may read, but copies and history change only through the functions
await db.exec('set role service_role');
ok((await err(`update pixel.item_instances set owner_id = 2 where id = $1`, [s1.id])).includes('permission'), 'kappaleita ei voi muuttaa suoraan');
ok((await err(`delete from pixel.item_ownership_history`)).includes('permission'), 'historiaa ei voi poistaa');
ok((await err(`delete from pixel.item_definitions where id = 'lyhty'`)).includes('permission'), 'esinetyyppiä ei voi poistaa');
ok((await q(`select count(*)::int n from pixel.item_stats`))[0].n === 2, 'palvelin näkee tilastot');
const g = await q(`select pixel.item_admin_transfer(1, 'testi', $1, $2, $3, 'adm:1') r`, [s3.id, B, C]);
ok(g[0].r === true, 'palvelin voi siirtää funktiolla');
await db.exec('reset role');
await db.exec('set role anon');
ok((await err(`select * from pixel.item_instances`)).includes('permission'), 'selain (anon) ei näe mitään');
ok((await err(`select pixel.item_issue(1, 'testi', 'lyhty', 1, 'z')`)).includes('permission'), 'selain ei voi tehdä esineitä');
await db.exec('reset role');
ok((await err(`update pixel.economy_audit_log set actor_name = 'x'`)).includes('append_only'), 'audit-loki on vain lisättävä');
const audit = await q(`select action, count(*)::int n from pixel.economy_audit_log group by action order by action`);
ok(JSON.stringify(audit) === JSON.stringify([{ action: 'define', n: 3 }, { action: 'gift', n: 1 }, { action: 'issue', n: 11 }, { action: 'release', n: 3 }, { action: 'remove', n: 1 }, { action: 'transfer', n: 1 }]), 'audit: ' + JSON.stringify(audit));
const dh = await q(`select count(*)::int n from pixel.item_definition_history where def_id = 'kissapatsas'`);
ok(dh[0].n === 2, `tyypin muutoshistoria (luonti + julkaisu): ${dh[0].n}`);

console.log(`items sql: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
