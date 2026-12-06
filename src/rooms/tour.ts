// Tournament: 8 teams of three, knockout (quarter-finals → semi-finals → final).
// The server keeps the bracket. Your team's matches are real server matches (same engine as 3v3); the other
// bracket matches are decided by the server from team strength. Crowns: +1 per won match (match reward),
// reaching the final +1, winning the tournament +3. Each bonus is paid once (ref in the crown ledger).
// The bracket is kept in the player's saved data, so it survives a server restart.
import type { Session } from '../net/session.js';
import { CHARS } from './lobby.js';
import { store } from '../db/store.js';
import { bump } from '../game/srvstats.js';

export interface TTeam { n: number; chars: string[]; str: number }          // n: name index in the client's list, -1 = your team
export interface TMatch { a: number | null; b: number | null; w: number | null; sc?: [number, number] }   // team indexes
export interface Tour { id: string; teams: TTeam[]; rounds: TMatch[][]; round: number; out: boolean; done: boolean; place: number | null; bonus: number; playing: string | null }

const NAMES = 7;
const BONUS_FINAL = 1, BONUS_CHAMP = 3;
const tours = new Map<number, Tour>();   // uid -> tournament

const shuffle = <T>(a: T[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function picks(n: number, first?: string) { const r = first ? [first] : []; for (const c of shuffle(CHARS.slice())) if (r.length < n && !r.includes(c)) r.push(c); return r; }

function create(myChar: string): Tour {
  const names = shuffle([...Array(NAMES).keys()]);
  const mine: TTeam = { n: -1, chars: picks(3, myChar), str: 0.5 };
  const others: TTeam[] = names.map(n => ({ n, chars: picks(3), str: 0.3 + Math.random() * 0.4 }));
  const teams = shuffle(others); teams.splice(Math.floor(Math.random() * 4) * 2, 0, mine);
  return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), teams, round: 0, out: false, done: false, place: null, bonus: 0, playing: null,
    rounds: [[0, 1, 2, 3].map(i => ({ a: i * 2, b: i * 2 + 1, w: null }))] };
}
const mineIdx = (t: Tour) => t.teams.findIndex(x => x.n === -1);
export function myMatch(t: Tour) { const me = mineIdx(t); return t.rounds[t.round]?.find(m => m.a === me || m.b === me) ?? null; }
function simOthers(t: Tour) {
  for (const m of t.rounds[t.round]) if (m.w === null && m.a !== null && m.b !== null) {
    const A = t.teams[m.a], B = t.teams[m.b], aw = Math.random() < A.str / (A.str + B.str);
    m.w = aw ? m.a : m.b; const sc: [number, number] = [3 + Math.floor(Math.random() * 4), Math.floor(Math.random() * 3)]; m.sc = aw ? sc : [sc[1], sc[0]];
  }
}
function advance(t: Tour) {
  const r = t.rounds[t.round]; if (r.length === 1) { t.done = true; return; }
  const nx: TMatch[] = []; for (let i = 0; i < r.length; i += 2) nx.push({ a: r[i].w, b: r[i + 1].w, w: null });
  t.rounds.push(nx); t.round++;
}

/** the player's tournament (from memory, else from their saved data, else a new one) */
export function get(s: Session): Tour {
  const uid = s.user!.id; let t = tours.get(uid);
  if (!t && s.prof && s.prof.save.tour && typeof s.prof.save.tour === 'object') { t = s.prof.save.tour as Tour; tours.set(uid, t); }
  if (!t) { t = create(s.user!.char); keep(s, t); }
  return t;
}
/** a new tournament: only when the last one is over (no re-rolling a bad draw) */
export function renew(s: Session): Tour {
  const t = get(s); if (!t.done && !t.out) return t;
  const n = create(s.user!.char); keep(s, n); return n;
}
function keep(s: Session, t: Tour) { tours.set(s.user!.id, t); if (s.prof) { s.prof.save.tour = t; void store.setSave(s.user!.id, s.prof.save).catch(e => console.warn('[tour save]', e.message)); } }

/** what the client draws */
export function view(t: Tour) { return { id: t.id, teams: t.teams.map(x => ({ n: x.n, chars: x.chars })), rounds: t.rounds, round: t.round, out: t.out, done: t.done, place: t.place, bonus: t.bonus }; }

/** my next match: [my team, opponent team], or null when there is nothing to play */
export function nextPlay(s: Session) {
  const t = get(s); if (t.done || t.out) return null;
  const m = myMatch(t); if (!m || m.w !== null || m.a === null || m.b === null) return null;
  const me = mineIdx(t), opp = m.a === me ? m.b : m.a;
  t.teams[me].chars[0] = s.user!.char;
  return { t, me: t.teams[me], opp: t.teams[opp] };
}

/** my match ended (won = my team won, sc = [mine, theirs]). Decides the round, pays bonuses once. Returns the bonus. */
export function resolve(s: Session, t: Tour, matchId: string, won: boolean, sc: [number, number], paid: () => void = () => {}): number {
  if (t.playing !== matchId) return 0;
  t.playing = null;
  const m = myMatch(t); if (!m || m.w !== null) return 0;
  const me = mineIdx(t), opp = m.a === me ? m.b! : m.a!;
  m.w = won ? me : opp; m.sc = m.a === me ? sc : [sc[1], sc[0]];
  simOthers(t);
  let bonus = 0, reason = '';
  if (!won) { t.out = true; t.place = [5, 3, 2][t.round]; while (!t.done) { advance(t); if (!t.done) simOthers(t); } }
  else if (t.round === 2) { t.place = 1; t.done = true; bonus = BONUS_CHAMP; reason = 'champ'; }
  else { advance(t); if (t.round === 2) { bonus = BONUS_FINAL; reason = 'final'; } }
  t.bonus = bonus;
  if (s.prof && t.place === 1) s.prof.save.tourWins = (Number(s.prof.save.tourWins) || 0) + 1;
  keep(s, t);
  if (bonus) void bump(s.user!.id, { crownsEarned: bonus, finals: reason === 'final' ? 1 : 0, tourWins: reason === 'champ' ? 1 : 0 }).catch(() => {});
  if (bonus) void store.award(s.user!.id, bonus, 'tour_' + reason, `tour:${t.id}:${reason}`).then(paid).catch(e => console.warn('[tour award]', e.message));
  return bonus;
}
export function forget(uid: number) { tours.delete(uid); }
