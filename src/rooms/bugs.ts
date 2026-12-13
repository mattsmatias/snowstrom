// Bug log packets. Players' games report their own errors (bug_report); staff (audit_read or staff_admin) read and mark
// them (bug_list, bug_mark). Online staff hear about a NEW kind of error at once (bug_new). Reports are rate limited per
// session; nothing is reported for guests. The server records its own failures with Bugs.server(...).
import type { Session } from '../net/session.js';
import { BUG_KINDS, type BugIn } from '../db/bugs.js';

type Mod = typeof import('../db/bugs.js');
let mod: Promise<Mod> | null = null;
const reg = () => (mod ??= import('../db/bugs.js'));
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);

export class Bugs {
  private static self: Bugs | null = null;
  constructor(private online: Map<number, Session>) { Bugs.self = this; }
  static owns(h: string) { return h.startsWith('bug_'); }
  private rate = new WeakMap<Session, { t: number; n: number; total: number }>();

  private async staff(id: number) { const m = await import('../db/items.js'); const p = await m.items.perms(id); return p.includes('audit_read') || p.includes('staff_admin'); }
  private async tellStaff(row: { id: number }, b: BugIn) {
    for (const o of this.online.values()) if (o.user && !o.user.guest && await this.staff(o.user.id).catch(() => false)) o.send({ h: 'bug_new', id: row.id, kind: b.kind, message: b.message } as any);
  }
  /** the server's own failures (no player) */
  private static seen = new Map<string, number>();
  static server(message: string, detail?: string) {
    const b = Bugs.self; if (!b) return;
    // the same server failure at most once a minute, and at most 60 different ones an hour (a broken loop or a hostile
    // client must not fill the log); the database counts the rest as repeats anyway
    const now = Date.now(), last = Bugs.seen.get(message);
    if (last && now - last < 60000) return;
    for (const [k, t] of Bugs.seen) if (now - t > 3600000) Bugs.seen.delete(k);
    if (!last && Bugs.seen.size >= 60) return;
    Bugs.seen.set(message, now);
    const bug: BugIn = { kind: 'server', message: message.slice(0, 300), detail: detail?.slice(0, 2000) ?? null, page: null, client: 'server', room: null };
    void reg().then(m => m.bugs.report(null, bug)).then(r => { if (r.new) void b.tellStaff(r, bug); }).catch(() => {});
  }

  async handle(s: Session, pk: any) {
    const op = String(pk.h);
    if (!s.user || s.user.guest) return;
    try {
      const { bugs } = await reg();
      if (op === 'bug_report') {
        const now = Date.now(), r = this.rate.get(s) ?? { t: now, n: 0, total: 0 };
        if (now - r.t > 60000) { r.t = now; r.n = 0; }
        if (++r.n > 20 || ++r.total > 300) { this.rate.set(s, r); return; }   // one broken game must not flood the log
        this.rate.set(s, r);
        if (!BUG_KINDS.includes(pk.kind)) return;
        const b: BugIn = { kind: pk.kind, message: str(pk.msg, 300) ?? '', detail: str(pk.detail, 2000), page: str(pk.page, 200), client: str(pk.client, 200), room: str(pk.room, 40) };
        if (!b.message) return;
        const res = await bugs.report(s.user.id, b);
        if (res.new) void this.tellStaff(res, b);
        return;
      }
      if (op === 'bug_list') { s.send({ h: 'bug_list', open: pk.open !== false, list: await bugs.list(s.user.id, pk.open !== false, 100) } as any); return; }
      if (op === 'bug_mark') {
        if (!Number.isInteger(pk.id) || !['new', 'seen', 'fixed'].includes(pk.status)) throw new Error('bad_def');
        const changed = await bugs.mark(s.user.id, pk.id, pk.status);
        s.send({ h: 'bug_ok', id: pk.id, status: pk.status, changed } as any);
        s.send({ h: 'bug_list', open: pk.open !== false, list: await bugs.list(s.user.id, pk.open !== false, 100) } as any);
        return;
      }
    } catch (e: any) {
      const m = await import('../db/items.js').catch(() => null);
      const code = m ? m.errCode(String(e?.message ?? '')) : 'error';
      s.send({ h: 'bug_err', op, code: /^[a-z_]{2,30}$/.test(code) ? code : 'error' } as any);
    }
  }
}
