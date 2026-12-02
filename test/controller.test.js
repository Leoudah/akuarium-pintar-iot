import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fuzzy, nextControl, nextWater, normal, presets } from '../dist/controller.js';

function scenario(id, count = 100) {
  const preset = presets.find((p) => p.id === id);
  const timeline = [];
  let reading = {...preset.values};
  let state;
  for (let tick=0; tick<count; tick++) {
    state = nextControl(state,reading,{tick});
    timeline.push(state);
    reading = nextWater(reading,state);
  }
  return timeline;
}

test('S1 — air normal menjaga IDLE dan seluruh keluaran mati', () => {
  for (const sample of scenario('S1',10)) {
    assert.equal(sample.state,'IDLE');
    assert.ok(Object.values(sample.outputs).every((value) => value === 0));
  }
});

for (const id of ['S2','S3','S4','S6']) {
  test(id + ' — KGA melampaui ambang, kuras sampai 40%, isi sampai 90%', () => {
    const path = scenario(id);
    assert.ok(path[0].kga >= 60, 'KGA awal');
    const drain = path.findIndex((step) => step.state === 'DRAIN');
    const refill = path.findIndex((step) => step.state === 'REFILL');
    const idle = path.findIndex((step,index) => index > refill && step.state === 'IDLE');
    assert.ok(drain > 0 && refill > drain && idle > refill);
    assert.ok(path[refill].level <= 40);
    assert.ok(path[idle].level >= 90);
    assert.ok(path.every((step) => !step.outputs.drain || !step.outputs.refill));
  });
}

test('S5 — kurva PWM melambat, mengisi sampai target, dan berhenti pada interlock', () => {
  assert.ok(fuzzy({...normal,level:40}).refill > fuzzy({...normal,level:86}).refill);
  const path = scenario('S5');
  assert.equal(path[0].state,'REFILL');
  assert.equal(path[0].outputs.heater,0);
  const target = path.find((step) => step.level >= 90);
  assert.equal(target.state,'IDLE');
  assert.equal(target.outputs.refill,0);
  const blocked = nextControl(path[0],{...normal,level:90,rawLevel:95},{tick:2,mode:'MANUAL',manual:{refill:true}});
  assert.equal(blocked.state,'ALARM');
  assert.equal(blocked.reason,'OVERFLOW');
  assert.equal(blocked.outputs.refill,0);
});

test('S7 — suhu rendah, normal, tinggi dan interlock pemanas', () => {
  const cold = scenario('S7',1)[0];
  assert.ok(cold.outputs.heater > 0);
  assert.equal(cold.warning,'SUHU');
  assert.equal(cold.state,'IDLE');
  const atTarget = nextControl(cold,normal,{tick:1});
  assert.equal(atTarget.outputs.heater,0);
  const hot = nextControl(atTarget,{...normal,temperature:34},{tick:2});
  assert.ok(hot.outputs.fan > 0);
  assert.equal(hot.outputs.heater,0);
  assert.equal(hot.warning,'SUHU');
  const low = nextControl(hot,{...normal,level:49,temperature:20},{tick:3,mode:'MANUAL',manual:{heater:true}});
  assert.equal(low.outputs.heater,0);
});

test('Sensor invalid dan batas waktu mematikan pompa', () => {
  const invalid = nextControl(null,{...normal,valid:false},{mode:'MANUAL',manual:{drain:true}});
  assert.equal(invalid.reason,'SENSOR');
  assert.equal(invalid.outputs.drain,0);
  const started = nextControl(null,normal,{mode:'MANUAL',manual:{drain:true}});
  const timedOut = nextControl(started,normal,{mode:'MANUAL',manual:{drain:true},tick:180});
  assert.equal(timedOut.reason,'TIMEOUT');
  assert.equal(timedOut.outputs.drain,0);
  assert.equal(nextControl(timedOut,normal,{tick:181}).state,'IDLE');
});
