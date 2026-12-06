// Parties (the Party Beacon): a leader invites players from the lobby; whoever accepts joins. The leader queues
// the whole party at once, and the matchmaker keeps a party on the same team. Everything is on the server, so every
// member sees the same party, and nobody can be put in a party without saying yes.
import type { Session } from '../net/session.js';

export type PMode = '3v3' | '5v5';
export interface Party { id: number; leader: number; mode: PMode; members: number[] }   // members includes the leader
const MAX: Record<PMode, number> = { '3v3': 3, '5v5': 5 };
const INVITE_MS = 20_000;

export class Parties {
  private byId = new Map<number, Party>();
  private ofUid = new Map<number, Party>();
  private invites = new Map<string, NodeJS.Timeout>();   // `${from}>${to}` -> expiry
  private seq = 0;
  constructor(private online: Map<number, Session>, private inLobby: (s: Session) => boolean) {}

  of(uid: number) { return this.ofUid.get(uid) ?? null; }
  /** sessions of a party, leader first (only the ones still online) */
  sessions(p: Party) { return p.members.map(u => this.online.get(u)).filter((s): s is Session => !!s && s.ws.readyState === 1); }

  private view(p: Party) {
    return { id: p.id, leader: p.leader, mode: p.mode, max: MAX[p.mode],
      members: p.members.map(u => { const s = this.online.get(u); return { id: u, name: s?.user?.name ?? '?', ch: s?.user?.char ?? 'ruska', skin: s?.user?.skin ?? 'perus' }; }),
      pending: [...this.invites.keys()].filter(k => k.startsWith(p.leader + '>')).map(k => Number(k.split('>')[1])) };
  }
  private push(p: Party) { const v = this.view(p); for (const s of this.sessions(p)) s.send({ h: 'p_state', p: v }); }
  private mine(s: Session) { const uid = s.user!.id; let p = this.ofUid.get(uid);
    if (!p) { p = { id: ++this.seq, leader: uid, mode: '3v3', members: [uid] }; this.byId.set(p.id, p); this.ofUid.set(uid, p); }
    return p; }

  invite(s: Session, to: number) {
    const me = s.user!.id, t = this.online.get(to);
    if (to === me || !t?.user) return;
    const cur = this.ofUid.get(me);
    if (cur && cur.leader !== me) { s.send({ h: 'notice', key: 'p_not_leader' }); return; }
    if (!this.inLobby(t)) { s.send({ h: 'notice', key: 'p_unavailable' }); return; }
    const tp = this.ofUid.get(to); if (tp && tp.members.length > 1) { s.send({ h: 'notice', key: 'p_in_party' }); return; }
    const p = this.mine(s), key = `${me}>${to}`;
    const pend = [...this.invites.keys()].filter(k => k.startsWith(me + '>')).length;
    if (p.members.length + pend >= MAX[p.mode] || this.invites.has(key)) return;
    this.invites.set(key, setTimeout(() => { this.invites.delete(key); this.push(p); s.send({ h: 'p_ans', who: to, yes: false, why: 'timeout' }); }, INVITE_MS));
    t.send({ h: 'p_inv', from: { id: me, name: s.user!.name, ch: s.user!.char, skin: s.user!.skin }, mode: p.mode });
    this.push(p);
  }
  answer(s: Session, from: number, yes: boolean) {
    const me = s.user!.id, key = `${from}>${me}`, tm = this.invites.get(key);
    if (!tm) { if (yes) s.send({ h: 'notice', key: 'p_expired' }); return; }
    clearTimeout(tm); this.invites.delete(key);
    const L = this.online.get(from), p = this.ofUid.get(from);
    if (!L || !p || p.leader !== from) { if (yes) s.send({ h: 'notice', key: 'p_expired' }); return; }
    L.send({ h: 'p_ans', who: me, name: s.user!.name, yes });
    if (!yes) { this.push(p); return; }
    if (p.members.length >= MAX[p.mode]) { s.send({ h: 'notice', key: 'p_full' }); this.push(p); return; }
    this.leave(s, true);                                  // out of any old (solo) party first
    p.members.push(me); this.ofUid.set(me, p); this.push(p);
  }
  setMode(s: Session, mode: PMode) {
    const p = this.mine(s); if (p.leader !== s.user!.id) return;
    if (p.members.length > MAX[mode]) { s.send({ h: 'notice', key: 'p_too_many' }); this.push(p); return; }
    p.mode = mode; this.push(p);
  }
  kick(s: Session, who: number) {
    const p = this.ofUid.get(s.user!.id); if (!p || p.leader !== s.user!.id || who === p.leader) return;
    if (!p.members.includes(who)) return;
    p.members = p.members.filter(u => u !== who); this.ofUid.delete(who);
    this.online.get(who)?.send({ h: 'p_state', p: null, why: 'kicked' });
    this.push(p);
  }
  /** leave my party (a leader leaving hands the lead to the next one) */
  leave(s: Session, quiet = false) {
    const uid = s.user?.id; if (uid === undefined) return;
    for (const k of [...this.invites.keys()]) if (k.startsWith(uid + '>') || k.endsWith('>' + uid)) { clearTimeout(this.invites.get(k)!); this.invites.delete(k); }
    const p = this.ofUid.get(uid); if (!p) return;
    p.members = p.members.filter(u => u !== uid); this.ofUid.delete(uid);
    if (!quiet) s.send({ h: 'p_state', p: null });
    if (!p.members.length) { this.byId.delete(p.id); return; }
    if (p.leader === uid) p.leader = p.members[0];
    if (p.members.length === 1) { const last = this.online.get(p.members[0]); this.ofUid.delete(p.members[0]); this.byId.delete(p.id); last?.send({ h: 'p_state', p: null, why: 'alone' }); return; }
    this.push(p);
  }
  /** all of a party's members are back after a match: show them the party again */
  refresh(s: Session) { const p = this.ofUid.get(s.user!.id); if (p) this.push(p); else s.send({ h: 'p_state', p: null }); }
}
