// Accounts: passwords, login tokens, name and e-mail rules, and what the client gets about its own account.
import { scrypt as _scrypt, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Profile } from '../db/store.js';

const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export async function hashPass(pw: string) { const salt = randomBytes(16), h = await scrypt(pw, salt, 32); return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`; }
export async function checkPass(pw: string, stored: string) {
  const [alg, s, h] = stored.split('$'); if (alg !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'base64'), got = await scrypt(pw, Buffer.from(s, 'base64'), want.length);
  return want.length === got.length && timingSafeEqual(want, got);
}
export const newToken = () => randomBytes(32).toString('base64url');
export const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');
export const SESSION_DAYS = 30;
export const NAME_RE = /^[A-Za-z0-9_ -]{3,16}$/, EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** what the client gets about its own account */
export function clientProfile(p: Profile) { return { id: p.id, name: p.name, mod: p.mod, rank: p.rank }; }
