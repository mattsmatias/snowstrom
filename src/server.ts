// Snowstorm Emulator: the game server. It serves only the client's WebSocket connection (/ws) and a health check;
// the website (sign up, news, profiles) lives separately on Vercel and shares the same Supabase database.
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Session, parsePacket, PROTOCOL, type User } from './net/session.js';
import type { C2S } from './net/protocol.js';
import { Lobby, CHARS } from './rooms/lobby.js';
import { useTicket, dbEnabled } from './db/db.js';
import { banFor, banMinutes } from './game/mod.js';
import { Matchmaker } from './rooms/matches.js';
import { loadArena } from './game/battle.js';

const PORT = Number(process.env.PORT ?? 8080);
const ALLOW_GUESTS = process.env.ALLOW_GUESTS === '1' || !dbEnabled();   // local test mode: guests only
const ORIGINS = (process.env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean); // e.g. https://snowstorm.vercel.app
const VERSION = '2026-12-06.9';                // shown in /health: tells which server code is running
const MOD_KEY = process.env.MOD_KEY ?? '';    // Fly secret: whoever logs in with it is a moderator
const NAME = process.env.FLY_REGION ? `snowstorm-${process.env.FLY_REGION}` : 'snowstorm-local';
const here = dirname(fileURLToPath(import.meta.url));

const lobby = new Lobby(join(here, '..', 'data', 'lobby_grid.json'));
loadArena('arena3', join(here, '..', 'data', 'arena3.json'));
loadArena('arena5', join(here, '..', 'data', 'arena5.json'));
const mm = new Matchmaker(s => lobby.enter(s), s => lobby.leave(s));
const sessions = new Set<Session>();
const online = new Map<number, Session>();   // user id -> session
let guestId = 1_000_000_000;                 // guest ids never collide with database ids

const http = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, ver: VERSION, mods: MOD_KEY.length >= 12, online: online.size, lobby: lobby.count, matches: mm.matches })); return; }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 4096 });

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
      s.helloOk = true; s.send({ h: 'welcome', v: PROTOCOL, server: NAME }); return;
    }
    if (pk.h === 'ping') { s.send({ h: 'pong', t: pk.t }); return; }
    if (!s.user) {
      let user: User | null = null;
      if (pk.h === 'login') {
        const row = await useTicket(pk.ticket);
        if (row && row.banned_until && new Date(row.banned_until) > new Date()) { s.send({ h: 'auth_fail', why: 'banned' }); return; }
        if (row) user = { id: row.id, name: row.name, char: row.char, skin: row.skin, crowns: row.crowns, mod: row.mod, guest: false };
      } else if (pk.h === 'login_guest' && ALLOW_GUESTS) {
        const char = pk.char && CHARS.includes(pk.char) ? pk.char : CHARS[Math.floor(Math.random() * CHARS.length)];
        const name = (pk.name ?? '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 14) || `Guest${(guestId % 10000)}`;
        const mod = MOD_KEY.length >= 12 && pk.modKey === MOD_KEY;
        user = { id: ++guestId, name, char, skin: pk.skin && /^[a-z0-9_]{1,24}$/.test(pk.skin) ? pk.skin : 'perus', crowns: 0, mod, guest: true };
        if (mod) console.log(`[mod] ${name} logged in as moderator`);
      }
      if (!user) { s.send({ h: 'auth_fail', why: pk.h === 'login' ? 'ticket' : 'guests_off' }); return; }
      { const b = user.mod ? null : banFor(user.name, s.ip); if (b) { s.send({ h: 'kicked', why: 'ban', min: banMinutes(b) }); s.send({ h: 'auth_fail', why: 'banned' }); setTimeout(() => ws.close(4002, 'banned'), 200); return; } }
      s.user = user; online.set(user.id, s);
      s.send({ h: 'auth_ok', user: { id: user.id, name: user.name, char: user.char, skin: user.skin, crowns: user.crowns, mod: user.mod } });
      if (restartAt > Date.now()) s.send({ h: 'restart_soon', inSec: Math.ceil((restartAt - Date.now()) / 1000), by: '' });   // joined during a restart countdown
      return;
    }
    if (pk.h === 'mod_auth') {
      const ok = MOD_KEY.length >= 12 && pk.key === MOD_KEY;
      if (ok) { s.user.mod = true; lobby.setMod(s.user.id); console.log(`[mod] ${s.user.name} is now a moderator`); }
      s.send({ h: 'notice', key: ok ? 'mod_ok' : MOD_KEY.length >= 12 ? 'mod_bad' : 'mod_off' });
      return;
    }
    if (pk.h === 'cmd') { modCommand(s, pk); return; }
    if (pk.h === 'q_join') { mm.join(s, pk.mode); return; }
    if (pk.h === 'q_leave') { mm.leaveQueue(s); return; }
    if (pk.h === 'room_enter') { if (s.room) s.room.leave(s); lobby.enter(s, { x: pk.x, y: pk.y }); return; }
    s.room?.handle(s, pk);
  });

  ws.on('close', () => {
    sessions.delete(s);
    s.room?.leave(s); mm.drop(s);
    if (s.user && online.get(s.user.id) === s) online.delete(s.user.id);
  });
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
watchClient(); setInterval(watchClient, 8000);

// ---- moderator commands ----
let restartAt = 0;
function modCommand(s: Session, pk: Extract<C2S, { h: 'cmd' }>) {
  if (!s.user?.mod) { s.send({ h: 'notice', key: 'no_rights' }); return; }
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

// drop connections that went silent (phone locked, network gone): clients ping every 10 s
setInterval(() => { const dead = Date.now() - 35_000; for (const s of sessions) if (s.lastSeen < dead) s.ws.terminate(); }, 10_000);

// on deploy Fly sends SIGINT/SIGTERM: tell clients first, they show "server restarting" and reconnect
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => {
  if (stopping) return; stopping = true;
  for (const s of sessions) s.send({ h: 'restart', inSec: 3 });
  setTimeout(() => { for (const s of sessions) s.ws.close(1012, 'restart'); http.close(); process.exit(0); }, 1500);
});

http.listen(PORT, () => console.log(`[snowstorm] ${NAME} on :${PORT}  db=${dbEnabled() ? 'supabase' : 'off'}  guests=${ALLOW_GUESTS ? 'on' : 'off'}`));
