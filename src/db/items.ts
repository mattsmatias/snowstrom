// Pixeltown item ownership registry (Rare Market stage 1 / 1.1). One row per copy: who owns it and where it is.
// Pixeltown's economy is separate from Snowstorm: it lives in the database schema "pixel" and never touches
// Snowstorm's crowns. SupabaseItems calls the functions in supabase/migrations/006_items.sql; MemoryItems has the
// same rules for local runs and tests. Errors are thrown as short codes:
//   no_item, not_released, edition_full, not_owner, item_busy, item_removed, no_player, same_owner, no_permission,
//   reason_required, edition_fixed, rarity_fixed, release_fixed, released_fixed, exists, bad_def, ref_used
// Admin actions take the admin's player id and a reason; each needs its own permission (Perm).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { store } from './store.js';

export type Rarity = 'common' | 'rare' | 'ltd';
export type Place = 'inventory' | 'room' | 'listing' | 'removed';
export type Perm = 'item_define' | 'item_release' | 'item_issue' | 'item_transfer' | 'item_remove' | 'audit_read' | 'staff_admin';
export const PERMS: Perm[] = ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin'];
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
  issued: number; unissued: number | null; circulating: number; removed: number; owners: number; onSale: number; inRooms: number; topHolder: number;
}
export interface OwnerChange { from: number | null; to: number | null; kind: 'issue' | 'gift' | 'admin' | 'trade' | 'remove'; price: number | null; at: string }
export interface AuditRow { id: number; at: string; actorId: number | null; actorName: string; action: string; reason: string | null; def: string | null; copy: number | null; player: number | null; old: unknown; new: unknown; ref: string | null }
export interface DefInput { id: string; name: string; rarity: Rarity; releasePrice?: number | null; maxEdition?: number | null; refPrice?: number | null; refQty?: number | null }

export interface ItemStore {
  // admin (each needs a permission and a reason)
  grant(actor: number, reason: string, player: number, perm: Perm): Promise<boolean>;
  revoke(actor: number, reason: string, player: number, perm: Perm): Promise<boolean>;
  define(actor: number, reason: string, d: DefInput): Promise<void>;
  /** change a type that is not released yet */
  updateDraft(actor: number, reason: string, d: Omit<DefInput, 'rarity'>): Promise<void>;
  /** release: copies can be issued from now on; the type and an LTD's edition are locked for good */
  release(actor: number, reason: string, id: string): Promise<void>;
  issue(actor: number, reason: string, def: string, owner: number, ref: string): Promise<{ id: number; serial: number | null }>;
  adminTransfer(actor: number, reason: string, id: number, from: number, to: number, ref: string): Promise<boolean | null>;
  remove(actor: number, reason: string, id: number, ref: string): Promise<boolean | null>;
  auditRead(actor: number, limit?: number): Promise<AuditRow[]>;
  // player actions (the server knows who the player is)
  gift(id: number, from: number, to: number, ref: string): Promise<boolean | null>;
  place(id: number, owner: number, room: string, x: number, y: number, rot: number): Promise<boolean>;
  pickup(id: number, owner: number): Promise<boolean>;
  // reading
  perms(player: number): Promise<Perm[]>;
  def(id: string): Promise<ItemDef | null>;
  defs(): Promise<ItemDef[]>;
  copy(id: number): Promise<ItemCopy | null>;
  owned(owner: number): Promise<ItemCopy[]>;
  inRoom(room: string): Promise<ItemCopy[]>;
  stats(def?: string): Promise<ItemStats[]>;
  history(id: number): Promise<OwnerChange[]>;
}

const CODES = ['no_item', 'not_released', 'edition_full', 'not_owner', 'item_busy', 'item_removed', 'no_player', 'same_owner', 'no_permission',
  'reason_required', 'edition_fixed', 'rarity_fixed', 'release_fixed', 'released_fixed', 'issued_never_drops', 'bad_serial', 'ref_used', 'exists', 'bad_def'];
export const errCode = (msg: string) => CODES.find(c => msg.includes(c)) ?? msg;

// ---------------- production (Supabase: schema "pixel" must be in the API's exposed schemas) ----------------
const defFrom = (r: any): ItemDef => ({ id: r.id, name: r.name, rarity: r.rarity, releasedAt: r.released_at, releasePrice: r.release_price, maxEdition: r.max_edition, issued: Number(r.issued), refPrice: r.ref_price, refQty: r.ref_qty });
const copyFrom = (r: any): ItemCopy => ({ id: Number(r.id), def: r.def_id, serial: r.serial, owner: Number(r.owner_id), location: r.location, room: r.room, x: r.x, y: r.y, rot: r.rot, removedAt: r.removed_at });
const n = (v: any) => (v === null || v === undefined ? null : Number(v));
const statFrom = (r: any): ItemStats => ({ def: r.def_id, name: r.name, rarity: r.rarity, releasedAt: r.released_at, releasePrice: r.release_price, maxEdition: r.max_edition, issued: Number(r.issued),
  unissued: n(r.unissued), circulating: Number(r.circulating), removed: Number(r.removed), owners: Number(r.owners), onSale: Number(r.on_sale), inRooms: Number(r.in_rooms), topHolder: Number(r.top_holder) });
const auditFrom = (r: any): AuditRow => ({ id: Number(r.id), at: r.at, actorId: n(r.actor_id), actorName: r.actor_name, action: r.action, reason: r.reason, def: r.def_id, copy: n(r.instance_id), player: n(r.player_id), old: r.old, new: r.new, ref: r.ref });
export class SupabaseItems implements ItemStore {
  private px;
  constructor(sb: SupabaseClient) { this.px = sb.schema('pixel'); }
  private async one(q: PromiseLike<{ data: any; error: any }>) { const { data, error } = await q; if (error) throw new Error(errCode(String(error.message))); return data; }
  private rpc(fn: string, args: Record<string, unknown>) { return this.one(this.px.rpc(fn, args)); }
  async grant(actor: number, reason: string, player: number, perm: Perm) { return await this.rpc('staff_grant', { p_actor: actor, p_reason: reason, p_player: player, p_perm: perm }) as boolean; }
  async revoke(actor: number, reason: string, player: number, perm: Perm) { return await this.rpc('staff_revoke', { p_actor: actor, p_reason: reason, p_player: player, p_perm: perm }) as boolean; }
  async define(actor: number, reason: string, d: DefInput) {
    await this.rpc('item_define', { p_actor: actor, p_reason: reason, p_id: d.id, p_name: d.name, p_rarity: d.rarity, p_release_price: d.releasePrice ?? null, p_max: d.maxEdition ?? null, p_ref_price: d.refPrice ?? null, p_ref_qty: d.refQty ?? null });
  }
  async updateDraft(actor: number, reason: string, d: Omit<DefInput, 'rarity'>) {
    await this.rpc('item_update_draft', { p_actor: actor, p_reason: reason, p_id: d.id, p_name: d.name, p_release_price: d.releasePrice ?? null, p_max: d.maxEdition ?? null, p_ref_price: d.refPrice ?? null, p_ref_qty: d.refQty ?? null });
  }
  async release(actor: number, reason: string, id: string) { await this.rpc('item_release', { p_actor: actor, p_reason: reason, p_id: id }); }
  async issue(actor: number, reason: string, def: string, owner: number, ref: string) { const r = await this.rpc('item_issue', { p_actor: actor, p_reason: reason, p_def: def, p_owner: owner, p_ref: ref }); return { id: Number(r.id), serial: r.serial ?? null }; }
  async adminTransfer(actor: number, reason: string, id: number, from: number, to: number, ref: string) { return await this.rpc('item_admin_transfer', { p_actor: actor, p_reason: reason, p_item: id, p_from: from, p_to: to, p_ref: ref }) as boolean | null; }
  async remove(actor: number, reason: string, id: number, ref: string) { return await this.rpc('item_remove', { p_actor: actor, p_reason: reason, p_item: id, p_ref: ref }) as boolean | null; }
  async auditRead(actor: number, limit = 100) { return ((await this.rpc('audit_read', { p_actor: actor, p_limit: limit })) ?? []).map(auditFrom); }
  async gift(id: number, from: number, to: number, ref: string) { return await this.rpc('item_gift', { p_item: id, p_from: from, p_to: to, p_ref: ref }) as boolean | null; }
  async place(id: number, owner: number, room: string, x: number, y: number, rot: number) { return await this.rpc('item_place', { p_item: id, p_owner: owner, p_room: room, p_x: x, p_y: y, p_rot: rot }) as boolean; }
  async pickup(id: number, owner: number) { return await this.rpc('item_pickup', { p_item: id, p_owner: owner }) as boolean; }
  async perms(player: number) { return ((await this.one(this.px.from('staff_permissions').select('perm').eq('player_id', player))) ?? []).map((r: any) => r.perm as Perm); }
  async def(id: string) { const d = await this.one(this.px.from('item_definitions').select('*').eq('id', id).maybeSingle()); return d ? defFrom(d) : null; }
  async defs() { return ((await this.one(this.px.from('item_definitions').select('*').order('created_at'))) ?? []).map(defFrom); }
  async copy(id: number) { const d = await this.one(this.px.from('item_instances').select('*').eq('id', id).maybeSingle()); return d ? copyFrom(d) : null; }
  async owned(owner: number) { return ((await this.one(this.px.from('item_instances').select('*').eq('owner_id', owner).neq('location', 'removed').order('id'))) ?? []).map(copyFrom); }
  async inRoom(room: string) { return ((await this.one(this.px.from('item_instances').select('*').eq('location', 'room').eq('room', room).order('id'))) ?? []).map(copyFrom); }
  async stats(def?: string) { let q = this.px.from('item_stats').select('*'); if (def) q = q.eq('def_id', def); return ((await this.one(q)) ?? []).map(statFrom); }
  async history(id: number) { return ((await this.one(this.px.from('item_ownership_history').select('from_id,to_id,kind,price,at').eq('instance_id', id).order('id'))) ?? [])
    .map((r: any) => ({ from: n(r.from_id), to: n(r.to_id), kind: r.kind, price: r.price, at: r.at })); }
}

// ---------------- local (tests, dev): the same rules in memory ----------------
const ID_RE = /^[a-z0-9_]{2,40}$/;
function checkDef(d: Omit<DefInput, 'rarity'> & { rarity: Rarity }) {
  const pos = (v: unknown) => v === null || v === undefined || (Number.isInteger(v) && (v as number) > 0);
  if (!ID_RE.test(d.id) || !d.name || d.name.length > 60 || !['common', 'rare', 'ltd'].includes(d.rarity)) throw new Error('bad_def');
  if ((d.rarity === 'ltd') !== (d.maxEdition !== undefined && d.maxEdition !== null)) throw new Error('bad_def');
  if (!pos(d.maxEdition) || !pos(d.refPrice) || !pos(d.refQty) || (d.releasePrice != null && (!Number.isInteger(d.releasePrice) || d.releasePrice < 0))) throw new Error('bad_def');
}
export class MemoryItems implements ItemStore {
  private defsM = new Map<string, ItemDef>(); private copies = new Map<number, ItemCopy>(); private seq = 0; private auditSeq = 0;
  private hist: (OwnerChange & { copy: number; ref: string })[] = []; private staff = new Set<string>();
  readonly audit: AuditRow[] = [];
  constructor(private player: (id: number) => Promise<{ name: string } | null>) {}
  /** dev / tests only: what the database owner does by hand for the first admin */
  ownerGrant(player: number, perm: Perm) { this.staff.add(player + ':' + perm); }
  private async check(actor: number, perm: Perm, reason: string) {
    if (!reason || reason.trim().length < 3) throw new Error('reason_required');
    const p = await this.player(actor); if (!p || !this.staff.has(actor + ':' + perm)) throw new Error('no_permission'); return p.name;
  }
  private log(r: Omit<AuditRow, 'id' | 'at'>) { this.audit.push({ id: ++this.auditSeq, at: new Date().toISOString(), ...r }); }
  async grant(actor: number, reason: string, player: number, perm: Perm) {
    const name = await this.check(actor, 'staff_admin', reason); if (!(await this.player(player))) throw new Error('no_player');
    if (!PERMS.includes(perm)) throw new Error('bad_def');
    const k = player + ':' + perm; if (this.staff.has(k)) return false; this.staff.add(k);
    this.log({ actorId: actor, actorName: name, action: 'staff_grant', reason, def: null, copy: null, player, old: null, new: { perm }, ref: null }); return true;
  }
  async revoke(actor: number, reason: string, player: number, perm: Perm) {
    const name = await this.check(actor, 'staff_admin', reason); const k = player + ':' + perm; if (!this.staff.delete(k)) return false;
    this.log({ actorId: actor, actorName: name, action: 'staff_revoke', reason, def: null, copy: null, player, old: { perm }, new: null, ref: null }); return true;
  }
  async define(actor: number, reason: string, d: DefInput) {
    const name = await this.check(actor, 'item_define', reason); checkDef(d); if (this.defsM.has(d.id)) throw new Error('exists');
    const row: ItemDef = { id: d.id, name: d.name, rarity: d.rarity, releasedAt: null, releasePrice: d.releasePrice ?? null, maxEdition: d.maxEdition ?? null, issued: 0, refPrice: d.refPrice ?? null, refQty: d.refQty ?? null };
    this.defsM.set(d.id, row); this.log({ actorId: actor, actorName: name, action: 'define', reason, def: d.id, copy: null, player: null, old: null, new: { ...row }, ref: null });
  }
  async updateDraft(actor: number, reason: string, d: Omit<DefInput, 'rarity'>) {
    const name = await this.check(actor, 'item_define', reason); const o = this.defsM.get(d.id); if (!o) throw new Error('no_item');
    if (o.releasedAt) throw new Error('released_fixed'); checkDef({ ...d, rarity: o.rarity });
    const old = { ...o }; Object.assign(o, { name: d.name, releasePrice: d.releasePrice ?? null, maxEdition: d.maxEdition ?? null, refPrice: d.refPrice ?? null, refQty: d.refQty ?? null });
    this.log({ actorId: actor, actorName: name, action: 'update_draft', reason, def: d.id, copy: null, player: null, old, new: { ...o }, ref: null });
  }
  async release(actor: number, reason: string, id: string) {
    const name = await this.check(actor, 'item_release', reason);
    const d = this.defsM.get(id); if (!d) throw new Error('no_item'); if (d.releasedAt) throw new Error('release_fixed');
    const old = { ...d }; d.releasedAt = new Date().toISOString(); this.log({ actorId: actor, actorName: name, action: 'release', reason, def: id, copy: null, player: null, old, new: { ...d }, ref: null });
  }
  async issue(actor: number, reason: string, def: string, owner: number, ref: string) {
    const name = await this.check(actor, 'item_issue', reason); const ownerOk = !!(await this.player(owner));
    // no await from here on: check and change happen together, like the database's row lock
    const d = this.defsM.get(def); if (!d) throw new Error('no_item');
    const h = this.hist.find(x => x.ref === ref);
    if (h) { const c = this.copies.get(h.copy)!; if (h.kind === 'issue' && h.to === owner && c.def === def) return { id: c.id, serial: c.serial }; throw new Error('ref_used'); }
    if (!d.releasedAt) throw new Error('not_released'); if (!ownerOk) throw new Error('no_player');
    if (d.maxEdition !== null && d.issued >= d.maxEdition) throw new Error('edition_full');
    d.issued++; const c: ItemCopy = { id: ++this.seq, def, serial: d.rarity === 'ltd' ? d.issued : null, owner, location: 'inventory', room: null, x: null, y: null, rot: null, removedAt: null };
    this.copies.set(c.id, c); this.hist.push({ copy: c.id, from: null, to: owner, kind: 'issue', price: null, at: new Date().toISOString(), ref });
    this.log({ actorId: actor, actorName: name, action: 'issue', reason, def, copy: c.id, player: owner, old: null, new: { serial: c.serial, owner, issued: d.issued }, ref });
    return { id: c.id, serial: c.serial };
  }
  private get(id: number) { const c = this.copies.get(id); if (!c) throw new Error('no_item'); if (c.location === 'removed') throw new Error('item_removed'); return c; }
  private async move(id: number, from: number, to: number, kind: 'gift' | 'admin', ref: string, actor: number, actorName: string, reason: string | null) {
    const toOk = !!(await this.player(to));
    if (this.hist.some(x => x.ref === ref)) return null;
    const c = this.get(id); if (c.owner !== from) throw new Error('not_owner'); if (c.location !== 'inventory') throw new Error('item_busy');
    if (to === from) throw new Error('same_owner'); if (!toOk) throw new Error('no_player');
    c.owner = to; this.hist.push({ copy: id, from, to, kind, price: null, at: new Date().toISOString(), ref });
    this.log({ actorId: actor, actorName, action: kind === 'admin' ? 'transfer' : 'gift', reason, def: c.def, copy: id, player: to, old: { owner: from }, new: { owner: to }, ref }); return true;
  }
  async adminTransfer(actor: number, reason: string, id: number, from: number, to: number, ref: string) { const name = await this.check(actor, 'item_transfer', reason); return this.move(id, from, to, 'admin', ref, actor, name, reason); }
  async gift(id: number, from: number, to: number, ref: string) { const p = await this.player(from); return this.move(id, from, to, 'gift', ref, from, p?.name ?? '?', null); }
  async remove(actor: number, reason: string, id: number, ref: string) {
    const name = await this.check(actor, 'item_remove', reason);
    if (this.hist.some(x => x.ref === ref)) return null;
    const c = this.get(id); const old = { location: c.location, room: c.room };
    Object.assign(c, { location: 'removed', room: null, x: null, y: null, rot: null, removedAt: new Date().toISOString() });
    this.hist.push({ copy: id, from: c.owner, to: null, kind: 'remove', price: null, at: c.removedAt!, ref });
    this.log({ actorId: actor, actorName: name, action: 'remove', reason, def: c.def, copy: id, player: c.owner, old, new: { location: 'removed' }, ref }); return true;
  }
  async auditRead(actor: number, limit = 100) {
    if (!this.staff.has(actor + ':audit_read')) throw new Error('no_permission');
    return this.audit.slice(-Math.min(Math.max(limit, 1), 1000)).reverse().map(r => ({ ...r }));
  }
  async place(id: number, owner: number, room: string, x: number, y: number, rot: number) {
    const c = this.get(id); if (c.owner !== owner) throw new Error('not_owner'); if (c.location !== 'inventory' && c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'room', room, x, y, rot: rot ?? 0 }); return true;
  }
  async pickup(id: number, owner: number) {
    const c = this.get(id); if (c.owner !== owner) throw new Error('not_owner'); if (c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'inventory', room: null, x: null, y: null, rot: null }); return true;
  }
  async perms(player: number) { return PERMS.filter(p => this.staff.has(player + ':' + p)); }
  async def(id: string) { const d = this.defsM.get(id); return d ? { ...d } : null; }
  async defs() { return [...this.defsM.values()].map(d => ({ ...d })); }
  async copy(id: number) { const c = this.copies.get(id); return c ? { ...c } : null; }
  async owned(owner: number) { return [...this.copies.values()].filter(c => c.owner === owner && c.location !== 'removed').map(c => ({ ...c })); }
  async inRoom(room: string) { return [...this.copies.values()].filter(c => c.location === 'room' && c.room === room).map(c => ({ ...c })); }
  async stats(def?: string) {
    return [...this.defsM.values()].filter(d => d.rarity !== 'common' && (!def || d.id === def)).map(d => {
      const all = [...this.copies.values()].filter(c => c.def === d.id), live = all.filter(c => c.location !== 'removed');
      const per = new Map<number, number>(); for (const c of live) per.set(c.owner, (per.get(c.owner) ?? 0) + 1);
      return { def: d.id, name: d.name, rarity: d.rarity as 'rare' | 'ltd', releasedAt: d.releasedAt, releasePrice: d.releasePrice, maxEdition: d.maxEdition, issued: d.issued,
        unissued: d.maxEdition === null ? null : d.maxEdition - d.issued, circulating: live.length, removed: all.length - live.length, owners: per.size,
        onSale: live.filter(c => c.location === 'listing').length, inRooms: live.filter(c => c.location === 'room').length, topHolder: Math.max(0, ...per.values()) };
    });
  }
  async history(id: number) { return this.hist.filter(h => h.copy === id).map(({ copy: _c, ref: _r, ...h }) => h); }
}

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
export const items: ItemStore = url && key ? new SupabaseItems(createClient(url, key, { auth: { persistSession: false } })) : new MemoryItems(async id => { const p = await store.byId(id); return p ? { name: p.name } : null; });
