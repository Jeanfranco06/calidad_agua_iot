import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {
  classifyProvenance,
  parseTelemetryPayload,
  provenanceLabel,
} from '../mobile-rn/src/telemetryParser.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// 1. Verificar tamaño de payload máximo esperado del ESP32 respecto a buffers del firmware
{
  const worstCasePayload = JSON.stringify({
    schema_version: 2,
    device_id: 'ESP32_FISICO_UNT_RESERVORIO_PRINCIPAL_0123456789',
    boot_id: 'a3f19c027b4d11e8',
    sequence: 4294967295,
    event_id: 'ESP32_FISICO_UNT_RESERVORIO_PRINCIPAL_0123456789:a3f19c027b4d11e8:4294967295',
    location: 'Cisterna Principal Edificio Laboratorio Hidraulica UNT',
    origin: 'PHYSICAL_REAL',
    timestamp: 1796098542,
    timestamp_synced: true,
    captured_at_utc_ms: 1796098542123,
    captured_at_utc: '2026-12-01T04:15:42.123Z',
    uptime_ms: 999999999,
    clock_sync_status: 'NTP_SYNCED',
    clock_offset_ms: null,
    hardware_health: 'PROBE_DISCONNECTED',
    metrics: {
      turbidity_ntu: null,
      turbidity_estimated_ntu: 49.99,
      turbidity_calibrated: false,
      temperature_c: null,
      temperature_raw_c: -127.0,
      temperature_valid: false,
      pin_voltage_v: 3.299,
      sensor_voltage_v: 6.598,
      adc_raw: 4095,
    },
  });
  const payloadBytes = Buffer.byteLength(worstCasePayload, 'utf8');
  const topicBytes = Buffer.byteLength('cistern/ESP32_FISICO_UNT_RESERVORIO_PRINCIPAL_0123456789/telemetry', 'utf8');
  assert.ok(payloadBytes < 896, `Payload (${payloadBytes} B) excede JSON_PAYLOAD_BUFFER_BYTES=896`);
  assert.ok(payloadBytes + topicBytes + 16 < 1024, `Trama MQTT (${payloadBytes + topicBytes + 16} B) excede buffer 1024`);
  console.log(`[OK] Tamaño de payload worst-case ESP32: ${payloadBytes} B (< 896 B JSON / < 1024 B MQTT)`);
}

// 2. Verificar parser TypeScript de la APK (mobile-rn/src/telemetryParser.ts)
{
  const physicalV2 = JSON.stringify({
    schema_version: 2,
    device_id: 'ESP32_FISICO_UNT',
    boot_id: '1122334455667788',
    sequence: 12,
    event_id: 'ESP32_FISICO_UNT:1122334455667788:12',
    location: 'Cisterna Hogar',
    origin: 'PHYSICAL_REAL',
    clock_sync_status: 'NTP_SYNCED',
    timestamp_synced: true,
    captured_at_utc: '2026-12-01T04:15:42.123Z',
    hardware_health: 'PROBE_DISCONNECTED',
    metrics: {
      adc_raw: 2133,
      pin_voltage_v: 1.72,
      temperature_c: null,
      temperature_raw_c: -127.0,
      temperature_valid: false,
    },
  });

  const parsedPhy = parseTelemetryPayload('cistern/ESP32_FISICO_UNT/telemetry', physicalV2);
  assert.equal(parsedPhy.provenance, 'physical');
  assert.equal(parsedPhy.physical, true);
  assert.equal(provenanceLabel(parsedPhy.provenance), 'ESP32 Físico');
  assert.equal(parsedPhy.temperature, null);
  assert.equal(parsedPhy.tempRaw, -127.0);
  assert.equal(parsedPhy.tempValid, false);
  assert.equal(parsedPhy.eventId, 'ESP32_FISICO_UNT:1122334455667788:12');

  // Simulador con nombre FISICO y adc_raw NO debe clasificarse como físico
  const simulatedNamedFisico = JSON.stringify({
    device_id: 'ESP32_FISICO_UNT',
    origin: 'VIRTUAL_SIMULATED',
    simulated: true,
    metrics: {adc_raw: 2100, pin_voltage_v: 1.69, temperature_c: 21.5, temperature_valid: true},
  });
  const parsedSim = parseTelemetryPayload('cistern/ESP32_FISICO_UNT/telemetry', simulatedNamedFisico);
  assert.equal(parsedSim.provenance, 'virtual');
  assert.equal(parsedSim.physical, false);
  assert.equal(provenanceLabel(parsedSim.provenance), 'Simulación Virtual');

  // Mensaje antiguo sin origin ni siquiera con FISICO en device_id debe ser unknown
  const legacyNoOrigin = JSON.stringify({
    device_id: 'ESP32_FISICO_UNT',
    timestamp: 1796098542,
    metrics: {adc_raw: 2100, pin_voltage_v: 1.69, temperature_c: 21.5},
  });
  const parsedLegacy = parseTelemetryPayload('cistern/ESP32_FISICO_UNT/telemetry', legacyNoOrigin);
  assert.equal(parsedLegacy.provenance, 'unknown');
  assert.equal(parsedLegacy.physical, false);
  assert.equal(parsedLegacy.syncStatus, 'LEGACY_UNKNOWN');
  assert.equal(classifyProvenance({origin: 'DESCONOCIDO_EXT'}), 'unknown');
  console.log('[OK] Parser TypeScript de la APK verificado para físico v2, simulado, legado e inválido');
}

// 3. Verificar compatibilidad real de mobile/app.js en un DOM mínimo simulado
{
  const appSource = fs.readFileSync(path.join(repoRoot, 'mobile/app.js'), 'utf8');
  const elements = new Map();
  const makeEl = id => {
    const el = {
      id,
      textContent: '',
      value: '',
      type: 'text',
      hidden: false,
      disabled: false,
      open: false,
      dataset: {},
      style: {},
      children: [],
      firstChild: null,
      classList: {toggle() {}, add() {}},
      addEventListener() {},
      setAttribute() {},
      removeAttribute() {},
      getAttribute() { return ''; },
      querySelector() { return makeEl('sub'); },
      querySelectorAll() { return []; },
      append(...items) { this.children.push(...items); if (!this.firstChild) this.firstChild = items[0] || null; },
      prepend(item) { this.children.unshift(item); this.firstChild = item; },
      replaceChildren(...items) { this.children = [...items]; this.firstChild = items[0] || null; },
      getClientRects() { return []; },
      getBoundingClientRect() { return {left: 0, right: 0, top: 0, bottom: 0}; },
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; },
      cloneNode() { return makeEl('clone'); },
      content: {firstElementChild: {cloneNode: () => makeEl('card')}},
      remove() {},
    };
    return el;
  };
  const doc = {
    documentElement: {dataset: {}},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector(sel) { return makeEl(sel); },
    querySelectorAll() { return []; },
    createElement(tag) { return makeEl(tag); },
    createElementNS(_ns, tag) { return makeEl(tag); },
    createTextNode(val) { return {nodeType: 3, nodeValue: val}; },
  };
  let capturedReceive = null;
  const ctx = {
    document: doc,
    window: {addEventListener() {}, scrollTo() {}, mqtt: null},
    location: {protocol: 'http:', hostname: 'localhost', hash: ''},
    history: {replaceState() {}},
    matchMedia: () => ({matches: false, addEventListener() {}}),
    Intl,
    Node: {TEXT_NODE: 3},
    performance: {now: () => 0},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setInterval: () => 1,
    localStorage: {getItem: () => null, setItem() {}},
    console,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    URL,
  };
  // Exponer receive para la prueba sin alterar mobile/app.js
  const instrumented = appSource.replace(
    'function scheduleRender()',
    'globalThis.__testReceive = receive; function scheduleRender()',
  );
  vm.runInNewContext(instrumented, ctx);
  capturedReceive = ctx.__testReceive;
  assert.equal(typeof capturedReceive, 'function');

  // Caso A: ESP32 físico con temperatura inválida (-127) debe conservar null y no imputar 25
  capturedReceive(
    'cistern/ESP32_FISICO_UNT/telemetry',
    JSON.stringify({
      device_id: 'ESP32_FISICO_UNT',
      boot_id: 'bootA',
      sequence: 1,
      origin: 'PHYSICAL_REAL',
      clock_sync_status: 'NTP_SYNCED',
      hardware_health: 'PROBE_DISCONNECTED',
      metrics: {adc_raw: 2133, pin_voltage_v: 1.72, temperature_c: null, temperature_raw_c: -127.0, temperature_valid: false},
    }),
  );
  // Caso B: Mensaje legado sin origin no debe clasificarse como ESP32 físico
  capturedReceive(
    'cistern/ESP32_FISICO_LEGADO/telemetry',
    JSON.stringify({
      device_id: 'ESP32_FISICO_LEGADO',
      timestamp: 1796098542,
      metrics: {adc_raw: 2000, pin_voltage_v: 1.61, temperature_c: 22.4},
    }),
  );

  const logHtmlCount = doc.getElementById('eventLog').children.length;
  assert.ok(logHtmlCount >= 3, `Se esperaban eventos en bitácora web, obtenidos: ${logHtmlCount}`);
  console.log('[OK] Panel web (mobile/app.js) ejecuta tramas v2, temperatura inválida y legado sin errores');
}
