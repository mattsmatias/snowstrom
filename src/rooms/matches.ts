// Matchmaking and match rooms. Queues per mode; a match starts when both teams are full of real players, or when the
// first one in the queue has waited long enough (empty places are then taken by bots, clearly named as bots).
// Each match is its own room with one Battle (the only authoritative copy); members get snapshots 15 times a second.
import { Battle, type Slot } from '../game/battle.js';
import type { C2S, S2C } from '../net/protocol.js';
import type { Session } from '../net/session.js';
import { CHARS } from './lobby.js';
import { store } from '../db/store.js';
import { weekKey } from '../game/accounts.js';
import * as T from './tour.js';
import type { Parties } from './party.js';
import { bump } from '../game/srvstats.js';

export type Mode = '3v3' | '5v5';
type AnyMode = Mode | 'tour';
const SIZE: Record<AnyMode, number> = { '3v3': 3, '5v5': 5, tour: 3 };
const WAIT: Record<Mode, number> = { '3v3': 8_000, '5v5': 10_000 };   // how long the first one waits for others before bots fill in
const ARENA: Record<AnyMode, string> = { '3v3': 'arena3', '5v5': 'arena5', tour: 'arena3' };
const BOT_NAMES = ['Pakkanen', 'Kuura', 'Tuisku', 'Huurre', 'Räntä', 'Hanki', 'Nietos', 'Viima', 'Jäätikkö', 'Lumikki'];
const TICK = 1 / 30;

interface Queued { ss: Session[]; at: number; party: number }   // one player, or a whole party (always on the same team)

class MatchRoom {
  readonly members = new Map<number, Session>();   // uid -> session
  private n = 0; private iv: NodeJS.Timeout; private ended = false;
  onDecided: ((w: number) => void) | null = null;   // tournament: the bracket is decided before the end packet goes out
  constructor(readonly mm: Matchmaker, readonly battle: Battle, readonly mode: AnyMode) {
    this.iv = setInterval(() => this.tick(), TICK * 1000);
  }
  send(pk: S2C) { const m = JSON.stringify(pk); for (const s of this.members.values()) if (s.ws.readyState === 1) s.ws.send(m); }
  private tickMs: number[] = [];
  private tick() {
    const t0 = performance.now();
    const b = this.battle; b.step(TICK);
    if (++this.n % 2 === 0 || b.over) this.send({ h: 'ms', id: b.id, ...b.snapshot() });
    this.tickMs.push(performance.now() - t0);
    if (process.env.PERF_LOG && this.tickMs.length >= 300) { const v = this.tickMs.sort((x, y) => x - y); console.log(`[perf] ${b.id} tick avg ${(v.reduce((x, y) => x + y, 0) / v.length).toFixed(2)} ms p95 ${v[Math.floor(v.length * .95)].toFixed(2)} ms max ${v[v.length - 1].toFixed(2)} ms`); this.tickMs = []; }
    if (b.over && !this.ended) {
      this.ended = true;
      const w = b.winner();
      this.onDecided?.(w);
      this.send({ h: 'm_end', id: b.id, sc: b.score, win: w, tb: b.tiebreak, stats: b.stats() });
      // rewards: the server's result, paid once per player per match (the database refuses a second time)
      for (const st of b.stats()) {
        if (st.uid === null) continue;                  // bots and players who quit
        const s = this.members.get(st.uid) ?? this.mm.sessionOf(st.uid);   // a player who dropped still gets the result
        const res = w < 0 ? 'draw' : w === st.team ? 'win' : 'loss', ch = b.chars.find(c => c.id === st.id)!.ch;
        const uid = st.uid, mates = b.stats().filter(x => x.team === st.team && x.uid !== null && x.uid !== uid).map(x => x.uid!);
        const party = this.mm.parties?.of(uid), withParty = !!party && mates.some(m => party.members.includes(m));
        void this.mm.beforeReward().then(() => store.matchReward(uid, { match: b.id, mode: this.mode, s0: b.score[0], s1: b.score[1], team: st.team, result: res, hits: st.hits, kos: st.kos, char: ch, week: weekKey() }))
          .then(r => { if (!r) return; const win = res === 'win';
            return bump(uid, { matches: 1, wins: win ? 1 : 0, ['wins' + (this.mode === '5v5' ? '5' : this.mode === 'tour' ? 'T' : '3')]: win ? 1 : 0, tour: this.mode === 'tour' ? 1 : 0, partyMatches: withParty ? 1 : 0, crownsEarned: r.crowns, hits: st.hits, kos: st.kos }); })
          
          .then(() => { const cur = this.mm.sessionOf(st.uid!); if (cur) void this.mm.profileChanged(cur); }).catch(e => console.warn('[reward]', e.message));
      }
      clearInterval(this.iv);
      setTimeout(() => { for (const s of this.members.values()) if (s.room === this) s.room = null; this.members.clear(); this.mm.done(this); }, 1000);
    }
  }
  /** packets from a member while in the match */
  handle(s: Session, pk: C2S) {
    if (pk.h !== 'bi') return;
    const c = this.battle.char(s.user!.id); if (!c) return;
    if (pk.a === 'move' && pk.x !== undefined && pk.y !== undefined) this.battle.cmdMove(c, pk.x, pk.y);
    else if (pk.a === 'throw' && pk.x !== undefined && pk.y !== undefined) this.battle.cmdThrow(c, pk.x, pk.y);
    else if (pk.a === 'pick') this.battle.cmdPick(c);
  }
  /** a player left (back to the lobby, or the connection was lost): their character leaves the match for good */
  leave(s: Session) {
    const u = s.user; if (!u || this.members.get(u.id) !== s) return;
    this.members.delete(u.id); if (s.room === this) s.room = null;
    if (this.ended) return;
    const c = this.battle.remove(u.id);
    if (c) console.log(`[match] ${u.name} left ${this.battle.id}`);
    // tournament: the team's leader leaving loses the round (no escaping a losing match)
    if (this.mode === 'tour' && c && c.team === 0 && c.slot === 0) { this.finish(1); return; }
    if (!this.battle.humans) this.finish(-2);      // no players left: the match ends without results
  }
  drop(s: Session) { this.leave(s); }
  /** end now: w = winning team (1 = the opponents), -2 = nobody left, no results */
  private finish(w: number) {
    if (this.ended) return; this.ended = true; clearInterval(this.iv);
    if (w !== -2) { this.onDecided?.(w); this.send({ h: 'm_end', id: this.battle.id, sc: this.battle.score, win: w, tb: false, stats: this.battle.stats() }); }
    setTimeout(() => { for (const x of this.members.values()) if (x.room === this) x.room = null; this.members.clear(); this.mm.done(this); }, 1000);
  }
  get live() { return !this.ended; }
}

export class Matchmaker {
  private q: Record<Mode, Queued[]> = { '3v3': [], '5v5': [] };
  private rooms = new Set<MatchRoom>();
  private seq = 0;
  closed = false;   // no new matches (server about to restart)
  profileChanged: (s: Session) => Promise<void> = async () => {};
  parties: Parties | null = null;
  sessionOf: (uid: number) => Session | undefined = () => undefined;
  beforeReward: () => Promise<void> = async () => {};   // weekly prizes are decided before a new week's points count
  constructor(private toLobby: (s: Session) => void, private fromLobby: (s: Session, door?: string) => void) {
    setInterval(() => this.tick(), 250);
  }
  get matches() { return this.rooms.size; }
  /** players waiting in each queue (Match Board) */
  counts() { const n = (m: Mode) => this.q[m].reduce((a, g) => a + g.ss.length, 0); return { q3: n('3v3'), q5: n('5v5'), m: this.rooms.size }; }
  inQueue(s: Session) { return (Object.keys(this.q) as Mode[]).find(m => this.q[m].some(x => x.ss.includes(s))) ?? null; }

  join(s: Session, mode: Mode) {
    if (this.closed) { s.send({ h: 'notice', key: 'no_new_matches' }); return; }
    if (s.room instanceof MatchRoom) return;          // already playing
    const P = this.parties, p = P?.of(s.user!.id);
    let group = [s], pid = 0;
    if (p && p.members.length > 1) {
      if (p.leader !== s.user!.id) P!.leave(s);         // a member queuing alone leaves the party
      else {
        group = P!.sessions(p); pid = p.id;
        if (group.length > SIZE[mode]) { s.send({ h: 'notice', key: 'p_too_many' }); return; }
        if (group.some(x => x.room instanceof MatchRoom)) { s.send({ h: 'notice', key: 'p_wait_members' }); return; }
      }
    }
    for (const x of group) this.leaveQueue(x, true);
    this.q[mode].push({ ss: group, at: Date.now(), party: pid });
    this.push(mode);
  }
  leaveQueue(s: Session, quiet = false) {
    for (const m of Object.keys(this.q) as Mode[]) {
      const i = this.q[m].findIndex(x => x.ss.includes(s)); if (i < 0) continue;
      const [g] = this.q[m].splice(i, 1);
      for (const x of g.ss) if (!quiet || x !== s) x.send({ h: 'q', mode: m, players: [], need: 0, startIn: -1 });   // the whole party leaves the queue together
      this.push(m);
    }
  }
  /** queue state to everyone waiting in it */
  private push(mode: Mode) {
    const Q = this.q[mode]; if (!Q.length) return;
    const players = this.pack(mode).flatMap(g => g.q.ss.map(x => ({ id: x.user!.id, name: x.user!.name, ch: x.user!.char, skin: x.user!.skin, party: g.q.party || undefined, team: g.team })));
    const startIn = Math.max(0, Math.ceil((Q[0].at + WAIT[mode] - Date.now()) / 1000));
    for (const g of Q) for (const x of g.ss) x.send({ h: 'q', mode, players, need: SIZE[mode] * 2, startIn });
  }
  private tick() {
    for (const mode of Object.keys(this.q) as Mode[]) {
      const Q = this.q[mode];
      for (let i = Q.length - 1; i >= 0; i--) { Q[i].ss = Q[i].ss.filter(x => x.ws.readyState === 1); if (!Q[i].ss.length) Q.splice(i, 1); }
      if (!Q.length) continue;
      const picked = this.pack(mode), n = picked.reduce((a, g) => a + g.q.ss.length, 0);
      const full = n >= SIZE[mode] * 2, waited = Date.now() - Q[0].at >= WAIT[mode];
      if (full || waited) { for (const g of picked) Q.splice(Q.indexOf(g.q), 1); this.start(mode, picked); }
      else if (this.seq % 4 === 0) this.push(mode);
    }
    this.seq++;
  }
  /** who plays next: queue order, each group (party) whole on one team, the first group always in */
  private pack(mode: Mode) {
    const N = SIZE[mode], free = [N, N], out: { q: Queued; team: 0 | 1 }[] = [];
    for (const g of this.q[mode]) {
      const k = g.ss.length, team = (free[0] >= free[1] ? 0 : 1) as 0 | 1;
      if (free[team] >= k) { free[team] -= k; out.push({ q: g, team }); }
      else if (free[1 - team] >= k) { free[1 - team] -= k; out.push({ q: g, team: (1 - team) as 0 | 1 }); }
      if (!free[0] && !free[1]) break;
    }
    return out;
  }
  private start(mode: Mode, picked: { q: Queued; team: 0 | 1 }[]) {
    const N = SIZE[mode], slots: Slot[] = [], used = new Set<string>(), per = [0, 0];
    const players = picked.flatMap(g => g.q.ss.map(s => ({ s, team: g.team })));
    for (const x of players) { const u = x.s.user!; slots.push({ team: x.team, slot: per[x.team]++, uid: u.id, name: u.name, ch: u.char, skin: u.skin }); used.add(u.char); }
    const names = BOT_NAMES.slice().sort(() => Math.random() - .5);
    for (const team of [0, 1] as const) while (per[team] < N) {
      const free = CHARS.filter(c => !used.has(c)), ch = (free.length ? free : CHARS)[Math.floor(Math.random() * (free.length || CHARS.length))]; used.add(ch);
      slots.push({ team, slot: per[team]++, uid: null, name: '🤖 ' + (names.pop() ?? 'Botti'), ch, skin: 'perus' });
    }
    const id = 'm' + Date.now().toString(36) + (++this.seq);
    const room = new MatchRoom(this, new Battle(id, ARENA[mode], N, slots), mode);
    this.rooms.add(room);
    for (const x of players) {
      const s = x.s, u = s.user!;
      this.fromLobby(s, mode);                 // leaves the lobby: others see them go
      room.members.set(u.id, s); s.room = room;
      const me = slots.find(sl => sl.uid === u.id)!;
      s.send({ h: 'm_start', id, mode, arena: ARENA[mode], size: N, you: { team: me.team, slot: me.slot }, slots, time: room.battle.time });
      if (s.prof && s.prof.ballBoost > 0) void store.usePouch(u.id).then(ok => { if (ok) { room.battle.pouch(u.id); void this.profileChanged(s); } }).catch(() => {});
    }
    console.log(`[match] ${id} ${mode}: ${players.length} players, ${N * 2 - players.length} bots`);
  }
  /** tournament: my next bracket match, right away (my two team-mates and the other team are bots with the teams' heroes) */
  startTour(s: Session) {
    if (this.closed) { s.send({ h: 'notice', key: 'no_new_matches' }); return; }
    if (s.room instanceof MatchRoom || this.inQueue(s)) return;
    const np = T.nextPlay(s); if (!np) { s.send({ h: 't_state', t: T.view(T.get(s)) }); return; }
    const { t, me, opp } = np, u = s.user!, names = BOT_NAMES.slice().sort(() => Math.random() - .5);
    // my party plays with me: up to two members who are in the lobby take my team's other places
    const P = this.parties, pt = P?.of(u.id);
    const mates = pt && pt.members.length > 1 && pt.leader === u.id ? P!.sessions(pt).filter(x => x !== s && !(x.room instanceof MatchRoom) && !this.inQueue(x)).slice(0, 2) : [];
    const slots: Slot[] = [{ team: 0, slot: 0, uid: u.id, name: u.name, ch: u.char, skin: u.skin }];
    for (let i = 1; i < 3; i++) { const m = mates[i - 1]?.user;
      slots.push(m ? { team: 0, slot: i, uid: m.id, name: m.name, ch: m.char, skin: m.skin } : { team: 0, slot: i, uid: null, name: '🤖 ' + names.pop(), ch: me.chars[i], skin: 'perus' }); }
    for (let i = 0; i < 3; i++) slots.push({ team: 1, slot: i, uid: null, name: '🤖 ' + names.pop(), ch: opp.chars[i], skin: 'perus' });
    const id = 't' + Date.now().toString(36) + (++this.seq);
    const battle = new Battle(id, ARENA.tour, 3, slots); battle.tour = true;
    if (process.env.TOUR_TEST_WIN) battle.idleTeam = 1;   // tests: the other team stands still, so my team wins
    const room = new MatchRoom(this, battle, 'tour');
    t.playing = id;
    const mateIds = mates.map(x => x.user!.id);
    room.onDecided = w => {
      const cur = this.sessionOf(u.id) ?? s;
      const bonus = T.resolve(cur, t, id, w === 0, [battle.score[0], battle.score[1]], () => void this.profileChanged(this.sessionOf(u.id) ?? s));
      const view = T.view(t);
      cur.send({ h: 't_state', t: view, bonus, match: id });
      // party members: the same bracket result and the same bonus crowns (paid once each)
      for (const mid of mateIds) {
        const ms = this.sessionOf(mid);
        if (bonus) { const reason = t.place === 1 ? 'champ' : 'final';
          void store.award(mid, bonus, 'tour_' + reason, `tour:${t.id}:${reason}`).then(() => bump(mid, { crownsEarned: bonus, finals: reason === 'final' ? 1 : 0, tourWins: reason === 'champ' ? 1 : 0 }))
            .then(() => { const x = this.sessionOf(mid); if (x) void this.profileChanged(x); }).catch(e => console.warn('[tour award]', e.message)); }
        ms?.send({ h: 't_state', t: view, bonus, match: id, party: true });
      }
    };
    this.rooms.add(room);
    for (const x of [s, ...mates]) {
      const xu = x.user!, me2 = slots.find(sl => sl.uid === xu.id)!;
      this.fromLobby(x, 'tour'); room.members.set(xu.id, x); x.room = room;
      x.send({ h: 'm_start', id, mode: 'tour', arena: ARENA.tour, size: 3, you: { team: 0, slot: me2.slot }, slots, time: battle.time, opp: opp.n, round: t.round });
      if (x.prof && x.prof.ballBoost > 0) void store.usePouch(xu.id).then(ok => { if (ok) { battle.pouch(xu.id); void this.profileChanged(x); } }).catch(() => {});
    }
    console.log(`[tour] ${id} round ${t.round} for ${u.name}${mates.length ? ' + party ' + mates.length : ''}`);
  }
  /** after a login: back into my running match, if I dropped out of one */
  rejoin(s: Session) {
    const u = s.user!;
    for (const r of this.rooms) {
      if (!r.live || !r.battle.chars.some(c => c.owner === u.id)) continue;
      const old = r.members.get(u.id); if (old && old !== s) r.drop(old);
      const c = r.battle.reclaim(u.id); if (!c) continue;
      this.leaveQueue(s, true);
      if (s.room && s.room !== r) s.room.leave(s);
      r.members.set(u.id, s); s.room = r;
      const b = r.battle;
      s.send({ h: 'm_start', id: b.id, mode: r.mode, arena: b.arena, size: b.size, you: { team: c.team, slot: c.slot }, slots: b.slots(), time: b.time, rejoin: true });
      console.log(`[match] ${u.name} back in ${b.id}`);
      return true;
    }
    return false;
  }
  done(r: MatchRoom) { this.rooms.delete(r); }
  drop(s: Session) { this.leaveQueue(s, true); }
}
