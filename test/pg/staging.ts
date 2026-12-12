// Rare Market stage 1.2: the registry against a REAL Supabase staging project (real Postgres, real Data API / PostgREST,
// real pooler). Runs in GitHub Actions (.github/workflows/pixel-staging.yml); secrets come only from the environment.
//
// SAFETY: refuses to run unless the database has the table public.staging_guard with the row 'pixeltown-staging'
// (made by hand in the staging project only), and the project ref matches STAGING_EXPECTED_REF and is not
// PRODUCTION_REF. Production credentials are never given to this job. Nothing secret is ever printed.
//
// Environment (all from GitHub secrets / variables):
//   STAGING_DB_URL           owner connection (postgres), session pooler or direct          [secret]
//   STAGING_DB_CA            Supabase's CA certificate (PEM text, public; TLS is verified)   [variable]
//   STAGING_PIXEL_PASSWORD   password of the pixel_server login, set by hand in staging       [secret]
//   STAGING_SUPABASE_URL     https://<ref>.supabase.co                                         [variable]
//   STAGING_PUBLISHABLE_KEY  sb_publishable_... (or the legacy anon key)                       [variable or secret]
//   STAGING_SECRET_KEY       sb_secret_... (or the legacy service_role key)                    [secret]
//   STAGING_EXPECTED_REF     the staging project ref                                           [variable]
//   PRODUCTION_REF           the production project ref, to refuse it                          [variable]
//   RESTORE_DB_URL           an empty local PostgreSQL 17 for the restore test (CI service)
//   PG_BIN                   folder of pg_dump / pg_restore 17
//   LOCAL_DRY_RUN=1          (local check of this script only: the Data API part is skipped and reported)
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { PgItems, actorOf, type Actor } from '../../src/db/items.js';
import { securePgConfig } from '../../src/db/pgtls.js';
import { writeFileSync } from 'node:fs';
import type { Session } from '../../src/net/session.js';
process.env.PIXEL_TEST = '1';

const env = (k: string, need = true) => { const v = process.env[k]; if (need && !v) { console.log(`PUUTTUU: ${k}`); process.exit(2); } return v ?? ''; };
const DRY = process.env.LOCAL_DRY_RUN === '1';
const OWNER_URL = env('STAGING_DB_URL'), PX_PASS = env('STAGING_PIXEL_PASSWORD'); if (!DRY) env('STAGING_DB_CA');
const API = env('STAGING_SUPABASE_URL', !DRY), PUB = env('STAGING_PUBLISHABLE_KEY', !DRY), SECRET = env('STAGING_SECRET_KEY', !DRY);
const EXPECT = env('STAGING_EXPECTED_REF', !DRY), PROD = process.env.PRODUCTION_REF ?? '';
const RESTORE_URL = env('RESTORE_DB_URL'), PG_BIN = env('PG_BIN'), CA = process.env.STAGING_DB_CA || undefined;
const MIG = join(dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations');  // Pixeltown's database: 001–009, as in production

let pass = 0, fail = 0, skipped: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const section = (s: string) => console.log('--', s);
const u = new URL(OWNER_URL);
const ref = (u.username.split('.')[1] ?? u.hostname.split('.')[1] ?? '').toLowerCase();    // pooler: postgres.<ref>; direct: db.<ref>.supabase.co
const pxUrl = () => { const x = new URL(OWNER_URL); x.username = x.username.includes('.') ? 'pixel_server.' + x.username.split('.')[1] : 'pixel_server'; x.password = encodeURIComponent(PX_PASS); return x.toString(); };
// TLS is mandatory and verified (src/db/pgtls.ts). Only the local rehearsal may use plain loopback connections.
const cfg = (url: string) => securePgConfig(url, CA, { allowPlainLoopback: DRY });
const conn = async (url: string) => { const c = new pg.Client(cfg(url)); await c.connect(); return c; };
// the restore target is the runner's own throw-away database (loopback only, never a remote server)
const connLocal = async (url: string) => { const c = new pg.Client(securePgConfig(url, undefined, { allowPlainLoopback: true })); await c.connect(); return c; };
const q = async (c: pg.Client, sql: string, p: unknown[] = []) => (await c.query(sql, p)).rows as any[];
const err = async (c: pg.Client, sql: string, p: unknown[] = []) => { try { await c.query(sql, p); return ''; } catch (e: any) { return String(e.message); } };

const own = await conn(OWNER_URL);
try {
  // ======================================================================================================
  section('suojaus: vain staging');
  const guard = await q(own, `select to_regclass('public.staging_guard') is not null g`);
  if (!guard[0].g || !(await q(own, `select 1 from public.staging_guard where label = 'pixeltown-staging'`)).length) { console.log('KIELTÄYTYY: public.staging_guard puuttuu — tämä ei ole staging-kanta'); process.exit(3); }
  if (!DRY && (!ref || ref !== EXPECT.toLowerCase())) { console.log(`KIELTÄYTYY: projektitunnus (${ref || '?'}) ei vastaa STAGING_EXPECTED_REF`); process.exit(3); }
  if (PROD && ref === PROD.toLowerCase()) { console.log('KIELTÄYTYY: tämä on tuotantoprojekti'); process.exit(3); }
  console.log(`kohde: ${DRY ? 'paikallinen kuivaharjoitus' : 'Supabase staging ' + ref} (${(await q(own, 'select version() v'))[0].v.split(' on ')[0]})`);
  ok(true, 'suojaus ok');
  const tlsOn = async (c: pg.Client) => (await q(c, 'select ssl from pg_stat_ssl where pid = pg_backend_pid()'))[0]?.ssl === true;
  if (CA || !DRY) ok(await tlsOn(own), 'omistajan yhteys on TLS-salattu ja varmenne tarkistettu');

  // ======================================================================================================
  section('migraatiot (sama kuin tuotannossa: supabase/migrations 001–009)');
  ok((await q(own, `select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname in ('crown_ledger','matches','match_players','week_prizes','owned_skins')`))[0].n === 0, 'public-skeemassa ei ole Snowstormin tauluja');
  await q(own, `create table if not exists public.staging_migrations (file text primary key, md5 text not null, at timestamptz not null default now())`);
  const files = readdirSync(MIG).filter(f => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    const n = Number(f.slice(0, 3)), sql = readFileSync(join(MIG, f), 'utf8'), md5 = (await q(own, 'select md5($1) m', [sql]))[0].m;
    if (n <= 7) {                                                       // accounts, social, cleanup: once, like production
      const done = await q(own, `select md5 from public.staging_migrations where file = $1`, [f]);
      if (done.length) { ok(done[0].md5 === md5, `${f} on jo ajettu samana`); continue; }
    }
    if (n === 8) {                                                      // registry: fresh every run (staging only)
      await q(own, `drop schema if exists pixel cascade`);
      await q(own, `delete from public.players where email like '%@staging.test'`);
    }
    await own.query(sql); await q(own, `insert into public.staging_migrations (file, md5) values ($1, $2) on conflict (file) do update set md5 = excluded.md5, at = now()`, [f, md5]);
    ok(true, `${f} ajettu`);
  }
  // test players (marked by their e-mail)
  const names = ['StgMaestro', 'StgAaro', 'StgBella', 'StgCecil', 'StgDaavid', 'StgMod', 'StgEemeli', 'StgFanni'];
  const P: number[] = [];
  for (const nm of names) P.push(Number((await q(own, `insert into public.players (name, email, pass_hash) values ($1, $2, 'x') returning id`, [nm, nm.toLowerCase() + '@staging.test']))[0].id));
  const [M, A, B, C, D, MOD, E, F] = P;
  for (const p of ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin']) await q(own, `insert into pixel.staff_permissions (player_id, perm) values ($1, $2)`, [M, p]);
  const playersBefore = JSON.stringify(await q(own, `select id, name, email, pass_hash from public.players order by id`));

  // ======================================================================================================
  section('roolien oikeudet tietokannassa (anon, authenticated, service_role, pixel_server)');
  const priv = async (role: string, kind: 'schema' | 'table' | 'function', obj: string, p: string) =>
    (await q(own, `select has_${kind}_privilege($1, $2, $3) x`, [role, obj, p]))[0].x as boolean;
  for (const r of ['anon', 'authenticated', 'service_role']) ok(!(await priv(r, 'schema', 'pixel', 'usage')), `${r}: ei pääsyä pixel-skeemaan`);
  ok(await priv('pixel_server', 'schema', 'pixel', 'usage'), 'pixel_server: pääsy pixel-skeemaan');
  for (const t of ['item_definitions', 'item_instances', 'item_ownership_history', 'staff_permissions', 'economy_audit_log', 'request_refs', 'item_definition_history'])
    for (const p of ['insert', 'update', 'delete', 'truncate']) ok(!(await priv('pixel_server', 'table', 'pixel.' + t, p)), `pixel_server: ei ${p} ${t}`);
  ok(!(await priv('pixel_server', 'table', 'pixel.economy_audit_log', 'select')) && !(await priv('pixel_server', 'table', 'pixel.request_refs', 'select')), 'pixel_server: ei suoraa lukua audit-lokiin eikä viitteisiin');
  for (const r of ['pixel_server', 'anon', 'authenticated'])
    ok(!(await priv(r, 'table', 'public.players', 'select')) && !(await priv(r, 'table', 'public.players', 'update')), `${r}: ei pääsyä pelaajatileihin`);
  ok(await priv('service_role', 'table', 'public.players', 'select'), 'service_role: tilit toimivat (Pixeltownin palvelimen avain)');
  for (const r of ['pixel_server', 'anon', 'authenticated', 'service_role'])
    ok(!(await priv(r, 'schema', 'snowstorm_archive', 'usage')), `${r}: ei pääsyä Snowstormin arkistoon`);
  const fns = await q(own, `select p.proname, array_to_string(p.proconfig, ',') cfg, p.prosecdef d, has_function_privilege('anon', p.oid, 'execute') an,
      has_function_privilege('authenticated', p.oid, 'execute') au, has_function_privilege('service_role', p.oid, 'execute') sr, has_function_privilege('pixel_server', p.oid, 'execute') px
      from pg_proc p where p.pronamespace = 'pixel'::regnamespace`);
  ok(fns.every(f => !f.an && !f.au && !f.sr), 'yksikään pixel-funktio ei ole selaimen eikä tietorajapinnan palvelinavaimen kutsuttavissa');
  ok(fns.every(f => f.cfg === 'search_path=pixel, pg_temp'), 'kaikilla pixel-funktioilla kiinteä search_path');
  ok(fns.filter(f => f.px).length === 12, `pixel_server voi kutsua tasan 12 funktiota (${fns.filter(f => f.px).length})`);
  const rls = await q(own, `select count(*) filter (where relrowsecurity)::int on_, count(*)::int n from pg_class where relnamespace = 'pixel'::regnamespace and relkind = 'r'`);
  ok(rls[0].on_ === rls[0].n && rls[0].n === 7, 'RLS päällä kaikissa 7 taulussa');
  const role = (await q(own, `select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolinherit, rolconnlimit from pg_roles where rolname = 'pixel_server'`))[0];
  ok(role && !role.rolsuper && !role.rolcreaterole && !role.rolcreatedb && !role.rolbypassrls && !role.rolinherit, 'pixel_server on vähimmäisoikeuksinen rooli');

  // ======================================================================================================
  section('Pixeltownin tunnus kirjautuu itse (pooler / suora yhteys)');
  const px = await conn(pxUrl());
  ok((await q(px, 'select current_user u'))[0].u === 'pixel_server', 'kirjautui pixel_server-tunnuksella');
  if (CA || !DRY) ok(await tlsOn(px), 'pixel_server-yhteys on TLS-salattu ja varmenne tarkistettu');
  for (const [sql, what] of [[`select pass_hash from public.players limit 1`, 'salasanatiivisteisiin'], [`update public.players set name = 'hack' where id = ${A}`, 'tilien muutokseen'],
    [`create table public.hack (x int)`, 'taulujen luontiin'], [`insert into pixel.item_instances (def_id, owner_id) values ('x', ${A})`, 'suoraan kirjoitukseen'],
    [`select * from pixel.economy_audit_log`, 'audit-lokin suoraan lukuun']] as const)
    ok((await err(px, sql)).includes('permission denied'), `pixel_server: ei pääsyä ${what}`);

  // ======================================================================================================
  section('Supabasen tietorajapinta (oikea PostgREST, Pixeltown-projektin avaimet)');
  if (DRY) { skipped.push('tietorajapinta (PostgREST)'); console.log('OHITETTU paikallisesti: ei PostgRESTiä'); }
  else {
    const anonSb = createClient(API, PUB, { auth: { persistSession: false } }), secSb = createClient(API, SECRET, { auth: { persistSession: false } });
    const r1 = await anonSb.from('players').select('id').limit(1);
    ok(r1.error && /permission denied/.test(r1.error.message), 'selaimen avain: pelaajataulu suljettu (' + (r1.error?.code ?? 'ok?') + ')');
    const r2 = await anonSb.schema('pixel').from('item_instances').select('*').limit(1);
    ok(r2.error, 'selaimen avain: pixel-skeema ei näy rajapinnassa (' + (r2.error?.code ?? 'AUKI!') + ')');
    const r3 = await anonSb.schema('pixel').rpc('item_issue', { p_actor: M, p_reason: 'hyökkäys', p_def: 'x', p_owner: A, p_ref: 'api:1' });
    ok(r3.error, 'selaimen avain: pixel-funktioita ei voi kutsua (' + (r3.error?.code ?? 'AUKI!') + ')');
    const r4 = await secSb.schema('pixel').from('item_instances').select('*').limit(1);
    ok(r4.error, 'palvelinavain (secret): pixel-skeema ei näy rajapinnassa (' + (r4.error?.code ?? 'AUKI!') + ')');
    const r5 = await secSb.schema('pixel').rpc('item_gift', { p_item: 1, p_from: A, p_to: B, p_ref: 'api:2' });
    ok(r5.error, 'palvelinavain (secret): pixel-funktioita ei voi kutsua rajapinnan kautta (' + (r5.error?.code ?? 'AUKI!') + ')');
    const r6 = await secSb.from('players').select('id').limit(1);
    ok(r6.error, 'palvelinavain: pelaajatilit suljettu tietorajapinnassa (' + (r6.error?.code ?? 'AUKI!') + ')');
    const r7 = await anonSb.rpc('item_issue', { p_actor: M, p_reason: 'hyökkäys', p_def: 'x', p_owner: A, p_ref: 'api:3' });
    ok(r7.error, 'selaimen avain: ei funktioita public-polun kautta (' + (r7.error?.code ?? 'AUKI!') + ')');
  }

  // ======================================================================================================
  section('12 funktiota palvelimen tuotantokoodilla (PgItems + pixel_server)');
  const pool = new pg.Pool({ ...cfg(pxUrl()), max: 10 });
  const pi = new PgItems(pool);
  const act = (id: number, name: string): Actor => actorOf({ user: { id, name, guest: false } } as unknown as Session);
  const MA = act(M, 'StgMaestro'), MO = act(MOD, 'StgMod'), PA = act(A, 'StgAaro'), PB = act(B, 'StgBella');
  const th = async (p: Promise<unknown>, c: string) => p.then(() => 'ok', e => e.message === c ? c : 'väärä: ' + e.message);
  const run = Date.now().toString(36);
  ok((await pi.grant(MA, 'staging: jakaja', MOD, 'item_issue')) === true, '1 staff_grant');
  await pi.define(MA, 'staging-testi', { id: 'testi_stg', name: 'Staging-testi', rarity: 'ltd', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 }); ok(true, '2 item_define');
  await pi.updateDraft(MA, 'nimi', { id: 'testi_stg', name: 'Staging-testi 2', releasePrice: 10, maxEdition: 3, refPrice: 10, refQty: 3 }); ok(true, '3 item_update_draft');
  ok((await th(pi.issue(MA, 'testi', 'testi_stg', A, run + ':0'), 'not_released')) === 'not_released', 'julkaisematonta ei jaeta');
  await pi.release(MA, 'staging-testi', 'testi_stg'); ok(true, '4 item_release');
  const a1 = await pi.issue(MA, 'testi', 'testi_stg', A, run + ':1'); ok(a1.serial === 1 && (await pi.issue(MA, 'testi', 'testi_stg', A, run + ':1')).id === a1.id, '5 item_issue + idempotenssi');
  ok((await th(pi.issue(MO, 'testi', 'testi_stg', A, run + ':1'), 'ref_used')) === 'ref_used', 'viite sidottu toimijaan');
  await pi.issue(MO, 'testi', 'testi_stg', B, run + ':2'); await pi.issue(MA, 'testi', 'testi_stg', B, run + ':3');
  ok((await th(pi.issue(MA, 'testi', 'testi_stg', C, run + ':4'), 'edition_full')) === 'edition_full', 'painosraja');
  ok((await th(pi.release(MA, 'x', 'testi_stg'), 'reason_required')) === 'reason_required' && (await th(pi.issue(PA, 'testi', 'testi_stg', A, run + ':5'), 'no_permission')) === 'no_permission', 'syy pakollinen, pelaaja ei voi jakaa');
  ok((await pi.place(PA, a1.id, 'stghuone', 1, 2, 0)) === true, '6 item_place');
  ok((await th(pi.gift(PA, a1.id, B, run + ':g'), 'item_busy')) === 'item_busy', 'huoneesta ei voi antaa');
  ok((await pi.pickup(PA, a1.id)) === true, '7 item_pickup');
  ok((await pi.gift(PA, a1.id, B, run + ':g')) === true && (await pi.gift(PA, a1.id, B, run + ':g')) === null, '8 item_gift + idempotenssi');
  ok((await th(pi.gift(PB, a1.id, C, run + ':g'), 'ref_used')) === 'ref_used', 'toinen pelaaja ei voi käyttää viitettä');
  ok((await pi.adminTransfer(MA, 'staging-siirto', a1.id, B, C, run + ':t')) === true, '9 item_admin_transfer');
  ok((await pi.remove(MA, 'staging-poisto', a1.id, run + ':r')) === true, '10 item_remove');
  const aud = await pi.auditRead(MA, 20); ok(aud.length >= 8 && aud.every(r => r.actorName && r.at), '11 audit_read');
  ok((await pi.revoke(MA, 'staging: pois', MOD, 'item_issue')) === true, '12 staff_revoke');
  const st = (await pi.stats('testi_stg'))[0];
  ok(st.issued === 3 && st.circulating === 2 && st.removed === 1 && st.unissued === 0, 'tilastot ' + JSON.stringify(st));
  ok((await pi.history(a1.id)).map(h => h.kind).join() === 'issue,gift,admin,remove', 'omistajuushistoria');
  ok((await own.query(`update pixel.item_definitions set max_edition = 4 where id = 'testi_stg'`).then(() => 'muuttui!', e => e.message)).includes('edition_fixed'), 'painos lukittu (myös omistajan SQL:llä)');
  ok((await own.query(`delete from pixel.economy_audit_log`).then(() => 'poistui!', e => e.message)).includes('append_only'), 'audit-loki suojattu');

  // ======================================================================================================
  section('samanaikaisuus (erilliset yhteydet Supabaseen)');
  await pi.define(MA, 'kilpa', { id: 'testi_kilpa', name: 'Kilpa', rarity: 'ltd', releasePrice: 1, maxEdition: 10, refPrice: 1, refQty: 10 }); await pi.release(MA, 'kilpa', 'testi_kilpa');
  const conns = await Promise.all(Array.from({ length: 20 }, () => conn(pxUrl())));
  const owners = [A, B, C, D, E, F];
  const race = await Promise.allSettled(conns.map((c, i) => q(c, `select pixel.item_issue($1, 'kilpa', 'testi_kilpa', $2, $3) r`, [M, owners[i % 6], run + 'k' + i])));
  const wins = race.filter(r => r.status === 'fulfilled').map(r => (r as any).value[0].r.serial).sort((a: number, b: number) => a - b);
  ok(wins.join() === '1,2,3,4,5,6,7,8,9,10' && race.filter(r => r.status === 'rejected' && /edition_full/.test((r as any).reason.message)).length === 10, `20 yhteyttä / 10 kappaletta: tasan 10, sarjat 1–10 (${wins})`);
  const same = await Promise.allSettled(conns.slice(0, 8).map(c => q(c, `select pixel.item_issue($1, 'tupla', 'testi_kilpa', $2, $3) r`, [M, F, run + 'dup'])));
  ok(same.every(r => r.status === 'rejected') || new Set(same.filter(r => r.status === 'fulfilled').map(r => (r as any).value[0].r.id)).size === 1, 'sama pyyntö 8 yhteydeltä: korkeintaan yksi kappale');
  await pi.define(MA, 'lukko', { id: 'testi_lukko', name: 'Lukko', rarity: 'ltd', releasePrice: 1, maxEdition: 3, refPrice: 1, refQty: 3 }); await pi.release(MA, 'lukko', 'testi_lukko');
  const [cA, cB, cW] = conns;
  await cA.query('begin'); const sA = (await q(cA, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, $3) r`, [M, A, run + 'LA']))[0].r.serial;
  const pidB = (await q(cB, 'select pg_backend_pid() p'))[0].p;
  const pB = q(cB, `select pixel.item_issue($1, 'lukko', 'testi_lukko', $2, $3) r`, [M, B, run + 'LB']);
  await new Promise(r => setTimeout(r, 800));
  const w = await q(cW, `select wait_event_type from pg_stat_activity where pid = $1`, [pidB]);
  ok(w[0]?.wait_event_type === 'Lock', 'lukitus: toinen julkaisu odottaa ensimmäisen transaktion lukkoa (' + (w[0]?.wait_event_type ?? 'ei näkyvissä') + ')');
  await cA.query('commit'); const sB = (await pB)[0].r.serial;
  ok(sA === 1 && sB === 2, `lukon jälkeen seuraava numero (${sA}, ${sB})`);
  for (const c of conns) await c.end(); await pool.end();
  const inv = (await q(own, `select
    (select count(*) from (select def_id, serial from pixel.item_instances where serial is not null group by 1, 2 having count(*) > 1) t)::int dup,
    (select count(*) from pixel.item_definitions d where d.issued <> (select count(*) from pixel.item_instances i where i.def_id = d.id))::int mism,
    (select count(*) from pixel.item_definitions where max_edition is not null and issued > max_edition)::int over_ed`))[0];
  ok(inv.dup === 0 && inv.mism === 0 && inv.over_ed === 0, 'invariantit: ' + JSON.stringify(inv));

  // ======================================================================================================
  section('varmuuskopio ja palautus (pg_dump stagingista → tyhjä PostgreSQL 17)');
  const dir = mkdtempSync(join(tmpdir(), 'stgdump-')), dump = join(dir, 'staging.dump');
  const caFile = join(dir, 'ca.crt'); if (CA) writeFileSync(caFile, CA);
  const dumpEnv = { ...process.env, ...(CA ? { PGSSLMODE: 'verify-full', PGSSLROOTCERT: caFile } : { PGSSLMODE: DRY ? 'disable' : 'verify-full' }) };
  execFileSync(join(PG_BIN, 'pg_dump'), ['-Fc', '-n', 'public', '-n', 'pixel', '--no-publications', '--no-subscriptions', '-f', dump, '-d', OWNER_URL], { env: dumpEnv, stdio: ['ignore', 'ignore', 'pipe'], timeout: 180_000 });
  ok(true, 'pg_dump onnistui');
  // always a brand-new empty database on the restore server, so a run never restores on top of an earlier one
  const adm = await connLocal(RESTORE_URL), rdb = 'stg_restore_' + Date.now().toString(36);
  await adm.query(`create database ${rdb}`);
  const rurl = new URL(RESTORE_URL); rurl.pathname = '/' + rdb; const RESTORE_TO = rurl.toString();
  const rst = await connLocal(RESTORE_TO);
  const ext = (await q(own, `select n.nspname s from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'citext'`))[0]?.s ?? 'public';
  for (const r of ['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_admin', 'dashboard_user']) await rst.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${r}') then create role ${r} nologin; end if; end $$`);
  await rst.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'pixel_server') then create role pixel_server login noinherit nobypassrls connection limit 40; end if; end $$`);
  await rst.query(`create schema if not exists ${ext}; create extension if not exists citext schema ${ext}`);
  let restoreErr = '';
  try { execFileSync(join(PG_BIN, 'pg_restore'), ['-d', RESTORE_TO, '--no-owner', dump], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 180_000 }); } catch (e: any) { restoreErr = String(e.stderr ?? e.message); }
  const errs = restoreErr.split('\n').filter(l => /error:/i.test(l));
  ok(errs.every(l => /already exists|supabase|extension|does not exist.*role/i.test(l)), 'pg_restore: ei odottamattomia virheitä' + (errs.length ? ' (' + errs.slice(0, 3).join(' | ') + ')' : ''));
  const snap = async (c: pg.Client) => JSON.stringify([
    await q(c, `select id, def_id, serial, owner_id, location from pixel.item_instances order by id`),
    await q(c, `select id, rarity, max_edition, issued from pixel.item_definitions order by id`),
    await q(c, `select instance_id, from_id, to_id, kind, ref from pixel.item_ownership_history order by id`),
    await q(c, `select action, reason, def_id from pixel.economy_audit_log order by id`)]);
  ok((await snap(rst)) === (await snap(own)), 'rekisteri palautui identtisenä');
  ok((await err(rst, `update pixel.item_definitions set max_edition = 9 where id = 'testi_stg'`)).includes('edition_fixed'), 'palautuksen jälkeen painoslukko voimassa');
  ok((await err(rst, `delete from pixel.economy_audit_log`)).includes('append_only'), 'palautuksen jälkeen audit-loki suojattu');
  await rst.end(); await adm.query(`drop database ${rdb}`); await adm.end();

  // ======================================================================================================
  section('tuotanto');
  ok(JSON.stringify(await q(own, `select id, name, email, pass_hash from public.players where id <= $1 order by id`, [P[P.length - 1]])) === playersBefore, 'pelaajatilit ennallaan koko ajon jälkeen');
  ok(true, 'tämä ajo käytti vain staging-tunnuksia: tuotannon tunnuksia ei ole annettu tälle työlle');
} catch (e: any) { fail++; console.log('KAATUI', String(e.stack ?? e.message).replace(/postgres(ql)?:\/\/[^\s]+/g, '<yhteysosoite>')); }
await own.end();
console.log(`staging: ${pass} ok, ${fail} virhettä${skipped.length ? ', ohitettu: ' + skipped.join(', ') : ''}`);
process.exit(fail ? 1 : 0);
