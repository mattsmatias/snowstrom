// A real PostgreSQL 17 server for the registry tests, set up like Supabase:
//   postgres       superuser, owns everything, runs the migrations (like the dashboard / supabase_admin)
//   authenticator  the login the API uses; it switches to anon / authenticated / service_role per request
//   anon, authenticated   browsers;  service_role   the game server's key (bypasses RLS, like on Supabase)
// Started fresh in a temp directory for each test run and removed afterwards.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, 'node_modules/@embedded-postgres/linux-x64');
const BIN17 = join(pkg, 'native/bin');
export const MIGRATIONS = join(here, '../../supabase/migrations');            // Snowstorm's database
export const PIXELTOWN = join(here, '../../supabase/pixeltown');              // Pixeltown's own database

function links() {
  for (const l of JSON.parse(readFileSync(join(pkg, 'native/pg-symlinks.json'), 'utf8')) as { source: string; target: string }[]) {
    const t = join(pkg, l.target); if (!existsSync(t)) symlinkSync(join(pkg, l.source), t);
  }
}
// PostgreSQL refuses to run as root: use a plain user for the server process
const asUser = (cmd: string, args: string[]) => process.getuid?.() === 0 ? ['runuser', ['-u', 'pgtest', '--', cmd, ...args]] as const : [cmd, args] as const;
function userOk() { if (process.getuid?.() === 0) { try { execFileSync('id', ['pgtest'], { stdio: 'ignore' }); } catch { execFileSync('useradd', ['-M', 'pgtest']); } } }

export interface PgServer { port: number; dir: string; bin: string; env: NodeJS.ProcessEnv; as(cmd: string, args: string[]): void; stop(): Promise<void>; client(role?: 'postgres' | 'authenticator'): Promise<pg.Client> }
/** port; bin = a PostgreSQL bin directory (default: the PostgreSQL 17 from npm; '/usr/lib/postgresql/16/bin' has pg_dump / pg_restore) */
export async function startPg(port = 25329, bin = BIN17, extra: string[] = []): Promise<PgServer> {
  if (bin === BIN17) links(); userOk();
  const env: NodeJS.ProcessEnv = bin === BIN17 ? { ...process.env, LD_LIBRARY_PATH: join(pkg, 'native/lib') } : { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), 'pg17-')); chmodSync(dir, 0o777);
  const data = join(dir, 'data');
  const [c1, a1] = asUser(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C']);
  execFileSync(c1, a1 as string[], { stdio: 'ignore', env });
  const [c2, a2] = asUser(join(bin, 'postgres'), ['-D', data, '-p', String(port), '-k', dir, '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=60', '-c', 'fsync=off', ...extra]);
  const proc: ChildProcess = spawn(c2, a2 as string[], { stdio: ['ignore', 'ignore', 'pipe'], env });
  let log = ''; proc.stderr!.on('data', d => { log += d; });
  const client = async (user: 'postgres' | 'authenticator' = 'postgres') => { const c = new pg.Client({ host: '127.0.0.1', port, user, database: 'postgres' }); await c.connect(); return c; };
  for (let i = 0; ; i++) { try { const c = await client(); await c.end(); break; } catch (e) { if (i > 100) throw new Error('postgres did not start: ' + log.slice(-500)); await new Promise(r => setTimeout(r, 100)); } }
  const run = (cmd: string, args: string[]) => { const [c, a] = asUser(join(bin, cmd), args); execFileSync(c, a as string[], { stdio: 'pipe', env }); };
  return { port, dir, bin, env, as: run, client, async stop() {
    const [c3, a3] = asUser(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
    try { execFileSync(c3, a3 as string[], { stdio: 'ignore', env }); } catch { proc.kill('SIGKILL'); }
    rmSync(dir, { recursive: true, force: true });
  } };
}

/** Supabase's roles, then one game's migrations in order (upTo = last number; dir = PIXELTOWN or MIGRATIONS, never both) */
export async function supabaseLike(db: pg.Client, upTo = 999, dir = PIXELTOWN) {
  await db.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
    create extension if not exists citext;`);
  for (const f of readdirSync(dir).sort()) {
    if (Number(f.slice(0, 3)) > upTo) continue;
    try { await db.query(readFileSync(join(dir, f), 'utf8')); } catch (e: any) { throw new Error(f + ': ' + e.message); }
  }
}
