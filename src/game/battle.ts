// Server-side snowball battle: the one authoritative copy of a 3v3 / 5v5 match.
// A straight port of the client's match engine (same constants, same rules, same bots), run here at 30 Hz.
// Clients only send what their player wants to do (move / throw / pick up); positions, snowballs, hits,
// knockouts, the clock and the score are decided here and sent out as snapshots (15 Hz) plus events.
import { readFileSync } from 'node:fs';

export const BALL_SPEED = 460, MAX_RANGE = 470, OVERSHOOT = 70, HIT_R = 14, WALK_SPEED = 118,
  MAX_BALLS = 3, MAX_HP = 3, MATCH_TIME = 120, MATCH_TIME_5 = 180, RESPAWN = 3, COUNTDOWN = 6;   // 6 s: players walk through the arena door first, "READY…" shows for the last 2.2 s
const PICK_END = 0.95, THROW_RELEASE = 0.30, THROW_END = 0.56;
const DIRV = [[1, 0], [.707, .707], [0, 1], [-.707, .707], [-1, 0], [-.707, -.707], [0, -1], [.707, -.707]];
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const dirFromVec = (dx: number, dy: number) => ((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) % 8) + 8) % 8;

export interface ArenaMap { T: number; GW: number; GH: number; sp: [number, number][][]; grid: Uint8Array }
const maps = new Map<string, ArenaMap>();
export function loadArena(id: string, file: string) {
  const m = JSON.parse(readFileSync(file, 'utf8')) as { T: number; GW: number; GH: number; sp: [number, number][][]; rows: string[] };
  const grid = new Uint8Array(m.GW * m.GH);
  m.rows.forEach((r, y) => { for (let x = 0; x < m.GW; x++) grid[y * m.GW + x] = Math.max(0, '.wWXo'.indexOf(r[x] ?? 'o')); });
  maps.set(id, { T: m.T, GW: m.GW, GH: m.GH, sp: m.sp, grid });
}

export interface Slot { team: 0 | 1; slot: number; uid: number | null; name: string; ch: string; skin: string }
interface Ball { id: number; owner: number; team: number; x: number; y: number; sx: number; sy: number; dx: number; dy: number; dist: number; range: number; dead: boolean }
interface Char {
  id: number; slot: number; team: 0 | 1; uid: number | null; owner: number | null; name: string; ch: string; skin: string;
  x: number; y: number; dir: number; faceX: number; path: [number, number][]; state: 'idle' | 'walk' | 'throw' | 'pick' | 'down';
  t: number; hp: number; balls: number; maxB: number; alive: boolean; respawn: number; inv: number; flash: number; hitT: number; upT: number;
  throwTarget: [number, number] | null; thrown: boolean; qMove: [number, number] | null;
  ai: { think: number; cool: number; repath: number; dodge: number; after?: boolean };
  hits: number; kos: number; throws: number;
}
export type BattleEvent = (string | number)[];   // ['puff', x, y, n, col] / ['hit', victim, by] / ['ko', victim, by] / ['pick', id] / ['up', id]

export class Battle {
  readonly M: ArenaMap;
  readonly chars: Char[] = [];
  balls: Ball[] = [];
  time: number; countdown = COUNTDOWN; score: [number, number] = [0, 0]; over = false;
  idleTeam = -1;   // tests only: this team's bots stand still
  tour = false; ot = false; tiebreak = false; thits: [number, number] = [0, 0];   // knockout matches: overtime, then hits decide
  private ballSeq = 0; private ev: BattleEvent[] = [];

  constructor(readonly id: string, readonly arena: string, readonly size: number, slots: Slot[]) {
    const M = maps.get(arena); if (!M) throw new Error('no arena ' + arena); this.M = M;
    this.time = Number(process.env.MATCH_SECONDS) || (size === 5 ? MATCH_TIME_5 : MATCH_TIME);   // MATCH_SECONDS: short matches for tests
    for (const s of slots) {
      const p = this.spawnPoint(s.team, s.slot);
      this.chars.push({ id: s.team * 5 + s.slot, slot: s.slot, team: s.team, uid: s.uid, owner: s.uid, name: s.name, ch: s.ch, skin: s.skin,
        x: p[0], y: p[1], dir: s.team === 0 ? 1 : 3, faceX: s.team === 0 ? 1 : -1, path: [], state: 'idle', t: 0, hp: MAX_HP, balls: MAX_BALLS, maxB: MAX_BALLS,
        alive: true, respawn: 0, inv: 0, flash: 0, hitT: 0, upT: 0, throwTarget: null, thrown: false, qMove: null,
        ai: { think: rnd(0, .4), cool: rnd(.6, 1.4), repath: 0, dodge: 0 }, hits: 0, kos: 0, throws: 0 });
    }
  }

  // ---- map ----
  tileAt(x: number, y: number) { const { T, GW, GH, grid } = this.M, gx = Math.floor(x / T), gy = Math.floor(y / T); if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) return 4; return grid[gy * GW + gx]; }
  walkT(gx: number, gy: number) { const { GW, GH, grid } = this.M; return gx >= 0 && gy >= 0 && gx < GW && gy < GH && grid[gy * GW + gx] <= 1; }
  walkP(x: number, y: number) { return this.tileAt(x, y) <= 1; }
  nearestWalkable(x: number, y: number, maxR = 120): [number, number] | null {
    const T = this.M.T; if (this.walkP(x, y)) return [Math.floor(x / T) * T + T / 2, Math.floor(y / T) * T + T / 2];
    const gx = Math.floor(x / T), gy = Math.floor(y / T); let best: [number, number] | null = null, bd = 1e9; const R = Math.ceil(maxR / T);
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) if (this.walkT(gx + dx, gy + dy)) { const cx = (gx + dx) * T + T / 2, cy = (gy + dy) * T + T / 2, d = Math.hypot(cx - x, cy - y); if (d < bd) { bd = d; best = [cx, cy]; } }
    return best;
  }
  segWalk(x1: number, y1: number, x2: number, y2: number) { const L = Math.hypot(x2 - x1, y2 - y1), n = Math.max(1, Math.ceil(L / 3)); for (let i = 0; i <= n; i++) if (!this.walkP(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n)) return false; return true; }
  throwClear(x1: number, y1: number, x2: number, y2: number) { const L = Math.hypot(x2 - x1, y2 - y1), n = Math.ceil(L / 6); for (let i = 1; i <= n; i++) if (this.tileAt(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n) === 3) return false; return true; }
  findPath(sx: number, sy: number, tx: number, ty: number): [number, number][] | null {
    const { T, GW, GH } = this.M;
    if (!this.walkP(sx, sy)) { const n = this.nearestWalkable(sx, sy, 40); if (n) [sx, sy] = n; }
    const s = [Math.floor(sx / T), Math.floor(sy / T)], g = [Math.floor(tx / T), Math.floor(ty / T)];
    if (!this.walkT(g[0], g[1])) return null;
    const N = GW * GH, gs = new Float32Array(N).fill(1e9), came = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
    const heap: [number, number][] = [];
    const push = (i: number, f: number) => { heap.push([f, i]); let k = heap.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
    const pop = () => { const top = heap[0], last = heap.pop()!; if (heap.length) { heap[0] = last; let k = 0; for (;;) { const l = 2 * k + 1, r = l + 1; let m = k; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return top; };
    const si = s[1] * GW + s[0]; let gi = g[1] * GW + g[0];
    const h = (x: number, y: number) => { const dx = Math.abs(x - g[0]), dy = Math.abs(y - g[1]); return Math.max(dx, dy) + 0.414 * Math.min(dx, dy); };
    gs[si] = 0; push(si, h(s[0], s[1])); let best = si, bh = h(s[0], s[1]);
    while (heap.length) {
      const [, i] = pop(); if (closed[i]) continue; closed[i] = 1; if (i === gi) break;
      const x = i % GW, y = (i / GW) | 0; { const hh = h(x, y); if (hh < bh) { bh = hh; best = i; } }
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue; const nx = x + dx, ny = y + dy; if (!this.walkT(nx, ny)) continue;
        if (dx && dy && (!this.walkT(x + dx, y) || !this.walkT(x, y + dy))) continue;
        const ni = ny * GW + nx; if (closed[ni]) continue; const c = gs[i] + (dx && dy ? 1.414 : 1);
        if (c < gs[ni]) { gs[ni] = c; came[ni] = i; push(ni, c + h(nx, ny)); }
      }
    }
    if (gi !== si && came[gi] < 0) { if (best === si) return []; gi = best; tx = (gi % GW) * T + T / 2; ty = ((gi / GW) | 0) * T + T / 2; }
    const pts: [number, number][] = []; let c = gi; while (c !== -1 && c !== si) { pts.push([(c % GW) * T + T / 2, ((c / GW) | 0) * T + T / 2]); c = came[c]; }
    pts.reverse(); if (pts.length) pts[pts.length - 1] = [tx, ty];
    const out: [number, number][] = []; let cur: [number, number] = [sx, sy], k = 0;
    while (k < pts.length) { let far = k; for (let j = pts.length - 1; j > k; j--) if (this.segWalk(cur[0], cur[1], pts[j][0], pts[j][1])) { far = j; break; } out.push(pts[far]); cur = pts[far]; k = far + 1; }
    return out;
  }
  spawnPoint(team: number, i: number): [number, number] {
    const base = this.M.sp[team], p = base[i % base.length];
    return this.nearestWalkable(p[0] + rnd(-6, 6), p[1] + rnd(-6, 6)) ?? [p[0], p[1]];
  }

  // ---- commands (players and bots) ----
  char(uid: number) { return this.chars.find(c => c.uid === uid) ?? null; }
  cmdMove(c: Char, tx: number, ty: number) {
    if (!c.alive || this.countdown > 0 || this.over) return false;
    const goal = this.nearestWalkable(tx, ty) ?? this.nearestWalkable(tx, ty, 420); if (!goal) return false;
    if (c.state === 'throw') { c.qMove = [tx, ty]; return true; }
    const p = this.findPath(c.x, c.y, goal[0], goal[1]); if (!p) return false;
    c.path = p; c.state = p.length ? 'walk' : 'idle'; c.qMove = null; return true;
  }
  cmdThrow(c: Char, tx: number, ty: number) {
    if (!c.alive || this.countdown > 0 || this.over || c.state === 'throw' || c.state === 'pick' || c.balls <= 0) return false;
    c.path = []; c.state = 'throw'; c.t = 0; c.thrown = false; c.throwTarget = [tx, ty];
    c.dir = dirFromVec(tx - c.x, ty - c.y); c.faceX = tx >= c.x ? 1 : -1; return true;
  }
  cmdPick(c: Char) {
    if (!c.alive || this.countdown > 0 || this.over || c.state === 'throw' || c.state === 'pick' || c.balls >= c.maxB || this.tileAt(c.x, c.y) !== 0) return false;
    c.path = []; c.state = 'pick'; c.t = 0; return true;
  }
  /** a player left the match: a bot plays on in that place */
  /** a player dropped (connection lost): a bot plays on in that place until they come back */
  release(uid: number) { const c = this.char(uid); if (c) c.uid = null; }
  /** a player quit: the place is the bot's for good (no coming back, no reward) */
  forfeit(uid: number) { const c = this.chars.find(x => x.owner === uid); if (c) { c.uid = null; c.owner = null; } }
  /** a dropped player is back: they take their place over from the bot */
  reclaim(uid: number) { const c = this.chars.find(x => x.owner === uid); if (!c) return null; c.uid = uid; c.path = []; c.qMove = null; return c; }
  /** a player left the match (quit or lost the connection): the character leaves the arena at once, nobody plays it */
  remove(uid: number) {
    const i = this.chars.findIndex(c => c.uid === uid || c.owner === uid); if (i < 0) return null;
    const [c] = this.chars.splice(i, 1); this.ev.push(['gone', c.id]); return c;
  }
  get humans() { return this.chars.filter(c => c.uid !== null).length; }
  /** the places as the clients get them in m_start */
  slots() { return this.chars.map(c => ({ team: c.team, slot: c.slot, uid: c.owner, name: c.name, ch: c.ch, skin: c.skin })); }

  private puff(x: number, y: number, n = 9, col = '') { this.ev.push(['puff', Math.round(x), Math.round(y), n, col]); }
  private releaseBall(c: Char) {
    const [tx, ty] = c.throwTarget!; let dx = tx - c.x, dy = ty - c.y; const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
    c.balls--; c.throws++;
    this.balls.push({ id: ++this.ballSeq, owner: c.id, team: c.team, x: c.x + dx * 10, y: c.y + dy * 6, sx: c.x, sy: c.y, dx, dy, dist: 0, range: Math.min(MAX_RANGE, L + OVERSHOOT), dead: false });
  }
  private hitChar(v: Char, b: Ball) { this.thits[1 - v.team]++;
    if (!v.alive || v.inv > 0) return;
    v.hp--; v.flash = 0.18;
    const by = this.chars.find(c => c.id === b.owner); if (by) by.hits++;
    if (v.hp <= 0) {
      v.alive = false; v.state = 'down'; v.t = 0; v.respawn = RESPAWN; v.path = []; this.score[1 - v.team]++; if (this.ot) this.over = true;   // overtime: the next knockout wins
      if (by) by.kos++;
      this.ev.push(['ko', v.id, b.owner]);
    } else { v.hitT = 0.45; this.ev.push(['hit', v.id, b.owner]); }
  }

  // ---- simulation ----
  step(dt: number) {
    if (this.over) return;
    if (this.countdown > 0) { this.countdown -= dt; return; }
    this.time -= dt;
    if (this.time <= 0) {
      if (this.tour && !this.ot && this.score[0] === this.score[1]) { this.ot = true; this.time = 45; this.ev.push(['ot']); return; }
      this.time = 0; this.over = true; return;
    }
    for (const c of this.chars) this.updateChar(c, dt);
    this.separate(dt);
    for (const c of this.chars) if (c.uid === null && c.team !== this.idleTeam) this.botThink(c, dt);
    this.updateBalls(dt);
  }
  private updateChar(c: Char, dt: number) {
    c.flash = Math.max(0, c.flash - dt); c.inv = Math.max(0, c.inv - dt); c.hitT = Math.max(0, c.hitT - dt); c.upT = Math.max(0, c.upT - dt);
    if (!c.alive) {
      c.t += dt; c.respawn -= dt;
      if (c.respawn <= 0) { const p = this.spawnPoint(c.team, c.slot); c.x = p[0]; c.y = p[1]; c.hp = MAX_HP; c.balls = c.maxB; c.alive = true; c.state = 'idle'; c.inv = 1.2; c.upT = 0.45; c.dir = c.team === 0 ? 1 : 3; this.ev.push(['up', c.id]); }
      return;
    }
    if (c.state === 'walk' && c.hitT > 0) { /* stunned for a moment */ }
    else if (c.state === 'walk') {
      let move = WALK_SPEED * dt;
      while (move > 0 && c.path.length) {
        const [wx, wy] = c.path[0], dx = wx - c.x, dy = wy - c.y, d = Math.hypot(dx, dy);
        if (d <= move) { c.x = wx; c.y = wy; c.path.shift(); move -= d; } else { c.x += dx / d * move; c.y += dy / d * move; c.dir = dirFromVec(dx, dy); if (Math.abs(dx) > 0.3) c.faceX = dx > 0 ? 1 : -1; move = 0; }
      }
      if (!c.path.length) c.state = 'idle';
    } else if (c.state === 'throw') {
      c.t += dt; if (!c.thrown && c.t >= THROW_RELEASE) { c.thrown = true; this.releaseBall(c); }
      if (c.t >= THROW_END) { c.state = 'idle'; if (c.qMove) { const q = c.qMove; c.qMove = null; this.cmdMove(c, q[0], q[1]); } }
    } else if (c.state === 'pick') {
      c.t += dt; if (c.t >= PICK_END) { c.state = 'idle'; c.balls = Math.min(c.maxB, c.balls + 1); this.ev.push(['pick', c.id]); }
    }
  }
  private separate(dt: number) {
    const L = this.chars, R = 16;
    for (let i = 0; i < L.length; i++) { const a = L[i]; if (!a.alive) continue; for (let j = i + 1; j < L.length; j++) { const b = L[j]; if (!b.alive) continue;
      const dx = b.x - a.x, dy = (b.y - a.y) * 1.6, d = Math.hypot(dx, dy); if (d >= R || d < 0.01) continue;
      const push = (R - d) * Math.min(1, dt * 6), ux = dx / d, uy = dy / d / 1.6;
      const am = a.state === 'walk' ? 0 : 1, bm = b.state === 'walk' ? 0 : 1; if (!am && !bm) continue; const ka = am / (am + bm), kb = bm / (am + bm);
      const ax = a.x - ux * push * ka, ay = a.y - uy * push * ka, bx = b.x + ux * push * kb, by = b.y + uy * push * kb;
      if (this.walkP(ax, ay)) { a.x = ax; a.y = ay; } if (this.walkP(bx, by)) { b.x = bx; b.y = by; } } }
  }
  private updateBalls(dt: number) {
    for (const b of this.balls) {
      if (b.dead) continue;
      let rem = BALL_SPEED * dt;
      while (rem > 0 && !b.dead) {
        const st = Math.min(6, rem); rem -= st; b.x += b.dx * st; b.y += b.dy * st; b.dist += st;
        const tt = this.tileAt(b.x, b.y);
        if (tt === 3) { b.dead = true; this.puff(b.x, b.y - 14, 12); break; }
        for (const v of this.chars) { if (v.team === b.team || !v.alive) continue; if (Math.hypot(v.x - b.x, v.y - b.y) < HIT_R) { b.dead = true; this.hitChar(v, b); this.puff(b.x, b.y - 22, 14); break; } }
        if (!b.dead && b.dist >= b.range) { b.dead = true; this.puff(b.x, b.y, tt === 2 ? 6 : 8, tt === 2 ? '#9fd8f5' : ''); }
      }
    }
    this.balls = this.balls.filter(b => !b.dead);
  }
  private nearestSnowAway(c: Char): [number, number] | null { for (let r = 16; r < 160; r += 16) for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, x = c.x + Math.cos(a) * r, y = c.y + Math.sin(a) * r; if (this.tileAt(x, y) === 0) return [x, y]; } return null; }
  private botThink(c: Char, dt: number) {
    const A = c.ai; A.think -= dt; A.cool -= dt; A.repath -= dt;
    if (!c.alive || c.state === 'throw' || c.state === 'pick') return;
    if (A.dodge <= 0) for (const b of this.balls) { if (b.team === c.team || b.dead) continue; const rx = c.x - b.x, ry = c.y - b.y, along = rx * b.dx + ry * b.dy; if (along < 0 || along > 170) continue; const perp = Math.abs(rx * b.dy - ry * b.dx); if (perp < HIT_R + 6 && Math.random() < 0.55) { const s = Math.random() < .5 ? 1 : -1; this.cmdMove(c, c.x - b.dy * s * 48, c.y + b.dx * s * 48); A.dodge = 1.2; return; } }
    A.dodge -= dt;
    if (A.think > 0) return; A.think = rnd(.22, .4);
    let tgt: Char | null = null, td = 1e9; for (const o of this.chars) { if (o.team === c.team || !o.alive) continue; const d = Math.hypot(o.x - c.x, o.y - c.y); if (d < td) { td = d; tgt = o; } }
    if (c.balls === 0 || (c.balls < MAX_BALLS && td > 360 && c.state === 'idle')) {
      if (this.tileAt(c.x, c.y) === 0 && c.balls < MAX_BALLS) { if (c.balls === 0 || Math.random() < .6) { this.cmdPick(c); return; } }
      else if (c.balls === 0) { const p = this.nearestSnowAway(c); if (p) this.cmdMove(c, p[0], p[1]); return; }
    }
    if (!tgt) return;
    if (td < 380 && c.balls > 0 && A.cool <= 0 && this.throwClear(c.x, c.y, tgt.x, tgt.y)) { this.cmdThrow(c, tgt.x + rnd(-22, 22), tgt.y + rnd(-16, 16)); A.cool = rnd(1.7, 3.0); A.after = true; return; }
    if (A.after && c.state === 'idle') { A.after = false; const a = rnd(0, Math.PI * 2); this.cmdMove(c, c.x + Math.cos(a) * 60, c.y + Math.sin(a) * 45); return; }
    if (c.state === 'idle' || A.repath <= 0) {
      A.repath = rnd(1.2, 2.2);
      const want = rnd(230, 330), ang = Math.atan2(c.y - tgt.y, c.x - tgt.x) + rnd(-.5, .5);
      let gx = tgt.x + Math.cos(ang) * want, gy = tgt.y + Math.sin(ang) * want;
      if (td < want && !this.throwClear(c.x, c.y, tgt.x, tgt.y)) { gx = tgt.x + rnd(-80, 80); gy = tgt.y + rnd(-60, 60); }
      if (td > want + 40 || !this.throwClear(c.x, c.y, tgt.x, tgt.y) || Math.random() < .3) this.cmdMove(c, Math.max(40, Math.min(1560, gx)), Math.max(180, Math.min(840, gy)));
    }
  }

  // ---- what clients get ----
  /** compact state: [id,x,y,state,dir,faceX,hp,balls,alive,t,flash,inv,hitT,upT,maxB] per char, [id,owner,team,x,y,dx,dy,dist,range] per ball */
  snapshot() {
    const r = (v: number) => Math.round(v * 10) / 10, S = ['idle', 'walk', 'throw', 'pick', 'down'];
    const ev = this.ev; this.ev = [];
    return {
      time: r(this.time), cd: r(Math.max(0, this.countdown)), sc: this.score, ot: this.ot ? 1 : 0,
      c: this.chars.map(c => [c.id, r(c.x), r(c.y), S.indexOf(c.state), c.dir, c.faceX, c.hp, c.balls, c.alive ? 1 : 0, r(c.t), r(c.flash), r(c.inv), r(c.hitT), r(c.upT), c.maxB, c.path.length ? 1 : 0]),
      b: this.balls.map(b => [b.id, b.owner, b.team, r(b.x), r(b.y), Math.round(b.dx * 1000) / 1000, Math.round(b.dy * 1000) / 1000, r(b.dist), r(b.range)]),
      ev,
    };
  }
  /** a 5-ball snowball pouch for this player (bought in the lobby) */
  pouch(uid: number) { const c = this.char(uid); if (c) { c.maxB = 5; c.balls = 5; } }
  /** winning team (-1 draw); a knockout match is never a draw: more hits, then a coin toss */
  winner(): number {
    if (this.score[0] !== this.score[1]) return this.score[0] > this.score[1] ? 0 : 1;
    if (!this.tour) return -1;
    this.tiebreak = true;
    return this.thits[0] !== this.thits[1] ? (this.thits[0] > this.thits[1] ? 0 : 1) : (Math.random() < .5 ? 0 : 1);
  }
  stats() { return this.chars.map(c => ({ id: c.id, uid: c.owner, team: c.team, hits: c.hits, kos: c.kos, throws: c.throws })); }
}
