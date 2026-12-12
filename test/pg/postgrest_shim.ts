// NOT the real PostgREST. A small stand-in for the part of PostgREST that the game server uses, so that the server's
// real Supabase code (supabase-js + SupabaseItems) can be tested against a real PostgreSQL 17 server here, where
// the PostgREST program itself cannot be installed. Like PostgREST, each request:
//   - runs on a connection logged in as "authenticator" and switches to the role of the API key (service_role),
//   - uses the schema named in the Accept-Profile / Content-Profile header (only exposed schemas are allowed),
//   - calls functions with named arguments typed from the function's signature (POST /rest/v1/rpc/<fn>),
//   - reads tables / views with eq / neq filters, order and limit (GET /rest/v1/<table>),
//   - returns PostgreSQL errors as HTTP 400 with { code, message, details, hint }.
import pg from 'pg';

export interface ShimCall { method: string; path: string; schema: string; body?: unknown; status: number }
export function postgrestShim(pool: pg.Pool, exposed: string[], role = 'service_role') {
  const calls: ShimCall[] = [];
  const argTypes = new Map<string, Map<string, string>>();
  async function types(c: pg.PoolClient, schema: string, fn: string) {
    const k = schema + '.' + fn; if (argTypes.has(k)) return argTypes.get(k)!;
    const r = await c.query(`select unnest(p.proargnames) n, unnest(p.proargtypes::regtype[]::text[]) t, p.proretset s, pg_get_function_result(p.oid) res
      from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace where ns.nspname = $1 and p.proname = $2`, [schema, fn]);
    const m = new Map<string, string>(r.rows.map((x: any) => [x.n, x.t])); (m as any).setof = r.rows[0]?.s; argTypes.set(k, m); return m;
  }
  const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const h = new Headers(init?.headers); const method = (init?.method ?? 'GET').toUpperCase();
    const schema = (method === 'GET' ? h.get('accept-profile') : h.get('content-profile')) ?? 'public';
    const path = url.pathname.replace(/^\/rest\/v1\//, '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const done = (status: number, out: unknown) => { calls.push({ method, path, schema, body, status }); return json(status, out); };
    if (!exposed.includes(schema)) return done(406, { code: 'PGRST106', message: 'The schema must be one of the following: ' + exposed.join(', '), details: null, hint: null });
    const c = await pool.connect();
    try {
      await c.query('begin'); await c.query(`set local role ${role}`); await c.query(`select set_config('search_path', $1, true)`, [schema]);
      let out: unknown;
      if (method === 'POST' && path.startsWith('rpc/')) {
        const fn = path.slice(4), t = await types(c, schema, fn); if (!t.size && !(t as any).setof) throw Object.assign(new Error(`Could not find the function ${schema}.${fn}`), { code: 'PGRST202' });
        const keys = Object.keys(body ?? {}); const vals = keys.map(k => (body as any)[k]);
        const args = keys.map((k, i) => `${pg.Client.prototype.escapeIdentifier(k)} := $${i + 1}::${t.get(k) ?? 'unknown'}`).join(', ');
        const q = `${pg.Client.prototype.escapeIdentifier(schema)}.${pg.Client.prototype.escapeIdentifier(fn)}(${args})`;
        if ((t as any).setof) out = (await c.query(`select * from ${q}`, vals)).rows;
        else out = (await c.query(`select ${q} as r`, vals)).rows[0].r;
      } else if (method === 'GET') {
        const where: string[] = [], vals: unknown[] = []; let order = '', limit = '', cols = '*';
        for (const [k, v] of url.searchParams) {
          if (k === 'select') cols = v.split(',').map(s => pg.Client.prototype.escapeIdentifier(s.trim())).join(', ').replace('"*"', '*');
          else if (k === 'order') order = ' order by ' + v.split(',').map(o => { const [col, dir] = o.split('.'); return pg.Client.prototype.escapeIdentifier(col) + (dir === 'desc' ? ' desc' : ' asc'); }).join(', ');
          else if (k === 'limit') limit = ' limit ' + Number(v);
          else { const m = /^(eq|neq)\.(.*)$/.exec(v); if (!m) throw new Error('shim: filter ' + v); vals.push(m[2]); where.push(`${pg.Client.prototype.escapeIdentifier(k)}::text ${m[1] === 'eq' ? '=' : '<>'} $${vals.length}`); }
        }
        const rows = (await c.query(`select ${cols} from ${pg.Client.prototype.escapeIdentifier(schema)}.${pg.Client.prototype.escapeIdentifier(path)}${where.length ? ' where ' + where.join(' and ') : ''}${order}${limit}`, vals)).rows;
        if ((h.get('accept') ?? '').includes('vnd.pgrst.object')) {
          if (rows.length !== 1) { await c.query('rollback'); return done(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${rows.length} rows`, hint: null }); }
          out = rows[0];
        } else out = rows;
      } else throw new Error('shim: unsupported ' + method + ' ' + path);
      await c.query('commit');
      return done(200, out);
    } catch (e: any) {
      await c.query('rollback').catch(() => {});
      return done(e.code === 'PGRST202' ? 404 : e.code === '42501' ? 403 : 400, { code: e.code ?? null, message: e.message, details: e.detail ?? null, hint: e.hint ?? null });
    } finally { c.release(); }
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}
