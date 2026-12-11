// Chat rules, the same as the client's chatCheck. The server is the one that decides: a modified client can't skip them.
const CHAT_MAX = 60;
const CHAT_INVIS = /[\u0000-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁯﻿]/g;
const CHAT_CODE = [/<\s*\/?\s*[a-z!?%]/i, /[<>]/, /javascript\s*:/i, /data\s*:\s*\w+\/\w+/i, /\bon[a-z]+\s*=/i, /=>/, /`/, /\$\{|\$\(/, /\{[^}]*\}/,
  /\b(function|eval|alert|prompt|confirm|setTimeout|setInterval|innerHTML|localStorage|cookie|fetch|import|require|window|document)\s*[.(\[]/i,
  /;\s*[\w$]+\s*[=(]/, /\b(select|drop|insert|delete|update)\b.+\b(from|table|into|set)\b/i, /<\?|\?>|&#x?[0-9a-f]+;/i];
const CHAT_LINK = /(https?:\/\/|www\.|\b[\w-]+\.(com|net|org|fi|io|gg|xyz|ru|ly|me|app)\b)/i;

export interface ChatState { last: number; prev: string; rep: number }

/** ok -> the cleaned text to show; otherwise a key the client turns into its own toast */
export function chatCheck(raw: unknown, st: ChatState, now: number, max = CHAT_MAX): { ok: true; txt: string } | { ok: false; why?: string } {
  let t = String(raw ?? '').normalize('NFKC').replace(CHAT_INVIS, '').replace(/\s+/g, ' ').trim().replace(/<3/g, '❤');
  if (!t) return { ok: false };
  if (t.length > max) return { ok: false, why: `Max ${max} characters` };
  if (CHAT_CODE.some(r => r.test(t))) return { ok: false, why: 'Code is not allowed in chat' };
  if (CHAT_LINK.test(t)) return { ok: false, why: 'Links are not allowed in chat' };
  t = t.replace(/(.)\1{5,}/gu, '$1$1$1$1$1');
  if (now - st.last < 1200) return { ok: false, why: 'Slow down a little' };
  const low = t.toLowerCase();
  if (low === st.prev && st.rep >= 1) return { ok: false, why: "Don't repeat the same message" };
  st.rep = low === st.prev ? st.rep + 1 : 0; st.prev = low; st.last = now;
  return { ok: true, txt: t };
}
