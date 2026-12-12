// Loads real migrations into an in-process Postgres (PGlite), with the roles Supabase has.
// dir: 'supabase/migrations' — Pixeltown's database (the former "snowstrom" project): 001–007 accounts/social/cleanup, 008–009 registry.
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { readFileSync, readdirSync } from 'node:fs';
export async function freshDb(upTo = 999, dir = 'supabase/migrations') {
  const db = new PGlite({ extensions: { citext } });
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;`);
  for (const f of readdirSync(dir).sort()) {
    if (Number(f.slice(0, 3)) > upTo) continue;
    await db.exec(readFileSync(dir + '/' + f, 'utf8')).catch(e => { throw new Error(f + ': ' + e.message); });
  }
  return db;
}
