// Mandatory TLS (src/db/pgtls.ts) against a real PostgreSQL server with TLS:
// right CA + right host → connects; missing CA, wrong CA, wrong host name, server without TLS, weakening URL settings
// → no connection. Run: cd test/pg && ../../node_modules/.bin/tsx tls.ts
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, chmodSync, chownSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import pg from 'pg';
import { startPg } from './server.js';
import { securePgConfig, TlsConfigError } from '../../src/db/pgtls.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const BIN16 = '/usr/lib/postgresql/16/bin';
const d = mkdtempSync(join(tmpdir(), 'tls-')); chmodSync(d, 0o755);
const ssl = (...a: string[]) => execFileSync('openssl', a, { cwd: d, stdio: 'pipe' });
// our CA, and a server certificate for the name "localhost" only
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Testi CA');
ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
writeFileSync(join(d, 'san.ext'), 'subjectAltName=DNS:localhost\n');
ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'san.ext');
// another CA that did not sign the server (an attacker's / a wrong certificate)
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other.key', '-out', 'other.crt', '-days', '2', '-subj', '/CN=Vaara CA');
const uid = Number(execFileSync('id', ['-u', 'pgtest']).toString()), gid = Number(execFileSync('id', ['-g', 'pgtest']).toString());
for (const f of ['server.key', 'server.crt']) { chownSync(join(d, f), uid, gid); chmodSync(join(d, f), f.endsWith('.key') ? 0o600 : 0o644); }
const CA = readFileSync(join(d, 'ca.crt'), 'utf8'), OTHER = readFileSync(join(d, 'other.crt'), 'utf8');

const tlsSrv = await startPg(25351, BIN16, ['-c', 'ssl=on', '-c', `ssl_cert_file=${d}/server.crt`, '-c', `ssl_key_file=${d}/server.key`]);
const plainSrv = await startPg(25352, BIN16);
const url = (host: string, port: number, q = '') => `postgresql://postgres@${host}:${port}/postgres${q}`;
async function tryConnect(cfg: () => pg.PoolConfig) {
  let c: pg.Client | null = null;
  try { c = new pg.Client(cfg()); await c.connect(); const r = (await c.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()')).rows[0]?.ssl; return r ? 'TLS' : 'PLAIN'; }
  catch (e: any) { return 'ERR:' + (e instanceof TlsConfigError ? 'config ' : '') + e.message; }
  finally { await c?.end().catch(() => {}); }
}
try {
  const good = await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port), CA));
  ok(good === 'TLS', 'oikea CA + oikea palvelinnimi: yhteys syntyy ja on salattu (' + good + ')');
  const noCa = await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port), undefined));
  ok(noCa.startsWith('ERR:config') && /CA certificate missing/.test(noCa), 'puuttuva CA-varmenne: ei yhteyttä (' + noCa + ')');
  const junk = await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port), 'ei varmenne'));
  ok(junk.startsWith('ERR:config'), 'kelvoton CA-teksti: ei yhteyttä');
  const wrongCa = await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port), OTHER));
  ok(wrongCa.startsWith('ERR:') && /self.signed|unable to verify|certificate/i.test(wrongCa), 'väärä varmentaja: ei yhteyttä (' + wrongCa + ')');
  const wrongHost = await tryConnect(() => securePgConfig(url('127.0.0.1', tlsSrv.port), CA));
  ok(wrongHost.startsWith('ERR:') && /altnames|does not match|Hostname/i.test(wrongHost), 'väärä palvelinosoite (varmenne eri nimelle): ei yhteyttä (' + wrongHost + ')');
  const noTls = await tryConnect(() => securePgConfig(url('localhost', plainSrv.port), CA));
  ok(noTls.startsWith('ERR:') && /does not support SSL/i.test(noTls), 'palvelin ilman TLS:ää: ei yhteyttä (' + noTls + ')');
  for (const m of ['disable', 'prefer', 'require', 'no-verify', 'verify-ca'])
    ok((await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port, '?sslmode=' + m), CA))).startsWith('ERR:config'), `osoitteen sslmode=${m}: hylätään`);
  ok((await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port, '?sslmode=verify-full'), CA))) === 'TLS', 'sslmode=verify-full sallitaan');
  ok((await tryConnect(() => securePgConfig(url('localhost', tlsSrv.port, '?sslrootcert=system'), OTHER))).startsWith('ERR:'), 'osoitteen sslrootcert ei ohita annettua CA:ta');
  ok((await tryConnect(() => securePgConfig(url('db.example.supabase.co', 5432), undefined, { allowPlainLoopback: true }))).startsWith('ERR:config'), 'paikallinen poikkeus ei koske etäosoitetta');
  ok((await tryConnect(() => securePgConfig(url('localhost', plainSrv.port), undefined, { allowPlainLoopback: true }))) === 'PLAIN', 'paikallinen kehitys: salaamaton vain erikseen sallittuna ja vain loopbackiin');
  ok((await tryConnect(() => securePgConfig('mysql://x@localhost/x', CA))).startsWith('ERR:config'), 'väärä osoitemuoto hylätään');
  // the server's start-up: PIXEL_DATABASE_URL without PIXEL_DATABASE_CA stops the registry from starting
  const start = (envs: Record<string, string>) => { try { execFileSync(process.execPath, ['--import', 'tsx', '-e', "await import('../../src/db/items.ts'); console.log('started')"], { env: { ...process.env, ...envs }, stdio: 'pipe' }); return 'started'; } catch (e: any) { return String(e.stderr); } };
  const s1 = start({ PIXEL_DATABASE_URL: url('db.example.supabase.co', 5432), PIXEL_DATABASE_CA: '' });
  ok(/CA certificate missing/.test(s1), 'palvelin: ilman CA-varmennetta rekisteri ei käynnisty');
  const s2 = start({ PIXEL_DATABASE_URL: url('localhost', tlsSrv.port), PIXEL_DATABASE_CA: CA });
  ok(s2.includes('started'), 'palvelin: oikealla CA:lla rekisteri käynnistyy');
} catch (e: any) { fail++; console.log('KAATUI', e.stack); }
await tlsSrv.stop(); await plainSrv.stop();
console.log(`tls: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
