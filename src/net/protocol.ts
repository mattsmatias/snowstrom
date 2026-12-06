// Snowstorm packet list. Every message is one JSON object: { "h": <header>, ...fields }.
// Client -> server headers are lower case verbs, server -> client headers are nouns, as in Habbo's incoming/outgoing lists.
// Bump PROTOCOL when a packet changes shape; the server refuses clients on another version.

export const PROTOCOL = 1;

// ---------- client -> server ----------
export type C2S =
  | { h: 'hello'; v: number }                                  // first packet: protocol version
  | { h: 'login'; ticket: string }                             // SSO ticket from the website
  | { h: 'login_guest'; name?: string; char?: string; skin?: string; modKey?: string } // only when the server runs with ALLOW_GUESTS; modKey = MOD_KEY makes a moderator
  | { h: 'room_enter'; room: 'lobby'; x?: number; y?: number }   // where I already stand (used if it is on the floor)
  | { h: 'walk'; x: number; y: number }                       // walk to a point on the floor
  | { h: 'chat'; text: string }
  | { h: 'typing'; on: boolean }
  | { h: 'emote'; e: string }
  | { h: 'look'; char: string; skin: string }                 // changed hero / skin
  | { h: 'cmd'; c: 'restart'; sec?: number }                 // moderator command ("/restart" in the chat)
  | { h: 'ping'; t: number };

// ---------- server -> client ----------
export interface PlayerView {
  id: number;
  name: string;
  char: string;
  skin: string;
  x: number;
  y: number;
  path: [number, number][];  // remaining path, clients animate along it
  mod: boolean;
  typing: boolean;
}

export type S2C =
  | { h: 'welcome'; v: number; server: string }
  | { h: 'auth_ok'; user: { id: number; name: string; char: string; skin: string; crowns: number; mod: boolean } }
  | { h: 'auth_fail'; why: string }
  | { h: 'room'; room: 'lobby'; you: number; players: PlayerView[] }  // full room state on enter
  | { h: 'player_in'; p: PlayerView }
  | { h: 'player_out'; id: number }
  | { h: 'moved'; id: number; x: number; y: number; path: [number, number][] }
  | { h: 'said'; id: number; text: string }
  | { h: 'typing'; id: number; on: boolean }
  | { h: 'emoted'; id: number; e: string }
  | { h: 'looked'; id: number; char: string; skin: string }
  | { h: 'notice'; key: string }               // short message for the toast; the client translates the key
  | { h: 'restart'; inSec: number }            // server restarting soon (the client already shows this)
  | { h: 'restart_soon'; inSec: number; by: string }   // a moderator restarts the hotel: countdown, then every game reloads
  | { h: 'pong'; t: number }
  | { h: 'error'; why: string };

export type C2SHeader = C2S['h'];
