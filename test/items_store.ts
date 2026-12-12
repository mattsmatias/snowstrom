// Rare Market stage 1: the server's item registry (MemoryItems, same rules as the SQL functions), incl. requests at the same time.
// Run: npx tsx test/items_store.ts
import { MemoryItems } from '../src/db/items.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const throws = async (p: Promise<unknown>, code: string) => { try { await p; return false; } catch (e: any) { return e.message === code; } };
const players = new Set([1, 2, 3, 4, 9]);
const it = new MemoryItems(async id => { await new Promise(r => setTimeout(r, Math.random() * 3)); return players.has(id) ? { name: 'P' + id } : null; });   // a slow lookup, like the network
const M = 9, R = 'testi';
for (const p of ['item_define', 'item_release', 'item_issue', 'item_transfer', 'item_remove', 'audit_read'] as const) it.ownerGrant(M, p);

await it.define(M, R, { id: 'tuoli', name: 'Tuoli', rarity: 'common', releasePrice: 5 });
await it.define(M, R, { id: 'lyhty', name: 'Kultalyhty', rarity: 'rare', releasePrice: 150, refPrice: 150, refQty: 40 });
await it.define(M, R, { id: 'kissapatsas', name: 'Obsidiaanikissa', rarity: 'ltd', releasePrice: 900, maxEdition: 5, refPrice: 900, refQty: 5 });
ok(await throws(it.define(M, R, { id: 'x', name: 'X', rarity: 'ltd' }), 'bad_def'), 'LTD ilman painosta estetään');
ok(await throws(it.define(M, R, { id: 'yy', name: 'Y', rarity: 'rare', maxEdition: 3 }), 'bad_def'), 'RARElla ei painosta');
ok(await throws(it.define(M, R, { id: 'lyhty', name: 'L', rarity: 'rare' }), 'exists'), 'samaa tunnistetta ei kahdesti');
ok(await throws(it.issue(M, R, 'kissapatsas', 1, 'i0'), 'not_released'), 'ei ennen julkaisua');
for (const d of ['tuoli', 'lyhty', 'kissapatsas']) await it.release(M, R, d);
ok(await throws(it.release(M, R, 'lyhty'), 'release_fixed'), 'julkaisu kerran');

// six people race for the last copies of a 5-copy LTD: exactly 5 win, serials 1..5, each once
const tries = await Promise.allSettled([1, 2, 3, 4, 1, 2].map((p, i) => it.issue(M, R, 'kissapatsas', p, 'race' + i)));
const won = tries.filter(t => t.status === 'fulfilled').map(t => (t as PromiseFulfilledResult<{ serial: number }>).value.serial).sort();
ok(won.join() === '1,2,3,4,5' && tries.filter(t => t.status === 'rejected' && (t.reason as Error).message === 'edition_full').length === 1,
  `yhtäaikaiset julkaisut: tasan 5 onnistuu, sarjanumerot 1–5 kerran (${won})`);
const same = await Promise.all([it.issue(M, R, 'lyhty', 1, 'dup'), it.issue(M, R, 'lyhty', 1, 'dup')]);
ok(same[0].id === same[1].id && (await it.def('lyhty'))!.issued === 1, 'sama pyyntö yhtä aikaa kahdesti = yksi kappale');

// (who won which copies is random: pick copies and owners from the result, not fixed players)
const won5: { id: number; owner: number }[] = []; for (const p of [1, 2, 3, 4]) for (const c of await it.owned(p)) if (c.def === 'kissapatsas') won5.push({ id: c.id, owner: c.owner });
const k1 = won5[0].id, o1 = won5[0].owner, [t1, t2] = [1, 2, 3, 4].filter(p => p !== o1);
// the same copy given to two people at once: only one gets it
const gifts = await Promise.allSettled([it.gift(k1, o1, t1, 'gA'), it.gift(k1, o1, t2, 'gB')]);
const okGifts = gifts.filter(g => g.status === 'fulfilled' && g.value === true).length;
const newOwner = (await it.copy(k1))!.owner;
ok(okGifts === 1 && (newOwner === t1 || newOwner === t2), `samaa kappaletta ei voi antaa kahdelle (${okGifts} onnistui, omistaja ${newOwner})`);
ok((await it.history(k1)).length === 2, 'historia: julkaisu + yksi lahja');

// rooms
const k2 = won5[1].id, o2 = won5[1].owner, t3 = [1, 2, 3, 4].find(p => p !== o2)!;
await it.place(k2, o2, 'aula', 2, 3, 1);
let s = (await it.stats('kissapatsas'))[0];
ok(s.circulating === 5 && s.inRooms === 1, 'huoneessa oleva lasketaan kerran');
ok(await throws(it.gift(k2, o2, t3, 'g2'), 'item_busy'), 'huoneesta ei voi antaa');
ok(await throws(it.place(k2, t3, 'aula', 1, 1, 0), 'not_owner'), 'toisen esinettä ei voi siirtää');
await it.pickup(k2, o2);
ok((await it.copy(k2))!.location === 'inventory' && await throws(it.pickup(k2, o2), 'item_busy'), 'takaisin inventaarioon');
// placing and giving at the same time: never both
const both = await Promise.allSettled([it.place(k2, o2, 'aula', 0, 0, 0), it.gift(k2, o2, t3, 'g3')]);
const c2 = (await it.copy(k2))!;
ok(!(c2.location === 'room' && c2.owner !== o2), `sijoitus ja lahjoitus yhtä aikaa: ei ristiriitaa (${c2.location}, omistaja ${c2.owner}, ${both.map(b => b.status)})`);

// removal: serial never comes back
let last: Awaited<ReturnType<typeof it.copy>> | undefined; for (const p of [1, 2, 3, 4]) last ??= (await it.owned(p)).find(c => c.def === 'kissapatsas' && c.location === 'inventory');
if (last) {
  await it.remove(M, R, last.id, 'rm1');
  const lo = last.owner;
  ok((await it.remove(M, R, last.id, 'rm1')) === null, 'sama poisto kahdesti = kerran');
  s = (await it.stats('kissapatsas'))[0];
  ok(s.removed === 1 && s.circulating === 4 && s.issued === 5, 'poisto: 4 liikkeellä, 1 poistettu, 5 julkaistu');
  ok(await throws(it.issue(M, R, 'kissapatsas', 4, 'after'), 'edition_full'), 'poistetun sarjanumeroa ei käytetä uudelleen');
  ok(await throws(it.place(last.id, lo, 'aula', 0, 0, 0), 'item_removed'), 'poistettua ei voi sijoittaa');
} else ok(false, 'testikappale puuttuu');

// numbers
await it.issue(M, R, 'tuoli', 1, 'c1');
const all = await it.stats();
ok(all.length === 2 && !all.some(x => x.def === 'tuoli'), 'COMMON ei ole tilastoissa');
const per = new Map<number, number>(); for (const p of [1, 2, 3, 4]) per.set(p, (await it.owned(p)).filter(c => c.def === 'kissapatsas').length);
s = (await it.stats('kissapatsas'))[0];
ok(s.owners === [...per.values()].filter(n => n > 0).length && s.topHolder === Math.max(...per.values()), `omistajat ja suurin omistaja täsmäävät (${s.owners}, ${s.topHolder})`);
ok(it.audit.filter(a => a.action === 'issue').length === 7 && it.audit.filter(a => a.action !== 'gift').every(a => a.reason && a.actorName) && it.audit.some(a => a.action === 'remove'), 'audit-loki kirjaa julkaisut ja poistot');

console.log(`items store: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
