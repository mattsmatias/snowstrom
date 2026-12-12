// Mandatory TLS for Pixeltown's database connections (production and staging).
// A connection is made only with full verification: the server's certificate must chain to the given CA certificate
// AND match the host name in the URL. A missing CA, a weakening URL setting (sslmode=disable / prefer / require /
// no-verify ...) or a certificate that does not verify stops the connection; nothing falls back to unverified TLS.
// The only exception: a loopback address (localhost / 127.0.0.1 / ::1) when the caller explicitly allows plain local
// connections (tests and local development only).
import type { PoolConfig } from 'pg';

export class TlsConfigError extends Error {}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** A CA pasted into a one-line secret field often loses its line breaks (spaces or literal \\n instead). Rebuild each
 *  certificate as proper PEM: the markers on their own lines, the base64 body without whitespace, 64 characters a line. */
export function normalizePem(ca: string): string {
  const text = ca.replace(/\\n/g, '\n');
  const certs = [...text.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)];
  if (!certs.length) return ca;
  return certs.map(m => {
    const body = m[1].replace(/\s+/g, '');
    return '-----BEGIN CERTIFICATE-----\n' + (body.match(/.{1,64}/g) ?? []).join('\n') + '\n-----END CERTIFICATE-----\n';
  }).join('');
}

/** pool settings for a database URL; throws TlsConfigError instead of ever connecting without verification */
export function securePgConfig(url: string, ca: string | undefined, opts: { allowPlainLoopback?: boolean } = {}): PoolConfig {
  let u: URL;
  try { u = new URL(url); } catch { throw new TlsConfigError('bad database url'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new TlsConfigError('bad database url');
  const mode = u.searchParams.get('sslmode');
  for (const k of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) u.searchParams.delete(k);   // TLS is set only here
  if (mode && mode !== 'verify-full') throw new TlsConfigError(`sslmode=${mode} is not allowed (verify-full only)`);
  const host = u.hostname.toLowerCase();
  if (opts.allowPlainLoopback && LOOPBACK.has(host) && !ca) return { connectionString: u.toString() };
  if (!ca || !/-----BEGIN CERTIFICATE-----/.test(ca)) throw new TlsConfigError('database CA certificate missing: connection refused');
  // node verifies the chain (rejectUnauthorized) and the host name against the certificate (servername = URL host)
  return { connectionString: u.toString(), ssl: { ca: normalizePem(ca), rejectUnauthorized: true, servername: host, minVersion: 'TLSv1.2' } };
}
