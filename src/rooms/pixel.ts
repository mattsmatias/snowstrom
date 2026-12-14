// Pikselihuone (Pixeltown): Habbo-style isometric tile room. The server owns the positions:
// a walk request becomes a path computed here (the same algorithm as the client's src/movement.js),
// and every step is sent to everyone in the room as it starts, so all players see the same movement.
// Chat, typing bubbles, mottos, turning and furniture rotation are relayed to the room.
import { chatCheck } from '../game/chat.js';
import type { C2S, S2C } from '../net/protocol.js';
import type { Session } from '../net/session.js';

// the client's ISO.DIRS: index = facing direction
const DIRS: [number, number][] = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
const dirIndex = (dx: number, dy: number) => DIRS.findIndex(([x, y]) => x === Math.sign(dx) && y === Math.sign(dy));
// the client's ISO.stepSeconds: the same on-screen speed in every direction (tile 64 x 32, 0.5 s per straight step)
const PPS = Math.hypot(32, 16) / 0.5;
const stepMs = (dx: number, dy: number) => Math.hypot((dx - dy) * 32, (dx + dy) * 16) / PPS * 1000;
const CHAT_MAX = 100, MOTTO_MAX = 38, MAX_USERS = 25, TYPING_MS = 30_000, HISTORY = 100;   // HISTORY: the room's latest messages, sent to who comes in
/** valittavat asut (sama lista kuin pelin ISO.SKIN_LIST); ensimmäinen on oletus */
export const SKINS = ['neulepaita', 'talvitakki', 'nahkatakki'];
/** vaatekaapin oma hahmo: 'pd:<ihonväri 0–7>[.<paikka>=<vaate>…]'; vaatteet lisätään tähän, kun niiden kuvat ovat pelissä (sama lista kuin pelin ISO.PD.items) */
export const PD_ITEMS: Record<'hair' | 'head' | 'top' | 'bottom' | 'shoes', string[]> = {
  hair: ['sotkuinen_tukka', 'vaalea_tukka'],
  head: ['valkoiset_aurinkolasit'],
  top: ['valkoinen_toppatakki', 'valkoinen_tpaita', 'sininen_urheilupaita', 'liekki_tpaita', 'liekkicollege', 'raidallinen_neule', 'musta_kuviopaita', 'musta_pitka_paita', 'punainen_collegetakki'],
  bottom: ['valkoiset_cargohousut'],
  shoes: ['valkoiset_tennarit']
};
const PD_TONES = 8;
export function lookOk(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 240) return false;
  if (SKINS.includes(v)) return true;
  const m = /^pd:([0-9])((?:\.[a-z]+=[a-z0-9_]{1,24})*)$/.exec(v); if (!m || +m[1] >= PD_TONES) return false;
  const seen = new Set<string>();
  for (const part of m[2].split('.').slice(1)) {
    const [slot, id] = part.split('=') as [keyof typeof PD_ITEMS, string];
    if (!(slot in PD_ITEMS) || seen.has(slot) || !PD_ITEMS[slot].includes(id)) return false; seen.add(slot);
  }
  return true;
}
// who may rotate furniture: these account names (Fly secret PX_ADMINS, comma list, default "maestro") and moderators/admins
const PX_ADMINS = (process.env.PX_ADMINS ?? 'maestro').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const canBuild = (s: Session) => !!s.user && (s.user.mod || PX_ADMINS.includes(s.user.name.toLowerCase()));

export interface PixelRoomDef { id: string; name: string; heightmap: string[]; doors: { id: string; wall: string }[]; spawn: { x: number; y: number; dir: number } }
/** Room furniture that belongs to the room itself: a public exhibit (e.g. the lobby's cat statue). It uses the
 *  sprite `id` but is NOT a registry copy: no owner, no serial, no trading, no market value, cannot be picked up.
 *  Owned collectible copies live only in the item registry (src/db/items.ts) — the two never mix. */
export interface PixelFurni { i: number; id: string; x: number; y: number; rot: number; kind: 'exhibit' }
export interface PixelChat { id: number; name: string; text: string; t: number }
export interface PixelUser { id: number; name: string; skin: string; motto: string; x: number; y: number; dir: number; nx?: number; ny?: number }
interface Occ { s: Session; id: number; name: string; skin: string; skinAt?: number; motto: string; x: number; y: number; dir: number;
  step: { x: number; y: number; end: number } | null; goal: { x: number; y: number } | null; typing: number }

type Pt = { x: number; y: number };

export class PixelRoom {
  readonly users = new Map<Session, Occ>();
  readonly tiles = new Set<string>();
  readonly furni: PixelFurni[];
  private timer: NodeJS.Timeout | null = null;
  readonly history: PixelChat[] = [];
  /** saves the player's motto (account data), set by the server */
  saveMotto: (s: Session, motto: string) => void = () => {};
  /** saves the player's outfit (account data), set by the server */
  saveSkin: (s: Session, skin: string) => void = () => {};

  constructor(readonly def: PixelRoomDef, furni: Omit<PixelFurni, 'i' | 'kind'>[]) {
    def.heightmap.forEach((row, y) => [...row].forEach((ch, x) => { if (/[0-9]/.test(ch)) this.tiles.add(x + ',' + y); }));
    this.furni = furni.map((f, i) => ({ id: f.id, x: f.x, y: f.y, rot: f.rot, i, kind: 'exhibit' as const }));   // only these fields: never an owner or a serial
  }
  get count() { return this.users.size; }

  private send(p: S2C, except?: Session) { const m = JSON.stringify(p); for (const s of this.users.keys()) if (s !== except && s.ws.readyState === 1) s.ws.send(m); }
  private view(o: Occ): PixelUser { const v: PixelUser = { id: o.id, name: o.name, skin: o.skin, motto: o.motto, x: o.x, y: o.y, dir: o.dir }; if (o.step) { v.nx = o.step.x; v.ny = o.step.y; } return v; }
  private blockedByFurni(x: number, y: number) { return this.furni.some(f => f.x === x && f.y === y); }
  /** tiles other players stand on or are stepping into */
  private occupied(me: Occ) { const s = new Set<string>(); for (const o of this.users.values()) if (o !== me) { s.add(o.x + ',' + o.y); if (o.step) s.add(o.step.x + ',' + o.step.y); } return s; }

  /** the client's ISO.findPath, step for step: every step costs the same, diagonal first, no squeezing between two diagonal blocks */
  findPath(from: Pt, to: Pt, blocked: Set<string>): Pt[] | null {
    const free = (x: number, y: number) => this.tiles.has(x + ',' + y) && !this.blockedByFurni(x, y) && !blocked.has(x + ',' + y);
    if (from.x === to.x && from.y === to.y) return [];
    if (!free(to.x, to.y)) return null;
    const key = (x: number, y: number) => x + ',' + y;
    const canStep = (x: number, y: number, dx: number, dy: number) => free(x + dx, y + dy) && !(dx && dy && !free(x + dx, y) && !free(x, y + dy));
    const dist = new Map<string, number>([[key(to.x, to.y), 0]]); let q: Pt[] = [to];
    while (q.length && !dist.has(key(from.x, from.y))) {
      const nq: Pt[] = [];
      for (const c of q) for (const [dx, dy] of DIRS) {
        const nx = c.x + dx, ny = c.y + dy, nk = key(nx, ny);
        if (dist.has(nk)) continue;
        const startOk = nx === from.x && ny === from.y;
        if (!startOk && !free(nx, ny)) continue;
        if (dx && dy && !free(nx, c.y) && !free(c.x, ny)) continue;
        dist.set(nk, dist.get(key(c.x, c.y))! + 1); nq.push({ x: nx, y: ny });
      }
      q = nq;
    }
    if (!dist.has(key(from.x, from.y))) return null;
    const path: Pt[] = []; let x = from.x, y = from.y, d = dist.get(key(x, y))!;
    while (d > 0) {
      let best: [number, number] | null = null, bs = -Infinity;
      for (const [dx, dy] of DIRS) {
        if (dist.get(key(x + dx, y + dy)) !== d - 1 || !canStep(x, y, dx, dy)) continue;
        const direct = dx === Math.sign(to.x - x) && dy === Math.sign(to.y - y);
        const sc = (direct ? 1000 : 0) + (dx && dy ? 10 : 0) - Math.hypot(to.x - x - dx, to.y - y - dy);
        if (sc > bs) { bs = sc; best = [dx, dy]; }
      }
      if (!best) return null;
      x += best[0]; y += best[1]; d--; path.push({ x, y });
    }
    return path;
  }

  enter(s: Session) {
    if (!s.user) return;
    if (this.users.size >= MAX_USERS) { s.send({ h: 'px_fail', why: 'full' }); return; }
    const sp = this.def.spawn, save = (s.prof?.save ?? {}) as Record<string, unknown>;
    const motto = typeof save.pxMotto === 'string' ? String(save.pxMotto).slice(0, MOTTO_MAX) : '';
    const skin = lookOk(save.pxSkin) ? save.pxSkin : SKINS[0];
    // sama pelaaja toisella (vanhalla, puolikuolleella) yhteydellä: uusi korvaa vanhan hiljaa (px_join korvaa hahmon muilla),
    // ettei vanhan myöhempi poistuminen poista uutta hahmoa muiden näkymästä
    for (const [os, oo] of this.users) if (os !== s && oo.id === s.user.id) { this.users.delete(os); if (os.room === this) os.room = null; }
    const old = this.users.get(s);
    const o: Occ = old ?? { s, id: s.user.id, name: s.user.name, skin, motto, x: sp.x, y: sp.y, dir: sp.dir, step: null, goal: null, typing: 0 };
    this.users.set(s, o); s.room = this;
    s.send({ h: 'px_room', room: this.def, furni: this.furni, me: o.id, users: [...this.users.values()].map(u => this.view(u)), history: this.history });
    this.send({ h: 'px_join', u: this.view(o) }, s);
    console.log(`[pixel] ${o.name} entered ${this.def.id} (${this.users.size})`);
  }
  leave(s: Session) {
    const o = this.users.get(s); if (!o) return;
    this.users.delete(s); if (s.room === this) s.room = null;
    if (![...this.users.values()].some(u => u.id === o.id)) this.send({ h: 'px_left', id: o.id });   // vain jos pelaaja ei ole huoneessa toisella yhteydellä
  }
  /** who is in the room now: the client checks its own view against this (lost packets heal without a reload) */
  sync(s: Session) { s.send({ h: 'px_users', users: [...this.users.values()].map(u => this.view(u)), furni: this.furni.map(f => ({ i: f.i, rot: f.rot })) }); }

  handle(s: Session, p: C2S) {
    const o = this.users.get(s); if (!o) return;
    const now = Date.now();
    switch (p.h) {
      case 'px_walk': {
        if (!this.tiles.has(p.x + ',' + p.y)) return;
        o.goal = { x: p.x, y: p.y };
        if (!o.step) this.next(o, now);   // mid-step: the new goal is taken when this step ends (Habbo)
        return;
      }
      case 'px_chat': {
        const c = chatCheck(p.text, s.chat, now, CHAT_MAX);
        if (!c.ok) { if (c.why) s.send({ h: 'px_fail', why: c.why }); return; }
        o.typing = 0;
        this.history.push({ id: o.id, name: o.name, text: c.txt, t: now }); if (this.history.length > HISTORY) this.history.shift();
        this.send({ h: 'px_chat', id: o.id, text: c.txt, t: now });
        return;
      }
      case 'px_typing': {
        const on = p.on; if (!!o.typing === on) return;
        o.typing = on ? now : 0; this.send({ h: 'px_typing', id: o.id, on }, s); return;
      }
      case 'px_dir': { if (o.step) return; o.dir = p.dir; this.send({ h: 'px_dir', id: o.id, dir: p.dir }, s); return; }
      case 'px_motto': {
        const m = String(p.text).normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f<>]/g, '').slice(0, MOTTO_MAX);
        if (m === o.motto) return;
        o.motto = m; this.saveMotto(s, m); this.send({ h: 'px_motto', id: o.id, motto: m }, s); return;
      }
      case 'px_skin': {
        if (!lookOk(p.skin) || p.skin === o.skin) return;
        if (now - (o.skinAt ?? 0) < 400) return;   // nuolien rämpytys: korkeintaan ~2 vaihtoa sekunnissa
        o.skinAt = now; o.skin = p.skin; this.saveSkin(s, p.skin); this.send({ h: 'px_skin', id: o.id, skin: p.skin }, s); return;
      }
      case 'px_rot': {
        const f = this.furni[p.i]; if (!f || !canBuild(s)) return;   // only the room's builders (Maestro, moderators)
        f.rot = (f.rot + 1) % 4; this.send({ h: 'px_rot', i: f.i, rot: f.rot }); return;
      }
    }
  }

  /** start the next step towards the goal, or stop */
  private next(o: Occ, now: number) {
    const goal = o.goal;
    const path = goal ? this.findPath(o, goal, this.occupied(o)) : null;
    if (!goal || !path || !path.length) {
      const was = !!goal; o.goal = null;
      if (was || o.step === null) this.send({ h: 'px_stop', id: o.id, x: o.x, y: o.y, dir: o.dir });
      this.ensureTimer(); return;
    }
    const n = path[0], dx = n.x - o.x, dy = n.y - o.y;
    o.dir = dirIndex(dx, dy);
    o.step = { x: n.x, y: n.y, end: now + stepMs(dx, dy) };
    this.send({ h: 'px_step', id: o.id, x: o.x, y: o.y, nx: n.x, ny: n.y, dir: o.dir });
    this.ensureTimer();
  }
  private ensureTimer() {
    const busy = [...this.users.values()].some(o => o.step || o.typing);
    if (busy && !this.timer) this.timer = setInterval(() => this.tick(), 20);
    else if (!busy && this.timer) { clearInterval(this.timer); this.timer = null; }
  }
  private tick() {
    const now = Date.now();
    for (const o of this.users.values()) {
      if (o.typing && now - o.typing > TYPING_MS) { o.typing = 0; this.send({ h: 'px_typing', id: o.id, on: false }); }
      if (!o.step || now < o.step.end) continue;
      const over = now - o.step.end;
      o.x = o.step.x; o.y = o.step.y; o.step = null;
      if (o.goal && o.goal.x === o.x && o.goal.y === o.y) { o.goal = null; this.send({ h: 'px_stop', id: o.id, x: o.x, y: o.y, dir: o.dir }); continue; }
      this.next(o, now - Math.min(over, 40));   // a late tick does not slow the walk down
    }
    this.ensureTimer();
  }
}

/** the public room everyone enters first */
export function makeAula() {
  // the snowy lobby (assets/rooms/aula.png on the client): 21 × 20 tiles, an alcove at the left wall and a notch at the front;
  // no door in the picture, players arrive near the front
  const def: PixelRoomDef = {
    id: 'aula', name: 'Aula',
    heightmap: [
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      'xxx000000000000000000',
      '000000000000000000000',
      '000000000000000000000',
      '000000000000000000000',
      '000000000000000000000',
      '00000000000000000xxxx',
      '00000000000000000xxxx',
      '00000000000000000xxxx',
      '00000000000000000xxxx'],
    doors: [],
    spawn: { x: 8, y: 16, dir: 2 },
  };
  return new PixelRoom(def, [{ id: 'kissapatsas', x: 12, y: 14, rot: 0 }]);
}
