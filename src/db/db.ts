// Database access. With SUPABASE_URL + SUPABASE_SERVICE_KEY set, users and SSO tickets come from Supabase;
// without them the server runs in local test mode (guests only, nothing is saved).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface UserRow { id: number; name: string; char: string; skin: string; crowns: number; mod: boolean; banned_until: string | null }

let sb: SupabaseClient | null = null;
const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
if (url && key) sb = createClient(url, key, { auth: { persistSession: false } });

export const dbEnabled = () => sb !== null;

/** Uses an SSO ticket once: the website made it when the player pressed Play. Returns the user, or null. */
export async function useTicket(ticket: string): Promise<UserRow | null> {
  if (!sb || !/^[A-Za-z0-9_-]{24,128}$/.test(ticket)) return null;
  // single use: delete it and get it back in one call, so the same ticket can't log in twice
  const { data, error } = await sb.from('sso_tickets').delete().eq('ticket', ticket).gt('expires_at', new Date().toISOString()).select('user_id').maybeSingle();
  if (error || !data) return null;
  const u = await sb.from('users').select('id,name,char,skin,crowns,mod,banned_until').eq('id', data.user_id).maybeSingle();
  return (u.data as UserRow) ?? null;
}

export async function saveLook(userId: number, char: string, skin: string) {
  if (!sb) return;
  await sb.from('users').update({ char, skin }).eq('id', userId);
}

export async function logChat(userId: number, room: string, text: string) {
  if (!sb) return;
  await sb.from('chat_log').insert({ user_id: userId, room, text });
}
