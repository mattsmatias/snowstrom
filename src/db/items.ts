// Pixeltown item ownership registry (Rare Market stage 1 / 1.1 / 1.2). One row per copy: who owns it and where it is.
// Pixeltown's economy is separate from Snowstorm: it lives in the database schema "pixel", is reached with its own
// least-privilege database login (pixel_server, migration 007) and never touches Snowstorm's crowns.
// PgItems is production; MemoryItems has the same rules for local runs and tests. Errors are thrown as short codes:
//   no_item, not_released, edition_full, not_owner, item_busy, item_removed, no_player, same_owner, no_permission,
//   reason_required, edition_fixed, rarity_fixed, release_fixed, released_fixed, exists, bad_def, ref_used, bad_ref,
//   not_logged_in
//
// WHO acts is never a number from a packet: every action takes an Actor, and an Actor can only be made from the
// server's own logged-in Session (actorOf). Admin actions additionally need the actor's permission in the database.
import pg from 'pg';
import { store } from './store.js';
import { Session } from '../net/session.js';
import { securePgConfig } from './pgtls.js';

/** someone acting, as verified by the server's login session (not by anything the client sent) */
declare const ACTOR: unique symbol;
import { ValueBook, type ValueCard, type Brief, type TradeRow } from './value.js';
export type { ValueCard, Brief } from './value.js';
export interface Actor { readonly id: number; readonly name: string; readonly [ACTOR]: true }
/** the acting player of a logged-in session. Guests and sessions without a login cannot act. */
export function actorOf(s: Session): Actor {
  if (!(s instanceof Session) && process.env.PIXEL_TEST !== '1') throw new Error('not_logged_in');   // only real sessions (tests: PIXEL_TEST=1)
  const u = s.user; if (!u || u.guest || !Number.isInteger(u.id) || u.id <= 0) throw new Error('not_logged_in');
  return Object.freeze({ id: u.id, name: u.name }) as Actor;
}

export type Rarity = 'common' | 'rare' | 'ltd';
export type Place = 'inventory' | 'room' | 'listing' | 'removed';
export type Perm = 'item_define' | 'item_release' | 'item_issue' | 'item_transfer' | 'item_remove' | 'audit_read' | 'staff_admin' | 'market_review';
export const PERMS: Perm[] = ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin', 'market_review'];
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

export interface Listing { id: number; item: number; def: string; serial: number | null; seller: number; price: number; createdAt: string }
export interface Economy { startBalance: number; feePct: number; marketOn: boolean; maxPrice: number }
export interface Trade { listing: number; item: number; def: string; serial: number | null; seller: number; buyer: number; price: number; fee: number; at: string }
export interface Purchase { item: number; price: number; fee: number; balance: number }
export interface ItemStore {
  // admin (each needs a permission and a reason)
  grant(actor: Actor, reason: string, player: number, perm: Perm): Promise<boolean>;
  revoke(actor: Actor, reason: string, player: number, perm: Perm): Promise<boolean>;
  define(actor: Actor, reason: string, d: DefInput): Promise<void>;
  /** change a type that is not released yet */
  updateDraft(actor: Actor, reason: string, d: Omit<DefInput, 'rarity'>): Promise<void>;
  /** release: copies can be issued from now on; the type and an LTD's edition are locked for good */
  release(actor: Actor, reason: string, id: string): Promise<void>;
  issue(actor: Actor, reason: string, def: string, owner: number, ref: string): Promise<{ id: number; serial: number | null }>;
  adminTransfer(actor: Actor, reason: string, id: number, from: number, to: number, ref: string): Promise<boolean | null>;
  remove(actor: Actor, reason: string, id: number, ref: string): Promise<boolean | null>;
  auditRead(actor: Actor, limit?: number): Promise<AuditRow[]>;
  // player actions: the actor is the player (from the session); a ref is bound to actor + action + content
  gift(actor: Actor, id: number, to: number, ref: string): Promise<boolean | null>;
  place(actor: Actor, id: number, room: string, x: number, y: number, rot: number): Promise<boolean>;
  pickup(actor: Actor, id: number): Promise<boolean>;
  // reading
  perms(player: number): Promise<Perm[]>;
  def(id: string): Promise<ItemDef | null>;
  defs(): Promise<ItemDef[]>;
  copy(id: number): Promise<ItemCopy | null>;
  owned(owner: number): Promise<ItemCopy[]>;
  /** live copies of one type (admin tool) */
  copiesOf(def: string): Promise<ItemCopy[]>;
  inRoom(room: string): Promise<ItemCopy[]>;
  stats(def?: string): Promise<ItemStats[]>;
  history(id: number): Promise<OwnerChange[]>;
  // coins and market (010): coins() gives the start balance once and returns the balance
  coins(actor: Actor): Promise<number>;
  economy(): Promise<Economy>;
  listings(): Promise<Listing[]>;
  sell(actor: Actor, item: number, price: number, ref: string): Promise<number>;
  unsell(actor: Actor, listing: number): Promise<boolean>;
  /** buy; with price: only at that price (price_changed if the seller changed it) */
  buy(actor: Actor, listing: number, ref: string, price?: number): Promise<Purchase>;
  reprice(actor: Actor, listing: number, price: number): Promise<boolean>;
  /** finished sales of one item type, newest first (price, time) */
  salesOf(def: string, limit?: number): Promise<{ price: number; at: string }[]>;
  /** finished trades where the player was the seller or the buyer, newest first */
  trades(player: number, limit?: number): Promise<Trade[]>;
  // market value (013): RARE/LTD only, from accepted finished trades; recalculated and recorded on the server side
  value(def: string): Promise<ValueCard>;
  valueBrief(defs: string[]): Promise<Record<string, Brief>>;
  /** staff (market_review): mark a finished trade as a test or manipulation, so it is left out of the value */
  flagTrade(actor: Actor, reason: string, listing: number, kind: 'test' | 'manipulation'): Promise<boolean>;
  flags(actor: Actor, limit?: number): Promise<FlagRow[]>;
  /** latest finished trades of everyone (staff review) */
  recentTrades(limit?: number): Promise<Trade[]>;
}
export interface FlagRow { listing: number; def: string; serial: number | null; price: number; at: string; kind: string; excluded: boolean; note: string; by: string | null; flaggedAt: string }

const CODES = ['no_item', 'not_released', 'edition_full', 'not_owner', 'item_busy', 'item_removed', 'no_player', 'same_owner', 'no_permission',
  'reason_required', 'reason_too_short', 'self_grant', 'price_changed', 'market_closed', 'bad_price', 'no_listing', 'listing_closed', 'own_listing', 'no_coins', 'edition_fixed', 'rarity_fixed', 'release_fixed', 'released_fixed', 'issued_never_drops', 'bad_serial', 'ref_used', 'bad_ref', 'exists', 'bad_def', 'not_logged_in'];
export const errCode = (msg: string) => CODES.find(c => msg.includes(c)) ?? msg;

// ---------------- production: Pixeltown's own database login ----------------
// The Pixeltown side of the server connects to Postgres as "pixel_server" (migration 007), NOT with Snowstorm's
// Supabase key: that login can use only schema "pixel" and cannot touch Snowstorm's crowns. Secret: PIXEL_DATABASE_URL
// (Fly secret, e.g. postgresql://pixel_server.<project-ref>:<password>@<pooler-host>:5432/postgres). Never in code.
const defFrom = (r: any): ItemDef => ({ id: r.id, name: r.name, rarity: r.rarity, releasedAt: iso(r.released_at), releasePrice: r.release_price, maxEdition: r.max_edition, issued: Number(r.issued), refPrice: r.ref_price, refQty: r.ref_qty });
const copyFrom = (r: any): ItemCopy => ({ id: Number(r.id), def: r.def_id, serial: r.serial, owner: Number(r.owner_id), location: r.location, room: r.room, x: r.x, y: r.y, rot: r.rot, removedAt: iso(r.removed_at) });
const n = (v: any) => (v === null || v === undefined ? null : Number(v));
const iso = (v: any) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));
const statFrom = (r: any): ItemStats => ({ def: r.def_id, name: r.name, rarity: r.rarity, releasedAt: iso(r.released_at), releasePrice: r.release_price, maxEdition: r.max_edition, issued: Number(r.issued),
  unissued: n(r.unissued), circulating: Number(r.circulating), removed: Number(r.removed), owners: Number(r.owners), onSale: Number(r.on_sale), inRooms: Number(r.in_rooms), topHolder: Number(r.top_holder) });
const auditFrom = (r: any): AuditRow => ({ id: Number(r.id), at: iso(r.at)!, actorId: n(r.actor_id), actorName: r.actor_name, action: r.action, reason: r.reason, def: r.def_id, copy: n(r.instance_id), player: n(r.player_id), old: r.old, new: r.new, ref: r.ref });
export class PgItems implements ItemStore {
  constructor(readonly pool: pg.Pool) {}
  private async q(sql: string, args: unknown[]) { try { return (await this.pool.query(sql, args)).rows as any[]; } catch (e: any) { throw new Error(errCode(String(e.message))); } }
  private async one(sql: string, args: unknown[]) { return (await this.q(sql, args))[0]?.r; }
  async grant(a: Actor, reason: string, player: number, perm: Perm) { return await this.one('select pixel.staff_grant($1, $2, $3, $4) r', [a.id, reason, player, perm]) as boolean; }
  async revoke(a: Actor, reason: string, player: number, perm: Perm) { return await this.one('select pixel.staff_revoke($1, $2, $3, $4) r', [a.id, reason, player, perm]) as boolean; }
  async define(a: Actor, reason: string, d: DefInput) {
    await this.q('select pixel.item_define($1, $2, $3, $4, $5, $6, $7, $8, $9)', [a.id, reason, d.id, d.name, d.rarity, d.releasePrice ?? null, d.maxEdition ?? null, d.refPrice ?? null, d.refQty ?? null]);
  }
  async updateDraft(a: Actor, reason: string, d: Omit<DefInput, 'rarity'>) {
    await this.q('select pixel.item_update_draft($1, $2, $3, $4, $5, $6, $7, $8)', [a.id, reason, d.id, d.name, d.releasePrice ?? null, d.maxEdition ?? null, d.refPrice ?? null, d.refQty ?? null]);
  }
  async release(a: Actor, reason: string, id: string) { await this.q('select pixel.item_release($1, $2, $3)', [a.id, reason, id]); }
  async issue(a: Actor, reason: string, def: string, owner: number, ref: string) { const r = await this.one('select pixel.item_issue($1, $2, $3, $4, $5) r', [a.id, reason, def, owner, ref]); return { id: Number(r.id), serial: r.serial ?? null }; }
  async adminTransfer(a: Actor, reason: string, id: number, from: number, to: number, ref: string) { return await this.one('select pixel.item_admin_transfer($1, $2, $3, $4, $5, $6) r', [a.id, reason, id, from, to, ref]) as boolean | null; }
  async remove(a: Actor, reason: string, id: number, ref: string) { return await this.one('select pixel.item_remove($1, $2, $3, $4) r', [a.id, reason, id, ref]) as boolean | null; }
  async auditRead(a: Actor, limit = 100) { return (await this.q('select * from pixel.audit_read($1, $2)', [a.id, limit])).map(auditFrom); }
  async gift(a: Actor, id: number, to: number, ref: string) { return await this.one('select pixel.item_gift($1, $2, $3, $4) r', [id, a.id, to, ref]) as boolean | null; }
  async place(a: Actor, id: number, room: string, x: number, y: number, rot: number) { return await this.one('select pixel.item_place($1, $2, $3, $4::smallint, $5::smallint, $6::smallint) r', [id, a.id, room, x, y, rot]) as boolean; }
  async pickup(a: Actor, id: number) { return await this.one('select pixel.item_pickup($1, $2) r', [id, a.id]) as boolean; }
  async perms(player: number) { return (await this.q('select perm from pixel.staff_permissions where player_id = $1 order by perm', [player])).map(r => r.perm as Perm); }
  async def(id: string) { const r = (await this.q('select * from pixel.item_definitions where id = $1', [id]))[0]; return r ? defFrom(r) : null; }
  async defs() { return (await this.q('select * from pixel.item_definitions order by created_at, id', [])).map(defFrom); }
  async copy(id: number) { const r = (await this.q('select * from pixel.item_instances where id = $1', [id]))[0]; return r ? copyFrom(r) : null; }
  async owned(owner: number) { return (await this.q(`select * from pixel.item_instances where owner_id = $1 and location <> 'removed' order by id`, [owner])).map(copyFrom); }
  async copiesOf(def: string) { return (await this.q(`select * from pixel.item_instances where def_id = $1 and location <> 'removed' order by id limit 500`, [def])).map(copyFrom); }
  async inRoom(room: string) { return (await this.q(`select * from pixel.item_instances where location = 'room' and room = $1 order by id`, [room])).map(copyFrom); }
  async stats(def?: string) { return (await this.q(def ? 'select * from pixel.item_stats where def_id = $1' : 'select * from pixel.item_stats order by def_id', def ? [def] : [])).map(statFrom); }
  async history(id: number) { return (await this.q('select from_id, to_id, kind, price, at from pixel.item_ownership_history where instance_id = $1 order by id', [id]))
    .map(r => ({ from: n(r.from_id), to: n(r.to_id), kind: r.kind, price: r.price, at: iso(r.at)! })); }
  async coins(a: Actor) { return Number(await this.one('select pixel.coins_start($1) r', [a.id])); }
  async economy() {
    const m = new Map((await this.q('select key, value from pixel.economy_settings', [])).map(r => [r.key as string, Number(r.value)]));
    return { startBalance: m.get('start_balance') ?? 0, feePct: m.get('fee_pct') ?? 0, marketOn: m.get('market_on') === 1, maxPrice: m.get('max_price') ?? 1000000 };
  }
  async listings() {
    return (await this.q(`select l.id, l.item_id, i.def_id, i.serial, l.seller_id, l.price, l.created_at from pixel.listings l join pixel.item_instances i on i.id = l.item_id
      where l.status = 'open' and i.location = 'listing' order by l.created_at desc limit 200`, []))
      .map(r => ({ id: Number(r.id), item: Number(r.item_id), def: r.def_id, serial: r.serial ?? null, seller: Number(r.seller_id), price: Number(r.price), createdAt: iso(r.created_at)! }));
  }
  async sell(a: Actor, item: number, price: number, ref: string) { return Number(await this.one('select pixel.market_list($1, $2, $3, $4) r', [a.id, item, price, ref])); }
  async unsell(a: Actor, listing: number) { return await this.one('select pixel.market_cancel($1, $2) r', [a.id, listing]) as boolean; }
  async trades(player: number, limit = 50) {
    return (await this.q(`select l.id, l.item_id, i.def_id, i.serial, l.seller_id, l.buyer_id, l.price, l.fee, l.closed_at from pixel.listings l join pixel.item_instances i on i.id = l.item_id
      where l.status = 'sold' and (l.seller_id = $1 or l.buyer_id = $1) order by l.closed_at desc limit $2`, [player, Math.min(Math.max(limit, 1), 200)]))
      .map(r => ({ listing: Number(r.id), item: Number(r.item_id), def: r.def_id, serial: r.serial ?? null, seller: Number(r.seller_id), buyer: Number(r.buyer_id), price: Number(r.price), fee: Number(r.fee), at: iso(r.closed_at)! }));
  }
  async reprice(a: Actor, listing: number, price: number) { return await this.one('select pixel.market_reprice($1, $2, $3) r', [a.id, listing, price]) as boolean; }
  async salesOf(def: string, limit = 50) {
    return (await this.q(`select l.price, l.closed_at from pixel.listings l join pixel.item_instances i on i.id = l.item_id where i.def_id = $1 and l.status = 'sold' order by l.closed_at desc limit $2`, [def, Math.min(Math.max(limit, 1), 200)]))
      .map(r => ({ price: Number(r.price), at: iso(r.closed_at)! }));
  }
  async buy(a: Actor, listing: number, ref: string, price?: number) { const r = price === undefined ? await this.one('select pixel.market_buy($1, $2, $3) r', [a.id, listing, ref]) : await this.one('select pixel.market_buy_at($1, $2, $3, $4) r', [a.id, listing, price, ref]); return { item: Number(r.item), price: Number(r.price), fee: Number(r.fee), balance: Number(r.balance) }; }
  async value(def: string) { const r = await this.one('select pixel.market_value($1) r', [def]); if (r.updated) r.updated = iso(new Date(r.updated)); if (r.lastAt) r.lastAt = iso(new Date(r.lastAt)); return r as ValueCard; }
  async valueBrief(defs: string[]) { return (defs.length ? await this.one('select pixel.market_value_brief($1::text[]) r', [defs]) : {}) as Record<string, Brief>; }
  async recentTrades(limit = 30) {
    return (await this.q(`select l.id, l.item_id, i.def_id, i.serial, l.seller_id, l.buyer_id, l.price, l.fee, l.closed_at from pixel.listings l join pixel.item_instances i on i.id = l.item_id
      where l.status = 'sold' order by l.closed_at desc, l.id desc limit $1`, [Math.min(Math.max(limit, 1), 200)]))
      .map(r => ({ listing: Number(r.id), item: Number(r.item_id), def: r.def_id, serial: r.serial ?? null, seller: Number(r.seller_id), buyer: Number(r.buyer_id), price: Number(r.price), fee: Number(r.fee), at: iso(r.closed_at)! }));
  }
  async flagTrade(a: Actor, reason: string, listing: number, kind: 'test' | 'manipulation') { return await this.one('select pixel.market_flag($1, $2, $3, $4) r', [a.id, reason, listing, kind]) as boolean; }
  async flags(a: Actor, limit = 50) {
    return (await this.q('select * from pixel.market_flags_read($1, $2)', [a.id, limit])).map(r => ({ listing: Number(r.listing_id), def: r.def_id, serial: r.serial ?? null, price: Number(r.price), at: iso(r.closed_at)!,
      kind: r.kind, excluded: r.excluded, note: r.note, by: r.actor_name ?? null, flaggedAt: iso(r.at)! }));
  }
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
  private refs = new Map<string, { actor: number; key: string; result: unknown }>();
  readonly audit: AuditRow[] = [];
  constructor(private player: (id: number) => Promise<{ name: string } | null>) {}
  /** the clock (tests move it to build price history over days) */
  clock: () => number = () => Date.now();
  readonly book = new ValueBook(() => this.clock()); private walletAt = new Map<number, number>();
  readonly valueSettings = { windowDays: 30, minTrades: 5, minPairs: 3 };
  /** dev / tests only: what the database owner does by hand for the first admin */
  ownerGrant(player: number, perm: Perm) { this.staff.add(player + ':' + perm); }
  private async check(a: Actor, perm: Perm, reason: string) {
    if (!reason || reason.trim().length < 3) throw new Error('reason_required');
    if (['staff_admin', 'item_issue', 'item_transfer', 'item_remove'].includes(perm) && reason.trim().length < 10) throw new Error('reason_too_short');
    const p = await this.player(a.id); if (!p || !this.staff.has(a.id + ':' + perm)) throw new Error('no_permission'); return p.name;
  }
  /** like pixel.ref_claim: undefined = new; a value = the same actor's same request done before; else ref_used */
  private claim(ref: string, actor: number, action: string, payload: unknown) {
    if (!ref || ref.length > 120) throw new Error('bad_ref');
    const key = action + ':' + JSON.stringify(payload), r = this.refs.get(ref);
    if (!r) return undefined;
    if (r.actor !== actor || r.key !== key) throw new Error('ref_used');
    return r.result;
  }
  private done(ref: string, actor: number, action: string, payload: unknown, result: unknown) { this.refs.set(ref, { actor, key: action + ':' + JSON.stringify(payload), result }); }
  private log(r: Omit<AuditRow, 'id' | 'at'>) { this.audit.push({ id: ++this.auditSeq, at: new Date().toISOString(), ...r }); }
  async grant(a: Actor, reason: string, player: number, perm: Perm) {
    const name = await this.check(a, 'staff_admin', reason); if (player === a.id) throw new Error('self_grant'); if (!(await this.player(player))) throw new Error('no_player');
    if (!PERMS.includes(perm)) throw new Error('bad_def');
    const k = player + ':' + perm; if (this.staff.has(k)) return false; this.staff.add(k);
    this.log({ actorId: a.id, actorName: name, action: 'staff_grant', reason, def: null, copy: null, player, old: null, new: { perm }, ref: null }); return true;
  }
  async revoke(a: Actor, reason: string, player: number, perm: Perm) {
    const name = await this.check(a, 'staff_admin', reason); if (player === a.id) throw new Error('self_grant'); const k = player + ':' + perm; if (!this.staff.delete(k)) return false;
    this.log({ actorId: a.id, actorName: name, action: 'staff_revoke', reason, def: null, copy: null, player, old: { perm }, new: null, ref: null }); return true;
  }
  async define(a: Actor, reason: string, d: DefInput) {
    const name = await this.check(a, 'item_define', reason); checkDef(d); if (this.defsM.has(d.id)) throw new Error('exists');
    const row: ItemDef = { id: d.id, name: d.name, rarity: d.rarity, releasedAt: null, releasePrice: d.releasePrice ?? null, maxEdition: d.maxEdition ?? null, issued: 0, refPrice: d.refPrice ?? null, refQty: d.refQty ?? null };
    this.defsM.set(d.id, row); this.log({ actorId: a.id, actorName: name, action: 'define', reason, def: d.id, copy: null, player: null, old: null, new: { ...row }, ref: null });
  }
  async updateDraft(a: Actor, reason: string, d: Omit<DefInput, 'rarity'>) {
    const name = await this.check(a, 'item_define', reason); const o = this.defsM.get(d.id); if (!o) throw new Error('no_item');
    if (o.releasedAt) throw new Error('released_fixed'); checkDef({ ...d, rarity: o.rarity });
    const old = { ...o }; Object.assign(o, { name: d.name, releasePrice: d.releasePrice ?? null, maxEdition: d.maxEdition ?? null, refPrice: d.refPrice ?? null, refQty: d.refQty ?? null });
    this.log({ actorId: a.id, actorName: name, action: 'update_draft', reason, def: d.id, copy: null, player: null, old, new: { ...o }, ref: null });
  }
  async release(a: Actor, reason: string, id: string) {
    const name = await this.check(a, 'item_release', reason);
    const d = this.defsM.get(id); if (!d) throw new Error('no_item'); if (d.releasedAt) throw new Error('release_fixed');
    const old = { ...d }; d.releasedAt = new Date().toISOString(); this.log({ actorId: a.id, actorName: name, action: 'release', reason, def: id, copy: null, player: null, old, new: { ...d }, ref: null });
  }
  async issue(a: Actor, reason: string, def: string, owner: number, ref: string) {
    const name = await this.check(a, 'item_issue', reason); const ownerOk = !!(await this.player(owner));
    // no await from here on: check and change happen together, like the database's row lock
    const payload = { def, owner }, prev = this.claim(ref, a.id, 'item_issue', payload);
    if (prev !== undefined) return prev as { id: number; serial: number | null };
    const d = this.defsM.get(def); if (!d) throw new Error('no_item');
    if (!d.releasedAt) throw new Error('not_released'); if (!ownerOk) throw new Error('no_player');
    if (d.maxEdition !== null && d.issued >= d.maxEdition) throw new Error('edition_full');
    d.issued++; const c: ItemCopy = { id: ++this.seq, def, serial: d.rarity === 'ltd' ? d.issued : null, owner, location: 'inventory', room: null, x: null, y: null, rot: null, removedAt: null };
    this.copies.set(c.id, c); this.hist.push({ copy: c.id, from: null, to: owner, kind: 'issue', price: null, at: new Date().toISOString(), ref });
    this.log({ actorId: a.id, actorName: name, action: 'issue', reason, def, copy: c.id, player: owner, old: null, new: { serial: c.serial, owner, issued: d.issued }, ref });
    const out = { id: c.id, serial: c.serial }; this.done(ref, a.id, 'item_issue', payload, out); return out;
  }
  private get(id: number) { const c = this.copies.get(id); if (!c) throw new Error('no_item'); if (c.location === 'removed') throw new Error('item_removed'); return c; }
  private async move(id: number, from: number, to: number, kind: 'gift' | 'admin', ref: string, actor: number, actorName: string, reason: string | null) {
    const toOk = !!(await this.player(to));
    const action = kind === 'admin' ? 'item_admin_transfer' : 'item_gift', payload = kind === 'admin' ? { item: id, from, to } : { item: id, to };
    if (this.claim(ref, actor, action, payload) !== undefined) return null;
    const c = this.get(id); if (c.owner !== from) throw new Error('not_owner'); if (c.location !== 'inventory') throw new Error('item_busy');
    if (to === from) throw new Error('same_owner'); if (!toOk) throw new Error('no_player');
    c.owner = to; this.hist.push({ copy: id, from, to, kind, price: null, at: new Date().toISOString(), ref });
    this.log({ actorId: actor, actorName, action: kind === 'admin' ? 'transfer' : 'gift', reason, def: c.def, copy: id, player: to, old: { owner: from }, new: { owner: to }, ref });
    this.done(ref, actor, action, payload, true); return true;
  }
  async adminTransfer(a: Actor, reason: string, id: number, from: number, to: number, ref: string) { const name = await this.check(a, 'item_transfer', reason); return this.move(id, from, to, 'admin', ref, a.id, name, reason); }
  async gift(a: Actor, id: number, to: number, ref: string) { if (!(await this.player(a.id))) throw new Error('no_player'); return this.move(id, a.id, to, 'gift', ref, a.id, a.name, null); }
  async remove(a: Actor, reason: string, id: number, ref: string) {
    const name = await this.check(a, 'item_remove', reason);
    if (this.claim(ref, a.id, 'item_remove', { item: id }) !== undefined) return null;
    const c = this.get(id); const old = { location: c.location, room: c.room };
    for (const l of this.lists.values()) if (l.item === id && l.status === 'open') l.status = 'cancelled';
    Object.assign(c, { location: 'removed', room: null, x: null, y: null, rot: null, removedAt: new Date().toISOString() });
    this.hist.push({ copy: id, from: c.owner, to: null, kind: 'remove', price: null, at: c.removedAt!, ref });
    this.log({ actorId: a.id, actorName: name, action: 'remove', reason, def: c.def, copy: id, player: c.owner, old, new: { location: 'removed' }, ref });
    this.done(ref, a.id, 'item_remove', { item: id }, true); return true;
  }
  async auditRead(a: Actor, limit = 100) {
    if (!this.staff.has(a.id + ':audit_read')) throw new Error('no_permission');
    return this.audit.slice(-Math.min(Math.max(limit, 1), 1000)).reverse().map(r => ({ ...r }));
  }
  async place(a: Actor, id: number, room: string, x: number, y: number, rot: number) {
    const c = this.get(id); if (c.owner !== a.id) throw new Error('not_owner'); if (c.location !== 'inventory' && c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'room', room, x, y, rot: rot ?? 0 }); return true;
  }
  async pickup(a: Actor, id: number) {
    const c = this.get(id); if (c.owner !== a.id) throw new Error('not_owner'); if (c.location !== 'room') throw new Error('item_busy');
    Object.assign(c, { location: 'inventory', room: null, x: null, y: null, rot: null }); return true;
  }
  async perms(player: number) { return PERMS.filter(p => this.staff.has(player + ':' + p)); }
  async def(id: string) { const d = this.defsM.get(id); return d ? { ...d } : null; }
  async defs() { return [...this.defsM.values()].map(d => ({ ...d })); }
  async copy(id: number) { const c = this.copies.get(id); return c ? { ...c } : null; }
  async owned(owner: number) { return [...this.copies.values()].filter(c => c.owner === owner && c.location !== 'removed').map(c => ({ ...c })); }
  async copiesOf(def: string) { return [...this.copies.values()].filter(c => c.def === def && c.location !== 'removed').map(c => ({ ...c })); }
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
  // coins and market: same rules as 010
  readonly settings = { startBalance: 100, feePct: 5, marketOn: true, maxPrice: 1000000 };
  private wallets = new Map<number, number>(); private lists = new Map<number, Listing & { status: 'open' | 'sold' | 'cancelled' }>(); private listSeq = 0;
  readonly ledger: { player: number; delta: number; reason: string; balance: number }[] = [];
  private start(id: number) {
    if (!this.wallets.has(id)) { const s = this.settings.startBalance; this.wallets.set(id, s); this.walletAt.set(id, this.clock()); this.ledger.push({ player: id, delta: s, reason: 'start', balance: s }); }
    return this.wallets.get(id)!;
  }
  async coins(a: Actor) { if (!(await this.player(a.id))) throw new Error('no_player'); return this.start(a.id); }
  async economy() { return { ...this.settings }; }
  async listings() { return [...this.lists.values()].filter(l => l.status === 'open' && this.copies.get(l.item)?.location === 'listing').reverse().map(({ status: _s, ...l }) => ({ ...l })); }
  async sell(a: Actor, item: number, price: number, ref: string) {
    if (!this.settings.marketOn) throw new Error('market_closed'); if (!(await this.player(a.id))) throw new Error('no_player');
    if (!Number.isInteger(price) || price < 1 || price > this.settings.maxPrice) throw new Error('bad_price');
    const prev = this.claim(ref, a.id, 'market_list', { item, price }); if (prev !== undefined) return (prev as { listing: number }).listing;
    const c = this.get(item); if (c.owner !== a.id) throw new Error('not_owner'); if (c.location !== 'inventory') throw new Error('item_busy');
    c.location = 'listing'; const l = { id: ++this.listSeq, item, def: c.def, serial: c.serial, seller: a.id, price, createdAt: new Date().toISOString(), status: 'open' as const };
    this.lists.set(l.id, l); this.log({ actorId: a.id, actorName: a.name, action: 'market_list', reason: null, def: c.def, copy: item, player: a.id, old: null, new: { listing: l.id, price }, ref });
    this.done(ref, a.id, 'market_list', { item, price }, { listing: l.id }); return l.id;
  }
  async unsell(a: Actor, listing: number) {
    const l = this.lists.get(listing); if (!l) throw new Error('no_listing'); if (l.seller !== a.id) throw new Error('not_owner'); if (l.status !== 'open') return false;
    l.status = 'cancelled'; const c = this.copies.get(l.item)!; if (c.location === 'listing') c.location = 'inventory';
    this.log({ actorId: a.id, actorName: a.name, action: 'market_cancel', reason: null, def: c.def, copy: c.id, player: a.id, old: { listing, price: l.price }, new: null, ref: 'cancel:' + listing }); return true;
  }
  private sold: Trade[] = [];
  async trades(player: number, limit = 50) { return this.sold.filter(t => t.seller === player || t.buyer === player).slice(-limit).reverse().map(t => ({ ...t })); }
  async reprice(a: Actor, listing: number, price: number) {
    if (!this.settings.marketOn) throw new Error('market_closed');
    if (!Number.isInteger(price) || price < 1 || price > this.settings.maxPrice) throw new Error('bad_price');
    const l = this.lists.get(listing); if (!l) throw new Error('no_listing'); if (l.seller !== a.id) throw new Error('not_owner'); if (l.status !== 'open') throw new Error('listing_closed');
    if (l.price === price) return false; const old = l.price; l.price = price;
    this.log({ actorId: a.id, actorName: a.name, action: 'market_reprice', reason: null, def: l.def, copy: l.item, player: a.id, old: { listing, price: old }, new: { listing, price }, ref: null }); return true;
  }
  async salesOf(def: string, limit = 50) { return this.sold.filter(t => t.def === def).slice(-limit).reverse().map(t => ({ price: t.price, at: t.at })); }
  async buy(a: Actor, listing: number, ref: string, price?: number) {
    if (!this.settings.marketOn) throw new Error('market_closed'); if (!(await this.player(a.id))) throw new Error('no_player');
    const key = price === undefined ? { listing } : { listing, price };
    const prev = this.claim(ref, a.id, 'market_buy', key); if (prev !== undefined) return prev as Purchase;
    const l = this.lists.get(listing); if (!l) throw new Error('no_listing'); if (l.status !== 'open') throw new Error('listing_closed');
    if (l.seller === a.id) throw new Error('own_listing');
    if (price !== undefined && l.price !== price) throw new Error('price_changed');
    const c = this.copies.get(l.item)!; if (c.location !== 'listing' || c.owner !== l.seller) throw new Error('listing_closed');
    const bb = this.start(a.id); this.start(l.seller); if (bb < l.price) throw new Error('no_coins');
    const fee = Math.floor(l.price * this.settings.feePct / 100);
    this.wallets.set(a.id, bb - l.price); this.wallets.set(l.seller, this.wallets.get(l.seller)! + l.price - fee);
    this.ledger.push({ player: a.id, delta: -l.price, reason: 'purchase', balance: bb - l.price }, { player: l.seller, delta: l.price - fee, reason: 'sale', balance: this.wallets.get(l.seller)! });
    c.owner = a.id; c.location = 'inventory'; l.status = 'sold';
    this.sold.push({ listing, item: c.id, def: c.def, serial: c.serial, seller: l.seller, buyer: a.id, price: l.price, fee, at: new Date(this.clock()).toISOString() });
    this.hist.push({ copy: c.id, from: l.seller, to: a.id, kind: 'trade', price: l.price, at: new Date().toISOString(), ref });
    this.log({ actorId: a.id, actorName: a.name, action: 'market_buy', reason: null, def: c.def, copy: c.id, player: l.seller, old: { owner: l.seller }, new: { owner: a.id, price: l.price, fee, listing }, ref });
    const out = { item: c.id, price: l.price, fee, balance: bb - l.price }; this.done(ref, a.id, 'market_buy', key, out); return out;
  }
  async recentTrades(limit = 30) { return this.sold.slice(-Math.min(Math.max(limit, 1), 200)).reverse().map(t => ({ ...t })); }
  private rows(): TradeRow[] { return this.sold.map(t => ({ listing: t.listing, item: t.item, def: t.def, seller: t.seller, buyer: t.buyer, price: t.price, at: Date.parse(t.at) })); }
  private vs() { return { ...this.valueSettings, startBalance: this.settings.startBalance }; }
  async value(def: string) {
    const d = this.defsM.get(def); if (!d) throw new Error('no_item');
    const asks = (await this.listings()).filter(l => l.def === def).map(l => l.price);
    return this.book.value(d, this.rows(), this.vs(), p => this.walletAt.get(p), asks, (await this.copiesOf(def)).length);
  }
  async valueBrief(defs: string[]) {
    const out: Record<string, Brief> = {};
    for (const id of [...new Set(defs)].slice(0, 60)) { const d = this.defsM.get(id); if (!d || d.rarity === 'common') continue; const asks = (await this.listings()).filter(l => l.def === id).map(l => l.price), n = (await this.copiesOf(id)).length;
      out[id] = this.book.brief(id, () => { this.book.value(d, this.rows(), this.vs(), p => this.walletAt.get(p), asks, n); }); }
    return out;
  }
  async flagTrade(a: Actor, reason: string, listing: number, kind: 'test' | 'manipulation') {
    const name = await this.check(a, 'market_review', reason); if (reason.trim().length < 10) throw new Error('reason_too_short');
    if (kind !== 'test' && kind !== 'manipulation') throw new Error('bad_def');
    const l = this.lists.get(listing); if (!l) throw new Error('no_listing'); if (l.status !== 'sold') throw new Error('listing_closed');
    if (!this.book.manual(listing, kind, reason, name)) return false;
    this.log({ actorId: a.id, actorName: name, action: 'market_flag', reason, def: l.def, copy: l.item, player: null, old: null, new: { listing, kind }, ref: 'flag:' + listing + ':' + kind });
    await this.value(l.def); return true;
  }
  async flags(a: Actor, limit = 50) {
    const p = await this.perms(a.id); if (!p.includes('market_review') && !p.includes('audit_read')) throw new Error('no_permission');
    return this.book.flags.slice().reverse().slice(0, Math.min(Math.max(limit, 1), 200)).map(f => { const t = this.sold.find(x => x.listing === f.listing)!;
      return { listing: f.listing, def: t.def, serial: t.serial, price: t.price, at: t.at, kind: f.kind, excluded: f.excluded, note: f.note, by: f.actor, flaggedAt: new Date(f.at).toISOString() }; });
  }
}

// The Pixeltown login (never Snowstorm's Supabase key). Without it (local runs) the in-memory registry is used.
// TLS is mandatory (src/db/pgtls.ts): PIXEL_DATABASE_CA (Supabase's CA certificate, PEM text) must be set and the
// server's certificate must verify and match the host. Otherwise the Pixeltown registry is not started at all.
// Without PIXEL_DATABASE_URL (local runs) the in-memory registry is used.
const PIXEL_DB = process.env.PIXEL_DATABASE_URL;
export const items: ItemStore = PIXEL_DB
  ? new PgItems(new pg.Pool({ ...securePgConfig(PIXEL_DB, process.env.PIXEL_DATABASE_CA, { allowPlainLoopback: process.env.PIXEL_DB_LOCAL_PLAIN === '1' }), max: 10 }))
  : new MemoryItems(async id => { const p = await store.byId(id); return p ? { name: p.name } : null; });

/** Connection check for /health: says only whether the registry is reachable, never a secret.
 *  'off' = no PIXEL_DATABASE_URL (in-memory registry); 'ok' = logged in as pixel_server over verified TLS and schema
 *  pixel is readable; otherwise 'error:<short code>'. */
export async function registryCheck(): Promise<string> {
  if (!(items instanceof PgItems)) return 'off';
  try {
    // TLS is checked on OUR side of the connection (verified certificate). Through Supabase's pooler, pg_stat_ssl
    // describes the pooler's own link to Postgres, not ours, so it cannot be used for this.
    const c = await items.pool.connect();
    try {
      const sock = (c as any).connection?.stream;
      const tls = !!(sock && sock.encrypted && sock.authorized === true);
      const row = (await c.query(`select current_user as u, (select count(*) from pixel.item_definitions)::int as defs`)).rows[0];
      if (row.u !== 'pixel_server') return 'error:wrong_user';
      if (!tls && process.env.PIXEL_DB_LOCAL_PLAIN !== '1') return 'error:no_tls';
      return 'ok';
    } finally { c.release(); }
  } catch (e: any) { return 'error:' + registryErr(String(e?.code ?? ''), String(e?.message ?? '')); }
}
function registryErr(code: string, msg: string) {
  if (code === '28P01' || /password authentication/i.test(msg)) return 'password';
  if (code === '28000' || /tenant or user not found|no pg_hba/i.test(msg)) return 'user';
  if (/Hostname\/IP does not match|altnames/i.test(msg)) return 'tls_host';
  if (/self.signed|local issuer|unable to verify|certificate chain/i.test(msg)) return 'tls_chain';
  if (/PEM|no start line|bad base64|asn1|wrong tag/i.test(msg)) return 'tls_pem';
  if (/does not support SSL|server does not support/i.test(msg)) return 'tls_off';
  if (/certificate|SSL|TLS/i.test(msg)) return 'tls';
  if (code === '42501') return 'permission';
  if (code === '3F000' || code === '42P01') return 'schema';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|timeout/i.test(msg)) return 'connect';
  return 'other';
}

/** Shape of PIXEL_DATABASE_URL for /health, without any secret: is the user name "pixel_server.<ref>", how long is the
 *  password and does it use only letters and digits, is it the session pooler on port 5432. Never the values themselves. */
export function registryUrlShape(): Record<string, unknown> | null {
  const raw = process.env.PIXEL_DATABASE_URL; if (!raw) return null;
  let u: URL; try { u = new URL(raw.trim()); } catch { return { parse: false }; }
  const user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password);
  return { user: /^pixel_server\.[a-z0-9]{10,}$/.test(user) ? 'pixel_server.<ref>' : user === 'pixel_server' ? 'pixel_server (ref missing)' : 'other',
    pwLen: pw.length, pwPlain: /^[A-Za-z0-9]+$/.test(pw), pwBrackets: /[\[\]<>]/.test(pw), spaces: raw !== raw.trim() || /\s/.test(raw),
    pooler: /pooler\.supabase\.com$/.test(u.hostname), port: u.port || '5432', db: u.pathname };
}
