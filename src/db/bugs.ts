// Automatic bug log (migration 014). Production: database functions pixel.bug_report / bug_list / bug_mark through the
// Pixeltown login. Local runs and tests: the same rules in memory.
import { createHash } from 'node:crypto';
import { items, PgItems, errCode } from './items.js';
import { store } from './store.js';

export type BugKind = 'js' | 'promise' | 'resource' | 'server' | 'ui' | 'net' | 'perf';
export const BUG_KINDS: BugKind[] = ['js', 'promise', 'resource', 'server', 'ui', 'net', 'perf'];
/** same rule as pixel.bug_report (015): connection and speed reports group by message alone */
export const bugPrint = (b: BugIn) => createHash('md5').update(b.kind + '|' + b.message.trim() + (b.kind === 'net' || b.kind === 'perf' ? '' : '|' + (b.detail ?? '').slice(0, 300))).digest('hex');
export interface BugIn { kind: BugKind; message: string; detail?: string | null; page?: string | null; client?: string | null; room?: string | null }
export interface BugRow { id: number; firstAt: string; lastAt: string; kind: BugKind; message: string; detail: string | null; page: string | null; client: string | null; room: string | null;
  player: string | null; players: number; count: number; status: 'new' | 'seen' | 'fixed'; statusBy: string | null; statusAt: string | null }
export interface BugStore {
  report(player: number | null, b: BugIn): Promise<{ id: number; new: boolean }>;
  list(actor: number, open: boolean, limit?: number): Promise<BugRow[]>;
  mark(actor: number, id: number, status: 'new' | 'seen' | 'fixed'): Promise<boolean>;
}
const iso = (v: any) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

export class PgBugs implements BugStore {
  constructor(private pool: any) {}
  private async q(sql: string, a: unknown[]) { try { return (await this.pool.query(sql, a)).rows as any[]; } catch (e: any) { throw new Error(errCode(String(e.message))); } }
  async report(player: number | null, b: BugIn) {
    const r = (await this.q('select pixel.bug_report($1, $2, $3, $4, $5, $6, $7) r', [player, b.kind, b.message, b.detail ?? null, b.page ?? null, b.client ?? null, b.room ?? null]))[0].r;
    return { id: Number(r.id), new: !!r.new };
  }
  async list(actor: number, open: boolean, limit = 50) {
    return (await this.q('select * from pixel.bug_list($1, $2, $3)', [actor, open, limit])).map(r => ({ id: Number(r.id), firstAt: iso(r.first_at)!, lastAt: iso(r.last_at)!, kind: r.kind, message: r.message,
      detail: r.detail, page: r.page, client: r.client, room: r.room, player: r.player_name, players: Number(r.players), count: Number(r.count), status: r.status, statusBy: r.status_by, statusAt: iso(r.status_at) }));
  }
  async mark(actor: number, id: number, status: 'new' | 'seen' | 'fixed') { return (await this.q('select pixel.bug_mark($1, $2, $3) r', [actor, id, status]))[0].r as boolean; }
}

export class MemoryBugs implements BugStore {
  rows: (BugRow & { fp: string; playerId: number | null })[] = []; private seq = 0;
  constructor(private perms: (id: number) => Promise<string[]>, private name: (id: number) => Promise<string | null>) {}
  private async can(actor: number) { const p = await this.perms(actor); if (!p.includes('audit_read') && !p.includes('staff_admin')) throw new Error('no_permission'); }
  async report(player: number | null, b: BugIn) {
    if (!BUG_KINDS.includes(b.kind) || !b.message?.trim()) throw new Error('bad_def');
    const fp = bugPrint(b), now = new Date().toISOString();
    const n = player == null ? null : await this.name(player);
    const r = this.rows.find(x => x.fp === fp && x.status !== 'fixed');
    if (r) { r.count++; r.lastAt = now; if (b.detail) r.detail = b.detail.slice(0, 2000); if (r.status !== 'seen') r.status = 'new'; if (player != null && player !== r.playerId) r.players++; if (player != null) { r.playerId = player; r.player = n; } return { id: r.id, new: false }; }
    const row = { id: ++this.seq, firstAt: now, lastAt: now, kind: b.kind, message: b.message.trim().slice(0, 300), detail: b.detail?.slice(0, 2000) ?? null, page: b.page?.slice(0, 200) ?? null,
      client: b.client?.slice(0, 200) ?? null, room: b.room?.slice(0, 40) ?? null, player: n, playerId: player, players: 1, count: 1, status: 'new' as const, statusBy: null, statusAt: null, fp };
    this.rows.push(row); return { id: row.id, new: true };
  }
  async list(actor: number, open: boolean, limit = 50) {
    await this.can(actor);
    return this.rows.filter(r => open ? r.status !== 'fixed' : r.status === 'fixed').sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, Math.min(Math.max(limit, 1), 200))
      .map(({ fp: _f, playerId: _p, ...r }) => ({ ...r }));
  }
  async mark(actor: number, id: number, status: 'new' | 'seen' | 'fixed') {
    await this.can(actor); if (!['new', 'seen', 'fixed'].includes(status)) throw new Error('bad_def');
    const r = this.rows.find(x => x.id === id); if (!r) throw new Error('no_item'); if (r.status === status) return false;
    if (status !== 'fixed' && r.status === 'fixed' && this.rows.some(x => x.fp === r.fp && x.status !== 'fixed')) throw new Error('exists');
    r.status = status; r.statusBy = await this.name(actor); r.statusAt = new Date().toISOString(); return true;
  }
}

export const bugs: BugStore = items instanceof PgItems ? new PgBugs((items as PgItems).pool)
  : new MemoryBugs(id => items.perms(id), async id => (await store.byId(id))?.name ?? null);
