import WebSocket from 'ws';
const N=100,URL='ws://localhost:8090/ws';const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
let msgs=0;const rtts:number[]=[];const socks:WebSocket[]=[];
for(let i=0;i<N;i++){const ws=new WebSocket(URL);socks.push(ws);ws.on('open',()=>ws.send('{"h":"hello","v":1}'));
 ws.on('message',d=>{msgs++;const m=JSON.parse(d.toString());if(m.h==='welcome')ws.send(JSON.stringify({h:'login_guest',name:'L'+i}));else if(m.h==='auth_ok')ws.send('{"h":"room_enter","room":"lobby"}');else if(m.h==='pong')rtts.push(Date.now()-m.t);});await sleep(5);}
await sleep(1000);const t0=Date.now();const m0=msgs;
for(let k=0;k<20;k++){for(const ws of socks)ws.send(JSON.stringify({h:'walk',x:300+Math.random()*800,y:480+Math.random()*220}));for(const ws of socks.slice(0,10))ws.send(JSON.stringify({h:'ping',t:Date.now()}));await sleep(500);}
console.log(`100 players, each walks every 0.5 s for 10 s: ${msgs-m0} messages delivered, ping ${Math.min(...rtts)}-${Math.max(...rtts)} ms, avg ${Math.round(rtts.reduce((a,b)=>a+b,0)/rtts.length)} ms`);
for(const ws of socks)ws.close();await sleep(200);process.exit();
