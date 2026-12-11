// Accounts (register / log in / stay logged in) and the shop. Prices live here, never in the client.
import { scrypt as _scrypt, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { store, profileOf, type PlayerRow, type Profile } from '../db/store.js';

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
export const STARTERS = ['ruska', 'usva'];
const HEROES: Record<string, { cost: number; ltd?: boolean }> = { river: { cost: 15 }, kaiku: { cost: 15 }, sammal: { cost: 40 }, ankkuri: { cost: 40 }, silmu: { cost: 40 }, lohkare: { cost: 40 }, kajo: { cost: 75, ltd: true }, halo: { cost: 75, ltd: true } };
const LTD_END = Date.UTC(2027, 1, 1);
const EFFECTS: Record<string, number> = { hiutale: 15, tahti: 25, pyorre: 35, revontuli: 50 };
const POUCHES: Record<string, { n: number; cost: number }> = { one: { n: 1, cost: 3 }, three: { n: 3, cost: 7 } };
export const SAVE_PROTECTED = ['crowns', 'unlocked', 'fx', 'fxOn', 'ballBoost', 'wins', 'matches', 'score', 'best', 'mod', 'char', 'skin', 'lastAwarded', 'gift20', 'gift50', 'tour', 'tourWins', 'srv', 'pxMotto'];

export function heroOwned(p: Profile, ch: string) { return STARTERS.includes(ch) || p.unlocked.includes('hero:' + ch); }
/** Monday-based week, like the client's weekKey() */
export function weekKey(d = new Date()) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return `${x.getUTCFullYear()}-${x.getUTCMonth() + 1}-${x.getUTCDate()}`; }

/** what the client keeps in its SAVE for the values the server owns */
export function clientProfile(p: Profile) {
  return { id: p.id, name: p.name, crowns: p.crowns, mod: p.mod, rank: p.rank, char: p.char, skin: p.skins, fx: p.fx, fxOn: p.fxOn, unlocked: p.unlocked, ballBoost: p.ballBoost,
    wins: p.wins, matches: p.matches, score: { all: p.scoreAll, week: p.weekKey === weekKey() ? p.scoreWeek : 0, wk: weekKey() }, best: p.best, tourWins: Number(p.save.tourWins) || 0, srv: p.save.srv ?? {} };
}

export type BuyResult = { ok: true; prof: Profile } | { ok: false; why: string };
export async function buy(p: PlayerRow, kind: string, id: string, ref: string): Promise<BuyResult> {
  let cost = 0, item = id;
  if (kind === 'hero') { const h = HEROES[id]; if (!h) return { ok: false, why: 'bad_item' }; if (h.ltd && Date.now() > LTD_END) return { ok: false, why: 'not_for_sale' }; cost = h.cost; }
  else if (kind === 'fx') { if (!(id in EFFECTS)) return { ok: false, why: 'bad_item' }; cost = EFFECTS[id]; }
  else if (kind === 'pouch') { const q = POUCHES[id]; if (!q) return { ok: false, why: 'bad_item' }; cost = q.cost; item = String(q.n); }
  else return { ok: false, why: 'bad_item' };
  try { await store.buy(p.id, kind as 'hero' | 'fx' | 'pouch', item, cost, ref); }
  catch (e) { const m = (e as Error).message; return { ok: false, why: m.includes('insufficient') ? 'no_crowns' : m.includes('owned') ? 'owned' : 'error' }; }
  const fresh = await store.byId(p.id); return fresh ? { ok: true, prof: profileOf(fresh) } : { ok: false, why: 'error' };
}
