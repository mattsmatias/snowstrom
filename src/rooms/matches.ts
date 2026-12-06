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

export type Mode = '3v3' | '5v5';
type AnyMode = Mode | 'tour';
const SIZE: Record<AnyMode, number> = { '3v3': 3, '5v5': 5, tour: 3 };
const WAIT: Record<Mode, number> = { '3v3': 8_000, '5v5': 10_000 };   // how long the first one waits for others before bots fill in
const ARENA: Record<AnyMode, string> = { '3v3': 'arena3', '5v5': 'arena5', tour: 'arena3' };
const BOT_NAMES = ['Pakkanen', 'Kuura', 'Tuisku', 'Huurre', 'Räntä', 'Hanki', 'Nietos', 'Viima', 'Jäätikkö', 'Lumikki'];
const TICK = 1 / 30;

interface Queued { s: Session; at: number }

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
        if (st.uid === null) continue; const s = this.members.get(st.uid); if (!s || !s.prof) continue;
        const res = w < 0 ? 'draw' : w === st.team ? 'win' : 'loss', ch = b.chars.find(c => c.id === st.id)!.ch;
        void store.matchReward(st.uid, { match: b.id, mode: this.mode, s0: b.score[0], s1: b.score[1], team: st.team, result: res, hits: st.hits, kos: st.kos, char: ch, week: weekKey() })
          .then(() => this.mm.profileChanged(s)).catch(e => console.warn('[reward]', e.message));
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
  leave(s: Session) {
    const u = s.user; if (!u || this.members.get(u.id) !== s) return;
    this.members.delete(u.id); this.battle.release(u.id); if (s.room === this) s.room = null;
  }
}

export class Matchmaker {
  private q: Record<Mode, Queued[]> = { '3v3': [], '5v5': [] };
  private rooms = new Set<MatchRoom>();
  private seq = 0;
  closed = false;   // no new matches (server about to restart)
  profileChanged: (s: Session) => Promise<void> = async () => {};
  constructor(private toLobby: (s: Session) => void, private fromLobby: (s: Session) => void) {
    setInterval(() => this.tick(), 250);
  }
  get matches() { return this.rooms.size; }
  inQueue(s: Session) { return (Object.keys(this.q) as Mode[]).find(m => this.q[m].some(x => x.s === s)) ?? null; }

  join(s: Session, mode: Mode) {
    if (this.closed) { s.send({ h: 'notice', key: 'no_new_matches' }); return; }
    if (s.room instanceof MatchRoom) return;          // already playing
    this.leaveQueue(s, true);
    this.q[mode].push({ s, at: Date.now() });
    this.push(mode);
  }
  leaveQueue(s: Session, quiet = false) {
    for (const m of Object.keys(this.q) as Mode[]) { const i = this.q[m].findIndex(x => x.s === s); if (i >= 0) { this.q[m].splice(i, 1); if (!quiet) s.send({ h: 'q', mode: m, players: [], need: 0, startIn: -1 }); this.push(m); } }
  }
  /** queue state to everyone waiting in it */
  private push(mode: Mode) {
    const Q = this.q[mode]; if (!Q.length) return;
    const players = Q.slice(0, SIZE[mode] * 2).map(x => ({ id: x.s.user!.id, name: x.s.user!.name, ch: x.s.user!.char, skin: x.s.user!.skin }));
    const startIn = Math.max(0, Math.ceil((Q[0].at + WAIT[mode] - Date.now()) / 1000));
    for (const x of Q) x.s.send({ h: 'q', mode, players, need: SIZE[mode] * 2, startIn });
  }
  private tick() {
    for (const mode of Object.keys(this.q) as Mode[]) {
      const Q = this.q[mode];
      for (let i = Q.length - 1; i >= 0; i--) if (Q[i].s.ws.readyState !== 1) Q.splice(i, 1);
      if (!Q.length) continue;
      const full = Q.length >= SIZE[mode] * 2, waited = Date.now() - Q[0].at >= WAIT[mode];
      if (full || waited) this.start(mode, Q.splice(0, SIZE[mode] * 2));
      else if (this.seq % 4 === 0) this.push(mode);
    }
    this.seq++;
  }
  private start(mode: Mode, players: Queued[]) {
    const N = SIZE[mode], slots: Slot[] = [], used = new Set<string>(), per = [0, 0];
    players.forEach((x, i) => { const team = (i % 2) as 0 | 1, u = x.s.user!; slots.push({ team, slot: per[team]++, uid: u.id, name: u.name, ch: u.char, skin: u.skin }); used.add(u.char); });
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
      this.fromLobby(s);                       // leaves the lobby: others see them go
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
    const slots: Slot[] = [{ team: 0, slot: 0, uid: u.id, name: u.name, ch: u.char, skin: u.skin }];
    for (let i = 1; i < 3; i++) slots.push({ team: 0, slot: i, uid: null, name: '🤖 ' + names.pop(), ch: me.chars[i], skin: 'perus' });
    for (let i = 0; i < 3; i++) slots.push({ team: 1, slot: i, uid: null, name: '🤖 ' + names.pop(), ch: opp.chars[i], skin: 'perus' });
    const id = 't' + Date.now().toString(36) + (++this.seq);
    const battle = new Battle(id, ARENA.tour, 3, slots); battle.tour = true;
    if (process.env.TOUR_TEST_WIN) battle.idleTeam = 1;   // tests: the other team stands still, so my team wins
    const room = new MatchRoom(this, battle, 'tour');
    t.playing = id;
    room.onDecided = w => {
      const bonus = T.resolve(s, t, id, w === 0, [battle.score[0], battle.score[1]], () => void this.profileChanged(s));
      s.send({ h: 't_state', t: T.view(t), bonus, match: id });
    };
    this.rooms.add(room);
    this.fromLobby(s); room.members.set(u.id, s); s.room = room;
    s.send({ h: 'm_start', id, mode: 'tour', arena: ARENA.tour, size: 3, you: { team: 0, slot: 0 }, slots, time: battle.time, opp: opp.n, round: t.round });
    if (s.prof && s.prof.ballBoost > 0) void store.usePouch(u.id).then(ok => { if (ok) { battle.pouch(u.id); void this.profileChanged(s); } }).catch(() => {});
    console.log(`[tour] ${id} round ${t.round} for ${u.name}`);
  }
  done(r: MatchRoom) { this.rooms.delete(r); }
  drop(s: Session) { this.leaveQueue(s, true); }
}
