// The lobby room: who is here, where they walk, chat, typing bubbles, emotes and looks.
// Positions are the server's: a walk request becomes a path computed here, and everyone gets the same path.
import { Grid, type Pt } from '../game/grid.js';
import { chatCheck } from '../game/chat.js';
import type { C2S, PlayerView, PlayerState, S2C, Layout } from '../net/protocol.js';
import type { Session } from '../net/session.js';
import { store } from '../db/store.js';
import { heroOwned } from '../game/accounts.js';
import { bans } from '../game/mod.js';
import type { TreasureView, RoomState } from '../net/protocol.js';

const SPEED = 90;                     // px per second, the client's LOBBY_SPEED
const SPAWN: Pt = [652, 714];         // lowest step of the stairs, like the client's lobbySpawn
export const CHARS = ['ankkuri', 'halo', 'kaiku', 'kajo', 'lohkare', 'river', 'ruska', 'sammal', 'silmu', 'usva'];
const EMOTES = new Set(['laugh', 'smile', 'wink', 'sad', 'wow', 'tongue', 'wave', 'dance', 'outfit']);   // the client's EMO faces + wave/dance
const MAX_PLAYERS = 120;
const SNOW_MAX = 5;                   // the client's SNOWMAN.max
const TR_LIFE = 90_000;               // a treasure stays 90 s
const TR_PRIZES: [number, number][] = [[1, 70], [2, 20], [3, 8], [5, 1.5], [10, 0.5]];
const TR_TEST = process.env.TREASURE_TEST === '1';   // test: first treasure after 15 s, then every 2 min
// default places of the lobby objects (the client's), the treasure keeps away from them
const FURNI_HOME: Record<string, Pt> = { snowman: [1035, 531], hoop: [387, 570], vend: [894, 492], beacon: [969, 549], cocoa: [240, 506], stairs: [652, 700] };
const nextTr = () => Date.now() + (TR_TEST ? 120_000 : (15 + Math.random() * 15) * 60_000);
function trRoll() { let r = Math.random() * 100; for (const [n, p] of TR_PRIZES) { if (r < p) return n; r -= p; } return 1; }

// PixelLab avatars (client: avatar/pixellab/catalog.json). There is no clothing shop on the server yet, so everyone owns
// the starter wardrobe: these sets in their basic colours. Rare colours (hair 6, fabric 12) are refused until they can be owned.
const AVATAR_SETS: Record<string, { cat: string; colors: number[] }> = {
  pl_base: { cat: 'hd', colors: [1, 2, 3, 4, 5, 6, 7] },
  pl_pants: { cat: 'lg', colors: [1, 2, 3, 4, 7, 8, 11] },
  pl_shoes: { cat: 'sh', colors: [1, 2, 3, 7, 11] },
  pl_jacket: { cat: 'ch', colors: [1, 2, 3, 4, 5, 6, 9, 10, 11] },
  pl_hair: { cat: 'hr', colors: [1, 2, 3, 4, 5] },
  pl_beanie: { cat: 'hat', colors: [1, 2, 3, 4, 6, 9, 11] },
};
export function figOk(fig: string): boolean {
  const seen = new Set<string>();
  for (const part of fig.split('.')) {
    const [cat, set, col] = part.split('-');
    const a = AVATAR_SETS[set];
    if (!a || a.cat !== cat || seen.has(cat)) return false;
    if (!a.colors.includes(col ? Number(col) : 1)) return false;
    seen.add(cat);
  }
  return seen.has('hd');
}

interface Player { s: Session; x: number; y: number; path: Pt[]; typing: boolean; st: PlayerState }

export class Lobby {
  readonly grid: Grid;
  private players = new Map<number, Player>();   // by user id
  layout: Layout = {};                            // where the furni stand (moved by moderators); same for everyone
  layoutSet = false;                              // false after a server start: the first moderator's saved layout restores it
  private snow = 0; private snowAt = 0;            // snowman parts, so newcomers see it half-built
  lockUntil = 0; shutUntil = 0;                    // moderator: room chat muted / no new entries
  private mutes = new Map<string, number>();       // lower-case name -> until (-1 = permanent)
  private tr: TreasureView | null = null; private trUntil = 0; private trNext = Date.now() + (TR_TEST ? 15_000 : (15 + Math.random() * 15) * 60_000);

  constructor(gridFile: string) {
    this.grid = new Grid(gridFile);
    setInterval(() => this.tick(1 / 20), 50);
    setInterval(() => this.trTick(), 1000);
  }

  /** set by the server: tell a player their new crowns / items */
  profileChanged: (s: Session) => Promise<void> = async () => {};
  private trSeq = 0;

  get count() { return this.players.size; }

  roomState(): RoomState {
    const now = Date.now();
    const snow = this.snow >= SNOW_MAX && now - this.snowAt > 8000 ? 0 : this.snow;
    return { snow, lockLeft: Math.max(0, this.lockUntil - now), tr: this.tr ? { ...this.tr, left: Math.max(0, this.trUntil - now) } : null };
  }
  private snapshot(you: number): S2C {
    return { h: 'room', room: 'lobby', you, players: [...this.players.values()].map(q => this.view(q)), layout: this.layout, rs: this.roomState() };
  }
  setMod(id: number, mod = true) { const p = this.players.get(id); if (p) { p.s.user!.mod = mod; this.broadcast({ h: 'modflag', id, mod }); } }

  // ---- hidden treasure: the server hides it, everyone sees the same box, the first one there gets it ----
  private trSpot(): Pt | null {
    const g = this.grid as any, W = g.W * g.T, H = g.H * g.T;
    const keep: Pt[] = Object.entries(FURNI_HOME).map(([k, v]) => { const L = this.layout[k] as any; return L && L.x !== undefined ? [L.x, L.y] as Pt : v; });
    for (let i = 0; i < 500; i++) {
      const x = 70 + Math.random() * (W - 140), y = H * 0.42 + Math.random() * (H * 0.5);
      if (![[0, 0], [-26, 0], [26, 0], [0, -12], [0, 12]].every(([dx, dy]) => this.grid.wp(x + dx, y + dy))) continue;
      if (keep.some(([kx, ky]) => Math.hypot(kx - x, ky - y) < 150)) continue;
      if ([...this.players.values()].some(p => Math.hypot(p.x - x, p.y - y) < 200)) continue;
      return [Math.round(x), Math.round(y)];
    }
    return null;
  }
  private trTick() {
    const now = Date.now();
    if (!this.tr) {
      if (now < this.trNext || !this.players.size) return;
      const sp = this.trSpot(); if (!sp) { this.trNext = now + 60_000; return; }
      this.tr = { on: true, x: sp[0], y: sp[1], left: TR_LIFE }; this.trUntil = now + TR_LIFE;
      this.broadcast({ h: 'tr', t: this.tr });
      return;
    }
    if (!this.tr.open && now > this.trUntil) {
      this.broadcast({ h: 'tr', t: { ...this.tr, on: false, gone: true, left: 0 } });
      this.tr = null; this.trNext = nextTr();
    }
  }
  private trOpen(s: Session, p: Player) {
    const t = this.tr; if (!t || t.open) return;
    if (Math.hypot(p.x - t.x, (p.y - t.y) * 1.4) > 130) return;   // must stand at it (a little slack for the walk)
    t.open = true; t.by = s.user!.id; t.name = s.user!.name; t.n = trRoll();
    this.broadcast({ h: 'tr', t: { ...t, left: 0 } });
    // the prize is paid here, once (ref = this treasure)
    const ref = `treasure:${process.pid}:${++this.trSeq}:${t.x}:${t.y}`, n = t.n;
    void store.award(s.user!.id, n, 'treasure', ref).then(() => this.profileChanged(s)).catch(e => console.warn('[treasure]', e.message));
    setTimeout(() => { if (this.tr === t) { this.tr = null; this.trNext = nextTr(); } }, 2600);
  }

  // ---- moderator tools ----
  private byName(n?: string) { if (!n) return null; const lc = n.toLowerCase(); for (const p of this.players.values()) if (p.s.user!.name.toLowerCase() === lc) return p; return null; }
  muted(name: string) { const u = this.mutes.get(name.toLowerCase()); if (u === undefined) return false; if (u !== -1 && u < Date.now()) { this.mutes.delete(name.toLowerCase()); return false; } return true; }
  private kick(p: Player, why: 'kick' | 'ban' | 'close', min?: number) {
    p.s.send({ h: 'kicked', why, min });
    const s = p.s; this.leave(s); setTimeout(() => s.ws.close(4001, why), 200);
  }
  private mod(s: Session, pk: Extract<C2S, { h: 'mod' }>) {
    const u = s.user!; if (!u.mod) { s.send({ h: 'notice', key: 'no_rights' }); return; }
    const now = Date.now(), t = this.byName(pk.who), until = pk.min === -1 ? -1 : now + (pk.min ?? 5) * 60_000;
    const tell = (x: Omit<Extract<S2C, { h: 'modded' }>, 'h' | 'by'>) => this.broadcast({ h: 'modded', by: u.name, ...x });
    void store.modLog(u.name, pk.c, pk.who ?? null, { min: pk.min, text: pk.text }).catch(() => {});
    switch (pk.c) {
      case 'warn': if (t) t.s.send({ h: 'modded', c: 'warn', who: t.s.user!.name, by: u.name }); s.send({ h: 'notice', key: t ? 'done' : 'not_here' }); return;
      case 'mute': if (!pk.who) return; this.mutes.set(pk.who.toLowerCase(), until); if (t) t.typing = false; tell({ c: 'mute', who: pk.who, min: pk.min }); return;
      case 'unmute': if (!pk.who) return; this.mutes.delete(pk.who.toLowerCase()); tell({ c: 'unmute', who: pk.who }); return;
      case 'kick': if (!t || t.s.user!.mod) { s.send({ h: 'notice', key: 'not_here' }); return; } tell({ c: 'kick', who: t.s.user!.name }); this.kick(t, 'kick'); return;
      case 'ban': {
        if (!pk.who) return;
        bans.set(pk.who.toLowerCase(), { until, ip: t ? t.s.ip : '' });
        void store.banAdd({ name: pk.who, ip: t ? t.s.ip : null, until: until === -1 ? null : new Date(until).toISOString(), by: u.name }).catch(() => {});
        tell({ c: 'ban', who: pk.who, min: pk.min });
        if (t && !t.s.user!.mod) this.kick(t, 'ban', pk.min);
        return;
      }
      case 'unban': if (!pk.who) return; bans.delete(pk.who.toLowerCase()); void store.banDel(pk.who).catch(() => {}); tell({ c: 'unban', who: pk.who }); return;
      case 'roommsg': case 'warnroom': tell({ c: pk.c, text: (pk.text ?? '').slice(0, 120) }); return;
      case 'lock': this.lockUntil = now + 5 * 60_000; tell({ c: 'lock', until: 5 * 60_000 }); return;
      case 'unlock': this.lockUntil = 0; tell({ c: 'unlock' }); return;
      case 'shut': this.shutUntil = now + 5 * 60_000; tell({ c: 'shut' }); return;
      case 'open': this.shutUntil = 0; tell({ c: 'open' }); return;
      case 'kickall': case 'close': {
        if (pk.c === 'close') { this.shutUntil = now + 5 * 60_000; this.lockUntil = 0; }
        tell({ c: pk.c });
        for (const p of [...this.players.values()]) if (!p.s.user!.mod) this.kick(p, pk.c === 'close' ? 'close' : 'kick');
        return;
      }
    }
  }

  private view(p: Player): PlayerView {
    const u = p.s.user!;
    return { id: u.id, name: u.name, char: u.char, skin: u.skin, x: Math.round(p.x), y: Math.round(p.y), path: p.path, mod: u.mod, typing: p.typing, st: p.st };
  }

  private broadcast(pk: S2C, except?: number) {
    const msg = JSON.stringify(pk);
    for (const [id, p] of this.players) if (id !== except && p.s.ws.readyState === 1) p.s.ws.send(msg);
  }

  enter(s: Session, at?: { x?: number; y?: number }) {
    const u = s.user!;
    const old = this.players.get(u.id);
    if (old && old.s !== s) { old.s.close('Logged in somewhere else'); this.leave(old.s); }
    if (this.players.size >= MAX_PLAYERS) { s.send({ h: 'notice', key: 'The lobby is full' }); return; }
    if (this.shutUntil > Date.now() && !u.mod) { s.send({ h: 'kicked', why: 'close', min: Math.ceil((this.shutUntil - Date.now()) / 60_000) }); return; }
    const jitter = (Math.random() * 2 - 1) * 50;
    const want = at && at.x !== undefined && at.y !== undefined && this.grid.wp(at.x, at.y) ? [at.x, at.y] as Pt : null;   // keep the place the client already shows
    const [x, y] = want ?? this.grid.nearest(SPAWN[0] + jitter, SPAWN[1]) ?? SPAWN;
    const p: Player = { s, x, y, path: [], typing: false, st: {} };
    this.players.set(u.id, p);
    s.room = this;
    s.send(this.snapshot(u.id));
    this.broadcast({ h: 'player_in', p: this.view(p) }, u.id);
  }

  leave(s: Session, door?: string) {   // door: went through this match gate (others watch them walk in)
    const u = s.user; if (!u) return;
    const p = this.players.get(u.id); if (!p || p.s !== s) return;
    this.players.delete(u.id); s.room = null;
    this.broadcast(door ? { h: 'player_out', id: u.id, door } : { h: 'player_out', id: u.id });
  }

  handle(s: Session, pk: C2S) {
    const u = s.user!, p = this.players.get(u.id); if (!p) return;
    switch (pk.h) {
      case 'walk': {
        // the client's own route if it is sane (starts near where we think the player is, stays on the floor area),
        // so every screen shows exactly the same walk; otherwise the server plans one
        let path: Pt[] | null = null;
        if (pk.path && pk.path.length) {
          const q = pk.path, d0 = Math.hypot(q[0][0] - p.x, q[0][1] - p.y);
          let len = 0; for (let i = 1; i < q.length; i++) len += Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]);
          const onFloor = q.every(([x, y]) => this.grid.wp(x, y) || !!this.grid.nearest(x, y) && Math.hypot(this.grid.nearest(x, y)![0] - x, this.grid.nearest(x, y)![1] - y) < 24);
          if (d0 < 160 && len < 4000 && onFloor) { p.x = q[0][0]; p.y = q[0][1]; path = q.slice(1).map(([x, y]) => [Math.round(x), Math.round(y)] as Pt); }
        }
        if (!path) path = this.grid.path(p.x, p.y, pk.x, pk.y);
        if (!path) return;
        p.path = path;
        this.broadcast({ h: 'moved', id: u.id, x: Math.round(p.x), y: Math.round(p.y), path });
        return;
      }
      case 'chat': {
        if (this.muted(u.name)) { s.send({ h: 'notice', key: 'you_muted' }); return; }
        if (this.lockUntil > Date.now() && !u.mod) { s.send({ h: 'notice', key: 'room_locked' }); return; }
        const r = chatCheck(pk.text, s.chat, Date.now());
        if (!r.ok) { if (r.why) s.send({ h: 'notice', key: r.why }); return; }
        p.typing = false;
        this.broadcast({ h: 'said', id: u.id, text: r.txt });
        return;
      }
      case 'act':
        if (pk.a === 'snow') { this.snow = Math.min(SNOW_MAX, (typeof pk.d.stage === 'number' ? pk.d.stage : this.snow) + 1); this.snowAt = Date.now(); }
        this.broadcast({ h: 'acted', id: u.id, a: pk.a, d: pk.d }, u.id);
        return;
      case 'sync':
        s.send(this.snapshot(u.id));
        return;
      case 'tr_open': this.trOpen(s, p); return;
      case 'mod': this.mod(s, pk); return;
      case 'layout': {
        if (!u.mod) { s.send({ h: 'notice', key: 'no_rights' }); s.send({ h: 'layout', L: this.layout, by: '' }); return; }
        this.layout = pk.L; this.layoutSet = true;
        this.broadcast({ h: 'layout', L: this.layout, by: u.name }, u.id);
        void store.layoutSet('lobby', this.layout as never).catch(e => console.warn('[layout]', e.message));
        return;
      }
      case 'st': {
        if (pk.s.efx && s.prof && !s.prof.fx.includes(pk.s.efx)) delete pk.s.efx;   // only effects you own
        if (pk.s.fig && !figOk(pk.s.fig)) delete pk.s.fig;                           // only approved sets in colours everyone owns
        Object.assign(p.st, pk.s);
        this.broadcast({ h: 'st', id: u.id, s: p.st }, u.id);
        return;
      }
      case 'typing': if (p.typing !== pk.on) { p.typing = pk.on; this.broadcast({ h: 'typing', id: u.id, on: pk.on }, u.id); } return;
      case 'emote': if (EMOTES.has(pk.e)) this.broadcast({ h: 'emoted', id: u.id, e: pk.e }); return;
      case 'look': {
        if (!CHARS.includes(pk.char) || !/^[a-z0-9_]{1,24}$/.test(pk.skin)) return;
        if (s.prof && !heroOwned(s.prof, pk.char)) { s.send({ h: 'notice', key: 'not_owned' }); return; }   // heroes you haven't bought
        if (pk.skin !== 'perus' && s.prof && !s.prof.unlocked.includes(pk.char + ':' + pk.skin)) return;
        u.char = pk.char; u.skin = pk.skin;
        this.broadcast({ h: 'looked', id: u.id, char: u.char, skin: u.skin });
        if (s.prof) { s.prof.char = pk.char; s.prof.skins = { ...s.prof.skins, [pk.char]: pk.skin }; void store.setLook(u.id, pk.char, s.prof.skins, (p.st.efx as string) ?? s.prof.fxOn).catch(() => {}); }
        return;
      }
    }
  }

  /** moves everyone along their path at walking speed */
  private tick(dt: number) {
    for (const p of this.players.values()) {
      let mv = SPEED * dt;
      while (mv > 0 && p.path.length) {
        const [wx, wy] = p.path[0], dx = wx - p.x, dy = wy - p.y, d = Math.hypot(dx, dy);
        if (d <= mv) { p.x = wx; p.y = wy; p.path.shift(); mv -= d; } else { p.x += dx / d * mv; p.y += dy / d * mv; mv = 0; }
      }
    }
  }
}
