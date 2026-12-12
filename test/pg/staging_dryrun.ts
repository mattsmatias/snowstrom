// Local rehearsal of staging.ts (no Supabase here): a PostgreSQL 16 server plays the staging project (with Supabase's
// roles and the staging_guard table, made the way the setup guide tells you to), a second one is the restore target.
// The Data API (PostgREST) part is skipped and reported as skipped. Run: ../../node_modules/.bin/tsx staging_dryrun.ts
import { execFileSync } from 'node:child_process';
import { startPg } from './server.js';
const BIN16 = '/usr/lib/postgresql/16/bin';
const stg = await startPg(25341, BIN16), rst = await startPg(25342, BIN16);
const o = await stg.client();
await o.query(`create extension if not exists citext; create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
  create table public.staging_guard (label text primary key); insert into public.staging_guard values ('pixeltown-staging');`);
// the setup guide's step: run 007 once, then give pixel_server its password (here locally: trust login, any password)
await o.end();
let code = 0;
for (const round of [1, 2]) try {   // twice: the second run must work on the same staging database
  console.log(`== ajo ${round}`);
  execFileSync(process.execPath, ['--import', 'tsx', 'staging.ts'], { stdio: 'inherit', cwd: process.cwd(), env: { ...process.env,
    LOCAL_DRY_RUN: '1', STAGING_DB_URL: `postgresql://postgres@127.0.0.1:${stg.port}/postgres`, STAGING_PIXEL_PASSWORD: 'local-dry-run',
    RESTORE_DB_URL: `postgresql://postgres@127.0.0.1:${rst.port}/postgres`, PG_BIN: BIN16, NODE_PATH: '../../node_modules' } });
} catch { code = 1; }
// round 3: the same run against a staging server that requires TLS, with the CA given (the real setup's path:
// verified TLS for the runner, for pixel_server and for pg_dump with sslmode=verify-full)
{
  const { mkdtempSync, writeFileSync, readFileSync, chmodSync, chownSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'stgtls-')); chmodSync(d, 0o755);
  const sh = (...a: string[]) => execFileSync('openssl', a, { cwd: d, stdio: 'pipe' });
  sh('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Staging CA');
  sh('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
  writeFileSync(join(d, 'san.ext'), 'subjectAltName=DNS:localhost\n');
  sh('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'san.ext');
  const uid = Number(execFileSync('id', ['-u', 'pgtest']).toString()), gid = Number(execFileSync('id', ['-g', 'pgtest']).toString());
  for (const f of ['server.key', 'server.crt']) { chownSync(join(d, f), uid, gid); chmodSync(join(d, f), f.endsWith('.key') ? 0o600 : 0o644); }
  const tstg = await startPg(25344, BIN16, ['-c', 'ssl=on', '-c', `ssl_cert_file=${d}/server.crt`, '-c', `ssl_key_file=${d}/server.key`]);
  const t = await tstg.client();
  await t.query(`create extension if not exists citext; create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
    create table public.staging_guard (label text primary key); insert into public.staging_guard values ('pixeltown-staging');`);
  await t.end();
  console.log('== ajo 3 (TLS pakollinen, CA annettu)');
  try { execFileSync(process.execPath, ['--import', 'tsx', 'staging.ts'], { stdio: 'inherit', env: { ...process.env, LOCAL_DRY_RUN: '1',
    STAGING_DB_URL: `postgresql://postgres@localhost:${tstg.port}/postgres`, STAGING_DB_CA: readFileSync(join(d, 'ca.crt'), 'utf8'), STAGING_PIXEL_PASSWORD: 'local-dry-run',
    RESTORE_DB_URL: `postgresql://postgres@127.0.0.1:${rst.port}/postgres`, PG_BIN: BIN16 } }); } catch { code = 1; }
  await tstg.stop();
}
// refusal check: a database without the staging guard must be refused
const prod = await startPg(25343, BIN16);
try { execFileSync(process.execPath, ['--import', 'tsx', 'staging.ts'], { stdio: 'pipe', env: { ...process.env, LOCAL_DRY_RUN: '1',
  STAGING_DB_URL: `postgresql://postgres@127.0.0.1:${prod.port}/postgres`, STAGING_PIXEL_PASSWORD: 'x', RESTORE_DB_URL: 'postgresql://x@127.0.0.1:1/x', PG_BIN: BIN16 } }); console.log('FAIL: ilman staging-merkkiä ajo EI kieltäytynyt'); code = 1; }
catch (e: any) { const out = String(e.stdout); console.log(e.status === 3 && /KIELTÄYTYY/.test(out) ? 'OK   ilman staging-merkkiä ajo kieltäytyy (exit 3), kantaan ei koskettu' : 'FAIL kieltäytyminen: ' + out.slice(-200)); if (e.status !== 3) code = 1; }
const po = await prod.client(); const t = (await po.query(`select count(*)::int n from information_schema.tables where table_schema in ('public','pixel')`)).rows[0].n; await po.end();
console.log(t === 0 ? 'OK   suojattu kanta pysyi tyhjänä' : 'FAIL suojattuun kantaan tuli tauluja: ' + t); if (t) code = 1;
await stg.stop(); await rst.stop(); await prod.stop(); process.exit(code);
