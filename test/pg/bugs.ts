// Bug log (migration 014) on a REAL PostgreSQL 17 as pixel_server.
//   cd test/pg && ../../node_modules/.bin/tsx bugs.ts
import pg from 'pg';
import { startPg, supabaseLike } from './server.js';
process.env.PIXEL_TEST = '1';
const { PgBugs } = await import('../../src/db/bugs.js');
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const code = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e: any) { return String(e.message); } };
const srv = await startPg(25361);
const own = await srv.client('postgres');
const q = async (sql: string, p: unknown[] = []) => (await own.query(sql, p)).rows as any[];
try {
  await supabaseLike(own);
  for (const n of ['Maestro', 'Aaro', 'Bella']) await q(`insert into players (name, email, pass_hash) values ($1, $2, 'x')`, [n, n.toLowerCase() + '@e.fi']);
  await q(`insert into pixel.staff_permissions (player_id, perm) values (1, 'audit_read')`);
  const pool = new pg.Pool({ host: '127.0.0.1', port: srv.port, user: 'pixel_server', database: 'postgres', max: 5 });
  const B = new PgBugs(pool);
  const r1 = await B.report(2, { kind: 'js', message: 'TypeError: x', detail: 'at oma (a.js:1)', page: '/', client: 'web', room: 'aula' });
  ok(r1.new, 'uusi bugi');
  const r2 = await B.report(3, { kind: 'js', message: 'TypeError: x', detail: 'at oma (a.js:1)', page: '/', client: 'web', room: 'aula' });
  ok(!r2.new && r2.id === r1.id, 'sama virhe samaan riviin');
  await B.report(null, { kind: 'server', message: 'market mk_buy: boom' });
  ok(await code(B.report(2, { kind: 'nope' as any, message: 'x' })) === 'bad_def', 'tuntematon laji estetty');
  ok(await code(B.report(2, { kind: 'js', message: '  ' })) === 'bad_def', 'tyhjä viesti estetty');
  ok(await code(B.list(2, true)) === 'no_permission', 'pelaaja ei voi lukea');
  ok(await code(B.mark(2, r1.id, 'fixed')) === 'no_permission', 'pelaaja ei voi merkitä');
  let l = await B.list(1, true);
  const row = l.find(x => x.id === r1.id)!;
  ok(l.length === 2 && row.count === 2 && row.players === 2 && row.player === 'Bella' && row.status === 'new', 'lista: 2 kertaa, 2 pelaajaa');
  ok(l.some(x => x.kind === 'server' && x.player === null), 'palvelimen oma virhe');
  ok(await B.mark(1, r1.id, 'seen') === true && await B.mark(1, r1.id, 'seen') === false, 'nähty (toisto ei muuta)');
  await B.report(2, { kind: 'js', message: 'TypeError: x', detail: 'at oma (a.js:1)' });
  ok((await B.list(1, true)).find(x => x.id === r1.id)!.status === 'seen', 'nähty pysyy nähtynä uusista kerroista huolimatta');
  ok(await B.mark(1, r1.id, 'fixed'), 'korjattu');
  l = await B.list(1, true); ok(!l.some(x => x.id === r1.id), 'korjattu pois avoimista');
  ok((await B.list(1, false)).find(x => x.id === r1.id)?.statusBy === 'Maestro', 'korjatuissa, merkitsijä');
  const r3 = await B.report(2, { kind: 'js', message: 'TypeError: x', detail: 'at oma (a.js:1)' });
  ok(r3.new && r3.id !== r1.id, 'toistunut korjattu virhe = uusi avoin rivi');
  ok(await code(B.mark(1, r1.id, 'new')) === 'exists', 'vanhaa ei avata, kun sama on jo auki');
  ok(await code(B.mark(1, 9999, 'seen')) === 'no_item', 'tuntematon id');
  ok((await q(`select count(*)::int n from pixel.economy_audit_log where action = 'bug_mark'`))[0].n === 2, 'merkinnät lokissa');
  ok(await code(pool.query('select * from pixel.bug_reports')) !== '', 'taulu ei suoraan luettavissa');
  ok(await code(pool.query('delete from pixel.bug_reports')) !== '', 'ei poistoa');
  ok(await code(q('delete from pixel.bug_reports')) !== '', 'ei poistoa omistajallakaan');
  // 015: yhteys ja nopeus, sama viesti yhdeksi riviksi vaikka tiedot vaihtelevat
  const n1 = await B.report(2, { kind: 'net', message: 'Pitkä yhteyskatko (palvelin ei vastannut)', detail: 'kesto 20 s' });
  const n2 = await B.report(3, { kind: 'net', message: 'Pitkä yhteyskatko (palvelin ei vastannut)', detail: 'kesto 45 s' });
  ok(n1.new && !n2.new && n1.id === n2.id, 'net: sama viesti yhdeksi riviksi');
  const nr = (await B.list(1, true)).find(x => x.id === n1.id)!;
  ok(nr.count === 2 && nr.players === 2 && nr.detail === 'kesto 45 s', 'net: viimeisin tieto talteen');
  ok((await B.report(2, { kind: 'perf', message: 'Peli pyörii hitaasti', detail: '8 fps' })).new, 'perf hyväksytään');
  const j1 = await B.report(2, { kind: 'js', message: 'E', detail: 'a' }), j2 = await B.report(2, { kind: 'js', message: 'E', detail: 'b' });
  ok(j1.id !== j2.id, 'js: eri pino = eri rivi (ennallaan)');
  await pool.end();
} finally { await own.end(); await srv.stop(); }
console.log(`${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
