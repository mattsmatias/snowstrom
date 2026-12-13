// Snowstorm packet list. Every message is one JSON object: { "h": <header>, ...fields }.
// Client -> server headers are lower case verbs, server -> client headers are nouns, as in Habbo's incoming/outgoing lists.
// Bump PROTOCOL when a packet changes shape; the server refuses clients on another version.

export const PROTOCOL = 1;

// ---------- client -> server ----------
export type C2S =
  // Pikselihuone (Pixeltown, src/rooms/pixel.ts): Habbo-style tile room
  | { h: 'mk_me' | 'mk_list' | 'mk_hist' | 'mk_item' | 'mk_reprice' | 'adm_get' | 'mk_sell' | 'mk_unsell' | 'mk_buy' | 'mk_gift' | 'adm_grant' | 'adm_define' | 'adm_release' | 'adm_issue' | 'adm_remove' | 'adm_items' | 'adm_flag' | 'mk_test_clock';
      item?: number; price?: number; ref?: string; listing?: number; to?: string; name?: string; perm?: string; reason?: string; id?: string; rarity?: string; max?: number; def?: string; off?: boolean; kind?: string }   // Rare Market (src/rooms/market.ts)
  | { h: 'bug_report'; kind: string; msg: string; detail?: string; page?: string; client?: string; room?: string }
  | { h: 'bug_list'; open: boolean }
  | { h: 'bug_mark'; id: number; status: string; open: boolean }
  | { h: 'px_skin'; skin: string }
  | { h: 'px_enter' }
  | { h: 'px_sync' }
  | { h: 'px_walk'; x: number; y: number }
  | { h: 'px_chat'; text: string }
  | { h: 'px_typing'; on: boolean }
  | { h: 'px_dir'; dir: number }
  | { h: 'px_motto'; text: string }
  | { h: 'px_rot'; i: number }
  | { h: 'hello'; v: number }                                  // first packet: protocol version
  | { h: 'login'; ticket: string }                             // SSO ticket from the website
  | { h: 'login_guest'; name?: string; char?: string; skin?: string; modKey?: string } // local tests only (no database)
  | { h: 'acc_register'; name: string; email: string; pass: string; char: string }
  | { h: 'acc_login'; email: string; pass: string }
  | { h: 'acc_resume'; token: string }                          // "remember me" token from an earlier login
  | { h: 'acc_logout' }
  | { h: 'buy'; kind: 'hero' | 'fx' | 'pouch'; id: string; ref: string }   // ref: unique per purchase, a retry with the same ref is not charged again
  | { h: 'save'; data: Record<string, unknown> }               // non-valuable progress (badges, settings)
  | { h: 'top'; kind: 'all' | 'week' }
  | { h: 'room_enter'; room: 'lobby'; x?: number; y?: number }   // where I already stand (used if it is on the floor)
  | { h: 'walk'; x: number; y: number; path?: [number, number][] }   // walk to a point; path = the exact route the client walks (everyone follows the same one)
  | { h: 'chat'; text: string }
  | { h: 'typing'; on: boolean }
  | { h: 'emote'; e: string }
  | { h: 'look'; char: string; skin: string }                 // changed hero / skin
  | { h: 'st'; s: PlayerState }                                // what others should see on me: effect, afk, cocoa cup
  | { h: 'mod_auth'; key: string }
  | { h: 'act'; a: ActKind; d: ActData }                       // used a lobby object: everyone plays the same animation
  | { h: 'tr_open' }                                           // I'm at the hidden treasure: open it
  | { h: 'mod'; c: ModCmd; who?: string; min?: number; text?: string }   // moderator tools
  | { h: 'q_join'; mode: '3v3' | '5v5' }                       // queue for a match
  | { h: 'q_leave' }
  | { h: 'p_invite'; to: number }                              // party: invite a player from the lobby
  | { h: 'p_answer'; from: number; yes: boolean }             // party: answer an invite
  | { h: 'p_mode'; mode: '3v3' | '5v5' }                      // party: leader picks the mode
  | { h: 'p_kick'; who: number }                              // party: leader removes a member
  | { h: 'p_leave' }                                          // party: leave (or disband if I am the last)
  | { h: 'p_get' }
  | { h: 'f_list' }                                            // my friends
  | { h: 'f_add'; id?: number; name?: string }                  // friend request (or accept theirs)
  | { h: 'f_accept'; id: number }
  | { h: 'f_del'; id: number }                                  // remove a friend / decline / cancel a request
  | { h: 'dm_send'; to: number; text: string }                  // private message to a friend
  | { h: 'dm_hist'; with: number }                              // the last messages with a friend
  | { h: 'dm_read'; from: number }
  | { h: 'pub'; name: string }                                  // a player's public profile card
  | { h: 'report'; who: string; reason: string; text?: string } // report a player (moderators see it)
  | { h: 't_get' }                                             // my tournament bracket
  | { h: 't_new' }                                             // start a new tournament (only after the last one ended)
  | { h: 't_play' }                                            // play my next bracket match
  | { h: 'bi'; a: 'move' | 'throw' | 'pick'; x?: number; y?: number }   // battle input: what my player wants to do
  | { h: 'sync' }                                              // send me the whole room again (tab came back from the background)
  | { h: 'layout'; L: Layout }                                 // moderator moved / turned / picked up lobby furni                             // "/modkey": become a moderator without reconnecting
  | { h: 'cmd'; c: 'restart' | 'maint_on' | 'maint_off' | 'rank'; sec?: number; who?: string; rank?: number }   // rank: admin sets a player's rank (1 player, 2 moderator)                 // moderator command ("/restart" in the chat)
  | { h: 'ping'; t: number };

export type ModCmd = 'warn' | 'mute' | 'unmute' | 'kick' | 'ban' | 'unban' | 'roommsg' | 'warnroom' | 'lock' | 'unlock' | 'shut' | 'open' | 'kickall' | 'close';
export interface TreasureView { on: boolean; x: number; y: number; left: number; open?: boolean; by?: number; name?: string; n?: number; gone?: boolean }
export interface RoomState { snow: number; lockLeft: number; tr: TreasureView | null }
export type ActKind = 'hoop' | 'snow' | 'cocoa' | 'vend' | 'beacon';
export type ActData = Record<string, number | boolean>;
export interface PlayerState { efx?: string | null; afk?: boolean; cocoa?: boolean; dir?: number; fx?: number; fig?: string | null }   // dir/fx: which way an idle player faces; fig: PixelLab avatar figure (null = hero)

// lobby furni layout, as the client keeps it: id -> moved / turned / picked up ({h:1}); missing id = default place
export type FurniSpot = { h: 1 } | { x: number; y: number; f: number; r: number | null };
export type Layout = Record<string, FurniSpot>;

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
  st: PlayerState;
}

export type S2C =
  | { h: 'px_room'; room: import('../rooms/pixel.js').PixelRoomDef; furni: import('../rooms/pixel.js').PixelFurni[]; me: number; users: import('../rooms/pixel.js').PixelUser[]; history: import('../rooms/pixel.js').PixelChat[] }
  | { h: 'px_join'; u: import('../rooms/pixel.js').PixelUser }
  | { h: 'px_left'; id: number }
  | { h: 'px_step'; id: number; x: number; y: number; nx: number; ny: number; dir: number }   // a step from x,y to nx,ny starts now
  | { h: 'px_stop'; id: number; x: number; y: number; dir: number }
  | { h: 'px_chat'; id: number; text: string; t: number }
  | { h: 'px_typing'; id: number; on: boolean }
  | { h: 'px_dir'; id: number; dir: number }
  | { h: 'px_motto'; id: number; motto: string }
  | { h: 'px_skin'; id: number; skin: string }   // someone changed outfit
  | { h: 'px_rot'; i: number; rot: number }
  | { h: 'px_fail'; why: string }
  | { h: 'px_users'; users: import('../rooms/pixel.js').PixelUser[]; furni: { i: number; rot: number }[] }
  | { h: 'welcome'; v: number; server: string; ver?: string }   // ver: server version (a new one after a reconnect = the server was updated)
  | { h: 'auth_ok'; user: { id: number; name: string; mod: boolean }; prof?: unknown; save?: unknown; token?: string }
  | { h: 'prof'; p: unknown }                     // my account as the server has it (name, role)
  | { h: 'top'; kind: string; rows: { name: string; char: string; score: number; wins: number; matches: number }[] }
  | { h: 'auth_fail'; why: string }
  | { h: 'room'; room: 'lobby'; you: number; players: PlayerView[]; layout: Layout; rs: RoomState }  // full room state on enter
  | { h: 'player_in'; p: PlayerView }
  | { h: 'player_out'; id: number; door?: string }
  | { h: 'moved'; id: number; x: number; y: number; path: [number, number][] }
  | { h: 'said'; id: number; text: string }
  | { h: 'typing'; id: number; on: boolean }
  | { h: 'emoted'; id: number; e: string }
  | { h: 'st'; id: number; s: PlayerState }
  | { h: 'layout'; L: Layout; by: string }
  | { h: 'acted'; id: number; a: ActKind; d: ActData }
  | { h: 'update'; inSec: number }
  | { h: 'q'; mode: string; players: { id: number; name: string; ch: string; skin: string; party?: number; team?: number }[]; need: number; startIn: number }   // queue state (startIn -1 = left)
  | { h: 'm_start'; id: string; mode: string; arena: string; size: number; you: { team: number; slot: number }; slots: { team: number; slot: number; uid: number | null; name: string; ch: string; skin: string }[]; time: number; opp?: number; round?: number; rejoin?: boolean }
  | { h: 'ms'; id: string; time: number; cd: number; sc: [number, number]; ot?: number; c: number[][]; b: number[][]; ev: (string | number)[][] }   // match snapshot
  | { h: 'p_state'; p: PartyView | null; why?: string }      // my party (null = not in a party)
  | { h: 'p_inv'; from: { id: number; name: string; ch: string; skin: string }; mode: string }   // someone invites me
  | { h: 'p_ans'; who: number; name?: string; yes: boolean; why?: string }   // answer to my invite
  | { h: 'f_list'; list: unknown[] }
  | { h: 'f_req'; from: { id: number; name: string } }   // someone wants to be my friend
  | { h: 'f_new'; id: number; name: string }   // a friend request was accepted
  | { h: 'f_on'; id: number; on: boolean }     // a friend came online / went offline
  | { h: 'dm'; m: unknown; name: string }      // a private message (mine echoed back, or a friend's)
  | { h: 'dm_hist'; with: number; list: unknown[] }
  | { h: 'week_prize'; place: number; crowns: number; week: string }   // I won a weekly prize
  | { h: 'maint'; on: boolean }
  | { h: 'pub'; p: unknown }
  | { h: 'board'; q3: number; q5: number; m: number }   // Match Board: players in the queues, matches running                // maintenance break
  | { h: 'm_none' }                          // after login: no running match of mine (it ended while I was away)
  | { h: 't_state'; t: unknown; bonus?: number; match?: string; party?: boolean }   // my tournament bracket (after a match: the bonus crowns it paid)
  | { h: 'm_end'; id: string; sc: [number, number]; win: number; tb?: boolean; stats: { id: number; uid: number | null; team: number; hits: number; kos: number; throws: number }[] }
  | { h: 'tr'; t: TreasureView }               // hidden treasure appeared / was opened / disappeared (same for everyone)
  | { h: 'modded'; c: ModCmd; who?: string; by: string; min?: number; text?: string; until?: number }   // a moderator acted: everyone shows it
  | { h: 'kicked'; why: 'kick' | 'ban' | 'close' | 'maint'; min?: number }   // you were removed by a moderator
  | { h: 'modflag'; id: number; mod: boolean }             // a new game version is on the website: everyone counts down together, then reloads
  | { h: 'looked'; id: number; char: string; skin: string }
  | { h: 'notice'; key: string }               // short message for the toast; the client translates the key
  | { h: 'restart'; inSec: number }            // server restarting soon (the client already shows this)
  | { h: 'restart_soon'; inSec: number; by: string }   // a moderator restarts the hotel: countdown, then every game reloads
  | { h: 'pong'; t: number }
  | { h: 'error'; why: string };

export interface PartyView { id: number; leader: number; mode: string; max: number; members: { id: number; name: string; ch: string; skin: string }[]; pending: number[] }

export type C2SHeader = C2S['h'];
