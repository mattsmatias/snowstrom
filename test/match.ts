// Two real clients queue for 3v3, play the server's match (move, pick, throw) and must see the same result.
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8090/ws';
function client(name: string) {
  return new Promise<any>(res => {
    const ws = new WebSocket(URL); const st: any = { name, snaps: 0, ev: 0, start: null, end: null, last: null, myId: -1, q: 0 };
    ws.on('open', () => ws.send(JSON.stringify({ h: 'hello', v: 1 })));
    ws.on('message', d => {
      const m = JSON.parse(d.toString());
      if (m.h === 'welcome') ws.send(JSON.stringify({ h: 'login_guest', name }));
      if (m.h === 'auth_ok') ws.send(JSON.stringify({ h: 'room_enter', room: 'lobby' }));
      if (m.h === 'room' && !st.queued) { st.queued = true; ws.send(JSON.stringify({ h: 'q_join', mode: '3v3' })); }
      if (m.h === 'q') st.q++;
      if (m.h === 'm_start') { st.start = m; st.myId = m.you.team * 5 + m.you.slot; }
      if (m.h === 'ms') {
        st.snaps++; st.ev += m.ev.length; st.last = m;
        const me = m.c.find((c: number[]) => c[0] === st.myId);
        if (me && m.cd <= 0 && st.snaps % 6 === 0) {
          const foe = m.c.find((c: number[]) => Math.floor(c[0] / 5) !== Math.floor(st.myId / 5) && c[8]);
          if (me[7] > 0 && foe) ws.send(JSON.stringify({ h: 'bi', a: 'throw', x: foe[1], y: foe[2] }));
          else if (me[7] === 0) ws.send(JSON.stringify({ h: 'bi', a: 'pick' }));
          if (st.snaps % 18 === 0 && foe) ws.send(JSON.stringify({ h: 'bi', a: 'move', x: (me[1] + foe[1]) / 2, y: (me[2] + foe[2]) / 2 }));
        }
      }
      if (m.h === 'm_end') { st.end = m; setTimeout(() => { ws.close(); res(st); }, 300); }
    });
  });
}
const t0 = Date.now();
const [a, b] = await Promise.all([client('TestA'), client('TestB')]);
for (const s of [a, b]) console.log(s.name, 'match', s.start?.id, 'team', s.start?.you.team, 'snaps', s.snaps, 'events', s.ev, 'end score', JSON.stringify(s.end?.sc), 'win', s.end?.win);
console.log('same match:', a.start.id === b.start.id, ' same result:', JSON.stringify(a.end.sc) === JSON.stringify(b.end.sc), ' humans', a.start.slots.filter((x: any) => x.uid).length, ' bots', a.start.slots.filter((x: any) => !x.uid).length, ' took', ((Date.now() - t0) / 1000).toFixed(1), 's');
const hitsA = a.end.stats.reduce((n: number, s: any) => n + s.hits, 0); console.log('total hits', hitsA, 'kos', a.end.stats.reduce((n: number, s: any) => n + s.kos, 0));
process.exit(0);
