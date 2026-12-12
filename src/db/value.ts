// Market value of RARE and LTD types (migration 013), in memory for local runs and tests. Production uses the database
// functions of 013 (pixel.market_value, market_value_brief, market_flag); this file follows the same rules step by
// step so the game behaves the same with and without a database. See 013_market_value.sql for the rules in words.

export type FlagKind = 'self_trade' | 'roundtrip' | 'wash_cycle' | 'pair_repeat' | 'pair_network' | 'coin_funnel' | 'price_outlier' | 'test' | 'manipulation';
export interface TradeRow { listing: number; item: number; def: string; seller: number; buyer: number; price: number; at: number }
export interface Flag { listing: number; kind: FlagKind; excluded: boolean; note: string; actor: string | null; at: number }
export interface Snapshot { id: number; def: string; at: number; value: number | null; status: 'ok' | 'stale' | 'insufficient'; trades: number; pairs: number }
export interface ValueSettings { windowDays: number; minTrades: number; minPairs: number; startBalance: number }
export type Point = [number, number, string];   // [unix seconds, value, status]
export interface ValueCard {
  def: string; rarity: string; status: 'ok' | 'stale' | 'insufficient' | 'none';
  value?: number | null; trades?: number; pairs?: number; minTrades?: number; minPairs?: number; windowDays?: number;
  change?: Record<'24h' | '7d' | '30d' | '90d', number | null>; updated?: string; series90?: Point[]; seriesAll?: Point[];
  lastPrice?: number | null; lastAt?: string | null; lowAsk?: number | null; high?: number | null; count?: number; excluded?: number;
  maxEdition?: number | null; existing?: number;
}
export interface Brief { value: number | null; status: string; pct30: number | null; spark: number[] }

const DAY = 86400000;
export const medianInt = (p: number[]) => {
  if (!p.length) return null; const a = [...p].sort((x, y) => x - y), n = a.length;
  return n % 2 ? a[(n - 1) / 2] : Math.floor((a[n / 2 - 1] + a[n / 2]) / 2);
};
const pairKey = (a: number, b: number) => Math.min(a, b) + ':' + Math.max(a, b);
const before = (x: TradeRow, r: TradeRow) => x.at < r.at || (x.at === r.at && x.listing < r.listing);
const thin = <T>(rows: T[], max: number) => rows.length <= max ? rows : rows.filter((_, i) => i + 1 === rows.length || i % Math.ceil(rows.length / max) === 0);

export class ValueBook {
  readonly flags: Flag[] = []; readonly snaps: Snapshot[] = []; private seq = 0;
  constructor(private now: () => number) {}
  accepted(listing: number) { return !this.flags.some(f => f.listing === listing && f.excluded); }
  private flag(listing: number, kind: FlagKind, excluded: boolean, note: string, actor: string | null = null) {
    if (this.flags.some(f => f.listing === listing && f.kind === kind)) return false;
    this.flags.push({ listing, kind, excluded, note, actor, at: this.now() }); return true;
  }
  /** automatic checks (same order and rules as pixel.market_flag_scan) */
  scan(def: string, all: TradeRow[], st: ValueSettings, walletStart: (p: number) => number | undefined) {
    const win = st.windowDays * DAY, now = this.now();
    const mine = all.filter(t => t.def === def && t.at > now - win - 5 * DAY).sort((a, b) => a.at - b.at || a.listing - b.listing);
    for (const r of mine) {
      if (r.seller === r.buyer) this.flag(r.listing, 'self_trade', true, 'Sama tili myyjänä ja ostajana');
      if (all.some(x => x.item === r.item && x.listing !== r.listing && x.seller === r.buyer && x.buyer === r.seller && Math.abs(x.at - r.at) <= win))
        this.flag(r.listing, 'roundtrip', true, 'Sama kappale kulki edestakaisin samojen tilien välillä');
      if (all.filter(x => x.item === r.item && x.listing !== r.listing && before(x, r) && x.at >= r.at - 7 * DAY).length >= 2)
        this.flag(r.listing, 'wash_cycle', true, 'Sama kappale myyty yli kaksi kertaa 7 päivässä');
      if (all.filter(x => x.def === def && before(x, r) && x.at >= r.at - win && pairKey(x.seller, x.buyer) === pairKey(r.seller, r.buyer)).length >= 2)
        this.flag(r.listing, 'pair_repeat', true, 'Samojen tilien välinen toistuva kauppa');
      if (all.some(x => x.listing !== r.listing && x.seller === r.buyer && x.buyer === r.seller && Math.abs(x.at - r.at) <= win))
        this.flag(r.listing, 'pair_network', true, 'Tilit käyvät kauppaa keskenään molempiin suuntiin');
      const prior = all.filter(x => x.def === def && before(x, r) && x.at >= r.at - win && this.accepted(x.listing)).map(x => x.price);
      if (prior.length >= 3) {
        const med = medianInt(prior)!;
        if (r.price > med * 3 || r.price * 3 < med) this.flag(r.listing, 'price_outlier', false, `Poikkeava hinta ${r.price} (aiempi mediaani ${med}) – tarkistettavaksi, ei automaattisesti väärinkäyttöä`);
        const young = (p: number) => { const s = walletStart(p); return s !== undefined && s > r.at - 3 * DAY; };
        if ((young(r.buyer) || young(r.seller)) && r.price >= med * 2 && r.price * 10 >= st.startBalance * 8)
          this.flag(r.listing, 'coin_funnel', true, `Uusi tili, hinta ${r.price} on moninkertainen aiempaan mediaaniin ${med}`);
      }
    }
  }
  calc(def: string, all: TradeRow[], st: ValueSettings) {
    const now = this.now(), t = all.filter(x => x.def === def && x.at > now - st.windowDays * DAY && this.accepted(x.listing));
    const pairs = new Set(t.map(x => pairKey(x.seller, x.buyer))).size;
    return { value: t.length >= st.minTrades && pairs >= st.minPairs ? medianInt(t.map(x => x.price)) : null, trades: t.length, pairs };
  }
  private latest(def: string, ok = false) { for (let i = this.snaps.length - 1; i >= 0; i--) { const s = this.snaps[i]; if (s.def === def && (!ok || s.status === 'ok')) return s; } return undefined; }
  private okAt(def: string, t: number) { let best: Snapshot | undefined; for (const s of this.snaps) if (s.def === def && s.status === 'ok' && s.at <= t && (!best || s.at >= best.at)) best = s; return best?.value ?? null; }
  /** test helper: write a snapshot at an earlier time (like backdating rows in the database tests) */
  record(def: string, at: number, value: number | null, status: Snapshot['status'], trades: number, pairs: number) {
    const s = { id: ++this.seq, def, at, value, status, trades, pairs }; this.snaps.push(s); this.snaps.sort((a, b) => a.at - b.at || a.id - b.id); return s;
  }
  /** recalculate and record (pixel.market_value) */
  value(def: { id: string; rarity: string; maxEdition: number | null }, all: TradeRow[], st: ValueSettings, walletStart: (p: number) => number | undefined,
    openAsks: number[], existing: number): ValueCard {
    if (def.rarity === 'common') return { def: def.id, rarity: def.rarity, status: 'none' };
    this.scan(def.id, all, st, walletStart);
    const c = this.calc(def.id, all, st), now = this.now();
    let status: Snapshot['status'], v: number | null;
    if (c.value !== null) { status = 'ok'; v = c.value; }
    else { const ok = this.latest(def.id, true); status = ok ? 'stale' : 'insufficient'; v = ok?.value ?? null; }
    let last = this.latest(def.id);
    if (!last || last.status !== status || last.value !== v || last.trades !== c.trades || last.pairs !== c.pairs || last.at < now - DAY) last = this.record(def.id, now, v, status, c.trades, c.pairs);
    const change = {} as Record<'24h' | '7d' | '30d' | '90d', number | null>;
    for (const [k, d] of [['24h', 1], ['7d', 7], ['30d', 30], ['90d', 90]] as const) { const base = this.okAt(def.id, now - d * DAY); change[k] = base === null || v === null ? null : Math.round((v - base) * 1000 / base) / 10; }
    const pts = (s: Snapshot): Point => [Math.floor(s.at / 1000), s.value!, s.status];
    const withV = this.snaps.filter(s => s.def === def.id && s.value !== null);
    const in90 = withV.filter(s => s.at > now - 90 * DAY), pre = withV.filter(s => s.at <= now - 90 * DAY).pop();
    const mine = all.filter(x => x.def === def.id), acc = mine.filter(x => this.accepted(x.listing)).sort((a, b) => b.at - a.at || b.listing - a.listing);
    return { def: def.id, rarity: def.rarity, value: v, status, trades: c.trades, pairs: c.pairs, minTrades: st.minTrades, minPairs: st.minPairs, windowDays: st.windowDays,
      change, updated: new Date(last.at).toISOString(), series90: thin([...(pre ? [pre] : []), ...in90], 240).map(pts), seriesAll: thin(withV, 240).map(pts),
      lastPrice: acc[0]?.price ?? null, lastAt: acc[0] ? new Date(acc[0].at).toISOString() : null, lowAsk: openAsks.length ? Math.min(...openAsks) : null,
      high: acc.length ? Math.max(...acc.map(x => x.price)) : null, count: acc.length, excluded: mine.length - acc.length, maxEdition: def.maxEdition, existing };
  }
  brief(def: string, refresh: () => void): Brief {
    let last = this.latest(def); if (!last || last.at < this.now() - 6 * 3600000) { refresh(); last = this.latest(def); }
    const now = this.now(), base = this.okAt(def, now - 30 * DAY), v = last?.value ?? null;
    return { value: v, status: last?.status ?? 'insufficient', pct30: base === null || v === null ? null : Math.round((v - base) * 1000 / base) / 10,
      spark: thin(this.snaps.filter(s => s.def === def && s.value !== null && s.at > now - 30 * DAY), 24).map(s => s.value!) };
  }
  manual(listing: number, kind: 'test' | 'manipulation', reason: string, actor: string) { return this.flag(listing, kind, true, reason.trim(), actor); }
}
