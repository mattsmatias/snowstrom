// Counters the server keeps itself (the client cannot change them): matches, wins per mode, tournament results,
// party matches, weekly wins, crowns earned by playing. Badges that count these use the server's numbers.
import type { Session } from '../net/session.js';
import { store } from '../db/store.js';

export type SrvStats = Record<string, number>;
let sessionOf: (uid: number) => Session | undefined = () => undefined;
export function srvInit(f: (uid: number) => Session | undefined) { sessionOf = f; }

/** add to a player's counters (online or not) */
export async function bump(uid: number, add: SrvStats) {
  const s = sessionOf(uid);
  const save = s?.prof ? s.prof.save : ((await store.byId(uid))?.save ?? null);
  if (!save) return;
  const st = (save.srv && typeof save.srv === 'object' ? save.srv : {}) as SrvStats;
  for (const [k, v] of Object.entries(add)) if (v) st[k] = (Number(st[k]) || 0) + v;
  save.srv = st;
  await store.setSave(uid, save);
}
