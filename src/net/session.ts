// One connected client. Reads packets, checks their shape and rate, and hands them to the room it is in.
import type { WebSocket } from 'ws';
import { PROTOCOL, type C2S, type S2C } from './protocol.js';
import type { ChatState } from '../game/chat.js';

import type { Profile } from '../db/store.js';

// PixelLab avatar figure string: <cat>-<set>[-<colour>] joined with '.', e.g. hd-pl_base-1.ch-pl_jacket-3 (checked again by the lobby)
const FIG_RE = /^(hd|hr|hat|ch|lg|sh|gl)-[a-z0-9_]{1,40}(-\d{1,2})?(\.(hd|hr|hat|ch|lg|sh|gl)-[a-z0-9_]{1,40}(-\d{1,2})?){0,7}$/;
export interface User { id: number; name: string; mod: boolean; guest: boolean; rank?: number }

let nextSid = 1;

export class Session {
  readonly sid = nextSid++;
  user: User | null = null;
  prof: Profile | null = null;      // the player's account data (null = local test guest)
  token = '';
  room: { leave(s: Session): void; handle(s: Session, p: C2S): void } | null = null;
  helloOk = false;
  chat: ChatState = { last: 0, prev: '', rep: 0 };
  private tokens = 40;          // packet budget: refills 20 per second, burst 40
  private lastRefill = Date.now();
  lastSeen = Date.now();

  constructor(readonly ws: WebSocket, readonly ip: string) {}

  send(p: S2C) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(p)); }

  close(why: string) { this.send({ h: 'error', why }); this.ws.close(4000, why.slice(0, 100)); }

  /** false when the client is sending too much: the packet is dropped */
  spend(): boolean {
    const now = Date.now();
    this.tokens = Math.min(40, this.tokens + (now - this.lastRefill) / 1000 * 20); this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1; return true;
  }
}

const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const str = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;

/** Turns raw text into a known packet, or null if anything about it is off. Unknown fields are ignored. */
export function parsePacket(raw: string): C2S | null {
  if (raw.length > (raw.startsWith('{"h":"save"') ? 60000 : raw.startsWith('{"h":"bug_report"') ? 6000 : 2000)) return null;
  let o: any; try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== 'object' || typeof o.h !== 'string') return null;
  switch (o.h) {
    case 'hello': return num(o.v, 0, 1e6) ? { h: 'hello', v: o.v } : null;
    case 'login': return str(o.ticket, 200) ? { h: 'login', ticket: o.ticket } : null;
    case 'login_guest': return (o.name === undefined || str(o.name, 20)) && (o.char === undefined || str(o.char, 20)) && (o.skin === undefined || str(o.skin, 24))
      && (o.modKey === undefined || str(o.modKey, 100))
      ? { h: 'login_guest', name: o.name, char: o.char, skin: o.skin, modKey: o.modKey } : null;
    case 'room_enter': return o.room === 'lobby' ? { h: 'room_enter', room: 'lobby', x: num(o.x, 0, 5000) ? o.x : undefined, y: num(o.y, 0, 5000) ? o.y : undefined } : null;
    case 'walk': {
      if (!num(o.x, -500, 5000) || !num(o.y, -500, 5000)) return null;
      let path: [number, number][] | undefined;
      if (Array.isArray(o.path) && o.path.length >= 1 && o.path.length <= 80 && o.path.every((q: any) => Array.isArray(q) && q.length === 2 && num(q[0], -500, 5000) && num(q[1], -500, 5000)))
        path = o.path.map((q: number[]) => [q[0], q[1]] as [number, number]);
      return { h: 'walk', x: o.x, y: o.y, path };
    }
    case 'st': {
      const v = o.s; if (!v || typeof v !== 'object') return null;
      const s: any = {};
      if (v.efx === null || (str(v.efx, 20) && /^[a-z_]+$/.test(v.efx))) s.efx = v.efx;
      if (typeof v.afk === 'boolean') s.afk = v.afk;
      if (typeof v.cocoa === 'boolean') s.cocoa = v.cocoa;
      if (Number.isInteger(v.dir) && v.dir >= 0 && v.dir <= 7) s.dir = v.dir;
      if (v.fx === 1 || v.fx === -1) s.fx = v.fx;
      if (v.fig === null || (str(v.fig, 300) && FIG_RE.test(v.fig))) s.fig = v.fig;
      return { h: 'st', s };
    }
    case 'layout': {
      const L = o.L; if (!L || typeof L !== 'object' || Array.isArray(L)) return null;
      const keys = Object.keys(L); if (keys.length > 120) return null;
      const out: any = {};
      for (const k of keys) {
        if (!/^[a-z0-9_]{1,24}$/.test(k)) return null;
        const v = L[k]; if (!v || typeof v !== 'object') return null;
        if (v.h === 1) { out[k] = { h: 1 }; continue; }
        if (!num(v.x, -100, 5000) || !num(v.y, -100, 5000)) return null;
        out[k] = { x: Math.round(v.x), y: Math.round(v.y), f: v.f ? 1 : 0, r: Number.isInteger(v.r) && v.r >= 0 && v.r <= 3 ? v.r : null };
      }
      return { h: 'layout', L: out };
    }
    case 'sync': return { h: 'sync' };
    case 'acc_register': return str(o.name, 16) && str(o.email, 120) && str(o.pass, 100) && str(o.char, 20) ? { h: 'acc_register', name: o.name, email: o.email, pass: o.pass, char: o.char } : null;
    case 'acc_login': return str(o.email, 120) && str(o.pass, 100) ? { h: 'acc_login', email: o.email, pass: o.pass } : null;
    case 'acc_resume': return str(o.token, 100) ? { h: 'acc_resume', token: o.token } : null;
    case 'acc_logout': return { h: 'acc_logout' };
    case 'buy': return ['hero', 'fx', 'pouch'].includes(o.kind) && str(o.id, 24) && str(o.ref, 64) && /^[A-Za-z0-9_-]{8,64}$/.test(o.ref) ? { h: 'buy', kind: o.kind, id: o.id, ref: o.ref } : null;
    case 'save': return o.data && typeof o.data === 'object' && !Array.isArray(o.data) && raw.length < 60000 ? { h: 'save', data: o.data } : null;
    case 'top': return o.kind === 'all' || o.kind === 'week' ? { h: 'top', kind: o.kind } : null;
    case 'q_join': return o.mode === '3v3' || o.mode === '5v5' ? { h: 'q_join', mode: o.mode } : null;
    case 'q_leave': return { h: 'q_leave' };
    case 't_get': return { h: 't_get' };
    case 'p_invite': return num(o.to, 1, 1e12) ? { h: 'p_invite', to: o.to } : null;
    case 'p_answer': return num(o.from, 1, 1e12) && typeof o.yes === 'boolean' ? { h: 'p_answer', from: o.from, yes: o.yes } : null;
    case 'p_mode': return o.mode === '3v3' || o.mode === '5v5' ? { h: 'p_mode', mode: o.mode } : null;
    case 'p_kick': return num(o.who, 1, 1e12) ? { h: 'p_kick', who: o.who } : null;
    case 'p_leave': return { h: 'p_leave' };
    case 'p_get': return { h: 'p_get' };
    case 'f_list': return { h: 'f_list' };
    case 'f_add': return (o.id === undefined || num(o.id, 1, 1e12)) && (o.name === undefined || str(o.name, 20)) && (o.id !== undefined || o.name !== undefined) ? { h: 'f_add', id: o.id, name: o.name } : null;
    case 'f_accept': return num(o.id, 1, 1e12) ? { h: 'f_accept', id: o.id } : null;
    case 'f_del': return num(o.id, 1, 1e12) ? { h: 'f_del', id: o.id } : null;
    case 'dm_send': return num(o.to, 1, 1e12) && str(o.text, 300) ? { h: 'dm_send', to: o.to, text: o.text } : null;
    case 'dm_hist': return num(o.with, 1, 1e12) ? { h: 'dm_hist', with: o.with } : null;
    case 'dm_read': return num(o.from, 1, 1e12) ? { h: 'dm_read', from: o.from } : null;
    case 'pub': return str(o.name, 20) ? { h: 'pub', name: o.name } : null;
    case 'report': return str(o.who, 40) && str(o.reason, 60) && (o.text === undefined || str(o.text, 500)) ? { h: 'report', who: o.who, reason: o.reason, text: o.text } : null;
    case 't_new': return { h: 't_new' };
    case 't_play': return { h: 't_play' };
    case 'bi': return ['move', 'throw', 'pick'].includes(o.a) && (o.a === 'pick' || (num(o.x, -500, 5000) && num(o.y, -500, 5000))) ? { h: 'bi', a: o.a, x: o.x, y: o.y } : null;
    case 'tr_open': return { h: 'tr_open' };
    case 'mod': {
      const C = ['warn', 'mute', 'unmute', 'kick', 'ban', 'unban', 'roommsg', 'warnroom', 'lock', 'unlock', 'shut', 'open', 'kickall', 'close'];
      if (!C.includes(o.c)) return null;
      if (o.who !== undefined && !str(o.who, 20)) return null;
      if (o.min !== undefined && !(o.min === -1 || num(o.min, 1, 60 * 24 * 365))) return null;
      if (o.text !== undefined && !str(o.text, 120)) return null;
      return { h: 'mod', c: o.c, who: o.who, min: o.min, text: o.text };
    }
    case 'act': {
      if (!['hoop', 'snow', 'cocoa', 'vend', 'beacon'].includes(o.a)) return null;
      const d = o.d && typeof o.d === 'object' && !Array.isArray(o.d) ? o.d : {}, out: any = {}, keys = Object.keys(d);
      if (keys.length > 8) return null;
      for (const k of keys) { if (!/^[a-z0-9]{1,12}$/i.test(k)) return null; const v = d[k]; if (typeof v === 'boolean' || num(v, -1e5, 1e5)) out[k] = v; else return null; }
      return { h: 'act', a: o.a, d: out };
    }
    case 'mod_auth': return str(o.key, 100) ? { h: 'mod_auth', key: o.key } : null;
    case 'chat': return str(o.text, 300) ? { h: 'chat', text: o.text } : null;
    case 'typing': return typeof o.on === 'boolean' ? { h: 'typing', on: o.on } : null;
    case 'emote': return str(o.e, 16) && /^[a-z_]+$/.test(o.e) ? { h: 'emote', e: o.e } : null;
    case 'look': return str(o.char, 20) && str(o.skin, 24) ? { h: 'look', char: o.char, skin: o.skin } : null;
    case 'cmd': return ['restart', 'maint_on', 'maint_off', 'rank'].includes(o.c) && (o.sec === undefined || num(o.sec, 5, 600)) && (o.who === undefined || str(o.who, 20)) && (o.rank === undefined || [1, 2].includes(o.rank)) ? { h: 'cmd', c: o.c, sec: o.sec, who: o.who, rank: o.rank } : null;
    case 'px_enter': return { h: 'px_enter' };
    case 'px_sync': return { h: 'px_sync' };
    case 'px_walk': return Number.isInteger(o.x) && Number.isInteger(o.y) && num(o.x, 0, 200) && num(o.y, 0, 200) ? { h: 'px_walk', x: o.x, y: o.y } : null;
    case 'px_chat': return str(o.text, 300) ? { h: 'px_chat', text: o.text } : null;
    case 'px_typing': return typeof o.on === 'boolean' ? { h: 'px_typing', on: o.on } : null;
    case 'px_dir': return Number.isInteger(o.dir) && o.dir >= 0 && o.dir <= 7 ? { h: 'px_dir', dir: o.dir } : null;
    case 'px_motto': return str(o.text, 60) ? { h: 'px_motto', text: o.text } : null;
    case 'px_skin': return str(o.skin, 120) ? { h: 'px_skin', skin: o.skin } : null;
    case 'px_rot': return Number.isInteger(o.i) && num(o.i, 0, 500) ? { h: 'px_rot', i: o.i } : null;
    case 'ping': return num(o.t, 0, 1e15) ? { h: 'ping', t: o.t } : null;
    // bug log: game's own error reports (bounded strings) and staff reading / marking
    case 'bug_report': {
      if (!['js', 'promise', 'resource', 'server', 'ui', 'net', 'perf'].includes(o.kind) || !str(o.msg, 300)) return null;
      const out: any = { h: 'bug_report', kind: o.kind, msg: o.msg };
      for (const [k, n] of [['detail', 2000], ['page', 200], ['client', 200], ['room', 40]] as [string, number][]) { const v = o[k]; if (v === undefined || v === null) continue; if (typeof v !== 'string' || v.length > n) return null; out[k] = v; }
      return out;
    }
    case 'bug_list': return { h: 'bug_list', open: o.open !== false };
    case 'bug_mark': return Number.isInteger(o.id) && num(o.id, 1, 1e12) && ['new', 'seen', 'fixed'].includes(o.status) ? { h: 'bug_mark', id: o.id, status: o.status, open: o.open !== false } : null;
    // Rare Market: shape only (the market module checks the values); at most these fields, kept as they are
    case 'mk_me': case 'mk_list': case 'mk_hist': case 'mk_item': case 'mk_reprice': case 'adm_get': case 'mk_sell': case 'mk_unsell': case 'mk_buy': case 'mk_gift':
    case 'adm_grant': case 'adm_define': case 'adm_release': case 'adm_issue': case 'adm_remove': case 'adm_items': case 'adm_flag': case 'mk_test_clock': {
      if (raw.length > 2000) return null;
      const out: any = { h: o.h };
      for (const k of ['item', 'price', 'ref', 'listing', 'to', 'name', 'perm', 'reason', 'id', 'rarity', 'max', 'def', 'off', 'kind']) {
        const v = o[k]; if (v === undefined) continue;
        if (typeof v === 'string' ? v.length > 200 : !(typeof v === 'boolean' || num(v, 0, 1e12))) return null;
        out[k] = v;
      }
      return out;
    }
  }
  return null;
}

export { PROTOCOL };
