// Player accounts and everything worth crowns. One interface, two backends:
// SupabaseStore in production (SUPABASE_URL + SUPABASE_SERVICE_KEY), MemoryStore for local tests (same rules).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface Profile {
  id: number; name: string; email: string; crowns: number; mod: boolean; rank: number;   // rank: 1 player, 2 moderator, 3 admin (mod = rank >= 2)
  char: string; skins: Record<string, string>; fx: string[]; fxOn: string | null; unlocked: string[];
  ballBoost: number; wins: Record<string, number>; matches: number; scoreAll: number; scoreWeek: number; weekKey: string | null; best: number;
  save: Record<string, unknown>;
}
export interface PlayerRow extends Profile { passHash: string }
export interface MatchResult { match: string; mode: string; s0: number; s1: number; team: number; result: 'win' | 'loss' | 'draw'; hits: number; kos: number; char: string; week: string }
export interface Friend { id: number; name: string; char: string; skin: string; status: 'ok' | 'in' | 'out'; unread: number }   // in = they asked me, out = I asked them
export interface DM { id: number; from: number; to: number; text: string; at: number; read: boolean }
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
  // weekly prizes
  weekTop(week: string, n: number): Promise<{ id: number; score: number }[]>;
  weekPaid(week: string): Promise<boolean>;
  weekPrize(week: string, place: number, id: number, score: number, crowns: number): Promise<boolean>;   // false = already paid
  // friends + private messages
  friends(id: number): Promise<Friend[]>;
  friendAsk(from: number, to: number): Promise<'sent' | 'accepted' | 'exists'>;
  friendAccept(id: number, from: number): Promise<boolean>;
  friendDel(a: number, b: number): Promise<void>;
  dmAdd(from: number, to: number, text: string): Promise<DM>;
  dmList(a: number, b: number, n: number): Promise<DM[]>;
  dmRead(id: number, from: number): Promise<void>;
  report(by: string, target: string, kind: string, text: string): Promise<void>;
  byName(name: string): Promise<PlayerRow | null>;
  setRank(id: number, rank: number): Promise<void>;
}

const DEF_SKINS = { ruska: 'perus', usva: 'perus', river: 'perus', kaiku: 'perus', sammal: 'perus', ankkuri: 'perus', silmu: 'perus', lohkare: 'perus', kajo: 'perus', halo: 'perus' };
const DEF_WINS = Object.fromEntries(Object.keys(DEF_SKINS).map(k => [k, 0]));
export const START_CROWNS = 70;

// ---------------- production ----------------
function rowFrom(r: any): PlayerRow {
  return { id: Number(r.id), name: r.name, email: r.email ?? '', crowns: r.crowns, rank: Number(r.rank ?? (r.mod ? 2 : 1)), mod: Number(r.rank ?? (r.mod ? 2 : 1)) >= 2, char: r.char, skins: { ...DEF_SKINS, ...(r.skins ?? {}) },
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
  async weekTop(week: string, n: number) { const d = (await this.one(this.sb.from('players').select('id,score_week').eq('week_key', week).gt('score_week', 0).order('score_week', { ascending: false }).order('id').limit(n))) ?? []; return d.map((r: any) => ({ id: r.id, score: r.score_week })); }
  async weekPaid(week: string) { const d = await this.one(this.sb.from('week_prizes').select('place').eq('week', week).limit(1)); return !!(d && d.length); }
  async weekPrize(week: string, place: number, id: number, score: number, crowns: number) {
    const r = await this.sb.from('week_prizes').insert({ week, place, player_id: id, score, crowns });
    if (r.error) { if (r.error.code === '23505') return false; throw new Error(r.error.message); }
    await this.award(id, crowns, 'week_prize', 'week:' + week); return true;
  }
  async friends(id: number) {
    const rows = ((await this.one(this.sb.from('friends').select('from_id,to_id,status').or(`from_id.eq.${id},to_id.eq.${id}`))) ?? []) as any[];
    if (!rows.length) return [];
    const ids = rows.map(r => r.from_id === id ? r.to_id : r.from_id);
    const ps = ((await this.one(this.sb.from('players').select('id,name,char,skins').in('id', ids))) ?? []) as any[];
    const un = ((await this.one(this.sb.from('messages').select('from_id').eq('to_id', id).eq('read', false))) ?? []) as any[];
    return rows.map(r => { const o = r.from_id === id ? r.to_id : r.from_id, p = ps.find(x => x.id === o);
      return { id: o, name: p?.name ?? '?', char: p?.char ?? 'ruska', skin: p?.skins?.[p?.char] ?? 'perus', status: r.status === 'ok' ? 'ok' : r.from_id === id ? 'out' : 'in', unread: un.filter(u => u.from_id === o).length } as Friend; });
  }
  async friendAsk(from: number, to: number) {
    const back = await this.one(this.sb.from('friends').select('status').eq('from_id', to).eq('to_id', from).maybeSingle());
    if (back) { if (back.status === 'ok') return 'exists'; await this.one(this.sb.from('friends').update({ status: 'ok' }).eq('from_id', to).eq('to_id', from)); return 'accepted'; }
    const r = await this.sb.from('friends').insert({ from_id: from, to_id: to });
    if (r.error) { if (r.error.code === '23505') return 'exists'; throw new Error(r.error.message); }
    return 'sent';
  }
  async friendAccept(id: number, from: number) { const d = await this.one(this.sb.from('friends').update({ status: 'ok' }).eq('from_id', from).eq('to_id', id).eq('status', 'pending').select('from_id')); return !!(d && d.length); }
  async friendDel(a: number, b: number) { await this.one(this.sb.from('friends').delete().or(`and(from_id.eq.${a},to_id.eq.${b}),and(from_id.eq.${b},to_id.eq.${a})`)); }
  async dmAdd(from: number, to: number, text: string) { const r = await this.one(this.sb.from('messages').insert({ from_id: from, to_id: to, text }).select('id,at').single()); return { id: r.id, from, to, text, at: Date.parse(r.at), read: false }; }
  async dmList(a: number, b: number, n: number) {
    const d = ((await this.one(this.sb.from('messages').select('id,from_id,to_id,text,at,read').or(`and(from_id.eq.${a},to_id.eq.${b}),and(from_id.eq.${b},to_id.eq.${a})`).order('at', { ascending: false }).limit(n))) ?? []) as any[];
    return d.reverse().map(r => ({ id: r.id, from: r.from_id, to: r.to_id, text: r.text, at: Date.parse(r.at), read: r.read }));
  }
  async dmRead(id: number, from: number) { await this.one(this.sb.from('messages').update({ read: true }).eq('to_id', id).eq('from_id', from).eq('read', false)); }
  async report(by: string, target: string, kind: string, text: string) { await this.one(this.sb.from('reports').insert({ by_name: by, target, kind, text })); }
  async setRank(id: number, rank: number) { await this.one(this.sb.from('players').update({ rank, mod: rank >= 2 }).eq('id', id)); }
  async byName(name: string) { const d = await this.one(this.sb.from('players').select('*').ilike('name', name.replace(/[%_\\]/g, '')).maybeSingle()); return d ? rowFrom(d) : null; }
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
    const r: PlayerRow = { id: ++this.seq, name: p.name, email: p.email, passHash: p.passHash, crowns: START_CROWNS, mod: false, rank: 1, char: p.char, skins: { ...DEF_SKINS }, fx: [], fxOn: null, unlocked: [], ballBoost: 0, wins: { ...DEF_WINS }, matches: 0, scoreAll: 0, scoreWeek: 0, weekKey: null, best: 0, save: {} };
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
  private wp = new Map<string, number>(); private fr: { from: number; to: number; status: 'pending' | 'ok' }[] = []; private dms: DM[] = []; private dmSeq = 0;
  async weekTop(week: string, n: number) { return [...this.players.values()].filter(p => p.weekKey === week && p.scoreWeek > 0).sort((a, b) => b.scoreWeek - a.scoreWeek || a.id - b.id).slice(0, n).map(p => ({ id: p.id, score: p.scoreWeek })); }
  async weekPaid(week: string) { return [...this.wp.keys()].some(k => k.startsWith(week + ':')); }
  async weekPrize(week: string, place: number, id: number, _score: number, crowns: number) { const k = week + ':' + place; if (this.wp.has(k)) return false; this.wp.set(k, id); await this.award(id, crowns, 'week_prize', 'week:' + week); return true; }
  async friends(id: number) {
    return this.fr.filter(f => f.from === id || f.to === id).map(f => { const o = f.from === id ? f.to : f.from, p = this.players.get(o)!;
      return { id: o, name: p.name, char: p.char, skin: p.skins[p.char] ?? 'perus', status: f.status === 'ok' ? 'ok' : f.from === id ? 'out' : 'in', unread: this.dms.filter(d => d.to === id && d.from === o && !d.read).length } as Friend; });
  }
  async friendAsk(from: number, to: number) {
    const back = this.fr.find(f => f.from === to && f.to === from); if (back) { if (back.status === 'ok') return 'exists' as const; back.status = 'ok'; return 'accepted' as const; }
    if (this.fr.some(f => f.from === from && f.to === to)) return 'exists' as const; this.fr.push({ from, to, status: 'pending' }); return 'sent' as const;
  }
  async friendAccept(id: number, from: number) { const f = this.fr.find(x => x.from === from && x.to === id && x.status === 'pending'); if (!f) return false; f.status = 'ok'; return true; }
  async friendDel(a: number, b: number) { this.fr = this.fr.filter(f => !((f.from === a && f.to === b) || (f.from === b && f.to === a))); }
  async dmAdd(from: number, to: number, text: string) { const d = { id: ++this.dmSeq, from, to, text, at: Date.now(), read: false }; this.dms.push(d); return d; }
  async dmList(a: number, b: number, n: number) { return this.dms.filter(d => (d.from === a && d.to === b) || (d.from === b && d.to === a)).slice(-n); }
  async dmRead(id: number, from: number) { for (const d of this.dms) if (d.to === id && d.from === from) d.read = true; }
  async report(by: string, target: string, kind: string, text: string) { console.log('[report]', by, '->', target, kind, text); }
  async byName(name: string) { return [...this.players.values()].find(p => p.name.toLowerCase() === name.toLowerCase()) ?? null; }
  /** tests only: set a player's weekly score */
  setWeek(id: number, week: string, score: number) { const p = this.players.get(id); if (p) { p.weekKey = week; p.scoreWeek = score; } }
  /** tests only: make someone a moderator */
  setMod(id: number) { void this.setRank(id, 3); }
  async setRank(id: number, rank: number) { const p = this.players.get(id); if (p) { p.rank = rank; p.mod = rank >= 2; } }
}

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
export const store: Store = url && key ? new SupabaseStore(createClient(url, key, { auth: { persistSession: false } })) : new MemoryStore();
export const memoryStore = store instanceof MemoryStore ? store : null;
export function profileOf(r: PlayerRow): Profile { const { passHash: _p, ...rest } = r; return rest; }
