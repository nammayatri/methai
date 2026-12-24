// Backend WebSocket relay: the app connects here, the relay connects to the gateway's
// /v1/realtime with the API key. The key never reaches the app.
//   GATEWAY_REALTIME_URL=wss://your-gateway.example.com/v1/realtime GATEWAY_API_KEY=... GATEWAY_REALTIME_MODEL=... npx tsx examples/realtime-relay.ts
import WebSocket, { WebSocketServer } from 'ws';

const GATEWAY = process.env.GATEWAY_REALTIME_URL;
if (!GATEWAY) throw new Error('Set GATEWAY_REALTIME_URL');
const MODEL = process.env.GATEWAY_REALTIME_MODEL ?? ''; // the realtime model to open
const PORT = Number(process.env.PORT ?? 8787);

const server = new WebSocketServer({ port: PORT });

server.on('connection', (client, req) => {
  // Authenticate your own app users here (session cookie / token in req.headers) before relaying.
  const upstream = new WebSocket(`${GATEWAY}?model=${encodeURIComponent(MODEL)}`, {
    headers: { Authorization: `Bearer ${process.env.GATEWAY_API_KEY}` },
  });
  const pending: WebSocket.RawData[] = [];

  client.on('message', data => (upstream.readyState === WebSocket.OPEN ? upstream.send(data.toString()) : pending.push(data)));
  upstream.on('open', () => pending.splice(0).forEach(d => upstream.send(d.toString())));
  upstream.on('message', data => client.readyState === WebSocket.OPEN && client.send(data.toString()));

  const closeBoth = () => {
    client.close();
    upstream.close();
  };
  client.on('close', closeBoth);
  upstream.on('close', closeBoth);
  upstream.on('error', err => {
    console.error('upstream error', err.message);
    closeBoth();
  });
});

console.log(`realtime relay on ws://0.0.0.0:${PORT} -> ${GATEWAY} (${MODEL})`);
