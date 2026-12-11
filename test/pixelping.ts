// A client that sends no app pings (a browser tab in the background) stays connected: the server's ping frames keep it alive.
// npx tsx test/pixelping.ts   (takes about 50 s)
import WebSocket from 'ws';
const URL = process.argv[2] ?? 'ws://localhost:8090/ws';
const ws = new WebSocket(URL); let closed = false, pings = 0;
ws.on('ping', () => pings++);   // the ws library answers with a pong by itself, like a browser
ws.on('close', () => { closed = true; });
ws.on('open', () => ws.send(JSON.stringify({ h: 'hello', v: 1 })));
await new Promise(r => setTimeout(r, 50_000));
const ok = !closed && pings >= 3;
console.log((ok ? 'OK   ' : 'FAIL ') + `silent client still connected after 50 s (server pings: ${pings})`);
ws.close(); process.exit(ok ? 0 : 1);
