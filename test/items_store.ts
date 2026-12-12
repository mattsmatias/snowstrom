// Rare Market stage 1: the server's item registry (MemoryItems, same rules as the SQL functions), incl. requests at the same time.
// Run: npx tsx test/items_store.ts
import { MemoryItems } from '../src/db/items.js';
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const throws = async (p: Promise<unknown>, code: string) => { try { await p; return false; } catch (e: any) { return e.message === code; } };
const players = new Set([1, 2, 3, 4]);
const it = new MemoryItems(async id => { await new Promise(r => setTimeout(r, Math.random() * 3)); return players.has(id); });   // a slow lookup, like the network

await it.define({ id: 'tuoli', name: 'Tuoli', rarity: 'common', releasePrice: 5 }, 'maestro');
await it.define({ id: 'lyhty', name: 'Kultalyhty', rarity: 'rare', releasePrice: 150, refPrice: 150, refQty: 40 }, 'maestro');
await it.define({ id: 'kissapatsas', name: 'Obsidiaanikissa', rarity: 'ltd', releasePrice: 900, maxEdition: 5, refPrice: 900, refQty: 5 }, 'maestro');
ok(await throws(it.define({ id: 'x', name: 'X', rarity: 'ltd' }, 'm'), 'bad_def'), 'LTD ilman painosta estetään');
ok(await throws(it.define({ id: 'yy', name: 'Y', rarity: 'rare', maxEdition: 3 }, 'm'), 'bad_def'), 'RARElla ei painosta');
ok(await throws(it.define({ id: 'lyhty', name: 'L', rarity: 'rare' }, 'm'), 'exists'), 'samaa tunnistetta ei kahdesti');
ok(await throws(it.issue('kissapatsas', 1, 'i0', 'm'), 'not_released'), 'ei ennen julkaisua');
for (const d of ['tuoli', 'lyhty', 'kissapatsas']) await it.release(d, 'maestro');
ok(await throws(it.release('lyhty', 'm'), 'release_fixed'), 'julkaisu kerran');

// six people race for the last copies of a 5-copy LTD: exactly 5 win, serials 1..5, each once
const tries = await Promise.allSettled([1, 2, 3, 4, 1, 2].map((p, i) => it.issue('kissapatsas', p, 'race' + i, 'm')));
const won = tries.filter(t => t.status === 'fulfilled').map(t => (t as PromiseFulfilledResult<{ serial: number }>).value.serial).sort();
ok(won.join() === '1,2,3,4,5' && tries.filter(t => t.status === 'rejected' && (t.reason as Error).message === 'edition_full').length === 1,
  `yhtäaikaiset julkaisut: tasan 5 onnistuu, sarjanumerot 1–5 kerran (${won})`);
const same = await Promise.all([it.issue('lyhty', 1, 'dup', 'm'), it.issue('lyhty', 1, 'dup', 'm')]);
ok(same[0].id === same[1].id && (await it.def('lyhty'))!.issued === 1, 'sama pyyntö yhtä aikaa kahdesti = yksi kappale');

const mine = (await it.owned(1)).filter(c => c.def === 'kissapatsas');
const k1 = mine[0].id;
// the same copy given to two people at once: only one gets it
const gifts = await Promise.allSettled([it.transfer(k1, 1, 2, 'gift', 'gA', 'aaro'), it.transfer(k1, 1, 3, 'gift', 'gB', 'aaro')]);
const okGifts = gifts.filter(g => g.status === 'fulfilled' && g.value === true).length;
const newOwner = (await it.copy(k1))!.owner;
ok(okGifts === 1 && (newOwner === 2 || newOwner === 3), `samaa kappaletta ei voi antaa kahdelle (${okGifts} onnistui, omistaja ${newOwner})`);
ok((await it.history(k1)).length === 2, 'historia: julkaisu + yksi lahja');

// rooms
const k2 = mine[1].id;
await it.place(k2, 1, 'aula', 2, 3, 1);
let s = (await it.stats('kissapatsas'))[0];
ok(s.circulating === 5 && s.inRooms === 1, 'huoneessa oleva lasketaan kerran');
ok(await throws(it.transfer(k2, 1, 2, 'gift', 'g2', 'a'), 'item_busy'), 'huoneesta ei voi antaa');
ok(await throws(it.place(k2, 2, 'aula', 1, 1, 0), 'not_owner'), 'toisen esinettä ei voi siirtää');
await it.pickup(k2, 1);
ok((await it.copy(k2))!.location === 'inventory' && await throws(it.pickup(k2, 1), 'item_busy'), 'takaisin inventaarioon');
// placing and giving at the same time: never both
const both = await Promise.allSettled([it.place(k2, 1, 'aula', 0, 0, 0), it.transfer(k2, 1, 4, 'gift', 'g3', 'a')]);
const c2 = (await it.copy(k2))!;
ok(!(c2.location === 'room' && c2.owner !== 1), `sijoitus ja lahjoitus yhtä aikaa: ei ristiriitaa (${c2.location}, omistaja ${c2.owner}, ${both.map(b => b.status)})`);

// removal: serial never comes back
let last: Awaited<ReturnType<typeof it.copy>> | undefined; for (const p of [1, 2, 3, 4]) last ??= (await it.owned(p)).find(c => c.def === 'kissapatsas' && c.location === 'inventory');
if (last) {
  await it.remove(last.id, 'testi', 'rm1', 'maestro');
  const lo = last.owner;
  ok((await it.remove(last.id, 'testi', 'rm1', 'maestro')) === null, 'sama poisto kahdesti = kerran');
  s = (await it.stats('kissapatsas'))[0];
  ok(s.removed === 1 && s.circulating === 4 && s.issued === 5, 'poisto: 4 liikkeellä, 1 poistettu, 5 julkaistu');
  ok(await throws(it.issue('kissapatsas', 4, 'after', 'm'), 'edition_full'), 'poistetun sarjanumeroa ei käytetä uudelleen');
  ok(await throws(it.place(last.id, lo, 'aula', 0, 0, 0), 'item_removed'), 'poistettua ei voi sijoittaa');
} else ok(false, 'testikappale puuttuu');

// numbers
await it.issue('tuoli', 1, 'c1', 'm');
const all = await it.stats();
ok(all.length === 2 && !all.some(x => x.def === 'tuoli'), 'COMMON ei ole tilastoissa');
const per = new Map<number, number>(); for (const p of [1, 2, 3, 4]) per.set(p, (await it.owned(p)).filter(c => c.def === 'kissapatsas').length);
s = (await it.stats('kissapatsas'))[0];
ok(s.owners === [...per.values()].filter(n => n > 0).length && s.topHolder === Math.max(...per.values()), `omistajat ja suurin omistaja täsmäävät (${s.owners}, ${s.topHolder})`);
ok(it.audit.filter(a => a.action === 'issue').length === 7 && it.audit.some(a => a.action === 'remove'), 'audit-loki kirjaa julkaisut ja poistot');

console.log(`items store: ${pass} ok, ${fail} virhettä`); process.exit(fail ? 1 : 0);
