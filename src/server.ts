// Snowstorm Emulator: the game server. It serves only the client's WebSocket connection (/ws) and a health check;
// the website (sign up, news, profiles) lives separately on Vercel and shares the same Supabase database.
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Session, parsePacket, PROTOCOL, type User } from './net/session.js';
import type { C2S } from './net/protocol.js';
import { Lobby, CHARS } from './rooms/lobby.js';
import { store, profileOf, memoryStore, type PlayerRow } from './db/store.js';
import { hashPass, checkPass, newToken, tokenHash, SESSION_DAYS, NAME_RE, EMAIL_RE, STARTERS, SAVE_PROTECTED, heroOwned, clientProfile, weekKey, buy } from './game/accounts.js';
import { banFor, banMinutes, bans } from './game/mod.js';
import * as Tour from './rooms/tour.js';
import { Parties } from './rooms/party.js';
import { Social } from './rooms/social.js';
import { payWeek, startWeekly, weekTestReset, lastWeekKey } from './game/weekly.js';
import { srvInit } from './game/srvstats.js';
import { Matchmaker } from './rooms/matches.js';
import { loadArena } from './game/battle.js';
import { makeAula } from './rooms/pixel.js';

const PORT = Number(process.env.PORT ?? 8080);
const ALLOW_GUESTS = process.env.ALLOW_GUESTS === '1' && store.kind === 'memory';   // guests only in local tests: real players need an account
const ORIGINS = (process.env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean); // e.g. https://snowstorm.vercel.app
const VERSION = '2026-12-11.5';                // shown in /health: tells which server code is running
const MOD_KEY = process.env.MOD_KEY ?? '';    // Fly secret: whoever logs in with it is a moderator
const NAME = process.env.FLY_REGION ? `snowstorm-${process.env.FLY_REGION}` : 'snowstorm-local';
const here = dirname(fileURLToPath(import.meta.url));

const lobby = new Lobby(join(here, '..', 'data', 'lobby_grid.json'));
loadArena('arena3', join(here, '..', 'data', 'arena3.json'));
loadArena('arena5', join(here, '..', 'data', 'arena5.json'));
const mm = new Matchmaker(s => lobby.enter(s), (s, door) => lobby.leave(s, door));
lobby.profileChanged = s => sendProfile(s); mm.profileChanged = s => sendProfile(s);
const aula = makeAula();   // Pikselihuone (Pixeltown): the public room
aula.saveMotto = (s, m) => { if (s.prof) { s.prof.save = { ...s.prof.save, pxMotto: m }; saveSoon(s); } };
const sessions = new Set<Session>();
const online = new Map<number, Session>();   // user id -> session
const parties = new Parties(online, s => s.room === (lobby as unknown) && !mm.inQueue(s)); mm.parties = parties; mm.sessionOf = uid => online.get(uid);
const social = new Social(online, n => lobby.muted(n));
let maint = false;   // maintenance break: only moderators get in
void store.layoutGet('_maint').then(v => { maint = !!(v && (v as { on?: boolean }).on); if (maint) console.log('[maint] maintenance break is on'); }).catch(() => {});
startWeekly(online, s => sendProfile(s));
srvInit(uid => online.get(uid));
mm.beforeReward = payWeek;
// Match Board: real queue numbers to everyone, when they change
let boardKey = '';
setInterval(() => { const c = mm.counts(), k = JSON.stringify(c); if (k === boardKey) return; boardKey = k; const m = JSON.stringify({ h: 'board', ...c }); for (const x of online.values()) if (x.ws.readyState === 1) x.ws.send(m); }, 2000);
let guestId = 1_000_000_000;                 // guest ids never collide with database ids

const http = createServer((req, res) => {
  if (process.env.TEST_HOOKS && memoryStore && req.url?.startsWith('/test/week')) {   // local tests only: give players last week's points, then pay
    const q = new URL(req.url, 'http://x').searchParams;
    for (const part of (q.get('set') ?? '').split(',').filter(Boolean)) { const [id, sc] = part.split(':').map(Number); memoryStore.setWeek(id, lastWeekKey(), sc); }
    weekTestReset(); void payWeek().then(() => { res.writeHead(200); res.end('ok'); }); return;
  }
  if (process.env.TEST_HOOKS && req.url === '/test/dropall') {   // local tests only: every connection drops at once (network loss / server restart)
    for (const s of sessions) s.ws.terminate(); res.writeHead(200); res.end('ok'); return;
  }
  if (process.env.TEST_HOOKS && req.url === '/test/ghost') {   // local tests only: connections stop answering (half-dead sockets) — the server must not keep ghosts
    for (const s of sessions) { s.lastSeen = 0; } res.writeHead(200); res.end('ok'); return;
  }
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, ver: VERSION, mods: MOD_KEY.length >= 12, online: online.size, lobby: lobby.count, pixel: aula.count, matches: mm.matches })); return; }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 65536 });

wss.on('connection', (ws, req) => {
  const origin = req.headers.origin ?? '';
  if (ORIGINS.length && !ORIGINS.includes(origin)) { ws.close(4003, 'origin'); return; }
  const ip = (req.headers['fly-client-ip'] as string) ?? req.socket.remoteAddress ?? '';
  const s = new Session(ws, ip);
  sessions.add(s);

  ws.on('message', async (data, isBinary) => {
    s.lastSeen = Date.now();
    if (isBinary) return;
    if (!s.spend()) return;                       // flooding: drop
    const pk = parsePacket(data.toString());
    if (!pk) return;
    if (!s.helloOk) {
      if (pk.h !== 'hello') return;
      if (pk.v !== PROTOCOL) { s.close('Please refresh the game: a new version is out'); return; }
      s.helloOk = true; s.send({ h: 'welcome', v: PROTOCOL, server: NAME, ver: VERSION }); return;
    }
    if (pk.h === 'ping') { s.send({ h: 'pong', t: pk.t }); return; }
    if (!s.user) { await authPacket(s, pk); return; }
    if (pk.h === 'acc_logout') { if (s.token) await store.sessionDel(tokenHash(s.token)).catch(() => {}); s.close('logged_out'); return; }
    if (pk.h === 'buy') { await buyPacket(s, pk); return; }
    if (pk.h === 'save') { if (s.prof) { const d: Record<string, unknown> = { ...pk.data }; for (const k of SAVE_PROTECTED) { delete d[k]; if (k in s.prof.save) d[k] = s.prof.save[k]; } s.prof.save = d; saveSoon(s); } return; }
    if (pk.h === 'top') { const rows = await store.top(pk.kind, weekKey(), 50).catch(() => []); s.send({ h: 'top', kind: pk.kind, rows }); return; }
    if (pk.h === 'mod_auth') {
      // the owner's key: makes THIS account an admin, stored in the database (the key is not needed again)
      const ok = MOD_KEY.length >= 12 && pk.key === MOD_KEY;
      if (ok) { await store.setRank(s.user.id, 3).catch(() => {}); s.user.mod = true; s.user.rank = 3; if (s.prof) { s.prof.mod = true; s.prof.rank = 3; } lobby.setMod(s.user.id); void store.modLog(s.user.name, 'admin_key', s.user.name, {}).catch(() => {}); console.log(`[mod] ${s.user.name} is now an admin`); void sendProfile(s); }
      s.send({ h: 'notice', key: ok ? 'mod_ok' : MOD_KEY.length >= 12 ? 'mod_bad' : 'mod_off' });
      return;
    }
    if (pk.h === 'cmd') { modCommand(s, pk); return; }
    if (pk.h === 'q_join') { mm.join(s, pk.mode); return; }
    if (pk.h === 'q_leave') { mm.leaveQueue(s); return; }
    if (pk.h.startsWith('f_') || pk.h.startsWith('dm_') || pk.h === 'report' || pk.h === 'pub') { await social.handle(s, pk).catch(e => console.warn('[social]', e.message)); return; }
    if (pk.h === 'p_invite') { parties.invite(s, pk.to); return; }
    if (pk.h === 'p_answer') { parties.answer(s, pk.from, pk.yes); return; }
    if (pk.h === 'p_mode') { parties.setMode(s, pk.mode); return; }
    if (pk.h === 'p_kick') { parties.kick(s, pk.who); return; }
    if (pk.h === 'p_leave') { mm.leaveQueue(s); parties.leave(s); return; }
    if (pk.h === 'p_get') { parties.refresh(s); return; }
    if (pk.h === 't_get' || pk.h === 't_new') { if (!s.prof) return; s.send({ h: 't_state', t: Tour.view(pk.h === 't_new' ? Tour.renew(s) : Tour.get(s)) }); return; }
    if (pk.h === 't_play') { if (!s.prof) return; mm.startTour(s); return; }
    if (pk.h === 'px_enter') { if (s.room && s.room !== (aula as unknown)) s.room.leave(s); aula.enter(s); return; }
    if (pk.h === 'px_sync') { if (s.room === (aula as unknown)) aula.sync(s); else { if (s.room) s.room.leave(s); aula.enter(s); } return; }   // ei huoneessa (pudonnut): takaisin sisään
    if (pk.h === 'room_enter') { if (s.room) s.room.leave(s); lobby.enter(s, { x: pk.x, y: pk.y }); return; }
    s.room?.handle(s, pk);
  });

  ws.on('close', () => {
    sessions.delete(s);
    if (s.room && 'drop' in s.room) (s.room as unknown as { drop(s: Session): void }).drop(s); else s.room?.leave(s);
    mm.drop(s);
    if (s.user && online.get(s.user.id) === s) { parties.leave(s, true); online.delete(s.user.id); social.loggedOut(s.user.id); }
  });
  ws.on('pong', () => { s.lastSeen = Date.now(); });
  ws.on('error', () => ws.terminate());
});

// ---- new game version: the server watches the website and tells every game at the same moment ----
const CLIENT_URL = process.env.CLIENT_URL ?? 'https://snowstrom-client.vercel.app/';
const seenTags = new Set<string>();
let updateUntil = 0;
async function watchClient() {
  try {
    const r = await fetch(CLIENT_URL, { method: 'HEAD', headers: { 'cache-control': 'no-cache' } });
    const tag = r.headers.get('etag') ?? r.headers.get('last-modified');
    if (!r.ok || !tag) return;
    if (!seenTags.size) { seenTags.add(tag); return; }          // first look after a start: this is the current version
    if (seenTags.has(tag) || Date.now() < updateUntil) return;  // known version, or a countdown is already running
    seenTags.add(tag);
    const sec = 30; updateUntil = Date.now() + (sec + 10) * 1000;
    console.log(`[update] new game version on the website: everyone reloads in ${sec} s`);
    for (const s of sessions) s.send({ h: 'update', inSec: sec });
  } catch { /* website not reachable right now */ }
}
// only an update of this server is announced to the players (they see it as a new version when they reconnect);
// a change of the website alone shows nothing. CLIENT_WATCH=1 turns the old website watcher back on.
if (process.env.CLIENT_WATCH) { watchClient(); setInterval(watchClient, 8000); }

// ---- moderator commands ----
let restartAt = 0;
function modCommand(s: Session, pk: Extract<C2S, { h: 'cmd' }>) {
  if (!s.user?.mod) { s.send({ h: 'notice', key: 'no_rights' }); return; }
  if (pk.c === 'rank') {   // only admins: make a player a moderator or a player again
    if ((s.user.rank ?? 1) < 3) { s.send({ h: 'notice', key: 'no_rights' }); return; }
    void (async () => {
      const t = pk.who ? await store.byName(pk.who) : null;
      if (!t) { s.send({ h: 'notice', key: 'f_not_found' }); return; }
      if (t.rank >= 3) { s.send({ h: 'notice', key: 'rank_admin' }); return; }
      const rank = pk.rank === 2 ? 2 : 1;
      await store.setRank(t.id, rank);
      void store.modLog(s.user!.name, 'rank', t.name, { rank }).catch(() => {});
      const o = online.get(t.id);
      if (o?.user) { o.user.rank = rank; if (o.prof) { o.prof.rank = rank; o.prof.mod = rank >= 2; } lobby.setMod(t.id, rank >= 2); if (o.user) o.user.mod = rank >= 2; void sendProfile(o); o.send({ h: 'notice', key: rank >= 2 ? 'rank_now_mod' : 'rank_now_player' }); }
      s.send({ h: 'notice', key: rank >= 2 ? 'rank_set_mod' : 'rank_set_player' });
      console.log(`[rank] ${s.user!.name}: ${t.name} -> ${rank}`);
    })().catch(e => console.warn('[rank]', e.message));
    return;
  }
  if (pk.c === 'maint_on' || pk.c === 'maint_off') {
    maint = pk.c === 'maint_on';
    void store.layoutSet('_maint', { on: maint }).catch(() => {});
    void store.modLog(s.user.name, pk.c, null, {}).catch(() => {});
    console.log(`[maint] ${s.user.name}: maintenance ${maint ? 'on' : 'off'}`);
    s.send({ h: 'notice', key: maint ? 'maint_on' : 'maint_off' });
    if (maint) for (const x of sessions) if (x.user && !x.user.mod) { x.send({ h: 'kicked', why: 'maint' }); setTimeout(() => x.ws.close(4004, 'maintenance'), 300); }
    return;
  }
  if (pk.c === 'restart') {
    if (restartAt) { s.send({ h: 'notice', key: 'restart_running' }); return; }
    const sec = Math.round(pk.sec ?? 30);
    restartAt = Date.now() + sec * 1000;
    mm.closed = true;   // no new matches start before the restart
    console.log(`[mod] ${s.user.name} restarts the server in ${sec} s`);
    for (const x of sessions) x.send({ h: 'restart_soon', inSec: sec, by: s.user.name });
    setTimeout(() => {
      for (const x of sessions) { x.send({ h: 'restart', inSec: 3 }); x.ws.close(1012, 'restart'); }
      http.close();
      // exit code 1: Fly starts the machine again right away (restart policy), the games reconnect by themselves
      setTimeout(() => process.exit(1), 300);
    }, sec * 1000);
  }
}

// drop connections that went silent (phone locked, network gone). Clients ping every 10 s, but a browser slows the timers
// of a tab in the background, so the server also sends WebSocket ping frames: the browser answers them itself (pong), even then.
setInterval(() => { const dead = Date.now() - 35_000; for (const s of sessions) { if (s.lastSeen < dead) s.ws.terminate(); else if (s.ws.readyState === 1) s.ws.ping(); } }, 10_000);

// on deploy Fly sends SIGINT/SIGTERM: tell clients first, they show "server restarting" and reconnect
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => {
  if (stopping) return; stopping = true;
  for (const s of sessions) s.send({ h: 'restart', inSec: 3 });
  setTimeout(() => { for (const s of sessions) s.ws.close(1012, 'restart'); http.close(); process.exit(0); }, 1500);
});

// ---- accounts ----
const tries = new Map<string, { n: number; at: number }>();   // login attempts per IP
function tooMany(ip: string) { const now = Date.now(), t = tries.get(ip); if (!t || now - t.at > 300_000) { tries.set(ip, { n: 1, at: now }); return false; } t.n++; return t.n > 10; }
async function authPacket(s: Session, pk: C2S) {
  let row: PlayerRow | null = null, token = '';
  try {
    if (pk.h === 'acc_register') {
      if (tooMany(s.ip)) { s.send({ h: 'auth_fail', why: 'slow_down' }); return; }
      const name = pk.name.trim(), email = pk.email.trim().toLowerCase();
      if (!NAME_RE.test(name)) { s.send({ h: 'auth_fail', why: 'bad_name' }); return; }
      if (!EMAIL_RE.test(email)) { s.send({ h: 'auth_fail', why: 'bad_email' }); return; }
      if (pk.pass.length < 6) { s.send({ h: 'auth_fail', why: 'short_pass' }); return; }
      if (await store.byEmail(email)) { s.send({ h: 'auth_fail', why: 'email_taken' }); return; }
      if (await store.nameTaken(name)) { s.send({ h: 'auth_fail', why: 'name_taken' }); return; }
      row = await store.create({ name, email, passHash: await hashPass(pk.pass), char: STARTERS.includes(pk.char) ? pk.char : 'ruska' });
      console.log(`[acc] new player ${row.id} ${name}`);
    } else if (pk.h === 'acc_login') {
      if (tooMany(s.ip)) { s.send({ h: 'auth_fail', why: 'slow_down' }); return; }
      const r = await store.byEmail(pk.email.trim().toLowerCase());
      if (!r || !(await checkPass(pk.pass, r.passHash))) { s.send({ h: 'auth_fail', why: 'wrong_login' }); return; }
      row = r;
    } else if (pk.h === 'acc_resume') {
      const id = await store.sessionGet(tokenHash(pk.token)); if (id) row = await store.byId(id);
      if (!row) { s.send({ h: 'auth_fail', why: 'session_expired' }); return; }
      token = pk.token;
    } else if (pk.h === 'login_guest' && ALLOW_GUESTS) {
      // local tests: a throwaway account in the memory store
      const n = (pk.name ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 14) || 'Test' + Math.floor(Math.random() * 1e4);
      row = (await store.byEmail(n.toLowerCase() + '@test.local')) ?? await store.create({ name: (await store.nameTaken(n)) ? n + Math.floor(Math.random() * 99) : n, email: n.toLowerCase() + '@test.local', passHash: 'x', char: pk.char && CHARS.includes(pk.char) ? pk.char : 'ruska' });
      if (MOD_KEY.length >= 12 && pk.modKey === MOD_KEY) memoryStore?.setMod(row.id);
      row = await store.byId(row.id);
    } else { s.send({ h: 'auth_fail', why: 'login_needed' }); return; }
  } catch (e) { console.warn('[acc] error', (e as Error).message); s.send({ h: 'auth_fail', why: 'error' }); return; }
  if (!row) return;
  const b = row.mod ? null : banFor(row.name, s.ip);
  if (b) { s.send({ h: 'kicked', why: 'ban', min: banMinutes(b) }); s.send({ h: 'auth_fail', why: 'banned' }); setTimeout(() => s.ws.close(4002, 'banned'), 200); return; }
  if (maint && !row.mod) { s.send({ h: 'kicked', why: 'maint' }); s.send({ h: 'auth_fail', why: 'maintenance' }); setTimeout(() => s.ws.close(4004, 'maintenance'), 300); return; }
  if (!token && pk.h !== 'login_guest') { token = newToken(); await store.sessionAdd(tokenHash(token), row.id, SESSION_DAYS).catch(() => {}); }
  const old = online.get(row.id); if (old && old !== s) { if (old.room && 'drop' in old.room) (old.room as unknown as { drop(s: Session): void }).drop(old); else old.room?.leave(old); mm.drop(old); old.close('Logged in somewhere else'); }
  const prof = profileOf(row);
  s.prof = prof; s.token = token;
  s.user = { id: row.id, name: row.name, char: row.char, skin: prof.skins[row.char] ?? 'perus', crowns: row.crowns, mod: row.mod, guest: false, rank: row.rank };
  online.set(row.id, s); void store.seen(row.id).catch(() => {});
  s.send({ h: 'auth_ok', user: { id: row.id, name: row.name, char: row.char, skin: s.user.skin, crowns: row.crowns, mod: row.mod }, prof: clientProfile(prof), save: prof.save, token: token || undefined });
  if (!mm.rejoin(s)) s.send({ h: 'm_none' });
  s.send({ h: 'board', ...mm.counts() });
  void social.loggedIn(s);   // back into a match I dropped out of, or: no match running for me
  if (restartAt > Date.now()) s.send({ h: 'restart_soon', inSec: Math.ceil((restartAt - Date.now()) / 1000), by: '' });
}
/** the server's values after a change: crowns, heroes, effects, … */
export async function sendProfile(s: Session) { if (!s.user || !s.prof) return; const r = await store.byId(s.user.id).catch(() => null); if (!r) return; s.prof = profileOf(r); s.user.mod = r.mod; s.user.rank = r.rank; s.send({ h: 'prof', p: clientProfile(s.prof) }); }
async function buyPacket(s: Session, pk: Extract<C2S, { h: 'buy' }>) {
  if (!s.user || !s.prof) return;
  const r = await store.byId(s.user.id); if (!r) return;
  const res = await buy(r, pk.kind, pk.id, s.user.id + ':' + pk.ref);
  if (!res.ok) s.send({ h: 'notice', key: 'buy_' + res.why });
  await sendProfile(s);
}
const saveTimers = new WeakMap<Session, NodeJS.Timeout>();
function saveSoon(s: Session) { if (saveTimers.has(s)) return; saveTimers.set(s, setTimeout(() => { saveTimers.delete(s); if (s.user && s.prof) void store.setSave(s.user.id, s.prof.save).catch(e => console.warn('[save]', e.message)); }, 3000)); }
export { heroOwned };

// bans and the lobby layout survive restarts (database)
void store.bans().then(list => { for (const b of list) if (b.name) bans.set(b.name.toLowerCase(), { until: b.until ? Date.parse(b.until) : -1, ip: b.ip ?? '' }); }).catch(e => console.warn('[bans]', e.message));
void store.layoutGet('lobby').then(L => { if (L) { lobby.layout = L as never; lobby.layoutSet = true; } }).catch(() => {});

http.listen(PORT, () => console.log(`[snowstorm] ${NAME} on :${PORT}  db=${store.kind}  guests=${ALLOW_GUESTS ? 'on' : 'off'}`));
