import { actuators, nextControl, nextWater, normal, presets } from './controller.js';

const $ = (id) => document.getElementById(id);
const fieldList = [['temperature','Suhu',0,45,0.1,'°C'],['ph','pH',0,14,0.01,''],
  ['turbidity','Kekeruhan',0,100,0.1,'NTU'],['level','Level',0,100,0.1,'%']];
const outputNames = { drain:'Pompa kuras', refill:'Pompa isi', heater:'Pemanas', fan:'Kipas', alarm:'Alarm' };
const format = (value, digits = 1) => new Intl.NumberFormat('id-ID', {
  minimumFractionDigits: digits, maximumFractionDigits: digits
}).format(value);
const empty = '—';
let sample = null;
let inputs = structuredClone(normal);
let manual = {};
let selectedMode = 'AUTO';
let source = 'demo';
let tick = 0;
let cycle = null;
let cycles = [];
let series = [];
let timer;
let socket;
let remote;
let liveWritable = false;
let lastMessage = 0;
let generation = 0;
let closeReason = '';

for (const preset of presets) $('scenario').add(new Option(preset.id + ' · ' + preset.name, preset.id));
$('scenario').add(new Option('Input khusus', 'custom'));

const sliderRefs = {};
for (const [key, label, min, max, step, unit] of fieldList) {
  const item = document.createElement('div');
  const labelNode = document.createElement('label');
  const input = document.createElement('input');
  const output = document.createElement('output');
  input.id = 'input-' + key;
  labelNode.htmlFor = input.id;
  output.htmlFor = input.id;
  labelNode.append(label, output);
  Object.assign(input, { type:'range', min, max, step });
  input.addEventListener('input', () => {
    inputs[key] = Number(input.value);
    $('scenario').value = 'custom';
    output.value = format(inputs[key], key === 'ph' ? 2 : 1) + (unit ? ' ' + unit : '');
    if (key === 'level') $('auto-water').checked = false;
  });
  item.append(labelNode, input);
  $('slider-set').append(item);
  sliderRefs[key] = { input, output, unit };
}

const outputRefs = {};
for (const key of actuators) {
  const item = document.createElement('li');
  $('actuator-list').append(item);
  outputRefs[key] = item;
  const label = document.createElement('label');
  const input = document.createElement('input');
  label.className = 'check';
  input.type = 'checkbox';
  input.id = 'manual-' + key;
  input.addEventListener('change', async () => {
    const before = !input.checked;
    if (source === 'demo') {
      manual[key] = input.checked;
      if (input.checked && (key === 'drain' || key === 'refill')) {
        const other = key === 'drain' ? 'refill' : 'drain';
        manual[other] = false;
        $('manual-' + other).checked = false;
      }
    } else if (!await sendAction(key, input.checked ? '1' : '0')) {
      input.checked = before;
    }
  });
  label.append(input, outputNames[key]);
  $('manual-controls').append(label);
}

function setConnection(text, warn = false) {
  $('connection').textContent = text;
  $('connection').dataset.tone = warn ? 'warn' : '';
}
function readout(id, value, unit, digits) {
  const element = $(id);
  element.textContent = Number.isFinite(value) ? format(value, digits) : empty;
  if (unit) {
    const small = document.createElement('small');
    small.textContent = unit;
    element.append(' ', small);
  }
}
function note(id, label, warning) {
  $(id).textContent = label;
  $(id).classList.toggle('warning', warning);
}

function syncSliders() {
  for (const [key, { input, output, unit }] of Object.entries(sliderRefs)) {
    input.value = inputs[key];
    output.value = format(inputs[key], key === 'ph' ? 2 : 1) + (unit ? ' ' + unit : '');
  }
}

function render(data) {
  const level = data?.level;
  $('level').textContent = Number.isFinite(level) ? format(level) : empty;
  $('water').style.height = (Number.isFinite(level) ? level : 0) + '%';
  $('vessel').setAttribute('aria-label', Number.isFinite(level) ? 'Ketinggian air ' + format(level) + ' persen' : 'Tidak ada data level');
  $('tank-depth').textContent = Number.isFinite(level) ? 'Kedalaman ' + format(level * 0.4) + ' dari 40 cm' : 'Menunggu data level';
  $('state').textContent = data?.state ?? empty;
  $('state').dataset.state = data?.state ?? '';
  const explanations = { OVERFLOW:'Pengaman 95% aktif. Kedua pompa dimatikan.', SENSOR:'Pembacaan sensor invalid. Aktuator dimatikan.', TIMEOUT:'Waktu pompa habis. Alihkan mode untuk reset.', SUHU:'Suhu di luar batas peringatan 24–30 °C.' };
  const states = { IDLE:'Sistem siaga.', DRAIN:'Pengurasan berlangsung hingga batas 40%.', REFILL:'Pengisian berlangsung. Pompa melambat mendekati target.' };
  $('notice').textContent = data ? explanations[data.reason || data.warning] ?? states[data.state] ?? 'Periksa perangkat.' : 'Mulai perangkat untuk menerima telemetri.';
  readout('temperature', data?.temperature, '°C', 1);
  readout('ph', data?.ph, '', 2);
  readout('turbidity', data?.turbidity, 'NTU', 1);
  readout('kga', data?.kga, '/ 100', 0);
  note('temperature-note', 'Target 27–28 °C', Boolean(data && (data.temperature < 27 || data.temperature > 28)));
  note('ph-note', 'Target 7,0–7,5', Boolean(data && (data.ph < 7 || data.ph > 7.5)));
  note('turbidity-note', 'Target ≤ 10 NTU', Boolean(data && data.turbidity > 10));
  note('kga-note', 'Ambang mulai ≥ 60', Boolean(data && data.kga >= 60));
  $('edge-mode').textContent = data ? data.mode === 'MANUAL' ? 'Manual' : 'Otomatis' : empty;
  $('updated').textContent = data ? source === 'demo' ? 'Detik simulasi ' + tick :
    new Date(data.timestamp || Date.now()).toLocaleTimeString('id-ID') : 'Menunggu sampel';
  for (const key of actuators) {
    const signal = data?.outputs?.[key];
    outputRefs[key].dataset.on = Boolean(signal);
    outputRefs[key].textContent = outputNames[key] + ' · ' + (Number.isFinite(signal) ? signal ? signal + '%' : 'Mati' : empty);
  }
  if (source === 'live' && data?.mode) $('controller-mode').value = data.mode;
  $('manual-controls').hidden = $('controller-mode').value !== 'MANUAL';
  drawChart();
}

function recordCycle(data, time) {
  if (data.state === 'DRAIN' && !cycle) {
    cycle = { started: time, state: 'DRAIN', trigger: data.kga, ph: data.ph, turbidity: data.turbidity, ended: null };
    cycles.unshift(cycle);
    cycles = cycles.slice(0, 20);
  }
  if (cycle) {
    cycle.state = data.state;
    if (data.state === 'IDLE' || data.state === 'ALARM') {
      cycle.ended = time;
      cycle = null;
    }
  }
  showCycles(time);
}
function showCycles(time = Date.now()) {
  const body = $('cycles');
  body.replaceChildren();
  $('log-count').textContent = cycles.length ? cycles.length + ' siklus' : '';
  if (!cycles.length) {
    const element = body.insertRow().insertCell();
    element.colSpan = 4;
    element.textContent = 'Belum ada siklus tercatat.';
    return;
  }
  for (const entry of cycles) {
    const row = body.insertRow();
    const start = source === 'demo' ? 'Detik ' + Math.round(entry.started / 1000) : new Date(entry.started).toLocaleTimeString('id-ID');
    const status = entry.state === 'IDLE' ? 'Selesai' : entry.state;
    const duration = Math.max(0, Math.round(((entry.ended ?? time) - entry.started) / 1000));
    for (const value of [start, status, duration + ' dtk',
      'KGA ' + entry.trigger + ' · pH ' + format(entry.ph, 2) + ' · ' + format(entry.turbidity) + ' NTU']) {
      row.insertCell().textContent = value;
    }
  }
}

function drawChart() {
  const key = $('metric').value;
  const meta = fieldList.find((entry) => entry[0] === key);
  const canvas = $('chart');
  canvas.setAttribute('aria-label', 'Grafik riwayat ' + meta[1].toLowerCase());
  const context = canvas.getContext('2d');
  const width = canvas.clientWidth;
  if (!width) return;
  const height = canvas.clientHeight;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  context.scale(ratio, ratio);
  const values = series.map((entry) => entry[key]).filter(Number.isFinite);
  $('chart-stats').replaceChildren();
  if (!values.length) {
    context.fillStyle = '#466371';
    context.font = '14px Arial';
    context.fillText('Belum ada sampel untuk ditampilkan.', 4, 35);
    return;
  }
  const range = key === 'ph' ? [0,14] : key === 'temperature' ? [15,35] : [0,100];
  const min = Math.min(range[0], ...values);
  const max = Math.max(range[1], ...values);
  const left = 35, right = width - 10, top = 12, bottom = height - 25;
  const x = (index) => left + (right - left) * index / Math.max(1, values.length - 1);
  const y = (value) => bottom - (bottom - top) * (value - min) / (max - min);
  context.font = '12px Arial';
  context.fillStyle = '#466371';
  for (let line = 0; line < 5; line++) {
    const value = min + (max - min) * line / 4;
    context.strokeStyle = '#cedde1';
    context.beginPath();
    context.moveTo(left, y(value)); context.lineTo(right, y(value)); context.stroke();
    context.fillText(format(value, key === 'ph' ? 1 : 0), 0, y(value) + 3);
  }
  context.strokeStyle = '#087575';
  context.lineWidth = 2.6;
  context.beginPath();
  values.forEach((value, i) => { if (!i) context.moveTo(x(i), y(value)); else context.lineTo(x(i), y(value)); });
  context.stroke();
  if (values.length === 1) {
    context.beginPath(); context.arc(x(0), y(values[0]), 4, 0, 2 * Math.PI); context.stroke();
  }
  context.fillText(series.length + ' sampel terakhir', left, height - 3);
  const average = values.reduce((a, b) => a + b, 0) / values.length;
  for (const [label, value] of [['Rata-rata', average], ['Minimum', Math.min(...values)], ['Maksimum', Math.max(...values)]]) {
    const stat = document.createElement('span');
    const number = document.createElement('strong');
    number.textContent = format(value, key === 'ph' ? 2 : 1) + (meta[5] ? ' ' + meta[5] : '');
    stat.append(label + ' ', number);
    $('chart-stats').append(stat);
  }
}

function takeSample(data, timestamp, trackCycle = true) {
  sample = { ...data, timestamp };
  series = [...series.slice(-119), sample];
  if (trackCycle) recordCycle(sample, timestamp);
  render(sample);
}
function demoStep() {
  if (source !== 'demo') return;
  const state = nextControl(sample, inputs, { mode:selectedMode, manual, tick });
  takeSample(state, tick * 1000);
  if ($('auto-water').checked) inputs = nextWater(inputs, state);
  syncSliders();
  tick++;
  timer = setTimeout(demoStep, $('fast-clock').checked ? 350 : 1000);
}
function changeScenario(id) {
  if (id === 'custom') return;
  clearTimeout(timer);
  inputs = structuredClone(presets.find((entry) => entry.id === id).values);
  sample = null; series = []; cycles = []; cycle = null; tick = 0; manual = {};
  selectedMode = 'AUTO';
  $('controller-mode').value = selectedMode;
  for (const key of actuators) $('manual-' + key).checked = false;
  $('action-message').textContent = '';
  $('auto-water').checked = true;
  syncSliders();
  demoStep();
}

function validate(data) {
  return data && [data.ph, data.turbidity, data.temperature, data.level, data.kga].every(Number.isFinite) &&
    ['IDLE','DRAIN','REFILL','ALARM'].includes(data.state);
}

async function workerData(prefix) {
  const response = await fetch('./api/health', { cache: 'no-store' });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw Error('Backend tidak tersedia');
  const health = await response.json();
  if (prefix !== health.prefix) throw Error('Topik berbeda dari konfigurasi backend');
  return health;
}

function updateWritable(canWrite) {
  liveWritable = canWrite;
  $('controller-mode').disabled = source === 'live' && !canWrite;
  for (const key of actuators) $('manual-' + key).disabled = source === 'live' && !canWrite;
}

async function connectLive() {
  const request = ++generation;
  socket?.close(); remote?.end(true); socket = null; remote = null;
  const prefix = $('mqtt-prefix').value.trim();
  if (!/^[a-z0-9/_.-]{3,78}$/i.test(prefix) || prefix.endsWith('/')) {
    setConnection('Topik tidak valid', true);
    return;
  }
  sample = null; series = []; cycles = []; cycle = null; lastMessage = 0;
  closeReason = '';
  showCycles(); render(null);
  setConnection('Menyambung…');
  updateWritable(false);
  const current = () => request === generation && source === 'live';
  try {
    const health = await workerData(prefix);
    if (!current()) return;
    const records = await fetch('./api/history?limit=120').then((r) => r.json());
    if (!current()) return;
    series = records.filter(validate);
    const logs = await fetch('./api/cycles').then((r) => r.json());
    if (!current()) return;
    cycles = logs;
    showCycles();
    render(series.at(-1));
    $('live-info').textContent = 'Backend lokal · ' + health.store + ' · ' +
      (health.canControl ? 'kontrol manual tersedia' : 'kontrol jarak jauh dinonaktifkan');
    const url = new URL('./stream', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.onopen = () => { if (current()) setConnection('Menunggu telemetri'); };
    socket.onclose = () => { if (current()) { closeReason = 'Backend terputus'; setConnection(closeReason, true); updateWritable(false); } };
    socket.onmessage = (message) => {
      if (!current()) return;
      const payload = JSON.parse(message.data);
      if (payload.type === 'health') {
        if (!payload.mqtt) setConnection('Broker terputus', true);
        updateWritable(health.canControl && payload.mqtt);
        return;
      }
      if (payload.type === 'sample' && validate(payload.data)) {
        lastMessage = Date.now();
        setConnection('ESP32 terhubung');
        takeSample(payload.data, payload.data.timestamp, false);
        if (Array.isArray(payload.cycles)) { cycles = payload.cycles; showCycles(); }
        updateWritable(health.canControl);
      }
    };
  } catch {
    if (!current()) return;
    $('live-info').textContent = 'Pemantauan MQTT melalui browser. Jalankan rangkaian Wokwi dengan topik yang sama untuk mengirim data.';
    try {
      if (!window.mqtt) await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = './mqtt.min.js'; script.onload = resolve; script.onerror = reject; document.head.append(script);
      });
      if (!current()) return;
      remote = window.mqtt.connect('wss://broker.hivemq.com:8884/mqtt', { connectTimeout: 8000, reconnectPeriod: 4000, clean: true });
      remote.on('connect', () => {
        if (!current()) return;
        closeReason = '';
        setConnection('Menunggu telemetri');
        remote.subscribe(prefix + '/telemetri');
      });
      remote.on('error', () => { if (current()) { closeReason = 'Broker belum terhubung'; setConnection(closeReason, true); } });
      remote.on('offline', () => { if (current()) { closeReason = 'Broker terputus'; setConnection(closeReason, true); } });
      remote.on('message', (_, bytes) => {
        if (!current()) return;
        try {
          const data = JSON.parse(bytes.toString());
          if (!validate(data)) return;
          lastMessage = Date.now(); closeReason = ''; setConnection('ESP32 terhubung'); takeSample(data, lastMessage);
        } catch { /* Ignore malformed messages from the shared broker. */ }
      });
    } catch { if (current()) setConnection('Gagal membuka MQTT', true); }
  }
}

async function sendAction(action, value) {
  if (!liveWritable) return false;
  try {
    const response = await fetch('./api/control', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action, value})
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    $('action-message').textContent = 'Perintah terkirim. Cek status aktual pada telemetri berikutnya.';
    return true;
  } catch (error) { $('action-message').textContent = error.message; return false; }
}

function switchSource(next) {
  if (source === next) return;
  source = next;
  $('demo-mode').setAttribute('aria-pressed', next === 'demo');
  $('live-mode').setAttribute('aria-pressed', next === 'live');
  $('live-settings').hidden = next !== 'live';
  $('sim-controls').hidden = next === 'live';
  $('reset').hidden = next === 'live';
  $('controls-title').textContent = next === 'live' ? 'Kendali perangkat' : 'Uji simulasi';
  if (next === 'live') {
    clearTimeout(timer);
    void connectLive();
  } else {
    generation++;
    socket?.close(); remote?.end(true);
    updateWritable(false);
    setConnection('Simulasi browser');
    $('scenario').value = 'S1';
    changeScenario('S1');
  }
}

$('scenario').addEventListener('change', (event) => changeScenario(event.target.value));
$('reset').addEventListener('click', () => { $('scenario').value = 'S1'; changeScenario('S1'); });
$('metric').addEventListener('change', drawChart);
$('demo-mode').addEventListener('click', () => switchSource('demo'));
$('live-mode').addEventListener('click', () => switchSource('live'));
$('live-form').addEventListener('submit', (event) => { event.preventDefault(); void connectLive(); });
$('controller-mode').addEventListener('change', async (event) => {
  if (source === 'demo') {
    selectedMode = event.target.value;
    manual = {};
    for (const key of actuators) $('manual-' + key).checked = false;
  } else if (!await sendAction('mode', event.target.value)) {
    event.target.value = sample?.mode ?? 'AUTO';
  }
  $('manual-controls').hidden = event.target.value !== 'MANUAL';
});
new ResizeObserver(drawChart).observe($('chart').parentElement);
setInterval(() => {
  if (source === 'live' && !closeReason && lastMessage && Date.now() - lastMessage > 14000) setConnection('Data belum diperbarui', true);
}, 2000);
changeScenario('S1');
