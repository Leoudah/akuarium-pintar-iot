import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHmac } from 'node:crypto';
import aedes from 'aedes';
import mqtt from 'mqtt';
import WebSocket from 'ws';
import { launch } from '../server/index.js';
import { nextControl, normal } from '../dist/controller.js';

const key = 'test_key_not_for_use_outside_tests';
const prefix = 'test/akuarium/isolated';
const end = (server) => new Promise((resolve) => server.close(resolve));
function until(socket, filter, ms=4000) {
  return new Promise((resolve,reject) => {
    const timeout=setTimeout(() => { socket.off('message', listener); reject(Error('timeout receiving test packet')); }, ms);
    function listener(...args) {
      const result=filter(...args);
      if (result) { clearTimeout(timeout); socket.off('message',listener); resolve(result); }
    }
    socket.on('message',listener);
  });
}

test('MQTT → penyimpanan → WebSocket/REST → kontrol MQTT yang ditandatangani', {timeout:15000}, async (context) => {
  const broker = aedes();
  const transfer = createServer(broker.handle);
  await new Promise((resolve) => transfer.listen(0,'127.0.0.1',resolve));
  const mqttUrl = 'mqtt://127.0.0.1:' + transfer.address().port;
  const backend = await launch({port:0,file:':memory:',mqttUrl,prefix,controlKey:key});
  const api = 'http://127.0.0.1:' + backend.port;
  const device = await mqtt.connectAsync(mqttUrl);
  const socket = new WebSocket('ws://127.0.0.1:' + backend.port + '/stream');
  context.after(async () => {
    socket.terminate();
    await device.endAsync(true);
    await backend.close();
    await new Promise((resolve) => broker.close(resolve));
    await end(transfer);
  });
  const online = until(socket, (message) => {
    const parsed=JSON.parse(message);
    return parsed.type === 'health' && parsed.mqtt ? parsed : null;
  });
  await online;
  await device.subscribeAsync(prefix+'/perintah');
  const state=nextControl(null,normal);
  await device.publishAsync(prefix+'/telemetri','{"ph":"invalid"}');
  for (const name of ['DRAIN','REFILL','IDLE']) {
    const arrival = until(socket, (message) => {
      const parsed = JSON.parse(message);
      return parsed.type === 'sample' && parsed.data.state === name ? parsed : null;
    });
    await device.publishAsync(prefix+'/telemetri',JSON.stringify({...state,state:name,boot:'aabbccdd'}));
    await arrival;
  }
  const history=await fetch(api+'/api/history').then((res) => res.json());
  assert.deepEqual(history.map((entry) => entry.state), ['DRAIN','REFILL','IDLE']);
  const cycles=await fetch(api+'/api/cycles').then((res) => res.json());
  assert.equal(cycles.length,1);
  assert.ok(cycles[0].ended >= cycles[0].started);
  const denied=await fetch(api+'/api/control',{method:'POST',headers:{origin:'https://unrelated.example','content-type':'application/json'},body:'{}'});
  assert.equal(denied.status,403);
  const incoming=until(device, (topic,payload) => topic === prefix+'/perintah' ? payload.toString() : null);
  const sent=await fetch(api+'/api/control',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'mode',value:'MANUAL'})
  });
  assert.equal(sent.status,202);
  const message=await incoming;
  assert.match(message,/^aabbccdd:\d+:mode:MANUAL:[a-f0-9]{64}$/);
  const last=message.lastIndexOf(':');
  assert.equal(message.slice(last+1),createHmac('sha256',key).update(message.slice(0,last)).digest('hex'));
});
