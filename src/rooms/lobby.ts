// The lobby room: who is here, where they walk, chat, typing bubbles, emotes and looks.
// Positions are the server's: a walk request becomes a path computed here, and everyone gets the same path.
import { Grid, type Pt } from '../game/grid.js';
import { chatCheck } from '../game/chat.js';
import type { C2S, PlayerView, PlayerState, S2C, Layout } from '../net/protocol.js';
import type { Session } from '../net/session.js';
import { logChat, saveLook } from '../db/db.js';

const SPEED = 90;                     // px per second, the client's LOBBY_SPEED
const SPAWN: Pt = [652, 714];         // lowest step of the stairs, like the client's lobbySpawn
export const CHARS = ['ankkuri', 'halo', 'kaiku', 'kajo', 'lohkare', 'river', 'ruska', 'sammal', 'silmu', 'usva'];
const EMOTES = new Set(['laugh', 'smile', 'wink', 'sad', 'wow', 'tongue', 'wave', 'dance', 'outfit']);   // the client's EMO faces + wave/dance
const MAX_PLAYERS = 120;

interface Player { s: Session; x: number; y: number; path: Pt[]; typing: boolean; st: PlayerState }

export class Lobby {
  readonly grid: Grid;
  private players = new Map<number, Player>();   // by user id
  layout: Layout = {};                            // where the furni stand (moved by moderators); same for everyone
  layoutSet = false;                              // false after a server start: the first moderator's saved layout restores it

  constructor(gridFile: string) {
    this.grid = new Grid(gridFile);
    setInterval(() => this.tick(1 / 20), 50);
  }

  get count() { return this.players.size; }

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
    const jitter = (Math.random() * 2 - 1) * 50;
    const want = at && at.x !== undefined && at.y !== undefined && this.grid.wp(at.x, at.y) ? [at.x, at.y] as Pt : null;   // keep the place the client already shows
    const [x, y] = want ?? this.grid.nearest(SPAWN[0] + jitter, SPAWN[1]) ?? SPAWN;
    const p: Player = { s, x, y, path: [], typing: false, st: {} };
    this.players.set(u.id, p);
    s.room = this;
    s.send({ h: 'room', room: 'lobby', you: u.id, players: [...this.players.values()].map(q => this.view(q)), layout: this.layout });
    this.broadcast({ h: 'player_in', p: this.view(p) }, u.id);
  }

  leave(s: Session) {
    const u = s.user; if (!u) return;
    const p = this.players.get(u.id); if (!p || p.s !== s) return;
    this.players.delete(u.id); s.room = null;
    this.broadcast({ h: 'player_out', id: u.id });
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
        const r = chatCheck(pk.text, s.chat, Date.now());
        if (!r.ok) { if (r.why) s.send({ h: 'notice', key: r.why }); return; }
        p.typing = false;
        this.broadcast({ h: 'said', id: u.id, text: r.txt });
        if (!u.guest) void logChat(u.id, 'lobby', r.txt);
        return;
      }
      case 'act':
        this.broadcast({ h: 'acted', id: u.id, a: pk.a, d: pk.d }, u.id);
        return;
      case 'sync':
        s.send({ h: 'room', room: 'lobby', you: u.id, players: [...this.players.values()].map(q => this.view(q)), layout: this.layout });
        return;
      case 'layout': {
        if (!u.mod) { s.send({ h: 'notice', key: 'no_rights' }); s.send({ h: 'layout', L: this.layout, by: '' }); return; }
        this.layout = pk.L; this.layoutSet = true;
        this.broadcast({ h: 'layout', L: this.layout, by: u.name }, u.id);
        return;
      }
      case 'st': {
        Object.assign(p.st, pk.s);
        this.broadcast({ h: 'st', id: u.id, s: p.st }, u.id);
        return;
      }
      case 'typing': if (p.typing !== pk.on) { p.typing = pk.on; this.broadcast({ h: 'typing', id: u.id, on: pk.on }, u.id); } return;
      case 'emote': if (EMOTES.has(pk.e)) this.broadcast({ h: 'emoted', id: u.id, e: pk.e }); return;
      case 'look': {
        // TODO when inventory is in the database: check the player owns this skin
        if (!CHARS.includes(pk.char) || !/^[a-z0-9_]{1,24}$/.test(pk.skin)) return;
        u.char = pk.char; u.skin = pk.skin;
        this.broadcast({ h: 'looked', id: u.id, char: u.char, skin: u.skin });
        if (!u.guest) void saveLook(u.id, u.char, u.skin);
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
