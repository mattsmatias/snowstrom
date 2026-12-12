// Rare Market stage 1.1: the item registry on a REAL PostgreSQL 17 server, set up like Supabase.
//   cd test/pg && npm i && ../../node_modules/.bin/tsx registry.ts
// Covers: migration safety (Snowstorm untouched), Snowstorm / Pixeltown separation, roles and permissions
// (RLS, GRANT, REVOKE, EXECUTE, SECURITY DEFINER + search_path), admin permissions and the audit log, LTD edition
// lock, exhibits, the server's Supabase code through a PostgREST stand-in, and truly concurrent requests on
// separate database connections (row locks).
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { startPg, supabaseLike } from './server.js';
import { postgrestShim } from './postgrest_shim.js';
import { SupabaseItems } from '../../src/db/items.js';

let pass = 0, fail = 0; const failed: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; failed.push(m); console.log('FAIL', m); } };
const section = (s: string) => console.log('--', s);
const srv = await startPg();
const own = await srv.client('postgres');                              // the database owner (dashboard SQL editor)
const q = async (c: pg.Client | pg.PoolClient, sql: string, p: unknown[] = []) => (await c.query(sql, p)).rows as any[];
const err = async (c: pg.Client | pg.PoolClient, sql: string, p: unknown[] = []) => { try { await c.query(sql, p); return ''; } catch (e: any) { return String(e.message); } };
// a connection as the API sees it: logged in as authenticator, switched to a role (like PostgREST does per request)
async function as(role: 'service_role' | 'anon' | 'authenticated') { const c = await srv.client('authenticator'); await c.query(`set role ${role}`); return c; }

try {
  // ======================================================================================================
  section('migraatio: Snowstorm koskematon');
  await supabaseLike(own, 5);
  for (const n of ['Maestro', 'Aaro', 'Bella', 'Cecil', 'Daavid', 'Moderaattori', 'Eemeli', 'Fanni'])
    await q(own, `insert into players (name, email, pass_hash, crowns) values ($1, $2, 'x', 70)`, [n, n.toLowerCase() + '@e.fi']);
  await q(own, `select award(2, 30, 'test', 'pre:1')`); await q(own, `select buy_item(2, 'fx', 'tahti', 20, 'pre:2')`);
  const snap = async () => JSON.stringify([await q(own, 'select * from players order by id'), await q(own, 'select player_id, delta, reason, ref, balance from crown_ledger order by id'),
    await q(own, `select proname, md5(prosrc) from pg_proc where pronamespace = 'public'::regnamespace order by 1`)]);
  const before = await snap();
  await own.query((await import('node:fs')).readFileSync(new URL('../../supabase/migrations/006_items.sql', import.meta.url), 'utf8'));
  ok((await snap()) === before, 'pelaajat, kruunut, kruunukirjanpito ja Snowstormin funktiot identtiset ennen ja jälkeen');
  for (const t of ['item_definitions', 'item_instances', 'item_ownership_history', 'economy_audit_log', 'staff_permissions', 'item_definition_history'])
    ok((await q(own, `select count(*)::int n from pixel.${t}`))[0].n === 0, `migraatio ei luo dataa: pixel.${t} tyhjä (ei testiesineitä tuotantoon)`);
  const pxSrc = (await q(own, `select string_agg(prosrc, ' ') s from pg_proc where pronamespace = 'pixel'::regnamespace`))[0].s as string;
  ok(!/crown|award|buy_item|match_reward|ball_boost/i.test(pxSrc), 'Pixeltownin funktiot eivät viittaa kruunuihin, award()-funktioon tai Snowstormin kauppaan');
  ok((await q(own, `select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname like 'item%'`))[0].n === 0, 'public-skeemaan ei tullut talouden tauluja');
  const [M, A, B, C, D, MOD, E, F] = [1, 2, 3, 4, 5, 6, 7, 8];
  // the first admin: granted by the database owner by hand (documented step)
  for (const p of ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin'])
    await q(own, `insert into pixel.staff_permissions (player_id, perm) values ($1, $2)`, [M, p]);

  // ======================================================================================================
  section('käyttöoikeudet: roolit, GRANT/REVOKE, RLS');
  const anon = await as('anon'), auth = await as('authenticated'), svc = await as('service_role');
  for (const [c, who] of [[anon, 'anon'], [auth, 'authenticated']] as const) {
    ok((await err(c, `select * from pixel.item_instances`)).includes('permission denied for schema pixel'), `${who}: ei pääsyä pixel-skeemaan`);
    ok((await err(c, `select pixel.item_issue(1, 'syy', 'x', 1, 'r')`)).includes('permission denied'), `${who}: ei voi kutsua ylläpitofunktioita`);
    ok((await err(c, `select pixel.item_gift(1, 1, 2, 'r')`)).includes('permission denied'), `${who}: ei voi kutsua pelaajafunktioita suoraan`);
    ok((await err(c, `select * from public.players`)).includes('permission denied'), `${who}: ei näe pelaajia (ennallaan)`);
  }
  const authn = await srv.client('authenticator');
  ok((await err(authn, `select * from pixel.item_definitions`)).includes('permission denied'), 'authenticator ilman roolia: ei pääsyä');
  await authn.end();
  for (const t of ['item_definitions', 'item_instances', 'item_ownership_history', 'staff_permissions', 'item_definition_history', 'economy_audit_log']) {
    ok((await err(svc, `insert into pixel.${t} default values`)).includes('permission denied'), `palvelin: ei suoraa INSERTiä (${t})`);
    ok((await err(svc, `update pixel.${t} set ${t === 'staff_permissions' ? 'perm' : t === 'economy_audit_log' ? 'action' : t === 'item_definition_history' ? 'actor' : t === 'item_ownership_history' ? 'kind' : t === 'item_instances' ? 'location' : 'name'} = null`)).includes('permission denied'), `palvelin: ei suoraa UPDATEa (${t})`);
    ok((await err(svc, `delete from pixel.${t}`)).includes('permission denied'), `palvelin: ei suoraa DELETEä (${t})`);
    ok((await err(svc, `truncate pixel.${t}`)).includes('permission denied'), `palvelin: ei TRUNCATEa (${t})`);
  }
  ok((await err(svc, `select * from pixel.economy_audit_log`)).includes('permission denied'), 'palvelin ei lue audit-lokia suoraan (vain audit_read-oikeudella)');
  ok((await err(svc, `select * from pixel.item_stats`)) === '', 'palvelin lukee tilastot');
  ok((await err(svc, `create table pixel.hack (x int)`)).includes('permission denied'), 'palvelin ei voi luoda objekteja pixel-skeemaan');
  ok((await err(svc, `alter table pixel.economy_audit_log disable trigger economy_audit_log_ro`)).includes('must be owner'), 'palvelin ei voi poistaa lokin suojausta');
  ok((await err(svc, `select pixel.staff_check(1, 'item_issue', 'syy')`)).includes('permission denied'), 'sisäinen tarkistusfunktio ei ole kutsuttavissa');
  const rls = await q(own, `select relname, relrowsecurity from pg_class where relnamespace = 'pixel'::regnamespace and relkind = 'r' order by 1`);
  ok(rls.length === 6 && rls.every(r => r.relrowsecurity), 'RLS päällä kaikissa pixel-tauluissa: ' + rls.map(r => r.relname).join(','));
  // SECURITY DEFINER: owned by the owner, fixed search_path, not callable by PUBLIC
  const fns = await q(own, `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) owner, array_to_string(p.proconfig, ',') cfg,
      has_function_privilege('public', p.oid, 'execute') pub, has_function_privilege('anon', p.oid, 'execute') an, has_function_privilege('service_role', p.oid, 'execute') sv
      from pg_proc p where p.pronamespace = 'pixel'::regnamespace order by 1`);
  ok(fns.every(f => f.cfg === 'search_path=pixel, pg_temp'), 'jokaisella funktiolla kiinteä search_path=pixel, pg_temp: ' + fns.filter(f => f.cfg !== 'search_path=pixel, pg_temp').map(f => f.proname));
  ok(fns.every(f => !f.pub && !f.an), 'yksikään funktio ei ole PUBLICin tai anonin kutsuttavissa');
  ok(fns.filter(f => f.prosecdef).every(f => f.owner === 'postgres'), 'SECURITY DEFINER -funktiot omistaa tietokannan omistaja');
  const svcFns = fns.filter(f => f.sv).map(f => f.proname).sort().join(',');
  ok(svcFns === 'audit_read,item_admin_transfer,item_define,item_gift,item_issue,item_pickup,item_place,item_release,item_remove,item_update_draft,staff_grant,staff_revoke', 'palvelin voi kutsua vain julkiset funktiot: ' + svcFns);
  // search_path hijack: temp tables with the same names must not fool the functions
  await q(svc, `create temp table item_definitions (id text, name text, rarity text, released_at timestamptz, max_edition int, issued int)`);
  await q(svc, `create temp table staff_permissions (player_id bigint, perm text)`); await q(svc, `insert into pg_temp.staff_permissions values (3, 'item_define')`);
  ok((await err(svc, `select pixel.item_define(3, 'kaappausyritys', 'hack', 'Hack', 'rare', 1, null, null, null)`)).includes('no_permission'), 'search_path-kaappaus väliaikaistaululla ei anna oikeuksia');
  await q(svc, `discard temp`);

  // ======================================================================================================
  section('ylläpito-oikeudet ja audit-loki');
  const R = 'testaus';
  ok((await err(svc, `select pixel.item_define($1, $2, 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [A, R])).includes('no_permission'), 'tavallinen pelaaja ei voi määritellä esineitä');
  ok((await err(svc, `select pixel.item_define($1, '', 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [M])).includes('reason_required'), 'syy on pakollinen');
  ok((await err(svc, `select pixel.item_define($1, '  ab ', 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [M])).includes('reason_required'), 'liian lyhyt syy hylätään');
  ok((await err(svc, `select pixel.staff_grant($1, $2, $3, 'item_issue')`, [A, R, A])).includes('no_permission'), 'pelaaja ei voi antaa itselleen oikeuksia');
  ok((await q(svc, `select pixel.staff_grant($1, $2, $3, 'item_issue') r`, [M, 'moderaattori jakaa kappaleita', MOD]))[0].r === true, 'staff_admin antaa oikeuden');
  ok((await q(svc, `select pixel.staff_grant($1, $2, $3, 'item_issue') r`, [M, 'uudestaan', MOD]))[0].r === false, 'sama oikeus kahdesti = ei muutosta');
  ok((await err(svc, `select pixel.staff_grant($1, $2, $3, 'pomo')`, [M, R, MOD])).length > 0, 'tuntematonta oikeutta ei voi antaa');
  for (const d of [['testi_tuoli', 'Testituoli', 'common', 5, null, null, null], ['testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40], ['testi_kissa', 'Testikissa', 'ltd', 900, 50, 900, 50], ['testi_norsu', 'Testinorsu', 'ltd', 500, 10, 500, 10]])
    await q(svc, `select pixel.item_define($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [M, 'testiesine', ...d]);
  ok((await err(svc, `select pixel.item_define($1, $2, 'testi_x', 'X', 'ltd', 1, null, null, null)`, [M, R])).includes('bad_def'), 'LTD ilman painosta hylätään');
  ok((await err(svc, `select pixel.item_define($1, $2, 'testi_y', 'Y', 'rare', 1, 5, null, null)`, [M, R])).includes('bad_def'), 'RARElla ei painosta');
  ok((await err(svc, `select pixel.item_define($1, $2, 'testi_lyhty', 'Y', 'rare', 1, null, null, null)`, [M, R])).includes('exists'), 'samaa tunnistetta ei kahdesti');
  ok((await err(svc, `select pixel.item_release($1, $2, 'testi_kissa')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi julkaista (erilliset oikeudet)');
  ok((await err(svc, `select pixel.item_remove($1, $2, 1, 'x')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi poistaa');
  ok((await err(svc, `select pixel.item_admin_transfer($1, $2, 1, 2, 3, 'x')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi siirtää');
  ok((await err(svc, `select * from pixel.audit_read($1, 10)`, [MOD])).includes('no_permission'), 'jakaja ei voi lukea audit-lokia');

  // ======================================================================================================
  section('LTD-painos lukittuu julkaisussa');
  ok((await err(svc, `select pixel.item_issue($1, $2, 'testi_kissa', $3, 'i:pre')`, [M, R, A])).includes('not_released'), 'ei kappaleita ennen julkaisua');
  ok((await q(svc, `select pixel.item_update_draft($1, 'painos pienemmäksi', 'testi_norsu', 'Testinorsu', 500, 5, 500, 5) r`, [M]))[0].r === true, 'ennen julkaisua luonnosta voi muuttaa (10 → 5)');
  for (const d of ['testi_tuoli', 'testi_lyhty', 'testi_kissa', 'testi_norsu']) await q(svc, `select pixel.item_release($1, 'testijulkaisu', $2)`, [M, d]);
  ok((await err(svc, `select pixel.item_release($1, $2, 'testi_kissa')`, [M, R])).includes('release_fixed'), 'julkaisu vain kerran');
  ok((await err(svc, `select pixel.item_update_draft($1, $2, 'testi_norsu', 'Testinorsu', 500, 6, 500, 5)`, [M, R])).includes('released_fixed'), 'julkaistua ei voi muuttaa ylläpitofunktiolla');
  ok((await err(own, `update pixel.item_definitions set max_edition = 6 where id = 'testi_norsu'`)).includes('edition_fixed'), 'painosta ei voi kasvattaa (myöskään omistajan suoralla SQL:llä, ellei sääntöä poisteta)');
  ok((await err(own, `update pixel.item_definitions set max_edition = 4 where id = 'testi_norsu'`)).includes('edition_fixed'), 'painosta ei voi pienentää');
  ok((await err(own, `update pixel.item_definitions set rarity = 'rare', max_edition = null where id = 'testi_norsu'`)).length > 0, 'harvinaisuutta ei voi vaihtaa');
  ok((await err(own, `update pixel.item_definitions set released_at = now() + interval '1 day' where id = 'testi_norsu'`)).includes('release_fixed'), 'julkaisuaikaa ei voi muuttaa');
  ok((await err(own, `update pixel.item_definitions set release_price = 1 where id = 'testi_norsu'`)).includes('released_fixed'), 'julkaisuhintaa ei voi muuttaa jälkikäteen');
  ok((await err(own, `delete from pixel.item_definitions where id = 'testi_norsu'`)).includes('released_fixed'), 'julkaistua tyyppiä ei voi poistaa');
  ok((await err(svc, `update pixel.item_definitions set max_edition = 99`)).includes('permission denied'), 'palvelimella ei ole mitään suoraa muokkausoikeutta tyyppeihin');
  const iss = async (who: number, def: string, owner: number, ref: string) => (await q(svc, `select pixel.item_issue($1, 'testijako', $2, $3, $4) r`, [who, def, owner, ref]))[0].r;
  const n1 = []; for (let i = 0; i < 5; i++) n1.push(await iss(i % 2 ? MOD : M, 'testi_norsu', [A, A, B, C, A][i], 'n:' + i));
  ok(n1.map(x => x.serial).join() === '1,2,3,4,5', 'sarjanumerot 1–5: ' + n1.map(x => x.serial));
  ok((await err(svc, `select pixel.item_issue($1, 'testijako', 'testi_norsu', $2, 'n:6')`, [M, D])).includes('edition_full'), 'painosraja: 6. kappale estetään');
  ok((await err(own, `update pixel.item_instances set serial = 9 where id = $1`, [n1[0].id])).includes('item_identity_fixed'), 'sarjanumeroa ei voi muuttaa');
  ok((await err(own, `update pixel.item_instances set def_id = 'testi_kissa' where id = $1`, [n1[0].id])).includes('item_identity_fixed'), 'kappaleen tyyppiä ei voi muuttaa');
  ok((await err(own, `insert into pixel.item_instances (def_id, serial, owner_id) values ('testi_kissa', 7, 2)`)).includes('bad_serial'), 'julkaisematonta sarjanumeroa ei voi luoda käsin');
  ok((await err(own, `update pixel.item_definitions set issued = 2 where id = 'testi_norsu'`)).includes('issued_never_drops'), 'julkaistu määrä ei laske');
  ok((await q(svc, `select pixel.item_remove($1, 'testipoisto', $2, 'rm:1') r`, [M, n1[4].id]))[0].r === true, 'kappale poistetaan pysyvästi');
  ok((await q(svc, `select pixel.item_remove($1, 'testipoisto', $2, 'rm:1') r`, [M, n1[4].id]))[0].r === null, 'sama poisto kahdesti = kerran');
  ok((await err(svc, `select pixel.item_issue($1, 'testijako', 'testi_norsu', $2, 'n:7')`, [M, D])).includes('edition_full'), 'poistetun tilalle ei tule uutta: sarjanumeroa ei käytetä uudelleen');
  ok((await err(own, `update pixel.item_instances set location = 'inventory', removed_at = null where id = $1`, [n1[4].id])).includes('item_removed'), 'poistettua ei voi palauttaa');
  let st = (await q(svc, `select * from pixel.item_stats where def_id = 'testi_norsu'`))[0];
  ok(st.max_edition === 5 && st.issued === 5 && st.unissued === 0 && Number(st.circulating) === 4 && Number(st.removed) === 1, `julkaistu 5 / liikkeellä 4 / poistettu 1 / julkaisematta 0 (${JSON.stringify(st)})`);
  st = (await q(svc, `select * from pixel.item_stats where def_id = 'testi_kissa'`))[0];
  ok(st.issued === 0 && st.unissued === 50 && Number(st.owners) === 0, 'julkaisemattomat 50 kappaletta eivät ole kenenkään omistuksessa');
  ok((await q(svc, `select count(*)::int n from pixel.item_instances where def_id = 'testi_kissa'`))[0].n === 0, 'julkaisemattomista kappaleista ei ole rivejä');

  // ======================================================================================================
  section('rekisterin perustoiminnot (vaihe 1 oikealla Postgresilla)');
  const r1 = await iss(M, 'testi_lyhty', A, 'r:1'); await iss(M, 'testi_lyhty', B, 'r:2'); await iss(M, 'testi_lyhty', B, 'r:3'); await iss(M, 'testi_lyhty', D, 'r:4');
  ok(r1.serial === null, 'RARElla ei sarjanumeroa'); await iss(M, 'testi_tuoli', A, 'c:1');
  ok(!(await q(svc, `select 1 from pixel.item_stats where def_id = 'testi_tuoli'`)).length, 'COMMON ei ole tilastoissa');
  st = (await q(svc, `select * from pixel.item_stats where def_id = 'testi_lyhty'`))[0];
  ok(Number(st.circulating) === 4 && Number(st.owners) === 3 && Number(st.top_holder) === 2, 'RARE: 4 liikkeellä, 3 omistajaa, suurin 2');
  ok((await q(svc, `select pixel.item_place($1, $2, 'aula', 2::smallint, 3::smallint, 1::smallint) r`, [r1.id, A]))[0].r === true, 'esine huoneeseen');
  st = (await q(svc, `select * from pixel.item_stats where def_id = 'testi_lyhty'`))[0];
  ok(Number(st.circulating) === 4 && Number(st.in_rooms) === 1, 'huoneessa oleva lasketaan kerran');
  ok((await err(svc, `select pixel.item_gift($1, $2, $3, 'g:x')`, [r1.id, A, B])).includes('item_busy'), 'huoneessa olevaa ei voi antaa');
  ok((await err(svc, `select pixel.item_pickup($1, $2)`, [r1.id, B])).includes('not_owner'), 'toinen ei voi nostaa');
  ok((await q(svc, `select pixel.item_pickup($1, $2) r`, [r1.id, A]))[0].r === true, 'takaisin inventaarioon');
  ok((await q(svc, `select pixel.item_gift($1, $2, $3, 'g:1') r`, [r1.id, A, E]))[0].r === true, 'lahja');
  ok((await q(svc, `select pixel.item_gift($1, $2, $3, 'g:1') r`, [r1.id, A, E]))[0].r === null, 'sama lahja kahdesti = kerran');
  ok((await err(svc, `select pixel.item_gift($1, $2, $3, 'g:2')`, [r1.id, A, B])).includes('not_owner'), 'entinen omistaja ei voi antaa');
  ok((await q(svc, `select pixel.item_admin_transfer($1, 'väärä vastaanottaja korjattu', $2, $3, $4, 't:1') r`, [M, r1.id, E, A]))[0].r === true, 'ylläpidon siirto');
  const h = await q(svc, `select kind from pixel.item_ownership_history where instance_id = $1 order by id`, [r1.id]);
  ok(h.map(x => x.kind).join() === 'issue,gift,admin', 'omistajuushistoria: ' + h.map(x => x.kind));
  await q(own, `insert into bans (name, until, by_name) values ('Bella', null, 'Maestro')`);
  ok(Number((await q(svc, `select circulating from pixel.item_stats where def_id = 'testi_lyhty'`))[0].circulating) === 4, 'bannatun pelaajan kappaleet pysyvät mukana');

  // audit: who, why, when, old and new; append-only for the server AND for direct SQL as long as the rule stands
  const au = await q(svc, `select * from pixel.audit_read($1, 1000)`, [M]);
  const byAct = (a: string) => au.filter(r => r.action === a);
  ok(byAct('define').length === 4 && byAct('release').length === 4 && byAct('update_draft').length === 1 && byAct('staff_grant').length === 1, 'audit: määrittelyt, julkaisut, muutos ja oikeus kirjattu');
  ok(au.filter(r => r.action !== 'gift').every(r => r.actor_name && r.reason && r.at), 'jokaisessa ylläpitotoimessa tekijä, syy ja aikaleima');
  const upd = byAct('update_draft')[0]; ok(upd.old.max_edition === 10 && upd.new.max_edition === 5, 'muutoksessa vanha ja uusi tila');
  const rel = byAct('release').find(r => r.def_id === 'testi_norsu'); ok(rel.old.released_at === null && rel.new.released_at, 'julkaisussa vanha ja uusi tila');
  const tr = byAct('transfer')[0]; ok(tr.old.owner === E && tr.new.owner === A && tr.reason === 'väärä vastaanottaja korjattu', 'siirrossa vanha omistaja, uusi omistaja ja syy');
  ok(byAct('issue').some(r => r.actor_name === 'Moderaattori'), 'jakajan nimi kirjautuu');
  ok((await err(own, `update pixel.economy_audit_log set reason = 'muutettu'`)).includes('append_only'), 'audit-lokia ei voi muuttaa (sääntö pätee myös suoraan SQL:ään)');
  ok((await err(own, `delete from pixel.economy_audit_log`)).includes('append_only'), 'audit-lokia ei voi poistaa');
  ok((await err(own, `truncate pixel.economy_audit_log`)).includes('append_only'), 'audit-lokia ei voi tyhjentää');
  ok((await err(own, `delete from pixel.item_ownership_history`)).includes('append_only'), 'omistajuushistoriaa ei voi poistaa');
  ok((await err(own, `delete from pixel.item_instances`)).includes('append_only'), 'kappaleita ei voi poistaa (vain merkitä poistetuiksi)');
  // honest check: the database owner CAN switch the rule off — this is documented, not hidden
  await own.query('begin'); const ownerCan = (await err(own, `alter table pixel.economy_audit_log disable trigger economy_audit_log_ro`)) === ''; await own.query('rollback');
  ok(ownerCan, 'dokumentoitu: tietokannan pääkäyttäjä VOI teknisesti ohittaa säännöt (Supabase-hallintapaneeli)');

  // ======================================================================================================
  section('näyttelyesineet erillään');
  ok((await q(svc, `select count(*)::int n from pixel.item_instances where room = 'aula' and location = 'room'`))[0].n === 0, 'aulan kissapatsas ei ole rekisterissä (ei omistajaa, ei sarjanumeroa)');
  ok((await err(svc, `select pixel.item_pickup(0, $1)`, [A])).includes('no_item'), 'näyttelyesinettä ei voi nostaa rekisterin kautta');

  // ======================================================================================================
  section('aidosti samanaikaiset pyynnöt (erilliset yhteydet)');
  await q(svc, `select pixel.item_define($1, 'kilpailutesti', 'testi_kilpa', 'Kilpa', 'ltd', 10, 10, 10, 10)`, [M]); await q(svc, `select pixel.item_release($1, 'kilpailutesti', 'testi_kilpa')`, [M]);
  const conns = await Promise.all(Array.from({ length: 20 }, () => as('service_role')));
  const owners = [A, B, C, D, E, F];
  const race = await Promise.allSettled(conns.map((c, i) => q(c, `select pixel.item_issue($1, 'kilpa', 'testi_kilpa', $2, $3) r`, [M, owners[i % 6], 'k:' + i])));
  const wins = race.filter(r => r.status === 'fulfilled').map(r => (r as any).value[0].r.serial).sort((a: number, b: number) => a - b);
  const full = race.filter(r => r.status === 'rejected' && String((r as any).reason.message).includes('edition_full')).length;
  ok(wins.join() === '1,2,3,4,5,6,7,8,9,10' && full === 10, `20 yhteyttä kilpailee 10 kappaleesta: tasan 10 onnistuu, sarjat 1–10 kerran (${wins}; täynnä ${full})`);
  const same = await Promise.allSettled(conns.slice(0, 8).map(c => q(c, `select pixel.item_issue($1, 'tupla', 'testi_lyhty', $2, 'dup:1') r`, [M, F])));
  const ids = new Set(same.filter(r => r.status === 'fulfilled').map(r => (r as any).value[0].r.id));
  ok(ids.size === 1 && same.every(r => r.status === 'fulfilled') && (await q(own, `select count(*)::int n from pixel.item_ownership_history where ref = 'dup:1'`))[0].n === 1, 'sama pyyntö 8 yhteydeltä yhtä aikaa = yksi kappale, kaikki saavat saman vastauksen');
  // (who won which copies is random: take copies and owners from the result)
  const won = await q(own, `select id, owner_id::int o from pixel.item_instances where def_id = 'testi_kilpa' and location = 'inventory' order by id`);
  const copyK = won[0].id, oK = won[0].o, [tA, tB] = owners.filter(p => p !== oK);
  const g2 = await Promise.allSettled([q(conns[0], `select pixel.item_gift($1, $2, $3, 'gg:1') r`, [copyK, oK, tA]), q(conns[1], `select pixel.item_gift($1, $2, $3, 'gg:2') r`, [copyK, oK, tB])]);
  ok(g2.filter(r => r.status === 'fulfilled').length === 1 && g2.some(r => r.status === 'rejected' && String((r as any).reason.message).includes('not_owner')), 'sama kappale kahdelle yhtä aikaa: tasan yksi onnistuu');
  const copyK2 = won[1].id, oK2 = won[1].o, tC = owners.find(p => p !== oK2)!;
  await Promise.allSettled([q(conns[2], `select pixel.item_place($1, $2, 'aula', 1::smallint, 1::smallint, 0::smallint)`, [copyK2, oK2]), q(conns[3], `select pixel.item_gift($1, $2, $3, 'gg:3')`, [copyK2, oK2, tC])]);
  const k2 = (await q(own, `select owner_id, location from pixel.item_instances where id = $1`, [copyK2]))[0];
  ok(!(k2.location === 'room' && Number(k2.owner_id) !== oK2), `sijoitus ja lahja yhtä aikaa: ei ristiriitaa (${k2.location}, omistaja ${k2.owner_id})`);
  // lock proof: A holds the type's row lock inside an open transaction; B must wait, then continue with the next serial
  await q(svc, `select pixel.item_define($1, 'lukkotesti', 'testi_lukko', 'Lukko', 'ltd', 1, 3, 1, 3)`, [M]);
  await q(svc, `select pixel.item_release($1, 'lukkotesti', 'testi_lukko')`, [M]);
  const cA = conns[4], cB = conns[5];
  await cA.query('begin'); const sA = (await q(cA, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, 'L:A') r`, [M, A]))[0].r.serial;
  const pB = q(cB, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, 'L:B') r`, [M, B]);
  await new Promise(r => setTimeout(r, 400));
  const waiting = await q(own, `select count(*)::int n from pg_stat_activity where wait_event_type = 'Lock' and query like '%L:B%'`);
  ok(waiting[0].n === 1, 'lukitus: toinen julkaisu odottaa ensimmäisen transaktion lukkoa');
  await cA.query('commit'); const sB = (await pB)[0].r.serial;
  ok(sA === 1 && sB === 2, `lukon vapauduttua jatketaan seuraavalla numerolla (${sA}, ${sB})`);
  await cA.query('begin'); await q(cA, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, 'L:C') r`, [M, C]); await cA.query('rollback');
  const sD = (await q(cB, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, 'L:D') r`, [M, D]))[0].r.serial;
  ok(sD === 3, 'peruttu transaktio ei kuluta sarjanumeroa eikä jätä kappaletta (' + sD + ')');
  // mixed load: 200 random actions on 20 connections, then check the invariants
  const all = await q(own, `select id, owner_id from pixel.item_instances where location <> 'removed'`);
  let seqRef = 0; const ops: Promise<unknown>[] = [];
  for (let i = 0; i < 200; i++) {
    const c = conns[i % conns.length], it = all[Math.floor(Math.random() * all.length)], who = owners[Math.floor(Math.random() * owners.length)], to = owners[Math.floor(Math.random() * owners.length)];
    const k = Math.random();
    ops.push((k < 0.3 ? q(c, `select pixel.item_gift($1, $2, $3, $4)`, [it.id, who, to, 'mix:' + seqRef++])
      : k < 0.5 ? q(c, `select pixel.item_place($1, $2, 'huone', 1::smallint, 2::smallint, 0::smallint)`, [it.id, who])
      : k < 0.7 ? q(c, `select pixel.item_pickup($1, $2)`, [it.id, who])
      : k < 0.85 ? q(c, `select pixel.item_issue($1, 'seka', 'testi_lyhty', $2, $3)`, [M, to, 'mixi:' + seqRef++])
      : q(c, `select pixel.item_issue($1, 'seka', 'testi_kilpa', $2, $3)`, [M, to, 'mixk:' + seqRef++])).catch(() => null));
  }
  await Promise.all(ops);
  const inv = await q(own, `select
    (select count(*) from pixel.item_instances i join pixel.item_definitions d on d.id = i.def_id where d.rarity = 'ltd' and (i.serial is null or i.serial > d.issued))::int bad_serials,
    (select count(*) from (select def_id, serial from pixel.item_instances where serial is not null group by 1, 2 having count(*) > 1) t)::int dup_serials,
    (select count(*) from pixel.item_definitions d where d.issued <> (select count(*) from pixel.item_instances i where i.def_id = d.id))::int issued_mismatch,
    (select count(*) from pixel.item_instances i where i.owner_id <> coalesce((select coalesce(h.to_id, h.from_id) from pixel.item_ownership_history h where h.instance_id = i.id order by h.id desc limit 1), -1))::int owner_mismatch,
    (select count(*) from pixel.item_definitions where max_edition is not null and issued > max_edition)::int over_edition`);
  ok(Object.values(inv[0]).every(v => v === 0), 'sekakuorma 200 toimintoa / 20 yhteyttä: ei tuplasarjoja, ei painoksen ylitystä, omistaja = viimeisin historia, julkaistu = rivit ' + JSON.stringify(inv[0]));
  for (const c of conns) await c.end();

  // ======================================================================================================
  section('palvelimen Supabase-koodi (supabase-js + SupabaseItems) PostgREST-jäljitelmän kautta');
  const pool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'authenticator', database: 'postgres', max: 10 });
  const shimOff = postgrestShim(pool, ['public']);                 // like a project where "pixel" is not exposed yet
  const off = new SupabaseItems(createClient('http://supabase.test', 'service-key', { auth: { persistSession: false }, global: { fetch: shimOff.fetch } }));
  ok(await off.stats().then(() => false, e => /schema must be one of/.test(e.message)), 'jos pixel-skeemaa ei ole avattu API:lle, kutsut epäonnistuvat selvästi (asetus tarvitaan)');
  const shim = postgrestShim(pool, ['public', 'pixel']);
  const sb = new SupabaseItems(createClient('http://supabase.test', 'service-key', { auth: { persistSession: false }, global: { fetch: shim.fetch } }));
  const throws = async (p: Promise<unknown>, c: string) => p.then(() => 'ok', e => e.message === c ? c : 'väärä: ' + e.message);
  await sb.define(M, 'supabase-testi', { id: 'testi_sb', name: 'SB-testi', rarity: 'ltd', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 });
  ok((await throws(sb.issue(M, 'testi', 'testi_sb', A, 'sb:0'), 'not_released')) === 'not_released', 'RPC: virhekoodi not_released tulee perille');
  await sb.updateDraft(M, 'nimi', { id: 'testi_sb', name: 'SB-testi 2', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 });
  await sb.release(M, 'supabase-testi', 'testi_sb');
  const a1 = await sb.issue(M, 'testi', 'testi_sb', A, 'sb:1'), a1b = await sb.issue(M, 'testi', 'testi_sb', A, 'sb:1');
  ok(a1.serial === 1 && a1b.id === a1.id, 'RPC item_issue: sarjanumero ja idempotenssi');
  ok((await throws(sb.issue(M, 'testi', 'testi_sb', B, 'sb:1'), 'ref_used')) === 'ref_used', 'RPC: sama viite eri pyyntöön hylätään');
  await sb.issue(MOD, 'testi', 'testi_sb', B, 'sb:2'); await sb.issue(M, 'testi', 'testi_sb', B, 'sb:3');
  ok((await throws(sb.issue(M, 'testi', 'testi_sb', C, 'sb:4'), 'edition_full')) === 'edition_full', 'RPC: edition_full');
  ok((await throws(sb.issue(A, 'testi', 'testi_lyhty', A, 'sb:5'), 'no_permission')) === 'no_permission', 'RPC: no_permission');
  ok((await throws(sb.release(M, '', 'testi_sb'), 'reason_required')) === 'reason_required', 'RPC: reason_required');
  const d0 = await sb.def('testi_sb'); ok(d0?.issued === 3 && d0.maxEdition === 3 && !!d0.releasedAt && d0.name === 'SB-testi 2', 'luku: esinetyyppi');
  ok((await sb.def('eiole')) === null, 'luku: olematon tyyppi = null');
  const mineA = (await sb.owned(A)).filter(c => c.def === 'testi_sb');
  ok(mineA.length === 1 && mineA[0].serial === 1 && mineA[0].location === 'inventory', 'luku: omat kappaleet');
  await sb.place(mineA[0].id, A, 'testihuone', 3, 4, 2);
  ok((await sb.inRoom('testihuone')).length === 1 && (await sb.copy(mineA[0].id))?.room === 'testihuone', 'RPC item_place + luku huoneesta');
  ok((await throws(sb.gift(mineA[0].id, A, B, 'sbg:1'), 'item_busy')) === 'item_busy', 'RPC: item_busy');
  await sb.pickup(mineA[0].id, A);
  ok((await sb.gift(mineA[0].id, A, B, 'sbg:1')) === true && (await sb.gift(mineA[0].id, A, B, 'sbg:1')) === null, 'RPC item_gift + idempotenssi');
  ok((await sb.adminTransfer(M, 'testisiirto', mineA[0].id, B, C, 'sbt:1')) === true, 'RPC item_admin_transfer');
  ok((await sb.remove(M, 'testipoisto', mineA[0].id, 'sbr:1')) === true, 'RPC item_remove');
  const sst = (await sb.stats('testi_sb'))[0];
  ok(sst.issued === 3 && sst.circulating === 2 && sst.removed === 1 && sst.unissued === 0 && sst.owners === 1, 'luku: tilastot ' + JSON.stringify(sst));
  ok((await sb.history(mineA[0].id)).map(x => x.kind).join() === 'issue,gift,admin,remove', 'luku: omistajuushistoria');
  ok((await sb.perms(MOD)).join() === 'item_issue', 'luku: ylläpito-oikeudet');
  ok((await sb.grant(M, 'testi', E, 'audit_read')) === true && (await sb.revoke(M, 'testi', E, 'audit_read')) === true, 'RPC staff_grant / staff_revoke');
  const aud = await sb.auditRead(M, 5); ok(aud.length === 5 && aud[0].id > aud[4].id && aud[0].actorName === 'Maestro', 'RPC audit_read (uusin ensin)');
  ok((await throws(sb.auditRead(A, 5), 'no_permission')) === 'no_permission', 'RPC audit_read ilman oikeutta');
  ok((await sb.defs()).length >= 6, 'luku: kaikki tyypit');
  const rpcNames = [...new Set(shim.calls.filter(c => c.path.startsWith('rpc/')).map(c => c.path.slice(4)))].sort().join(',');
  ok(rpcNames === 'audit_read,item_admin_transfer,item_define,item_gift,item_issue,item_pickup,item_place,item_release,item_remove,item_update_draft,staff_grant,staff_revoke', 'kaikki palvelimen RPC-kutsut ajettu oikeaa tietokantaa vasten: ' + rpcNames);
  ok(shim.calls.every(c => c.schema === 'pixel'), 'palvelin kutsuu vain pixel-skeemaa');
  // the browser's key: the same calls as anon are refused by the database
  const shimAnon = postgrestShim(pool, ['public', 'pixel'], 'anon');
  const asAnon = new SupabaseItems(createClient('http://supabase.test', 'anon-key', { auth: { persistSession: false }, global: { fetch: shimAnon.fetch } }));
  ok(await asAnon.issue(M, 'x', 'testi_lyhty', A, 'anon:1').then(() => false, e => /permission denied/.test(e.message)), 'selaimen anon-avaimella ylläpitokutsu hylätään tietokannassa');
  ok(await asAnon.stats().then(() => false, e => /permission denied/.test(e.message)), 'selaimen anon-avaimella ei voi lukea rekisteriä');
  await pool.end();
  await anon.end(); await auth.end(); await svc.end();
} catch (e: any) { fail++; console.log('KAATUI', e.stack); }
await own.end(); await srv.stop();
console.log(`oikea postgres 17: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
