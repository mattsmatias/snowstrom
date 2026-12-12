// Local rehearsal of staging.ts (no Supabase here): a PostgreSQL 16 server plays the staging project (with Supabase's
// roles and the staging_guard table, made the way the setup guide tells you to), a second one is the restore target.
// The Data API (PostgREST) part is skipped and reported as skipped. Run: ../../node_modules/.bin/tsx staging_dryrun.ts
import { execFileSync } from 'node:child_process';
import { startPg } from './server.js';
const BIN16 = '/usr/lib/postgresql/16/bin';
const stg = await startPg(54341, BIN16), rst = await startPg(54342, BIN16);
const o = await stg.client();
await o.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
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
// refusal check: a database without the staging guard must be refused
const prod = await startPg(54343, BIN16);
try { execFileSync(process.execPath, ['--import', 'tsx', 'staging.ts'], { stdio: 'pipe', env: { ...process.env, LOCAL_DRY_RUN: '1',
  STAGING_DB_URL: `postgresql://postgres@127.0.0.1:${prod.port}/postgres`, STAGING_PIXEL_PASSWORD: 'x', RESTORE_DB_URL: 'postgresql://x@127.0.0.1:1/x', PG_BIN: BIN16 } }); console.log('FAIL: ilman staging-merkkiä ajo EI kieltäytynyt'); code = 1; }
catch (e: any) { const out = String(e.stdout); console.log(e.status === 3 && /KIELTÄYTYY/.test(out) ? 'OK   ilman staging-merkkiä ajo kieltäytyy (exit 3), kantaan ei koskettu' : 'FAIL kieltäytyminen: ' + out.slice(-200)); if (e.status !== 3) code = 1; }
const po = await prod.client(); const t = (await po.query(`select count(*)::int n from information_schema.tables where table_schema in ('public','pixel')`)).rows[0].n; await po.end();
console.log(t === 0 ? 'OK   suojattu kanta pysyi tyhjänä' : 'FAIL suojattuun kantaan tuli tauluja: ' + t); if (t) code = 1;
await stg.stop(); await rst.stop(); await prod.stop(); process.exit(code);
