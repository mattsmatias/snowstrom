// Rare Market stage 1.1: backup and restore of the registry with the real pg_dump / pg_restore (PostgreSQL 16 tools;
// the PostgreSQL 17 build here has no dump tools). Supabase makes its own daily backups; this checks that a dump of
// the database brings the registry back whole: rows, rules (edition lock, append-only), permissions and counters.
//   cd test/pg && ../../node_modules/.bin/tsx backup.ts
import { join } from 'node:path';
import { startPg, supabaseLike } from './server.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const BIN16 = '/usr/lib/postgresql/16/bin';
const a = await startPg(54331, BIN16), b = await startPg(54332, BIN16);
try {
  const da = await a.client(); await supabaseLike(da);
  for (const n of ['Maestro', 'Aaro', 'Bella']) await da.query(`insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n + '@e.fi']);
  for (const p of ['item_define', 'item_release', 'item_issue', 'item_remove', 'audit_read']) await da.query(`insert into pixel.staff_permissions (player_id, perm) values (1, $1)`, [p]);
  await da.query(`set role pixel_server`);   // Pixeltown's own login (007)
  await da.query(`select pixel.item_define(1, 'varmuuskopiotesti', 'testi_kissa', 'Testikissa', 'ltd', 900, 4, 900, 4)`);
  await da.query(`select pixel.item_release(1, 'varmuuskopiotesti', 'testi_kissa')`);
  for (let i = 0; i < 3; i++) await da.query(`select pixel.item_issue(1, 'varmuuskopiotesti', 'testi_kissa', $1, $2)`, [2 + (i % 2), 'b:' + i]);
  await da.query(`select pixel.item_remove(1, 'varmuuskopiotesti', 2, 'rm:1')`);
  await da.query(`select pixel.item_place(1, 2, 'aula', 1::smallint, 2::smallint, 0::smallint)`);
  await da.query('reset role');
  const snap = async (c: typeof da) => JSON.stringify([
    (await c.query(`select id, def_id, serial, owner_id, location, room, x, y from pixel.item_instances order by id`)).rows,
    (await c.query(`select id, name, rarity, max_edition, issued, released_at from pixel.item_definitions order by id`)).rows,
    (await c.query(`select instance_id, from_id, to_id, kind, ref from pixel.item_ownership_history order by id`)).rows,
    (await c.query(`select actor_name, action, reason, def_id, old, new from pixel.economy_audit_log order by id`)).rows,
    (await c.query(`select * from pixel.item_stats order by def_id`)).rows]);
  const before = await snap(da);
  const dump = join(a.dir, 'backup.dump');
  a.as('pg_dump', ['-h', a.dir, '-p', String(a.port), '-U', 'postgres', '-Fc', '-f', dump, 'postgres']);
  ok(true, 'pg_dump onnistui');
  // the target: an empty cluster with Supabase's roles (Supabase restores into a project that has them)
  const db = await b.client();
  await db.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
    create role pixel_server login noinherit nobypassrls connection limit 40;`);   // roles are per server: made before a restore (no password in the dump)
  b.as('pg_restore', ['-h', b.dir, '-p', String(b.port), '-U', 'postgres', '-d', 'postgres', '--exit-on-error', dump]);
  ok(true, 'pg_restore onnistui');
  ok((await snap(db)) === before, 'kappaleet, tyypit, omistajuushistoria, audit-loki ja tilastot palautuvat identtisinä');
  const err = async (sql: string, p: unknown[] = []) => { try { await db.query(sql, p); return ''; } catch (e: any) { return String(e.message); } };
  ok((await err(`update pixel.item_definitions set max_edition = 5 where id = 'testi_kissa'`)).includes('edition_fixed'), 'palautuksen jälkeen painoslukko voimassa');
  ok((await err(`delete from pixel.economy_audit_log`)).includes('append_only'), 'palautuksen jälkeen audit-loki suojattu');
  await db.query('set role pixel_server');
  ok((await err(`insert into pixel.item_instances (def_id, owner_id) values ('testi_kissa', 2)`)).includes('permission denied'), 'palautuksen jälkeen oikeudet ennallaan (ei suoraa kirjoitusta)');
  const r = (await db.query(`select pixel.item_issue(1, 'palautuksen jälkeen', 'testi_kissa', 3, 'after:1') r`)).rows[0].r;
  ok(r.serial === 4 && r.id === 4, `numerointi jatkuu oikein palautuksen jälkeen (sarja ${r.serial}, id ${r.id})`);
  ok((await err(`select pixel.item_issue(1, 'palautustesti', 'testi_kissa', 3, 'after:2')`)).includes('edition_full'), 'painosraja pätee palautuksen jälkeen (poistettu #2 ei palaa)');
  const old = (await db.query(`select pixel.item_issue(1, 'palautustesti', 'testi_kissa', 2, 'b:0') r`)).rows[0].r;
  ok(old.id === 1 && old.serial === 1, 'idempotenssiviitteet säilyvät (vanha viite palauttaa vanhan kappaleen)');
  ok((await err(`select pixel.item_issue(1, 'palautustesti', 'testi_kissa', 3, 'b:0')`)).includes('ref_used'), 'vanhaa viitettä ei voi käyttää toiseen pyyntöön');
  await db.query('reset role'); await db.query('set role anon');
  ok((await err(`select * from pixel.item_stats`)).includes('permission denied'), 'palautuksen jälkeen selain ei pääse rekisteriin');
  await db.query('reset role'); await db.query('set role service_role');
  ok((await err(`select * from pixel.item_stats`)).includes('permission denied'), 'palautuksen jälkeen Snowstormin avain ei pääse rekisteriin');
  await db.query('reset role'); await db.query('set role pixel_server');
  ok(((await db.query(`select count(*)::int n from pixel.item_instances`)).rows[0].n === 4), 'palautuksen jälkeen Pixeltownin tunnus näkee kappaleet (lukusäännöt mukana)');
  ok((await err(`select pixel.item_issue(1, 'palautustesti', 'testi_kissa', 3, 'after:1')`)) === '' , 'sidottu viite toimii palautuksen jälkeen (sama pyyntö = sama vastaus)');
  await db.end(); await da.end();
} catch (e: any) { fail++; console.log('KAATUI', e.stack ?? e.message, e.stderr?.toString()); }
await a.stop(); await b.stop();
console.log(`varmuuskopio: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
