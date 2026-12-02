import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mqtt from 'mqtt';
import { WebSocketServer, WebSocket } from 'ws';
import { createStore } from './store.js';
import { actuators } from '../dist/controller.js';

const staticRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const stateValues = ['IDLE','DRAIN','REFILL','ALARM'];
const modeValues = ['AUTO','MANUAL'];
const bound = (item, from, to) => typeof item === 'number' && Number.isFinite(item) && item >= from && item <= to;

export function readingFrom(payload, timestamp = Date.now()) {
  if (!payload || !bound(payload.ph,0,14) || !bound(payload.turbidity,0,100) ||
      !bound(payload.temperature,-55,125) || !bound(payload.level,0,100) || !bound(payload.kga,0,100) ||
      !stateValues.includes(payload.state) || !modeValues.includes(payload.mode) ||
      !actuators.every((key) => bound(payload.outputs?.[key],0,100))) return null;
  const warning = payload.warning === 'SUHU' ? 'SUHU' : '';
  const reason = ['OVERFLOW','TIMEOUT','SENSOR'].includes(payload.reason) ? payload.reason : '';
  const boot = typeof payload.boot === 'string' && /^[a-f0-9]{8}$/.test(payload.boot) ? payload.boot : '';
  const demand = Object.fromEntries(['refill','heater','fan'].map((key) => [key, bound(payload.demand?.[key],0,100) ? payload.demand[key] : 0]));
  const {ph,turbidity,temperature,level,kga,state,mode} = payload;
  return { ph,turbidity,temperature,level,kga,state,mode,timestamp,warning,reason,boot,demand,
    outputs:Object.fromEntries(actuators.map((key) => [key,payload.outputs[key]])) };
}

export async function launch(config) {
  const prefix = config.prefix || 'akuarium/kelompok4f/panel';
  if (!/^[a-z0-9/_.-]{3,78}$/i.test(prefix) || prefix.endsWith('/')) throw Error('MQTT_PREFIX tidak valid');
  const key = config.controlKey || '';
  if (key && (key.length < 24 || /[^a-zA-Z0-9_-]/.test(key))) throw Error('DEVICE_CONTROL_KEY perlu minimal 24 karakter huruf, angka, _ atau -');
  const store = await createStore({ mysqlUrl: config.mysqlUrl, file: config.file || 'var/aquarium.sqlite' });
  const app = express();
  const server = createServer(app);
  const stream = new WebSocketServer({ server, path: '/stream', maxPayload: 1024 });
  const client = mqtt.connect(config.mqttUrl || 'mqtt://broker.hivemq.com:1883', { connectTimeout: 8000, reconnectPeriod: 3000 });
  let latest = null;
  let nonce = 0;
  let queue = Promise.resolve();
  let closed = false;
  const online = () => Boolean(client.connected);
  const state = () => ({ mqtt: online(), prefix, store: store.name, canControl: Boolean(key) });
  const broadcast = (packet) => {
    const data = JSON.stringify(packet);
    for (const connection of stream.clients) if (connection.readyState === WebSocket.OPEN) connection.send(data);
  };
  const signal = () => broadcast({type:'health', ...state()});
  client.on('connect', () => {
    client.subscribe(prefix + '/telemetri', {qos:0}, (error) => {
      if (error && !closed) console.error('Gagal berlangganan telemetri:', error.message);
      signal();
    });
  });
  client.on('close', signal);
  client.on('error', (error) => { if(!closed) console.error('MQTT:', error.message); });
  client.on('message', (topic, bytes) => {
    if (closed || topic !== prefix + '/telemetri' || bytes.length > 2048) return;
    let parsed;
    try { parsed = readingFrom(JSON.parse(bytes.toString())); } catch { return; }
    if (!parsed) return;
    queue = queue.then(async () => {
      await store.save(parsed);
      latest = parsed;
      broadcast({type:'sample', data:parsed, cycles:await store.cycles()});
    }).catch((error) => console.error('Pencatatan:', error.message));
  });
  stream.on('connection', (ws) => {
    ws.send(JSON.stringify({type:'health', ...state()}));
    if (latest) store.cycles().then((cycles) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({type:'sample', data:latest, cycles}));
    }).catch((error) => console.error('Siklus:', error.message));
  });
  app.disable('x-powered-by');
  app.use(express.json({limit:'2kb'}));
  app.get('/api/health', (_request,response) => response.json(state()));
  app.get('/api/history', async (request,response) => {
    const raw = Number(request.query.limit || 120);
    const limit = Number.isFinite(raw) ? Math.max(1, Math.min(Math.trunc(raw), 720)) : 120;
    response.json(await store.history(limit));
  });
  app.get('/api/cycles', async (_request,response) => response.json(await store.cycles()));
  app.post('/api/control', async (request,response) => {
    const origin = request.get('origin');
    if (origin && origin !== 'http://' + request.get('host')) return response.status(403).json({error:'Asal permintaan tidak diizinkan.'});
    if (!key) return response.status(403).json({error:'Kendali perangkat belum dikonfigurasi.'});
    if (!latest?.boot || !online() || Date.now() - latest.timestamp > 18000) return response.status(503).json({error:'Tunggu telemetri terbaru dari ESP32.'});
    const {action, value} = request.body ?? {};
    const accepted = action === 'mode' ? modeValues.includes(value) : actuators.includes(action) && ['0','1'].includes(value);
    if (!accepted) return response.status(400).json({error:'Perintah tidak valid.'});
    nonce = Math.max(nonce + 1, Date.now());
    const message = [latest.boot, nonce, action, value].join(':');
    const signature = createHmac('sha256',key).update(message).digest('hex');
    await client.publishAsync(prefix + '/perintah',message + ':' + signature,{qos:1,retain:false});
    response.status(202).json({status:'sent'});
  });
  app.use(express.static(staticRoot));
  app.use((error,_request,response,_next) => {
    console.error(error.message);
    response.status(error.status || 500).json({error:error.status === 400 ? 'JSON tidak valid.' : 'Permintaan gagal.'});
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(config.port ?? 4173, '127.0.0.1', () => { server.off('error',reject); resolve(); });
  });
  return {
    port:server.address().port,
    async close() {
      closed = true;
      await client.endAsync(true);
      for (const ws of stream.clients) ws.terminate();
      stream.close();
      await new Promise((resolve) => server.close(resolve));
      await queue;
      await store.close();
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  const running = await launch({
    port:Number(process.env.PORT || 4173), prefix:process.env.MQTT_PREFIX, mqttUrl:process.env.MQTT_URL,
    file:process.env.DB_FILE, mysqlUrl:process.env.MYSQL_URL, controlKey:process.env.DEVICE_CONTROL_KEY
  });
  console.log('Dashboard lokal: http://127.0.0.1:' + running.port);
  for (const event of ['SIGINT','SIGTERM']) process.once(event, () => { void running.close(); });
}
