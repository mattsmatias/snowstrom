// Item ownership registry (Rare Market stage 1). One row per copy: who owns it and where it is.
// SupabaseItems in production calls the functions in supabase/migrations/006_items.sql; MemoryItems has the same
// rules for local tests and runs. Errors are thrown as short codes:
//   no_item, not_released, edition_full, not_owner, item_busy, item_removed, no_player, same_owner, bad_kind,
//   edition_fixed, rarity_fixed, release_fixed, exists, bad_def
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { store } from './store.js';

export type Rarity = 'common' | 'rare' | 'ltd';
export type Place = 'inventory' | 'room' | 'listing' | 'removed';
export interface ItemDef {
  id: string; name: string; rarity: Rarity; releasedAt: string | null; releasePrice: number | null;
  maxEdition: number | null; issued: number; refPrice: number | null; refQty: number | null;
}
export interface ItemCopy {
  id: number; def: string; serial: number | null; owner: number; location: Place;
  room: string | null; x: number | null; y: number | null; rot: number | null; removedAt: string | null;
}
export interface ItemStats {
  def: string; name: string; rarity: Exclude<Rarity, 'common'>; releasedAt: string | null; releasePrice: number | null; maxEdition: number | null;
  issued: number; circulating: number; removed: number; owners: number; onSale: number; inRooms: number; topHolder: number;
}
export interface OwnerChange { from: number | null; to: number | null; kind: 'issue' | 'gift' | 'admin' | 'trade' | 'remove'; price: number | null; at: string }

export interface ItemStore {
  /** a new item type (not released yet) */
  define(d: { id: string; name: string; rarity: Rarity; releasePrice?: number; maxEdition?: number; refPrice?: number; refQty?: number }, actor: string): Promise<void>;
  /** release: from now on copies can be issued; the release time is fixed */
  release(id: string, actor: string): Promise<void>;
  def(id: string): Promise<ItemDef | null>;
  defs(): Promise<ItemDef[]>;
  /** one new copy to a player; LTD gets the next serial. Same ref again = the same copy */
  issue(def: string, owner: number, ref: string, actor: string): Promise<{ id: number; serial: number | null }>;
  /** gift / admin move, only from the inventory. null = this ref was already done */
  transfer(id: number, from: number, to: number, kind: 'gift' | 'admin', ref: string, actor: string): Promise<boolean | null>;
  place(id: number, owner: number, room: string, x: number, y: number, rot: number): Promise<boolean>;
  pickup(id: number, owner: number): Promise<boolean>;
  /** removed for good (admin); the serial is never used again. null = ref already done */
  remove(id: number, reason: string, ref: string, actor: string): Promise<boolean | null>;
  copy(id: number): Promise<ItemCopy | null>;
  /** a player's copies (also those in rooms or for sale), not removed ones */
  owned(owner: number): Promise<ItemCopy[]>;
  inRoom(room: string): Promise<ItemCopy[]>;
  /** registry numbers per RARE/LTD type (COMMON is never included) */
  stats(def?: string): Promise<ItemStats[]>;
  history(id: number): Promise<OwnerChange[]>;
}

const CODES = ['no_item', 'not_released', 'edition_full', 'not_owner', 'item_busy', 'item_removed', 'no_player', 'same_owner', 'bad_kind',
  'edition_fixed', 'rarity_fixed', 'release_fixed', 'issued_never_drops', 'bad_serial'];
const code = (msg: string) => CODES.find(c => msg.includes(c)) ?? (/duplicate key/.test(msg) ? 'exists' : /violates check/.test(msg) ? 'bad_def' : msg);
const ID_RE = /^[a-z0-9_]{2,40}$/;
function checkDef(d: { id: string; name: string; rarity: Rarity; maxEdition?: number }) {
  if (!ID_RE.test(d.id) || !d.name || d.name.length > 60 || !['common', 'rare', 'ltd'].includes(d.rarity)) throw new Error('bad_def');
  if ((d.rarity === 'ltd') !== (d.maxEdition !== undefined && d.maxEdition !== null)) throw new Error('bad_def');
  if (d.maxEdition !== undefined && (!Number.isInteger(d.maxEdition) || d.maxEdition < 1)) throw new Error('bad_def');
}

// ---------------- production ----------------
const defFrom = (r: any): ItemDef => ({ id: r.id, name: r.name, rarity: r.rarity, releasedAt: r.released_at, releasePrice: r.release_price, maxEdition: r.max_edition, issued: r.issued, refPrice: r.ref_price, refQty: r.ref_qty });
const copyFrom = (r: any): ItemCopy => ({ id: Number(r.id), def: r.def_id, serial: r.serial, owner: Number(r.owner_id), location: r.location, room: r.room, x: r.x, y: r.y, rot: r.rot, removedAt: r.removed_at });
const statFrom = (r: any): ItemStats => ({ def: r.def_id, name: r.name, rarity: r.rarity, releasedAt: r.released_at, releasePrice: r.release_price, maxEdition: r.max_edition, issued: Number(r.issued),
  circulating: Number(r.circulating), removed: Number(r.removed), owners: Number(r.owners), onSale: Number(r.on_sale), inRooms: Number(r.in_rooms), topHolder: Number(r.top_holder) });
class SupabaseItems implements ItemStore {
  constructor(private sb: SupabaseClient) {}
  private async one(q: PromiseLike<{ data: any; error: any }>) { const { data, error } = await q; if (error) throw new Error(code(error.message)); return data; }
  async define(d: Parameters<ItemStore['define']>[0], actor: string) {
    checkDef(d);
    await this.one(this.sb.rpc('item_define', { p_id: d.id, p_name: d.name, p_rarity: d.rarity, p_release_price: d.releasePrice ?? null, p_max: d.maxEdition ?? null, p_ref_price: d.refPrice ?? null, p_ref_qty: d.refQty ?? null, p_actor: actor }));
  }
  async release(id: string, actor: string) { await this.one(this.sb.rpc('item_release', { p_id: id, p_actor: actor })); }
  async def(id: string) { const d = await this.one(this.sb.from('item_definitions').select('*').eq('id', id).maybeSingle()); return d ? defFrom(d) : null; }
  async defs() { return ((await this.one(this.sb.from('item_definitions').select('*').order('created_at'))) ?? []).map(defFrom); }
  async issue(def: string, owner: number, ref: string, actor: string) { const r = await this.one(this.sb.rpc('item_issue', { p_def: def, p_owner: owner, p_ref: ref, p_actor: actor })); return { id: Number(r.id), serial: r.serial ?? null }; }
  async transfer(id: number, from: number, to: number, kind: 'gift' | 'admin', ref: string, actor: string) { return await this.one(this.sb.rpc('item_transfer', { p_item: id, p_from: from, p_to: to, p_kind: kind, p_ref: ref, p_actor: actor })) as boolean | null; }
  async place(id: number, owner: number, room: string, x: number, y: number, rot: number) { return await this.one(this.sb.rpc('item_place', { p_item: id, p_owner: owner, p_room: room, p_x: x, p_y: y, p_rot: rot })) as boolean; }
  async pickup(id: number, owner: number) { return await this.one(this.sb.rpc('item_pickup', { p_item: id, p_owner: owner })) as boolean; }
  async remove(id: number, reason: string, ref: string, actor: string) { return await this.one(this.sb.rpc('item_remove', { p_item: id, p_reason: reason, p_ref: ref, p_actor: actor })) as boolean | null; }
  async copy(id: number) { const d = await this.one(this.sb.from('item_instances').select('*').eq('id', id).maybeSingle()); return d ? copyFrom(d) : null; }
  async owned(owner: number) { return ((await this.one(this.sb.from('item_instances').select('*').eq('owner_id', owner).neq('location', 'removed').order('id'))) ?? []).map(copyFrom); }
  async inRoom(room: string) { return ((await this.one(this.sb.from('item_instances').select('*').eq('location', 'room').eq('room', room).order('id'))) ?? []).map(copyFrom); }
  async stats(def?: string) { let q = this.sb.from('item_stats').select('*'); if (def) q = q.eq('def_id', def); return ((await this.one(q)) ?? []).map(statFrom); }
  async history(id: number) { return ((await this.one(this.sb.from('item_ownership_history').select('from_id,to_id,kind,price,at').eq('instance_id', id).order('id'))) ?? [])
    .map((r: any) => ({ from: r.from_id === null ? null : Number(r.from_id), to: r.to_id === null ? null : Number(r.to_id), kind: r.kind, price: r.price, at: r.at })); }
}

// ---------------- local (tests, dev): same rules in memory ----------------
export class MemoryItems implements ItemStore {
  private defsM = new Map<string, ItemDef>(); private copies = new Map<number, ItemCopy>(); private seq = 0;
  private hist: (OwnerChange & { copy: number; ref: string })[] = []; readonly audit: { action: string; actor: string; def?: string; copy?: number; detail?: unknown }[] = [];
  constructor(private playerExists: (id: number) => Promise<boolean>) {}
  async define(d: Parameters<ItemStore['define']>[0], actor: string) {
    checkDef(d); if (this.defsM.has(d.id)) throw new Error('exists');
    this.defsM.set(d.id, { id: d.id, name: d.name, rarity: d.rarity, releasedAt: null, releasePrice: d.releasePrice ?? null, maxEdition: d.maxEdition ?? null, issued: 0, refPrice: d.refPrice ?? null, refQty: d.refQty ?? null });
    this.audit.push({ action: 'define', actor, def: d.id });
  }
  async release(id: string, actor: string) {
    const d = this.defsM.get(id); if (!d) throw new Error('no_item'); if (d.releasedAt) throw new Error('release_fixed');
    d.releasedAt = new Date().toISOString(); this.audit.push({ action: 'release', actor, def: id });
  }
  async def(id: string) { const d = this.defsM.get(id); return d ? { ...d } : null; }
  async defs() { return [...this.defsM.values()].map(d => ({ ...d })); }
  async issue(def: string, owner: number, ref: string, actor: string) {
    const h = this.hist.find(x => x.ref === ref && x.kind === 'issue'); if (h) { const c = this.copies.get(h.copy)!; return { id: c.id, serial: c.serial }; }
    const d = this.defsM.get(def); if (!d) throw new Error('no_item');
    if (!d.releasedAt) throw new Error('not_released');
    if (!(await this.playerExists(owner))) throw new Error('no_player');
    // (no await from here on: the checks and the change happen together, like the database's row lock)
    if (this.hist.some(x => x.ref === ref && x.kind === 'issue')) { const c = this.copies.get(this.hist.find(x => x.ref === ref)!.copy)!; return { id: c.id, serial: c.serial }; }
    if (d.maxEdition !== null && d.issued >= d.maxEdition) throw new Error('edition_full');
    d.issued++; const c: ItemCopy = { id: ++this.seq, def, serial: d.rarity === 'ltd' ? d.issued : null, owner, location: 'inventory', room: null, x: null, y: null, rot: null, removedAt: null };
    this.copies.set(c.id, c); this.hist.push({ copy: c.id, from: null, to: owner, kind: 'issue', price: null, at: new Date().toISOString(), ref });
    this.audit.push({ action: 'issue', actor, def, copy: c.id, detail: { serial: c.serial, ref } });
    return { id: c.id, serial: c.serial };
  }
  private get(id: number) { const c = this.copies.get(id); if (!c) throw new Error('no_item'); if (c.location === 'removed') throw new Error('item_removed'); return c; }
  async transfer(id: number, from: number, to: number, kind: 'gift' | 'admin', ref: string, actor: string) {
    if (kind !== 'gift' && kind !== 'admin') throw new Error('bad_kind');
    if (this.hist.some(x => x.ref === ref)) return null;
    const exists = await this.playerExists(to);
    if (this.hist.some(x => x.ref === ref)) return null;
    const c = this.get(id); if (c.owner !== from) throw new Error('not_owner'); if (c.location !== 'inventory') throw new Error('item_busy');
    if (to === from) throw new Error('same_owner'); if (!exists) throw new Error('no_player');
    c.owner = to; this.hist.push({ copy: id, from, to, kind, price: null, at: new Date().toISOString(), ref });
    this.audit.push({ action: 'transfer_' + kind, actor, def: c.def, copy: id, detail: { from, to, ref } }); return true;
  }
  async place(id: number, owner: number, room: string, x: number, y: number, rot: number) {
    const c = this.get(id); if (c.owner !== owner) throw new Error('not_owner'); if (c.location !== 'inventory' && c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'room', room, x, y, rot: rot ?? 0 }); return true;
  }
  async pickup(id: number, owner: number) {
    const c = this.get(id); if (c.owner !== owner) throw new Error('not_owner'); if (c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'inventory', room: null, x: null, y: null, rot: null }); return true;
  }
  async remove(id: number, reason: string, ref: string, actor: string) {
    if (this.hist.some(x => x.ref === ref)) return null;
    const c = this.get(id); const was = c.location;
    Object.assign(c, { location: 'removed', room: null, x: null, y: null, rot: null, removedAt: new Date().toISOString() });
    this.hist.push({ copy: id, from: c.owner, to: null, kind: 'remove', price: null, at: c.removedAt!, ref });
    this.audit.push({ action: 'remove', actor, def: c.def, copy: id, detail: { reason, ref, was } }); return true;
  }
  async copy(id: number) { const c = this.copies.get(id); return c ? { ...c } : null; }
  async owned(owner: number) { return [...this.copies.values()].filter(c => c.owner === owner && c.location !== 'removed').map(c => ({ ...c })); }
  async inRoom(room: string) { return [...this.copies.values()].filter(c => c.location === 'room' && c.room === room).map(c => ({ ...c })); }
  async stats(def?: string) {
    return [...this.defsM.values()].filter(d => d.rarity !== 'common' && (!def || d.id === def)).map(d => {
      const all = [...this.copies.values()].filter(c => c.def === d.id), live = all.filter(c => c.location !== 'removed');
      const per = new Map<number, number>(); for (const c of live) per.set(c.owner, (per.get(c.owner) ?? 0) + 1);
      return { def: d.id, name: d.name, rarity: d.rarity as 'rare' | 'ltd', releasedAt: d.releasedAt, releasePrice: d.releasePrice, maxEdition: d.maxEdition, issued: d.issued,
        circulating: live.length, removed: all.length - live.length, owners: per.size, onSale: live.filter(c => c.location === 'listing').length,
        inRooms: live.filter(c => c.location === 'room').length, topHolder: Math.max(0, ...per.values()) };
    });
  }
  async history(id: number) { return this.hist.filter(h => h.copy === id).map(({ copy: _c, ref: _r, ...h }) => h); }
}

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
export const items: ItemStore = url && key ? new SupabaseItems(createClient(url, key, { auth: { persistSession: false } })) : new MemoryItems(async id => !!(await store.byId(id)));
