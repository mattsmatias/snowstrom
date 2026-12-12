// Pixeltown's player accounts, friends, messages and moderation. One interface, two backends:
// SupabaseStore in production (SUPABASE_URL + SUPABASE_SERVICE_KEY), MemoryStore for local tests (same rules).
// Snowstorm (crowns, heroes, effects, matches, scores, weekly prizes) has been removed: nothing here reads or writes
// those columns or tables any more, so the database can drop them (supabase/migrations/007_remove_snowstorm.sql).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface Profile {
  id: number; name: string; email: string; mod: boolean; rank: number;   // rank: 1 player, 2 moderator, 3 admin (mod = rank >= 2)
  save: Record<string, unknown>;                                           // non-valuable settings, e.g. the Pixeltown motto (pxMotto)
}
export interface PlayerRow extends Profile { passHash: string }
export interface Friend { id: number; name: string; status: 'ok' | 'in' | 'out'; unread: number }   // in = they asked me, out = I asked them
export interface DM { id: number; from: number; to: number; text: string; at: number; read: boolean }
export interface Ban { name: string | null; ip: string | null; until: string | null }

export interface Store {
  readonly kind: 'supabase' | 'memory';
  byEmail(email: string): Promise<PlayerRow | null>;
  byId(id: number): Promise<PlayerRow | null>;
  byName(name: string): Promise<PlayerRow | null>;
  nameTaken(name: string): Promise<boolean>;
  create(p: { name: string; email: string; passHash: string }): Promise<PlayerRow>;
  sessionAdd(tokenHash: string, playerId: number, days: number): Promise<void>;
  sessionGet(tokenHash: string): Promise<number | null>;
  sessionDel(tokenHash: string): Promise<void>;
  setSave(id: number, save: Record<string, unknown>): Promise<void>;
  seen(id: number): Promise<void>;
  setRank(id: number, rank: number): Promise<void>;
  // moderation
  bans(): Promise<Ban[]>;
  banAdd(b: Ban & { by: string }): Promise<void>;
  banDel(name: string): Promise<void>;
  modLog(mod: string, action: string, target: string | null, detail: unknown): Promise<void>;
  layoutGet(key: string): Promise<Record<string, unknown> | null>;          // server switches (maintenance)
  layoutSet(key: string, L: Record<string, unknown>): Promise<void>;
  report(by: string, target: string, kind: string, text: string): Promise<void>;
  // friends + private messages
  friends(id: number): Promise<Friend[]>;
  friendAsk(from: number, to: number): Promise<'sent' | 'accepted' | 'exists'>;
  friendAccept(id: number, from: number): Promise<boolean>;
  friendDel(a: number, b: number): Promise<void>;
  dmAdd(from: number, to: number, text: string): Promise<DM>;
  dmList(a: number, b: number, n: number): Promise<DM[]>;
  dmRead(id: number, from: number): Promise<void>;
}

// ---------------- production ----------------
const PLAYER_COLS = 'id,name,email,pass_hash,rank,mod,save';
function rowFrom(r: any): PlayerRow {
  const rank = Number(r.rank ?? (r.mod ? 2 : 1));
  return { id: Number(r.id), name: r.name, email: r.email ?? '', rank, mod: rank >= 2, save: r.save ?? {}, passHash: r.pass_hash };
}
class SupabaseStore implements Store {
  readonly kind = 'supabase' as const;
  constructor(private sb: SupabaseClient) {}
  private async one(q: PromiseLike<{ data: any; error: any }>) { const { data, error } = await q; if (error) throw new Error(error.message); return data; }
  async byEmail(email: string) { const d = await this.one(this.sb.from('players').select(PLAYER_COLS).eq('email', email).maybeSingle()); return d ? rowFrom(d) : null; }
  async byId(id: number) { const d = await this.one(this.sb.from('players').select(PLAYER_COLS).eq('id', id).maybeSingle()); return d ? rowFrom(d) : null; }
  async byName(name: string) { const d = await this.one(this.sb.from('players').select(PLAYER_COLS).ilike('name', name.replace(/[%_\\]/g, '')).maybeSingle()); return d ? rowFrom(d) : null; }
  async nameTaken(name: string) { const d = await this.one(this.sb.from('players').select('id').eq('name', name).maybeSingle()); return !!d; }
  async create(p: { name: string; email: string; passHash: string }) {
    return rowFrom(await this.one(this.sb.from('players').insert({ name: p.name, email: p.email, pass_hash: p.passHash }).select(PLAYER_COLS).single()));
  }
  async sessionAdd(h: string, id: number, days: number) { await this.one(this.sb.from('sessions').insert({ token_hash: h, player_id: id, expires_at: new Date(Date.now() + days * 864e5).toISOString() })); }
  async sessionGet(h: string) { const d = await this.one(this.sb.from('sessions').select('player_id').eq('token_hash', h).gt('expires_at', new Date().toISOString()).maybeSingle()); return d ? Number(d.player_id) : null; }
  async sessionDel(h: string) { await this.one(this.sb.from('sessions').delete().eq('token_hash', h)); }
  async setSave(id: number, save: Record<string, unknown>) { await this.one(this.sb.from('players').update({ save }).eq('id', id)); }
  async seen(id: number) { await this.one(this.sb.from('players').update({ last_seen: new Date().toISOString() }).eq('id', id)); }
  async setRank(id: number, rank: number) { await this.one(this.sb.from('players').update({ rank, mod: rank >= 2 }).eq('id', id)); }
  async bans() { const d = await this.one(this.sb.from('bans').select('name,ip,until')); return (d ?? []) as Ban[]; }
  async banAdd(b: Ban & { by: string }) { await this.one(this.sb.from('bans').insert({ name: b.name, ip: b.ip, until: b.until, by_name: b.by })); }
  async banDel(name: string) { await this.one(this.sb.from('bans').delete().eq('name', name)); }
  async modLog(mod: string, action: string, target: string | null, detail: unknown) { await this.one(this.sb.from('mod_log').insert({ mod_name: mod, action, target, detail })); }
  async layoutGet(key: string) { const d = await this.one(this.sb.from('room_state').select('layout').eq('room', key).maybeSingle()); return d ? d.layout : null; }
  async layoutSet(key: string, L: Record<string, unknown>) { await this.one(this.sb.from('room_state').upsert({ room: key, layout: L, updated_at: new Date().toISOString() })); }
  async report(by: string, target: string, kind: string, text: string) { await this.one(this.sb.from('reports').insert({ by_name: by, target, kind, text })); }
  async friends(id: number) {
    const rows = ((await this.one(this.sb.from('friends').select('from_id,to_id,status').or(`from_id.eq.${id},to_id.eq.${id}`))) ?? []) as any[];
    if (!rows.length) return [];
    const ids = rows.map(r => r.from_id === id ? r.to_id : r.from_id);
    const ps = ((await this.one(this.sb.from('players').select('id,name').in('id', ids))) ?? []) as any[];
    const un = ((await this.one(this.sb.from('messages').select('from_id').eq('to_id', id).eq('read', false))) ?? []) as any[];
    return rows.map(r => { const o = r.from_id === id ? r.to_id : r.from_id, p = ps.find(x => x.id === o);
      return { id: o, name: p?.name ?? '?', status: r.status === 'ok' ? 'ok' : r.from_id === id ? 'out' : 'in', unread: un.filter(u => u.from_id === o).length } as Friend; });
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
}

// ---------------- local tests ----------------
class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private players = new Map<number, PlayerRow>(); private seq = 0; private sessions = new Map<string, { id: number; exp: number }>();
  private _bans: (Ban & { by: string })[] = []; private layouts = new Map<string, Record<string, unknown>>();
  private fr: { from: number; to: number; status: 'pending' | 'ok' }[] = []; private dms: DM[] = []; private dmSeq = 0;
  async byEmail(email: string) { return [...this.players.values()].find(p => p.email.toLowerCase() === email.toLowerCase()) ?? null; }
  async byId(id: number) { return this.players.get(id) ?? null; }
  async byName(name: string) { return [...this.players.values()].find(p => p.name.toLowerCase() === name.toLowerCase()) ?? null; }
  async nameTaken(name: string) { return [...this.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase()); }
  async create(p: { name: string; email: string; passHash: string }) {
    const r: PlayerRow = { id: ++this.seq, name: p.name, email: p.email, passHash: p.passHash, mod: false, rank: 1, save: {} };
    this.players.set(r.id, r); return r;
  }
  async sessionAdd(h: string, id: number, days: number) { this.sessions.set(h, { id, exp: Date.now() + days * 864e5 }); }
  async sessionGet(h: string) { const s = this.sessions.get(h); return s && s.exp > Date.now() ? s.id : null; }
  async sessionDel(h: string) { this.sessions.delete(h); }
  async setSave(id: number, save: Record<string, unknown>) { this.players.get(id)!.save = save; }
  async seen() { /* nothing */ }
  async setRank(id: number, rank: number) { const p = this.players.get(id); if (p) { p.rank = rank; p.mod = rank >= 2; } }
  /** tests only: make someone an admin */
  setMod(id: number) { void this.setRank(id, 3); }
  async bans() { return this._bans; }
  async banAdd(b: Ban & { by: string }) { this._bans.push(b); }
  async banDel(name: string) { this._bans = this._bans.filter(b => (b.name ?? '').toLowerCase() !== name.toLowerCase()); }
  async modLog(mod: string, action: string, target: string | null, detail: unknown) { console.log('[modlog]', mod, action, target ?? '', JSON.stringify(detail ?? {})); }
  async layoutGet(key: string) { return this.layouts.get(key) ?? null; }
  async layoutSet(key: string, L: Record<string, unknown>) { this.layouts.set(key, L); }
  async report(by: string, target: string, kind: string, text: string) { console.log('[report]', by, '->', target, kind, text); }
  async friends(id: number) {
    return this.fr.filter(f => f.from === id || f.to === id).map(f => { const o = f.from === id ? f.to : f.from, p = this.players.get(o)!;
      return { id: o, name: p.name, status: f.status === 'ok' ? 'ok' : f.from === id ? 'out' : 'in', unread: this.dms.filter(d => d.to === id && d.from === o && !d.read).length } as Friend; });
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
}

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
export const store: Store = url && key ? new SupabaseStore(createClient(url, key, { auth: { persistSession: false } })) : new MemoryStore();
export const memoryStore = store instanceof MemoryStore ? store : null;
export function profileOf(r: PlayerRow): Profile { const { passHash: _p, ...rest } = r; return rest; }
