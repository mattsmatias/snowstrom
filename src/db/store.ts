// Player accounts and everything worth crowns. One interface, two backends:
// SupabaseStore in production (SUPABASE_URL + SUPABASE_SERVICE_KEY), MemoryStore for local tests (same rules).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface Profile {
  id: number; name: string; email: string; crowns: number; mod: boolean;
  char: string; skins: Record<string, string>; fx: string[]; fxOn: string | null; unlocked: string[];
  ballBoost: number; wins: Record<string, number>; matches: number; scoreAll: number; scoreWeek: number; weekKey: string | null; best: number;
  save: Record<string, unknown>;
}
export interface PlayerRow extends Profile { passHash: string }
export interface MatchResult { match: string; mode: string; s0: number; s1: number; team: number; result: 'win' | 'loss' | 'draw'; hits: number; kos: number; char: string; week: string }
export interface Ban { name: string | null; ip: string | null; until: string | null }

export interface Store {
  readonly kind: 'supabase' | 'memory';
  byEmail(email: string): Promise<PlayerRow | null>;
  byId(id: number): Promise<PlayerRow | null>;
  nameTaken(name: string): Promise<boolean>;
  create(p: { name: string; email: string; passHash: string; char: string }): Promise<PlayerRow>;
  sessionAdd(tokenHash: string, playerId: number, days: number): Promise<void>;
  sessionGet(tokenHash: string): Promise<number | null>;
  sessionDel(tokenHash: string): Promise<void>;
  award(id: number, delta: number, reason: string, ref: string): Promise<number | null>;   // null = ref already used
  buy(id: number, kind: 'hero' | 'fx' | 'pouch', item: string, cost: number, ref: string): Promise<number | null>;
  matchReward(id: number, r: MatchResult): Promise<{ points: number; crowns: number } | null>;
  usePouch(id: number): Promise<boolean>;
  setLook(id: number, char: string, skins: Record<string, string>, fxOn: string | null): Promise<void>;
  setSave(id: number, save: Record<string, unknown>): Promise<void>;
  seen(id: number): Promise<void>;
  // moderation + rooms
  bans(): Promise<Ban[]>;
  banAdd(b: Ban & { by: string }): Promise<void>;
  banDel(name: string): Promise<void>;
  modLog(mod: string, action: string, target: string | null, detail: unknown): Promise<void>;
  layoutGet(room: string): Promise<Record<string, unknown> | null>;
  layoutSet(room: string, L: Record<string, unknown>): Promise<void>;
  top(kind: 'all' | 'week', week: string, n: number): Promise<{ name: string; char: string; score: number; wins: number; matches: number }[]>;
}

const DEF_SKINS = { ruska: 'perus', usva: 'perus', river: 'perus', kaiku: 'perus', sammal: 'perus', ankkuri: 'perus', silmu: 'perus', lohkare: 'perus', kajo: 'perus', halo: 'perus' };
const DEF_WINS = Object.fromEntries(Object.keys(DEF_SKINS).map(k => [k, 0]));
export const START_CROWNS = 70;

// ---------------- production ----------------
function rowFrom(r: any): PlayerRow {
  return { id: Number(r.id), name: r.name, email: r.email ?? '', crowns: r.crowns, mod: !!r.mod, char: r.char, skins: { ...DEF_SKINS, ...(r.skins ?? {}) },
    fx: r.fx ?? [], fxOn: r.fx_on ?? null, unlocked: r.unlocked ?? [], ballBoost: r.ball_boost ?? 0, wins: { ...DEF_WINS, ...(r.wins ?? {}) },
    matches: r.matches ?? 0, scoreAll: r.score_all ?? 0, scoreWeek: r.score_week ?? 0, weekKey: r.week_key ?? null, best: r.best ?? 0, save: r.save ?? {}, passHash: r.pass_hash };
}
class SupabaseStore implements Store {
  readonly kind = 'supabase' as const;
  constructor(private sb: SupabaseClient) {}
  private async one(q: PromiseLike<{ data: any; error: any }>) { const { data, error } = await q; if (error) throw new Error(error.message); return data; }
  async byEmail(email: string) { const d = await this.one(this.sb.from('players').select('*').eq('email', email).maybeSingle()); return d ? rowFrom(d) : null; }
  async byId(id: number) { const d = await this.one(this.sb.from('players').select('*').eq('id', id).maybeSingle()); return d ? rowFrom(d) : null; }
  async nameTaken(name: string) { const d = await this.one(this.sb.from('players').select('id').eq('name', name).maybeSingle()); return !!d; }
  async create(p: { name: string; email: string; passHash: string; char: string }) {
    const d = await this.one(this.sb.from('players').insert({ name: p.name, email: p.email, pass_hash: p.passHash, char: p.char, crowns: START_CROWNS, skins: DEF_SKINS, wins: DEF_WINS }).select('*').single());
    return rowFrom(d);
  }
  async sessionAdd(h: string, id: number, days: number) { await this.one(this.sb.from('sessions').insert({ token_hash: h, player_id: id, expires_at: new Date(Date.now() + days * 864e5).toISOString() })); }
  async sessionGet(h: string) { const d = await this.one(this.sb.from('sessions').select('player_id').eq('token_hash', h).gt('expires_at', new Date().toISOString()).maybeSingle()); return d ? Number(d.player_id) : null; }
  async sessionDel(h: string) { await this.one(this.sb.from('sessions').delete().eq('token_hash', h)); }
  async award(id: number, delta: number, reason: string, ref: string) { return await this.one(this.sb.rpc('award', { p_player: id, p_delta: delta, p_reason: reason, p_ref: ref })) as number | null; }
  async buy(id: number, kind: string, item: string, cost: number, ref: string) { return await this.one(this.sb.rpc('buy_item', { p_player: id, p_kind: kind, p_id: item, p_cost: cost, p_ref: ref })) as number | null; }
  async matchReward(id: number, r: MatchResult) {
    return await this.one(this.sb.rpc('match_reward', { p_match: r.match, p_mode: r.mode, p_s0: r.s0, p_s1: r.s1, p_player: id, p_team: r.team, p_result: r.result, p_hits: r.hits, p_kos: r.kos, p_char: r.char, p_week: r.week })) as { points: number; crowns: number } | null;
  }
  async usePouch(id: number) { const d = await this.one(this.sb.rpc('use_pouch', { p_player: id })); return d !== null && d !== undefined; }
  async setLook(id: number, char: string, skins: Record<string, string>, fxOn: string | null) { await this.one(this.sb.from('players').update({ char, skins, fx_on: fxOn }).eq('id', id)); }
  async setSave(id: number, save: Record<string, unknown>) { await this.one(this.sb.from('players').update({ save }).eq('id', id)); }
  async seen(id: number) { await this.one(this.sb.from('players').update({ last_seen: new Date().toISOString() }).eq('id', id)); }
  async bans() { const d = await this.one(this.sb.from('bans').select('name,ip,until')); return (d ?? []) as Ban[]; }
  async banAdd(b: Ban & { by: string }) { await this.one(this.sb.from('bans').insert({ name: b.name, ip: b.ip, until: b.until, by_name: b.by })); }
  async banDel(name: string) { await this.one(this.sb.from('bans').delete().eq('name', name)); }
  async modLog(mod: string, action: string, target: string | null, detail: unknown) { await this.one(this.sb.from('mod_log').insert({ mod_name: mod, action, target, detail })); }
  async layoutGet(room: string) { const d = await this.one(this.sb.from('room_state').select('layout').eq('room', room).maybeSingle()); return d ? d.layout : null; }
  async layoutSet(room: string, L: Record<string, unknown>) { await this.one(this.sb.from('room_state').upsert({ room, layout: L, updated_at: new Date().toISOString() })); }
  async top(kind: 'all' | 'week', week: string, n: number) {
    let q = this.sb.from('players').select('name,char,score_all,score_week,week_key,wins,matches').order(kind === 'all' ? 'score_all' : 'score_week', { ascending: false }).limit(n);
    if (kind === 'week') q = q.eq('week_key', week);
    const d = (await this.one(q)) ?? [];
    return d.map((r: any) => ({ name: r.name, char: r.char, score: kind === 'all' ? r.score_all : r.score_week, wins: Object.values(r.wins ?? {}).reduce((a: number, b: any) => a + Number(b || 0), 0), matches: r.matches }));
  }
}

// ---------------- local tests ----------------
class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private players = new Map<number, PlayerRow>(); private seq = 0; private sessions = new Map<string, { id: number; exp: number }>();
  private ledger = new Set<string>(); private rewards = new Set<string>(); private _bans: (Ban & { by: string })[] = []; private layouts = new Map<string, Record<string, unknown>>();
  async byEmail(email: string) { return [...this.players.values()].find(p => p.email.toLowerCase() === email.toLowerCase()) ?? null; }
  async byId(id: number) { return this.players.get(id) ?? null; }
  async nameTaken(name: string) { return [...this.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase()); }
  async create(p: { name: string; email: string; passHash: string; char: string }) {
    const r: PlayerRow = { id: ++this.seq, name: p.name, email: p.email, passHash: p.passHash, crowns: START_CROWNS, mod: false, char: p.char, skins: { ...DEF_SKINS }, fx: [], fxOn: null, unlocked: [], ballBoost: 0, wins: { ...DEF_WINS }, matches: 0, scoreAll: 0, scoreWeek: 0, weekKey: null, best: 0, save: {} };
    this.players.set(r.id, r); return r;
  }
  async sessionAdd(h: string, id: number, days: number) { this.sessions.set(h, { id, exp: Date.now() + days * 864e5 }); }
  async sessionGet(h: string) { const s = this.sessions.get(h); return s && s.exp > Date.now() ? s.id : null; }
  async sessionDel(h: string) { this.sessions.delete(h); }
  async award(id: number, delta: number, _reason: string, ref: string) {
    const k = id + '|' + ref; if (this.ledger.has(k)) return null; const p = this.players.get(id)!;
    if (p.crowns + delta < 0) throw new Error('insufficient_crowns'); p.crowns += delta; this.ledger.add(k); return p.crowns;
  }
  async buy(id: number, kind: string, item: string, cost: number, ref: string) {
    const p = this.players.get(id)!;
    const has = kind === 'hero' ? p.unlocked.includes('hero:' + item) : kind === 'fx' ? p.fx.includes(item) : p.ballBoost > 0;
    if (has) throw new Error('owned');
    const bal = await this.award(id, -cost, 'buy_' + kind, ref); if (bal === null) return null;
    if (kind === 'hero') p.unlocked.push('hero:' + item); else if (kind === 'fx') { p.fx.push(item); p.fxOn = item; } else p.ballBoost += Number(item);
    return bal;
  }
  async matchReward(id: number, r: MatchResult) {
    const k = r.match + '|' + id; if (this.rewards.has(k)) return null; this.rewards.add(k);
    const p = this.players.get(id)!, pts = r.hits * 10 + r.kos * 25 + (r.result === 'win' ? 50 : r.result === 'draw' ? 20 : 0) + 5, cr = r.result === 'win' ? 1 : 0;
    p.matches++; p.scoreAll += pts; p.scoreWeek = p.weekKey === r.week ? p.scoreWeek + pts : pts; p.weekKey = r.week; p.best = Math.max(p.best, pts);
    if (r.result === 'win') p.wins[r.char] = (p.wins[r.char] || 0) + 1;
    if (cr) await this.award(id, cr, 'match_win', 'match:' + r.match);
    return { points: pts, crowns: cr };
  }
  async usePouch(id: number) { const p = this.players.get(id)!; if (p.ballBoost <= 0) return false; p.ballBoost--; return true; }
  async setLook(id: number, char: string, skins: Record<string, string>, fxOn: string | null) { const p = this.players.get(id)!; p.char = char; p.skins = skins; p.fxOn = fxOn; }
  async setSave(id: number, save: Record<string, unknown>) { this.players.get(id)!.save = save; }
  async seen() { /* nothing */ }
  async bans() { return this._bans; }
  async banAdd(b: Ban & { by: string }) { this._bans.push(b); }
  async banDel(name: string) { this._bans = this._bans.filter(b => (b.name ?? '').toLowerCase() !== name.toLowerCase()); }
  async modLog(mod: string, action: string, target: string | null, detail: unknown) { console.log('[modlog]', mod, action, target ?? '', JSON.stringify(detail ?? {})); }
  async layoutGet(room: string) { return this.layouts.get(room) ?? null; }
  async layoutSet(room: string, L: Record<string, unknown>) { this.layouts.set(room, L); }
  async top(kind: 'all' | 'week', week: string, n: number) {
    return [...this.players.values()].filter(p => kind === 'all' || p.weekKey === week).sort((a, b) => (kind === 'all' ? b.scoreAll - a.scoreAll : b.scoreWeek - a.scoreWeek)).slice(0, n)
      .map(p => ({ name: p.name, char: p.char, score: kind === 'all' ? p.scoreAll : p.scoreWeek, wins: Object.values(p.wins).reduce((a, b) => a + b, 0), matches: p.matches }));
  }
  /** tests only: make someone a moderator */
  setMod(id: number) { const p = this.players.get(id); if (p) p.mod = true; }
}

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
export const store: Store = url && key ? new SupabaseStore(createClient(url, key, { auth: { persistSession: false } })) : new MemoryStore();
export const memoryStore = store instanceof MemoryStore ? store : null;
export function profileOf(r: PlayerRow): Profile { const { passHash: _p, ...rest } = r; return rest; }
