// Bans live here so the login can check them (by name and by IP). In memory: a server restart clears them
// until accounts are in the database.
export interface Ban { until: number; ip: string }            // until -1 = permanent
export const bans = new Map<string, Ban>();                     // lower-case name -> ban

const left = (u: number) => (u === -1 ? Infinity : u - Date.now());
export function banFor(name: string, ip: string): Ban | null {
  const b = bans.get(name.toLowerCase());
  if (b && left(b.until) > 0) return b;
  for (const x of bans.values()) if (x.ip && x.ip === ip && left(x.until) > 0) return x;
  return null;
}
export function banMinutes(b: Ban) { return b.until === -1 ? -1 : Math.ceil((b.until - Date.now()) / 60000); }

// muted players (no private messages); set by moderators. The Snowstorm lobby that used to set it is gone: empty for now.
export const mutes = new Map<string, number>();                 // lower-case name -> until (-1 = permanent)
export function muted(name: string) { const u = mutes.get(name.toLowerCase()); if (u === undefined) return false; if (u !== -1 && u < Date.now()) { mutes.delete(name.toLowerCase()); return false; } return true; }
