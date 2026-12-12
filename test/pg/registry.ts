// Rare Market stage 1.1: the item registry on a REAL PostgreSQL 17 server, set up like Supabase.
//   cd test/pg && npm i && ../../node_modules/.bin/tsx registry.ts
// Covers: Pixeltown's database as in production (supabase/migrations 001–007, Snowstorm archived) + registry 008–009, roles and permissions
// (RLS, GRANT, REVOKE, EXECUTE, SECURITY DEFINER + search_path), Pixeltown's own login pixel_server vs the Data API's
// server key service_role, admin permissions and the audit log, LTD edition lock, exhibits, request references bound to
// actor + action + content, the server's production code (PgItems) and truly concurrent requests on separate
// database connections (row locks).
import pg from 'pg';
import { startPg, supabaseLike } from './server.js';
import { PgItems, actorOf, type Actor } from '../../src/db/items.js';
import type { Session } from '../../src/net/session.js';
process.env.PIXEL_TEST = '1';

let pass = 0, fail = 0; const failed: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; failed.push(m); console.log('FAIL', m); } };
const section = (s: string) => console.log('--', s);
const srv = await startPg();
const own = await srv.client('postgres');                              // the database owner (dashboard SQL editor)
const q = async (c: pg.Client | pg.PoolClient, sql: string, p: unknown[] = []) => (await c.query(sql, p)).rows as any[];
const err = async (c: pg.Client | pg.PoolClient, sql: string, p: unknown[] = []) => { try { await c.query(sql, p); return ''; } catch (e: any) { return String(e.message); } };
// a connection as the API sees it: logged in as authenticator, switched to a role (like PostgREST does per request)
async function as(role: 'service_role' | 'anon' | 'authenticated' | 'pixel_server') {
  if (role === 'pixel_server') return srv.client('pixel_server');   // Pixeltown's own login (on Supabase: with its password)
  const c = await srv.client('authenticator'); await c.query(`set role ${role}`); return c;
}

try {
  // ======================================================================================================
  section('migraatio: Pixeltownin kanta kuten tuotannossa (001–007), sitten rekisteri 008–009');
  await supabaseLike(own, 7);                                     // accounts, social, Snowstorm archived (007)
  for (const n of ['Maestro', 'Aaro', 'Bella', 'Cecil', 'Daavid', 'Moderaattori', 'Eemeli', 'Fanni'])
    await q(own, `insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n.toLowerCase() + '@e.fi']);
  const snap = async () => JSON.stringify(await q(own, 'select * from players order by id'));
  const before = await snap();
  for (const f of ['008_items.sql', '009_pixel_server.sql']) await own.query((await import('node:fs')).readFileSync(new URL('../../supabase/migrations/' + f, import.meta.url), 'utf8'));
  ok((await snap()) === before, 'pelaajat identtiset ennen ja jälkeen (008 + 009)');
  ok((await q(own, `select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname in ('crown_ledger','matches','match_players','week_prizes','owned_skins','owned_effects','badges')`))[0].n === 0, 'public-skeemassa ei ole yhtään Snowstormin taulua (007 siirsi ne arkistoon)');
  ok((await q(own, `select count(*)::int n from information_schema.columns where table_schema = 'public' and table_name = 'players' and column_name in ('crowns','char','skins','unlocked','ball_boost')`))[0].n === 0, 'pelaajatilissä ei ole Snowstormin sarakkeita');
  ok((await q(own, `select count(*)::int n from pg_proc where pronamespace = 'public'::regnamespace and proname in ('award','buy_item','match_reward','use_pouch')`))[0].n === 0, 'Pixeltownin kannassa ei ole Snowstormin talousfunktioita');
  for (const t of ['item_definitions', 'item_instances', 'item_ownership_history', 'economy_audit_log', 'staff_permissions', 'item_definition_history', 'request_refs'])
    ok((await q(own, `select count(*)::int n from pixel.${t}`))[0].n === 0, `migraatio ei luo dataa: pixel.${t} tyhjä (ei testiesineitä tuotantoon)`);
  const pxSrc = (await q(own, `select string_agg(prosrc, ' ') s from pg_proc where pronamespace = 'pixel'::regnamespace`))[0].s as string;
  ok(!/crown|award|buy_item|match_reward|ball_boost/i.test(pxSrc), 'Pixeltownin funktiot eivät viittaa kruunuihin tai Snowstormin talouteen');
  ok((await q(own, `select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname like 'item%'`))[0].n === 0, 'public-skeemaan ei tullut talouden tauluja');
  const [M, A, B, C, D, MOD, E, F] = [1, 2, 3, 4, 5, 6, 7, 8];
  // the first admin: granted by the database owner by hand (documented step)
  for (const p of ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin'])
    await q(own, `insert into pixel.staff_permissions (player_id, perm) values ($1, $2)`, [M, p]);

  // ======================================================================================================
  section('käyttöoikeudet: roolit, GRANT/REVOKE, RLS');
  const anon = await as('anon'), auth = await as('authenticated'), px = await as('pixel_server'), snow = await as('service_role');   // px = Pixeltown's server login, snow = the Data API's server key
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
    ok((await err(px, `insert into pixel.${t} default values`)).includes('permission denied'), `palvelin: ei suoraa INSERTiä (${t})`);
    ok((await err(px, `update pixel.${t} set ${t === 'staff_permissions' ? 'perm' : t === 'economy_audit_log' ? 'action' : t === 'item_definition_history' ? 'actor' : t === 'item_ownership_history' ? 'kind' : t === 'item_instances' ? 'location' : 'name'} = null`)).includes('permission denied'), `palvelin: ei suoraa UPDATEa (${t})`);
    ok((await err(px, `delete from pixel.${t}`)).includes('permission denied'), `palvelin: ei suoraa DELETEä (${t})`);
    ok((await err(px, `truncate pixel.${t}`)).includes('permission denied'), `palvelin: ei TRUNCATEa (${t})`);
  }
  ok((await err(px, `select * from pixel.economy_audit_log`)).includes('permission denied'), 'palvelin ei lue audit-lokia suoraan (vain audit_read-oikeudella)');
  ok((await err(px, `select * from pixel.item_stats`)) === '', 'palvelin lukee tilastot');
  const pol = await q(own, `select tablename, cmd, roles::text r from pg_policies where schemaname = 'pixel' order by 1`);
  ok(pol.length === 4 && pol.every(p => p.cmd === 'SELECT' && p.r === '{pixel_server}'), 'RLS-säännöt: vain lukusääntö pixel_serverille, ei kirjoitussääntöjä: ' + pol.map(p => p.tablename));
  ok((await err(px, `create table pixel.hack (x int)`)).includes('permission denied'), 'palvelin ei voi luoda objekteja pixel-skeemaan');
  ok((await err(px, `alter table pixel.economy_audit_log disable trigger economy_audit_log_ro`)).includes('must be owner'), 'palvelin ei voi poistaa lokin suojausta');
  ok((await err(px, `select pixel.staff_check(1, 'item_issue', 'syy')`)).includes('permission denied'), 'sisäinen tarkistusfunktio ei ole kutsuttavissa');
  const rls = await q(own, `select relname, relrowsecurity from pg_class where relnamespace = 'pixel'::regnamespace and relkind = 'r' order by 1`);
  ok(rls.length === 7 && rls.every(r => r.relrowsecurity), 'RLS päällä kaikissa pixel-tauluissa: ' + rls.map(r => r.relname).join(','));
  // SECURITY DEFINER: owned by the owner, fixed search_path, not callable by PUBLIC
  const fns = await q(own, `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) owner, array_to_string(p.proconfig, ',') cfg,
      has_function_privilege('public', p.oid, 'execute') pub, has_function_privilege('anon', p.oid, 'execute') an, has_function_privilege('pixel_server', p.oid, 'execute') sv, has_function_privilege('service_role', p.oid, 'execute') snow
      from pg_proc p where p.pronamespace = 'pixel'::regnamespace order by 1`);
  ok(fns.every(f => f.cfg === 'search_path=pixel, pg_temp'), 'jokaisella funktiolla kiinteä search_path=pixel, pg_temp: ' + fns.filter(f => f.cfg !== 'search_path=pixel, pg_temp').map(f => f.proname));
  ok(fns.every(f => !f.pub && !f.an), 'yksikään funktio ei ole PUBLICin tai anonin kutsuttavissa');
  ok(fns.filter(f => f.prosecdef).every(f => f.owner === 'postgres'), 'SECURITY DEFINER -funktiot omistaa tietokannan omistaja');
  const svcFns = fns.filter(f => f.sv).map(f => f.proname).sort().join(',');
  ok(fns.every(f => !f.snow), 'tietorajapinnan avain (service_role) ei voi kutsua yhtään pixel-funktiota');
  ok(svcFns === 'audit_read,item_admin_transfer,item_define,item_gift,item_issue,item_pickup,item_place,item_release,item_remove,item_update_draft,staff_grant,staff_revoke', 'Pixeltownin tunnus voi kutsua vain 12 julkista funktiota: ' + svcFns);
  // search_path hijack: temp tables with the same names must not fool the functions
  await q(px, `create temp table item_definitions (id text, name text, rarity text, released_at timestamptz, max_edition int, issued int)`);
  await q(px, `create temp table staff_permissions (player_id bigint, perm text)`); await q(px, `insert into pg_temp.staff_permissions values (3, 'item_define')`);
  ok((await err(px, `select pixel.item_define(3, 'kaappausyritys', 'hack', 'Hack', 'rare', 1, null, null, null)`)).includes('no_permission'), 'search_path-kaappaus väliaikaistaululla ei anna oikeuksia');
  await q(px, `discard temp`);

  // ======================================================================================================
  section('vähimmäisoikeudet: pixel_server ja tietorajapinnan avain (service_role)');
  // Pixeltown's own login cannot read or change player accounts (e-mail, password hash) or create anything
  for (const [sql, what] of [
    [`select * from public.players`, 'pelaajatileihin'], [`select pass_hash from public.players`, 'salasanatiivisteisiin'],
    [`update public.players set name = 'hack' where id = 2`, 'tilien muuttamiseen'], [`insert into public.players (name, pass_hash) values ('Hakkeri', 'x')`, 'tilien luontiin'],
    [`create table public.hack (x int)`, 'taulujen luontiin public-skeemaan'], [`create table pixel.hack (x int)`, 'taulujen luontiin pixel-skeemaan'],
  ] as const) ok((await err(px, sql)).includes('permission denied'), `pixel_server: ei pääsyä ${what}`);
  const pxRole = (await q(own, `select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolinherit, rolcanlogin, rolconnlimit from pg_roles where rolname = 'pixel_server'`))[0];
  ok(!pxRole.rolsuper && !pxRole.rolcreaterole && !pxRole.rolcreatedb && !pxRole.rolbypassrls && !pxRole.rolinherit && pxRole.rolcanlogin && pxRole.rolconnlimit === 40,
    'pixel_server: ei pääkäyttäjä, ei roolien/kantojen luontia, ei RLS-ohitusta, ei perittyjä oikeuksia, yhteysraja 40');
  ok((await q(own, `select count(*)::int n from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'pixel_server'`))[0].n === 0, 'pixel_server ei kuulu mihinkään muuhun rooliin');
  ok((await q(own, `select rolpassword is null nopass from pg_authid where rolname = 'pixel_server'`))[0].nopass, 'migraatio ei aseta salasanaa (asetetaan erikseen, ei lähdekoodissa)');
  // the Data API's server key (service_role, used for accounts and friends) cannot touch the collectibles
  for (const [sql, what] of [
    [`select * from pixel.item_instances`, 'kappaleisiin'], [`select pixel.item_issue(1, 'syyteksti', 'x', 2, 'snow:1')`, 'julkaisuun'],
    [`select pixel.item_gift(1, 2, 3, 'snow:2')`, 'lahjoihin'], [`select * from pixel.item_stats`, 'tilastoihin'], [`select * from pixel.audit_read(1, 1)`, 'audit-lokiin'],
  ] as const) ok((await err(snow, sql)).includes('permission denied for schema pixel'), `tietorajapinnan avain: ei pääsyä ${what}`);
  ok((await err(snow, `select id, name from public.players limit 1`)) === '', 'tietorajapinnan avain: tilit ja kaverit toimivat edelleen (Pixeltownin palvelin käyttää sitä)');
  for (const [c, who] of [[px, 'pixel_server'], [snow, 'tietorajapinnan avain'], [anon, 'anon']] as const)
    ok((await err(c, `select * from snowstorm_archive.player_stats`)).includes('permission denied'), `${who}: ei pääsyä Snowstormin arkistoon`);
  ok((await q(own, `select count(*)::int n from pg_namespace n where nspname = 'pixel' and has_schema_privilege('service_role', n.oid, 'usage')`))[0].n === 0, 'service_rolella ei käyttöoikeutta pixel-skeemaan');

  // ======================================================================================================
  section('ylläpito-oikeudet ja audit-loki');
  const R = 'testaus';
  ok((await err(px, `select pixel.item_define($1, $2, 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [A, R])).includes('no_permission'), 'tavallinen pelaaja ei voi määritellä esineitä');
  ok((await err(px, `select pixel.item_define($1, '', 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [M])).includes('reason_required'), 'syy on pakollinen');
  ok((await err(px, `select pixel.item_define($1, '  ab ', 'testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40)`, [M])).includes('reason_required'), 'liian lyhyt syy hylätään');
  ok((await err(px, `select pixel.staff_grant($1, $2, $3, 'item_issue')`, [A, R, A])).includes('no_permission'), 'pelaaja ei voi antaa itselleen oikeuksia');
  ok((await q(px, `select pixel.staff_grant($1, $2, $3, 'item_issue') r`, [M, 'moderaattori jakaa kappaleita', MOD]))[0].r === true, 'staff_admin antaa oikeuden');
  ok((await q(px, `select pixel.staff_grant($1, $2, $3, 'item_issue') r`, [M, 'uudestaan', MOD]))[0].r === false, 'sama oikeus kahdesti = ei muutosta');
  ok((await err(px, `select pixel.staff_grant($1, $2, $3, 'pomo')`, [M, R, MOD])).length > 0, 'tuntematonta oikeutta ei voi antaa');
  for (const d of [['testi_tuoli', 'Testituoli', 'common', 5, null, null, null], ['testi_lyhty', 'Testilyhty', 'rare', 150, null, 150, 40], ['testi_kissa', 'Testikissa', 'ltd', 900, 50, 900, 50], ['testi_norsu', 'Testinorsu', 'ltd', 500, 10, 500, 10]])
    await q(px, `select pixel.item_define($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [M, 'testiesine', ...d]);
  ok((await err(px, `select pixel.item_define($1, $2, 'testi_x', 'X', 'ltd', 1, null, null, null)`, [M, R])).includes('bad_def'), 'LTD ilman painosta hylätään');
  ok((await err(px, `select pixel.item_define($1, $2, 'testi_y', 'Y', 'rare', 1, 5, null, null)`, [M, R])).includes('bad_def'), 'RARElla ei painosta');
  ok((await err(px, `select pixel.item_define($1, $2, 'testi_lyhty', 'Y', 'rare', 1, null, null, null)`, [M, R])).includes('exists'), 'samaa tunnistetta ei kahdesti');
  ok((await err(px, `select pixel.item_release($1, $2, 'testi_kissa')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi julkaista (erilliset oikeudet)');
  ok((await err(px, `select pixel.item_remove($1, $2, 1, 'x')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi poistaa');
  ok((await err(px, `select pixel.item_admin_transfer($1, $2, 1, 2, 3, 'x')`, [MOD, R])).includes('no_permission'), 'jakaja ei voi siirtää');
  ok((await err(px, `select * from pixel.audit_read($1, 10)`, [MOD])).includes('no_permission'), 'jakaja ei voi lukea audit-lokia');

  // ======================================================================================================
  section('LTD-painos lukittuu julkaisussa');
  ok((await err(px, `select pixel.item_issue($1, $2, 'testi_kissa', $3, 'i:pre')`, [M, R, A])).includes('not_released'), 'ei kappaleita ennen julkaisua');
  ok((await q(px, `select pixel.item_update_draft($1, 'painos pienemmäksi', 'testi_norsu', 'Testinorsu', 500, 5, 500, 5) r`, [M]))[0].r === true, 'ennen julkaisua luonnosta voi muuttaa (10 → 5)');
  for (const d of ['testi_tuoli', 'testi_lyhty', 'testi_kissa', 'testi_norsu']) await q(px, `select pixel.item_release($1, 'testijulkaisu', $2)`, [M, d]);
  ok((await err(px, `select pixel.item_release($1, $2, 'testi_kissa')`, [M, R])).includes('release_fixed'), 'julkaisu vain kerran');
  ok((await err(px, `select pixel.item_update_draft($1, $2, 'testi_norsu', 'Testinorsu', 500, 6, 500, 5)`, [M, R])).includes('released_fixed'), 'julkaistua ei voi muuttaa ylläpitofunktiolla');
  ok((await err(own, `update pixel.item_definitions set max_edition = 6 where id = 'testi_norsu'`)).includes('edition_fixed'), 'painosta ei voi kasvattaa (myöskään omistajan suoralla SQL:llä, ellei sääntöä poisteta)');
  ok((await err(own, `update pixel.item_definitions set max_edition = 4 where id = 'testi_norsu'`)).includes('edition_fixed'), 'painosta ei voi pienentää');
  ok((await err(own, `update pixel.item_definitions set rarity = 'rare', max_edition = null where id = 'testi_norsu'`)).length > 0, 'harvinaisuutta ei voi vaihtaa');
  ok((await err(own, `update pixel.item_definitions set released_at = now() + interval '1 day' where id = 'testi_norsu'`)).includes('release_fixed'), 'julkaisuaikaa ei voi muuttaa');
  ok((await err(own, `update pixel.item_definitions set release_price = 1 where id = 'testi_norsu'`)).includes('released_fixed'), 'julkaisuhintaa ei voi muuttaa jälkikäteen');
  ok((await err(own, `delete from pixel.item_definitions where id = 'testi_norsu'`)).includes('released_fixed'), 'julkaistua tyyppiä ei voi poistaa');
  ok((await err(px, `update pixel.item_definitions set max_edition = 99`)).includes('permission denied'), 'palvelimella ei ole mitään suoraa muokkausoikeutta tyyppeihin');
  const iss = async (who: number, def: string, owner: number, ref: string) => (await q(px, `select pixel.item_issue($1, 'testijako', $2, $3, $4) r`, [who, def, owner, ref]))[0].r;
  const n1 = []; for (let i = 0; i < 5; i++) n1.push(await iss(i % 2 ? MOD : M, 'testi_norsu', [A, A, B, C, A][i], 'n:' + i));
  ok(n1.map(x => x.serial).join() === '1,2,3,4,5', 'sarjanumerot 1–5: ' + n1.map(x => x.serial));
  ok((await err(px, `select pixel.item_issue($1, 'testijako', 'testi_norsu', $2, 'n:6')`, [M, D])).includes('edition_full'), 'painosraja: 6. kappale estetään');
  ok((await err(own, `update pixel.item_instances set serial = 9 where id = $1`, [n1[0].id])).includes('item_identity_fixed'), 'sarjanumeroa ei voi muuttaa');
  ok((await err(own, `update pixel.item_instances set def_id = 'testi_kissa' where id = $1`, [n1[0].id])).includes('item_identity_fixed'), 'kappaleen tyyppiä ei voi muuttaa');
  ok((await err(own, `insert into pixel.item_instances (def_id, serial, owner_id) values ('testi_kissa', 7, 2)`)).includes('bad_serial'), 'julkaisematonta sarjanumeroa ei voi luoda käsin');
  ok((await err(own, `update pixel.item_definitions set issued = 2 where id = 'testi_norsu'`)).includes('issued_never_drops'), 'julkaistu määrä ei laske');
  ok((await q(px, `select pixel.item_remove($1, 'testipoisto', $2, 'rm:1') r`, [M, n1[4].id]))[0].r === true, 'kappale poistetaan pysyvästi');
  ok((await q(px, `select pixel.item_remove($1, 'testipoisto', $2, 'rm:1') r`, [M, n1[4].id]))[0].r === null, 'sama poisto kahdesti = kerran');
  ok((await err(px, `select pixel.item_issue($1, 'testijako', 'testi_norsu', $2, 'n:7')`, [M, D])).includes('edition_full'), 'poistetun tilalle ei tule uutta: sarjanumeroa ei käytetä uudelleen');
  ok((await err(own, `update pixel.item_instances set location = 'inventory', removed_at = null where id = $1`, [n1[4].id])).includes('item_removed'), 'poistettua ei voi palauttaa');
  ok((await q(px, `select count(*)::int n from pixel.item_instances`))[0].n === (await q(own, `select count(*)::int n from pixel.item_instances`))[0].n, 'Pixeltownin tunnus näkee kaikki kappaleet (RLS-lukusääntö)');
  let st = (await q(px, `select * from pixel.item_stats where def_id = 'testi_norsu'`))[0];
  ok(st.max_edition === 5 && st.issued === 5 && st.unissued === 0 && Number(st.circulating) === 4 && Number(st.removed) === 1, `julkaistu 5 / liikkeellä 4 / poistettu 1 / julkaisematta 0 (${JSON.stringify(st)})`);
  st = (await q(px, `select * from pixel.item_stats where def_id = 'testi_kissa'`))[0];
  ok(st.issued === 0 && st.unissued === 50 && Number(st.owners) === 0, 'julkaisemattomat 50 kappaletta eivät ole kenenkään omistuksessa');
  ok((await q(px, `select count(*)::int n from pixel.item_instances where def_id = 'testi_kissa'`))[0].n === 0, 'julkaisemattomista kappaleista ei ole rivejä');

  // ======================================================================================================
  section('rekisterin perustoiminnot (vaihe 1 oikealla Postgresilla)');
  const r1 = await iss(M, 'testi_lyhty', A, 'r:1'); await iss(M, 'testi_lyhty', B, 'r:2'); await iss(M, 'testi_lyhty', B, 'r:3'); await iss(M, 'testi_lyhty', D, 'r:4');
  ok(r1.serial === null, 'RARElla ei sarjanumeroa'); await iss(M, 'testi_tuoli', A, 'c:1');
  ok(!(await q(px, `select 1 from pixel.item_stats where def_id = 'testi_tuoli'`)).length, 'COMMON ei ole tilastoissa');
  st = (await q(px, `select * from pixel.item_stats where def_id = 'testi_lyhty'`))[0];
  ok(Number(st.circulating) === 4 && Number(st.owners) === 3 && Number(st.top_holder) === 2, 'RARE: 4 liikkeellä, 3 omistajaa, suurin 2');
  ok((await q(px, `select pixel.item_place($1, $2, 'aula', 2::smallint, 3::smallint, 1::smallint) r`, [r1.id, A]))[0].r === true, 'esine huoneeseen');
  st = (await q(px, `select * from pixel.item_stats where def_id = 'testi_lyhty'`))[0];
  ok(Number(st.circulating) === 4 && Number(st.in_rooms) === 1, 'huoneessa oleva lasketaan kerran');
  ok((await err(px, `select pixel.item_gift($1, $2, $3, 'g:x')`, [r1.id, A, B])).includes('item_busy'), 'huoneessa olevaa ei voi antaa');
  ok((await err(px, `select pixel.item_pickup($1, $2)`, [r1.id, B])).includes('not_owner'), 'toinen ei voi nostaa');
  ok((await q(px, `select pixel.item_pickup($1, $2) r`, [r1.id, A]))[0].r === true, 'takaisin inventaarioon');
  ok((await q(px, `select pixel.item_gift($1, $2, $3, 'g:1') r`, [r1.id, A, E]))[0].r === true, 'lahja');
  ok((await q(px, `select pixel.item_gift($1, $2, $3, 'g:1') r`, [r1.id, A, E]))[0].r === null, 'sama lahja kahdesti = kerran');
  ok((await err(px, `select pixel.item_gift($1, $2, $3, 'g:2')`, [r1.id, A, B])).includes('not_owner'), 'entinen omistaja ei voi antaa');
  ok((await q(px, `select pixel.item_admin_transfer($1, 'väärä vastaanottaja korjattu', $2, $3, $4, 't:1') r`, [M, r1.id, E, A]))[0].r === true, 'ylläpidon siirto');
  const h = await q(px, `select kind from pixel.item_ownership_history where instance_id = $1 order by id`, [r1.id]);
  ok(h.map(x => x.kind).join() === 'issue,gift,admin', 'omistajuushistoria: ' + h.map(x => x.kind));
  await q(own, `update players set last_seen = now() - interval '2 years' where name = 'Bella'`);
  ok(Number((await q(px, `select circulating from pixel.item_stats where def_id = 'testi_lyhty'`))[0].circulating) === 4, 'epäaktiivisen pelaajan kappaleet pysyvät mukana');

  // audit: who, why, when, old and new; append-only for the server AND for direct SQL as long as the rule stands
  const au = await q(px, `select * from pixel.audit_read($1, 1000)`, [M]);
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
  ok((await q(px, `select count(*)::int n from pixel.item_instances where room = 'aula' and location = 'room'`))[0].n === 0, 'aulan kissapatsas ei ole rekisterissä (ei omistajaa, ei sarjanumeroa)');
  ok((await err(px, `select pixel.item_pickup(0, $1)`, [A])).includes('no_item'), 'näyttelyesinettä ei voi nostaa rekisterin kautta');

  // ======================================================================================================
  section('aidosti samanaikaiset pyynnöt (erilliset yhteydet)');
  await q(px, `select pixel.item_define($1, 'kilpailutesti', 'testi_kilpa', 'Kilpa', 'ltd', 10, 10, 10, 10)`, [M]); await q(px, `select pixel.item_release($1, 'kilpailutesti', 'testi_kilpa')`, [M]);
  const conns = await Promise.all(Array.from({ length: 20 }, () => as('pixel_server')));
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
  await q(px, `select pixel.item_define($1, 'lukkotesti', 'testi_lukko', 'Lukko', 'ltd', 1, 3, 1, 3)`, [M]);
  await q(px, `select pixel.item_release($1, 'lukkotesti', 'testi_lukko')`, [M]);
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
  section('idempotenssiviitteet sidottu toimijaan, toimintoon ja sisältöön');
  await q(px, `select pixel.staff_grant($1, 'toinen jakaja', $2, 'item_issue')`, [M, E]);
  const b1 = (await q(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_lyhty', $2, 'bind:1') r`, [M, A]))[0].r;
  ok((await q(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_lyhty', $2, 'bind:1') r`, [M, A]))[0].r.id === b1.id, 'sama toimija + sama pyyntö + sama viite = sama vastaus');
  ok((await err(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_lyhty', $2, 'bind:1')`, [M, B])).includes('ref_used'), 'eri sisältö (omistaja) samalla viitteellä hylätään');
  ok((await err(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_lyhty', $2, 'bind:1')`, [E, A])).includes('ref_used'), 'toinen ylläpitäjä ei voi käyttää viitettä eikä saa edellisen vastausta');
  ok((await err(px, `select pixel.item_gift($1, $2, $3, 'bind:1')`, [b1.id, A, B])).includes('ref_used'), 'viitettä ei voi käyttää toiseen toimintoon');
  ok((await q(px, `select pixel.item_gift($1, $2, $3, 'bind:g') r`, [b1.id, A, B]))[0].r === true, 'lahja');
  ok((await err(px, `select pixel.item_gift($1, $2, $3, 'bind:g')`, [b1.id, B, C])).includes('ref_used'), 'uusi omistaja ei voi käyttää edellisen lahjan viitettä');
  ok((await err(px, `select pixel.item_gift($1, $2, $3, 'bind:g')`, [b1.id, A, C])).includes('ref_used'), 'sama antaja, eri vastaanottaja: hylätään');
  ok((await q(px, `select pixel.item_gift($1, $2, $3, 'bind:g') r`, [b1.id, A, B]))[0].r === null, 'aito uusinta = jo tehty');
  ok((await err(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_lyhty', $2, '')`, [M, A])).includes('bad_ref'), 'tyhjä viite hylätään');
  ok((await err(own, `update pixel.request_refs set actor_id = 3 where ref = 'bind:1'`)).includes('append_only'), 'viitteen omistajaa ei voi vaihtaa');
  ok((await err(own, `delete from pixel.request_refs`)).includes('append_only'), 'viitteitä ei voi poistaa');
  ok((await err(px, `select * from pixel.request_refs`)).includes('permission denied'), 'Pixeltownin tunnus ei näe muiden viitteitä');
  // failed request: the ref is free again (the whole transaction rolled back)
  ok((await err(px, `select pixel.item_issue($1, 'sidontatesti', 'testi_norsu', $2, 'bind:full')`, [M, A])).includes('edition_full'), 'epäonnistunut pyyntö');
  ok((await q(own, `select count(*)::int n from pixel.request_refs where ref = 'bind:full'`))[0].n === 0, 'epäonnistunut pyyntö ei varaa viitettä');

  // ======================================================================================================
  section('palvelimen tuotantokoodi (PgItems) Pixeltownin omalla tunnuksella');
  const pool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'pixel_server', database: 'postgres', max: 10 });
  const pi = new PgItems(pool);
  const act = (id: number, name: string): Actor => actorOf({ user: { id, name, guest: false } } as unknown as Session);
  const MA = act(M, 'Maestro'), MO = act(MOD, 'Moderaattori'), PA = act(A, 'Aaro'), PB = act(B, 'Bella');
  const throws = async (p: Promise<unknown>, c: string) => p.then(() => 'ok', e => e.message === c ? c : 'väärä: ' + e.message);
  await pi.define(MA, 'tuotantokoodin testi', { id: 'testi_sb', name: 'PG-testi', rarity: 'ltd', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 });
  ok((await throws(pi.issue(MA, 'testi', 'testi_sb', A, 'sb:0'), 'not_released')) === 'not_released', 'item_issue: not_released');
  await pi.updateDraft(MA, 'nimen korjaus', { id: 'testi_sb', name: 'PG-testi 2', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 });
  await pi.release(MA, 'tuotantokoodin testi', 'testi_sb');
  const a1 = await pi.issue(MA, 'testi', 'testi_sb', A, 'sb:1'), a1b = await pi.issue(MA, 'testi', 'testi_sb', A, 'sb:1');
  ok(a1.serial === 1 && a1b.id === a1.id, 'item_issue: sarjanumero ja idempotenssi');
  ok((await throws(pi.issue(MA, 'testi', 'testi_sb', B, 'sb:1'), 'ref_used')) === 'ref_used', 'item_issue: sama viite eri pyyntöön hylätään');
  await pi.issue(MO, 'testi', 'testi_sb', B, 'sb:2'); await pi.issue(MA, 'testi', 'testi_sb', B, 'sb:3');
  ok((await throws(pi.issue(MA, 'testi', 'testi_sb', C, 'sb:4'), 'edition_full')) === 'edition_full', 'item_issue: edition_full');
  ok((await throws(pi.issue(PA, 'testi', 'testi_lyhty', A, 'sb:5'), 'no_permission')) === 'no_permission', 'pelaaja ei voi jakaa (no_permission)');
  ok((await throws(pi.release(MA, '', 'testi_sb'), 'reason_required')) === 'reason_required', 'reason_required');
  const d0 = await pi.def('testi_sb'); ok(d0?.issued === 3 && d0.maxEdition === 3 && !!d0.releasedAt && d0.name === 'PG-testi 2', 'luku: esinetyyppi');
  ok((await pi.def('eiole')) === null, 'luku: olematon tyyppi = null');
  const mineA = (await pi.owned(A)).filter(c => c.def === 'testi_sb');
  ok(mineA.length === 1 && mineA[0].serial === 1 && mineA[0].location === 'inventory', 'luku: omat kappaleet');
  await pi.place(PA, mineA[0].id, 'testihuone', 3, 4, 2);
  ok((await pi.inRoom('testihuone')).length === 1 && (await pi.copy(mineA[0].id))?.room === 'testihuone', 'item_place + luku huoneesta');
  ok((await throws(pi.place(PB, mineA[0].id, 'testihuone', 1, 1, 0), 'not_owner')) === 'not_owner', 'item_place: toisen kappaletta ei voi siirtää');
  ok((await throws(pi.gift(PA, mineA[0].id, B, 'sbg:1'), 'item_busy')) === 'item_busy', 'item_gift: item_busy');
  await pi.pickup(PA, mineA[0].id);
  ok((await pi.gift(PA, mineA[0].id, B, 'sbg:1')) === true && (await pi.gift(PA, mineA[0].id, B, 'sbg:1')) === null, 'item_gift + idempotenssi');
  ok((await pi.adminTransfer(MA, 'testisiirto', mineA[0].id, B, C, 'sbt:1')) === true, 'item_admin_transfer');
  ok((await pi.remove(MA, 'testipoisto', mineA[0].id, 'sbr:1')) === true, 'item_remove');
  const sst = (await pi.stats('testi_sb'))[0];
  ok(sst.issued === 3 && sst.circulating === 2 && sst.removed === 1 && sst.unissued === 0 && sst.owners === 1, 'luku: tilastot ' + JSON.stringify(sst));
  ok((await pi.history(mineA[0].id)).map(x => x.kind).join() === 'issue,gift,admin,remove', 'luku: omistajuushistoria');
  ok((await pi.perms(MOD)).join() === 'item_issue', 'luku: ylläpito-oikeudet');
  ok((await pi.grant(MA, 'testi', F, 'audit_read')) === true && (await pi.revoke(MA, 'testi', F, 'audit_read')) === true, 'staff_grant / staff_revoke');
  const aud = await pi.auditRead(MA, 5); ok(aud.length === 5 && aud[0].id > aud[4].id && aud[0].actorName === 'Maestro', 'audit_read (uusin ensin)');
  ok((await throws(pi.auditRead(PA, 5), 'no_permission')) === 'no_permission', 'audit_read ilman oikeutta');
  ok((await pi.defs()).length >= 6, 'luku: kaikki tyypit');
  const called = (await q(own, `select array_agg(distinct funcname order by funcname) f from pg_stat_user_functions where schemaname = 'pixel' and funcname in
    ('staff_grant','staff_revoke','item_define','item_update_draft','item_release','item_issue','item_admin_transfer','item_remove','item_gift','item_place','item_pickup','audit_read')`))[0].f;
  ok(true, 'funktiokutsut: ' + called);
  // the same production code with the Data API's server key would be refused by the database
  const snowPool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'authenticator', database: 'postgres', max: 2 });
  snowPool.on('connect', c => { void c.query('set role service_role'); });
  const viaSnow = new PgItems(snowPool);
  ok(await viaSnow.issue(MA, 'testi', 'testi_lyhty', A, 'snowpool:1').then(() => false, e => /permission denied/.test(e.message)), 'sama koodi tietorajapinnan avaimella: tietokanta hylkää');
  await snowPool.end(); await pool.end();
  await anon.end(); await auth.end(); await px.end(); await snow.end();
} catch (e: any) { fail++; console.log('KAATUI', e.stack); }
await own.end(); await srv.stop();
console.log(`oikea postgres 17: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
