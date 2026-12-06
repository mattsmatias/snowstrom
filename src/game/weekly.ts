// Weekly prizes: when a new week starts (Monday 00:00 UTC) the top 3 of last week's points get crowns,
// paid once (the week_prizes table refuses a second payout). Match rewards wait for this, so nobody's
// last-week score is overwritten by a new-week match before the prizes are decided.
import type { Session } from '../net/session.js';
import { store } from '../db/store.js';
import { weekKey } from './accounts.js';
import { bump } from './srvstats.js';

export const PRIZES = [10, 6, 3];
let paidFor = '', running: Promise<void> | null = null;
let online: Map<number, Session> = new Map(), refresh: (s: Session) => Promise<void> = async () => {};

const prevWeek = () => weekKey(new Date(Date.now() - 7 * 864e5));
export function payWeek(): Promise<void> {
  const wk = prevWeek(); if (paidFor === wk) return Promise.resolve();
  if (running) return running;
  running = (async () => {
    try {
      if (!(await store.weekPaid(wk))) {
        const top = await store.weekTop(wk, 3);
        for (let i = 0; i < top.length; i++) {
          const t = top[i];
          if (!(await store.weekPrize(wk, i + 1, t.id, t.score, PRIZES[i]))) continue;
          console.log(`[week] ${wk}: #${i + 1} player ${t.id} (${t.score} p) +${PRIZES[i]} crowns`);
          await bump(t.id, { crownsEarned: PRIZES[i], ...(i === 0 ? { weekWins: 1 } : {}) }).catch(() => {});
          const s = online.get(t.id); if (s) { s.send({ h: 'week_prize', place: i + 1, crowns: PRIZES[i], week: wk }); void refresh(s); }
        }
      }
      paidFor = wk;
    } catch (e) { console.warn('[week] payout failed, trying again soon:', (e as Error).message); }
    finally { running = null; }
  })();
  return running;
}
export function startWeekly(on: Map<number, Session>, ref: (s: Session) => Promise<void>) {
  online = on; refresh = ref;
  void payWeek(); setInterval(() => void payWeek(), 60_000);
}
/** tests only: forget that last week was paid and pay again */
export function weekTestReset() { paidFor = ''; }
export const lastWeekKey = prevWeek;
