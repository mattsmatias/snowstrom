// Loads the real Supabase migrations into an in-process Postgres (PGlite), with the roles Supabase has.
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { readFileSync, readdirSync } from 'node:fs';
export async function freshDb(upTo = 999) {
  const db = new PGlite({ extensions: { citext } });
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;`);
  for (const f of readdirSync('supabase/migrations').sort()) {
    if (Number(f.slice(0, 3)) > upTo) continue;
    await db.exec(readFileSync('supabase/migrations/' + f, 'utf8')).catch(e => { throw new Error(f + ': ' + e.message); });
  }
  return db;
}
