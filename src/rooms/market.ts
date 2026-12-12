// Rare Market for players and admins: my coins and items, the market (sell, cancel, buy), gifts, and the admin tool
// (permissions, item types, release, issuing, removal, audit log). The rules live in the registry (src/db/items.ts and,
// in production, the database functions of migrations 008–010); this file only checks the shape of requests, finds
// player names and tells the people involved. The registry is loaded lazily: if it cannot start, the game still runs.
import type { Session } from '../net/session.js';
import { store } from '../db/store.js';
import type { ItemStore, ItemDef, Perm, Actor } from '../db/items.js';
import { Bugs } from './bugs.js';

type Mod = typeof import('../db/items.js');
let mod: Promise<Mod> | null = null;
const reg = () => (mod ??= import('../db/items.js'));

const REF = /^[A-Za-z0-9_-]{8,64}$/;
const PERM_LIST: Perm[] = ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read', 'staff_admin', 'market_review'];
const okInt = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const okStr = (v: unknown, lo: number, hi: number) => typeof v === 'string' && v.trim().length >= lo && v.length <= hi;

export class Market {
  constructor(private online: Map<number, Session>) {}

  /** the packets this module answers */
  static owns(h: string) { return h.startsWith('mk_') || h.startsWith('adm_'); }   // mk_me mk_list mk_hist mk_sell mk_unsell mk_buy mk_gift adm_*

  private async ctx(s: Session): Promise<{ it: ItemStore; a: Actor; m: Mod }> {
    const m = await reg(); return { it: m.items, a: m.actorOf(s), m };
  }

  private async defMap(it: ItemStore) { return new Map((await it.defs()).map(d => [d.id, d] as [string, ItemDef])); }
  private card(d: ItemDef | undefined, def: string) { return { def, name: d?.name ?? def, rarity: d?.rarity ?? 'common', max: d?.maxEdition ?? null }; }

  /** my coins, my items (with open listings), my admin permissions, the market settings */
  async me(s: Session) {
    const { it, a } = await this.ctx(s);
    const [coins, owned, perms, eco, defs, lists] = await Promise.all([it.coins(a), it.owned(a.id), it.perms(a.id), it.economy(), this.defMap(it), it.listings()]);
    const mine = new Map(lists.filter(l => l.seller === a.id).map(l => [l.item, l]));
    const pi = await this.priceInfo(it, owned.map(c => c.def));
    const values = await this.brief(it, owned.map(c => c.def));
    s.send({ h: 'mk_me', coins, perms, eco, values, items: owned.map(c => ({ id: c.id, serial: c.serial, location: c.location, listing: mine.get(c.id)?.id ?? null, price: mine.get(c.id)?.price ?? null, ...this.card(defs.get(c.def), c.def), ...pi.get(c.def) })) } as any);
  }

  async list(s: Session) {
    const { it } = await this.ctx(s);
    const [lists, defs] = await Promise.all([it.listings(), this.defMap(it)]);
    const names = new Map<number, string>();
    for (const id of new Set(lists.map(l => l.seller))) names.set(id, (await store.byId(id))?.name ?? '?');
    const values = await this.brief(it, lists.map(l => l.def));
    const circ = new Map((await it.stats().catch(() => [])).map(x => [x.def, x.circulating] as [string, number]));   // kierrossa olevat kappaleet
    s.send({ h: 'mk_list', values, list: lists.map(l => ({ id: l.id, item: l.item, serial: l.serial, price: l.price, seller: names.get(l.seller), mine: l.seller === s.user!.id, circ: circ.get(l.def) ?? null, ...this.card(defs.get(l.def), l.def) })) } as any);
  }

  async admin(s: Session) {
    const { it, a } = await this.ctx(s);
    const perms = await it.perms(a.id);
    if (!perms.length) { s.send({ h: 'mk_err', op: 'adm_get', code: 'no_permission' } as any); return; }
    const [defs, stats] = await Promise.all([it.defs(), it.stats()]);
    let audit: unknown[] | null = null;
    if (perms.includes('audit_read')) audit = (await it.auditRead(a, 60)).map(r => ({ at: r.at, who: r.actorName, action: r.action, reason: r.reason, def: r.def, copy: r.copy, player: r.player, new: r.new }));
    const st = new Map(stats.map(x => [x.def, x]));
    let flags: unknown[] | null = null;
    let trades: unknown[] | null = null;
    if (perms.includes('market_review') || perms.includes('audit_read')) {
      flags = await it.flags(a, 40).catch(() => null);
      const tr = await it.recentTrades(30), names = new Map<number, string>(), dm = new Map(defs.map(d => [d.id, d.name]));
      for (const id of new Set(tr.flatMap(t => [t.seller, t.buyer]))) names.set(id, (await store.byId(id))?.name ?? '?');
      trades = tr.map(t => ({ listing: t.listing, name: dm.get(t.def) ?? t.def, serial: t.serial, price: t.price, at: t.at, seller: names.get(t.seller), buyer: names.get(t.buyer) }));
      if (flags) flags = (flags as any[]).map(f => ({ ...f, name: dm.get(f.def) ?? f.def }));
    }
    s.send({ h: 'adm_data', perms, audit, flags, trades, defs: defs.map(d => ({ ...d, circulating: st.get(d.id)?.circulating ?? null, owners: st.get(d.id)?.owners ?? null, onSale: st.get(d.id)?.onSale ?? null })) } as any);
  }

  /** the market changed: every open market window refreshes (clients ask again; nothing private is sent) */
  private dirtyT: NodeJS.Timeout | null = null;
  private dirty() { if (this.dirtyT) return; this.dirtyT = setTimeout(() => { this.dirtyT = null; for (const o of this.online.values()) o.send({ h: 'mk_dirty' } as any); }, 150); }
  private async priceInfo(it: ItemStore, defs: string[]) {
    const lists = await it.listings(), out = new Map<string, { last: number | null; low: number | null; sales: number }>();
    for (const d of new Set(defs)) { const sales = await it.salesOf(d, 200); const open = lists.filter(l => l.def === d).map(l => l.price);
      out.set(d, { last: sales[0]?.price ?? null, low: open.length ? Math.min(...open) : null, sales: sales.length }); }
    return out;
  }
  /** short market values (value, status, 30 d change, small curve) for the types shown; never blocks the window */
  private async brief(it: ItemStore, defs: string[]) { try { return await it.valueBrief([...new Set(defs)]); } catch (e: any) { console.warn('[market] value', String(e?.message ?? e).slice(0, 160)); return {}; } }
  private ok(s: Session, op: string, extra: Record<string, unknown> = {}) { s.send({ h: 'mk_ok', op, ...extra } as any); }
  private bad(s: Session, op: string, code: string) { s.send({ h: 'mk_err', op, code } as any); }

  async handle(s: Session, pk: any) {
    const op = String(pk.h);
    if (!s.user || s.user.guest) { this.bad(s, op, 'not_logged_in'); return; }
    // local tests and development only (never in production: TEST_HOOKS is not set there, and only the in-memory
    // registry has ownerGrant): MARKET_TEST_ADMIN=<name> gets every admin permission, like the first admin by SQL
    if (process.env.TEST_HOOKS === '1' && process.env.MARKET_TEST_ADMIN && s.user.name.toLowerCase() === process.env.MARKET_TEST_ADMIN.toLowerCase()) {
      const m = await reg().catch(() => null); const mem = m?.items as any;
      if (mem && typeof mem.ownerGrant === 'function') for (const p of PERM_LIST) mem.ownerGrant(s.user.id, p);
      if (mem && mem.settings && process.env.MARKET_TEST_START) mem.settings.startBalance = Number(process.env.MARKET_TEST_START);   // isot saldot ulkoasutestiin
    }
    // local tests only: move the in-memory registry's clock (to build price history over days). Refused everywhere else.
    if (op === 'mk_test_clock') {
      const m = await reg().catch(() => null); const mem = m?.items as any;
      if (process.env.TEST_HOOKS !== '1' || !mem || typeof mem.ownerGrant !== 'function' || !okInt(pk.price, 1, 1e7)) { this.bad(s, op, 'no_permission'); return; }
      const hours = pk.price - 100000; mem.clock = () => Date.now() + hours * 3600000; this.ok(s, op, { hours }); return;
    }
    try { await this.run(s, pk, op); }
    catch (e: any) {
      const m = await reg().catch(() => null);
      const code = m ? m.errCode(String(e?.message ?? '')) : 'registry_off';
      const known = /^[a-z_]{2,30}$/.test(code) ? code : 'error';
      if (known === 'error') { console.warn('[market]', op, String(e?.message ?? e).slice(0, 200)); Bugs.server('market ' + op + ': ' + String(e?.message ?? e).slice(0, 200), String(e?.stack ?? '').slice(0, 1500)); }
      this.bad(s, op, known);
    }
  }

  private async player(name: unknown) { if (!okStr(name, 1, 20)) throw new Error('no_player'); const p = await store.byName(String(name).trim()); if (!p) throw new Error('no_player'); return p; }

  private async run(s: Session, pk: any, op: string) {
    switch (op) {
      case 'mk_me': return this.me(s);
      case 'mk_list': return this.list(s);
      case 'mk_hist': {
        const { it, a } = await this.ctx(s);
        const [tr, defs] = await Promise.all([it.trades(a.id, 50), this.defMap(it)]);
        const names = new Map<number, string>();
        for (const id of new Set(tr.flatMap(t => [t.seller, t.buyer]))) names.set(id, (await store.byId(id))?.name ?? '?');
        s.send({ h: 'mk_hist', list: tr.map(t => ({ at: t.at, price: t.price, fee: t.fee, serial: t.serial, sold: t.seller === a.id, other: names.get(t.seller === a.id ? t.buyer : t.seller), ...this.card(defs.get(t.def), t.def) })) } as any);
        return;
      }
      case 'mk_sell': {
        if (!okInt(pk.item, 1, 1e12) || !okInt(pk.price, 1, 1e7) || !REF.test(String(pk.ref))) throw new Error('bad_price');
        const { it, a } = await this.ctx(s); const id = await it.sell(a, pk.item, pk.price, pk.ref);
        this.ok(s, op, { listing: id }); this.dirty(); await this.me(s); return;
      }
      case 'mk_unsell': {
        if (!okInt(pk.listing, 1, 1e12)) throw new Error('no_listing');
        const { it, a } = await this.ctx(s); await it.unsell(a, pk.listing); this.ok(s, op); this.dirty(); await this.me(s); return;
      }
      case 'mk_reprice': {
        if (!okInt(pk.listing, 1, 1e12) || !okInt(pk.price, 1, 1e7)) throw new Error('bad_price');
        const { it, a } = await this.ctx(s); const changed = await it.reprice(a, pk.listing, pk.price);
        this.ok(s, op, { price: pk.price, changed }); this.dirty(); await this.me(s); return;
      }
      case 'mk_item': {   // item card: the copy, its owners, the type's market numbers (not a valuation)
        if (!okInt(pk.item, 1, 1e12)) throw new Error('no_item');
        const { it } = await this.ctx(s); const c = await it.copy(pk.item); if (!c) throw new Error('no_item');
        const [d, hist, pi] = await Promise.all([it.def(c.def), it.history(c.id), this.priceInfo(it, [c.def])]);
        const names = new Map<number, string>();
        for (const id of new Set([c.owner, ...hist.flatMap(h => [h.from, h.to]).filter((x): x is number => x != null)])) names.set(id, (await store.byId(id))?.name ?? '?');
        const listing = (await it.listings()).find(l => l.item === c.id);
        const value = await it.value(c.def).catch((e: any) => { console.warn('[market] value', String(e?.message ?? e).slice(0, 160)); return null; });
        s.send({ h: 'mk_item', value, item: { id: c.id, serial: c.serial, location: c.location, owner: names.get(c.owner), listing: listing?.id ?? null, price: listing?.price ?? null, ...this.card(d ?? undefined, c.def) },
          market: pi.get(c.def), hist: hist.map(h => ({ kind: h.kind, from: h.from == null ? null : names.get(h.from), to: h.to == null ? null : names.get(h.to), price: h.price, at: h.at })).reverse() } as any);
        return;
      }
      case 'mk_buy': {
        if (!okInt(pk.listing, 1, 1e12) || !REF.test(String(pk.ref))) throw new Error('no_listing');
        const { it, a } = await this.ctx(s);
        const before = (await it.listings()).find(l => l.id === pk.listing);
        const r = await it.buy(a, pk.listing, pk.ref, okInt(pk.price, 1, 1e7) ? pk.price : undefined);
        if (before) await it.value(before.def).catch(() => null);   // the value follows the trade at once (recorded on the server)
        this.ok(s, op, { price: r.price, coins: r.balance }); this.dirty(); await this.me(s);
        if (before) {   // the seller hears about it (if online) and sees the new balance
          const seller = this.online.get(before.seller);
          if (seller) { const d = await it.def(before.def); seller.send({ h: 'mk_sold', name: d?.name ?? before.def, price: r.price, got: r.price - r.fee, buyer: s.user!.name } as any); void this.me(seller).catch(() => {}); }
        }
        return;
      }
      case 'mk_gift': {
        if (!okInt(pk.item, 1, 1e12) || !REF.test(String(pk.ref))) throw new Error('no_item');
        const to = await this.player(pk.to); const { it, a } = await this.ctx(s);
        await it.gift(a, pk.item, to.id, pk.ref); this.ok(s, op, { to: to.name }); await this.me(s);
        const t = this.online.get(to.id); if (t) { const c = await it.copy(pk.item); const d = c ? await it.def(c.def) : null; t.send({ h: 'mk_gift_in', from: s.user!.name, name: d?.name ?? '' } as any); void this.me(t).catch(() => {}); }
        return;
      }
      // ---------------- admin (each needs its permission and a reason; the registry checks both) ----------------
      case 'adm_get': return this.admin(s);
      case 'adm_grant': case 'adm_define': case 'adm_release': case 'adm_issue': case 'adm_remove': case 'adm_flag': if (!okStr(pk.reason, 3, 200)) throw new Error('reason_required');
        if (op !== 'adm_define' && op !== 'adm_release' && String(pk.reason).trim().length < 10) throw new Error('reason_too_short');
    }
    if (op === 'adm_flag') {   // a finished trade marked as a test or manipulation: kept in the books, left out of the value
      if (!okInt(pk.listing, 1, 1e12) || !['test', 'manipulation'].includes(pk.kind)) throw new Error('no_listing');
      const { it, a } = await this.ctx(s); const changed = await it.flagTrade(a, String(pk.reason), pk.listing, pk.kind);
      this.ok(s, op, { changed }); this.dirty(); await this.admin(s); return;
    }
    switch (op) {
      case 'adm_grant': {
        if (!PERM_LIST.includes(pk.perm) || !okStr(pk.reason, 3, 200)) throw new Error('reason_required');
        const p = await this.player(pk.name); const { it, a } = await this.ctx(s);
        const done = pk.off === true ? await it.revoke(a, pk.reason, p.id, pk.perm) : await it.grant(a, pk.reason, p.id, pk.perm);
        this.ok(s, op, { changed: done }); await this.admin(s); return;
      }
      case 'adm_define': {
        if (!okStr(pk.id, 2, 40) || !okStr(pk.name, 1, 60) || !['common', 'rare', 'ltd'].includes(pk.rarity) || !okStr(pk.reason, 3, 200)) throw new Error('bad_def');
        if (pk.rarity === 'ltd' && !okInt(pk.max, 1, 100000)) throw new Error('bad_def');
        const { it, a } = await this.ctx(s);
        await it.define(a, pk.reason, { id: String(pk.id).trim(), name: String(pk.name).trim(), rarity: pk.rarity, maxEdition: pk.rarity === 'ltd' ? pk.max : null });
        this.ok(s, op); await this.admin(s); return;
      }
      case 'adm_release': {
        if (!okStr(pk.id, 2, 40) || !okStr(pk.reason, 3, 200)) throw new Error('bad_def');
        const { it, a } = await this.ctx(s); await it.release(a, pk.reason, pk.id); this.ok(s, op); await this.admin(s); return;
      }
      case 'adm_issue': {
        if (!okStr(pk.def, 2, 40) || !okStr(pk.reason, 3, 200) || !REF.test(String(pk.ref))) throw new Error('bad_def');
        const to = await this.player(pk.to); const { it, a } = await this.ctx(s);
        const r = await it.issue(a, pk.reason, pk.def, to.id, pk.ref); this.ok(s, op, { id: r.id, serial: r.serial, to: to.name }); await this.admin(s);
        const t = this.online.get(to.id); if (t) { const d = await it.def(pk.def); t.send({ h: 'mk_gift_in', from: 'Pixeltown', name: d?.name ?? pk.def } as any); void this.me(t).catch(() => {}); }
        return;
      }
      case 'adm_remove': {
        if (!okInt(pk.item, 1, 1e12) || !okStr(pk.reason, 3, 200) || !REF.test(String(pk.ref))) throw new Error('no_item');
        const { it, a } = await this.ctx(s); const c = await it.copy(pk.item);
        await it.remove(a, pk.reason, pk.item, pk.ref); this.ok(s, op); this.dirty(); await this.admin(s);
        if (c) { const t = this.online.get(c.owner); if (t) void this.me(t).catch(() => {}); }
        return;
      }
      case 'adm_items': {   // copies of one type, to pick one to remove
        if (!okStr(pk.def, 2, 40)) throw new Error('no_item');
        const { it, a } = await this.ctx(s); if (!(await it.perms(a.id)).length) throw new Error('no_permission');
        const list = await it.copiesOf(pk.def), names = new Map<number, string>();
        for (const id of new Set(list.map(c => c.owner))) names.set(id, (await store.byId(id))?.name ?? '?');
        s.send({ h: 'adm_items', def: pk.def, list: list.map(c => ({ id: c.id, serial: c.serial, owner: names.get(c.owner), location: c.location })) } as any); return;
      }
    }
  }
}
