// Friends and private messages. A friendship needs both: one asks, the other accepts. Private messages go only
// between friends, are stored in the database (so they wait for an offline friend) and follow the chat rules
// (no links or code, a moderator's mute covers them too). Friends see each other come online and go offline.
import type { Session } from '../net/session.js';
import { store } from '../db/store.js';

const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|fi|net|org|io|gg|xyz|ru|me)\b)/i;
const CODE = /<\s*\/?\s*[a-z]+|javascript:|[{};]{2,}/i;

export class Social {
  private okFriends = new Map<number, Set<number>>();   // uid -> friend ids (accepted), for online users
  private last = new Map<number, number[]>();          // uid -> recent message times (rate limit)
  constructor(private online: Map<number, Session>, private muted: (name: string) => boolean) {}

  private async list(s: Session) {
    const me = s.user!.id, rows = await store.friends(me);
    this.okFriends.set(me, new Set(rows.filter(r => r.status === 'ok').map(r => r.id)));
    s.send({ h: 'f_list', list: rows.map(r => ({ ...r, on: r.status === 'ok' && this.online.has(r.id) })) });
  }
  /** after a login: my friends list, and my friends hear that I came online */
  async loggedIn(s: Session) {
    await this.list(s).catch(e => console.warn('[friends]', e.message));
    this.tellFriends(s.user!.id, true);
  }
  loggedOut(uid: number) { this.tellFriends(uid, false); this.okFriends.delete(uid); this.last.delete(uid); }
  private tellFriends(uid: number, on: boolean) {
    for (const f of this.okFriends.get(uid) ?? []) this.online.get(f)?.send({ h: 'f_on', id: uid, on });
  }
  private refresh(uid: number) { const s = this.online.get(uid); if (s) void this.list(s).catch(() => {}); }

  async handle(s: Session, pk: any) {
    const me = s.user!.id, name = s.user!.name;
    switch (pk.h) {
      case 'f_list': return this.list(s);
      case 'f_add': {
        const t = pk.id ? await store.byId(pk.id) : await store.byName(pk.name);
        if (!t) { s.send({ h: 'notice', key: 'f_not_found' }); return; }
        if (t.id === me) return;
        const r = await store.friendAsk(me, t.id);
        if (r === 'exists') { s.send({ h: 'notice', key: 'f_exists' }); return; }
        if (r === 'sent') { s.send({ h: 'notice', key: 'f_sent' }); this.online.get(t.id)?.send({ h: 'f_req', from: { id: me, name, char: s.user!.char, skin: s.user!.skin } }); }
        this.refresh(me); this.refresh(t.id);
        if (r === 'accepted') { s.send({ h: 'notice', key: 'f_now_friends' }); this.online.get(t.id)?.send({ h: 'f_new', id: me, name }); }
        return;
      }
      case 'f_accept': {
        if (await store.friendAccept(me, pk.id)) { this.refresh(me); this.refresh(pk.id); this.online.get(pk.id)?.send({ h: 'f_new', id: me, name }); }
        return;
      }
      case 'f_del': { await store.friendDel(me, pk.id); this.refresh(me); this.refresh(pk.id); return; }
      case 'dm_hist': {
        if (!this.okFriends.get(me)?.has(pk.with)) return;
        const list = await store.dmList(me, pk.with, 60); await store.dmRead(me, pk.with);
        s.send({ h: 'dm_hist', with: pk.with, list }); return;
      }
      case 'dm_read': { await store.dmRead(me, pk.from); return; }
      case 'dm_send': {
        const to = pk.to as number, text = String(pk.text).replace(/\s+/g, ' ').trim();
        if (!text) return;
        if (!this.okFriends.get(me)?.has(to)) { s.send({ h: 'notice', key: 'dm_not_friend' }); return; }
        if (this.muted(name)) { s.send({ h: 'notice', key: 'you_muted' }); return; }
        if (LINK.test(text)) { s.send({ h: 'notice', key: 'chat_link' }); return; }
        if (CODE.test(text)) { s.send({ h: 'notice', key: 'chat_code' }); return; }
        const now = Date.now(), l = (this.last.get(me) ?? []).filter(t => now - t < 10_000);
        if (l.length >= 6) { s.send({ h: 'notice', key: 'chat_slow' }); return; }
        l.push(now); this.last.set(me, l);
        const m = await store.dmAdd(me, to, text.slice(0, 300));
        s.send({ h: 'dm', m, name: '' });
        this.online.get(to)?.send({ h: 'dm', m, name });
        return;
      }
      case 'pub': {   // someone's public profile card: real numbers and badges
        const r = await store.byName(String(pk.name)); if (!r) return;
        const b = (r.save?.bdg ?? {}) as { earned?: Record<string, unknown>; sel?: string };
        const wk = (await import('../game/accounts.js')).weekKey();
        s.send({ h: 'pub', p: { name: r.name, char: r.char, skin: r.skins[r.char] ?? 'perus', matches: r.matches, wins: Object.values(r.wins).reduce((a, x) => a + Number(x || 0), 0), best: r.best,
          week: r.weekKey === wk ? r.scoreWeek : 0, all: r.scoreAll, earned: Object.keys(b.earned ?? {}).slice(0, 80), fav: typeof b.sel === 'string' ? b.sel : null, mod: r.mod, rank: r.rank } });
        return;
      }
      case 'report': {
        await store.report(name, String(pk.who).slice(0, 40), String(pk.reason).slice(0, 60), String(pk.text ?? '').slice(0, 500));
        console.log(`[report] ${name} -> ${pk.who}: ${pk.reason}`);
        return;
      }
    }
  }
}
