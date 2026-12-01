import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {
  applyTelemetryEvent,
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
    ntp_sync_age_ms: 3600000,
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

// 2. Verificar parser y máquina de orden/deduplicación de la APK (telemetryParser.ts)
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

  // Regresión 10 -> 11 -> 10 -> 12, duplicados consecutivos, tardío 14 -> 13 y arranque previo retrasado
  const makeMsg = (boot, seq, adc, tsMs = 1796098542000 + seq * 4000) =>
    parseTelemetryPayload(
      'cistern/ESP32_FISICO_UNT/telemetry',
      JSON.stringify({
        device_id: 'ESP32_FISICO_UNT',
        boot_id: boot,
        sequence: seq,
        origin: 'PHYSICAL_REAL',
        clock_sync_status: 'NTP_SYNCED',
        captured_at_utc_ms: tsMs,
        metrics: {adc_raw: adc, pin_voltage_v: 1.7, temperature_c: 21.5, temperature_valid: true},
      }),
    );

  let state = {};
  let res = applyTelemetryEvent(state, makeMsg('bootA', 10, 2100), 1000);
  state = res.nextNodes;
  assert.equal(res.accepted, true);

  res = applyTelemetryEvent(state, makeMsg('bootA', 11, 2110), 5000);
  state = res.nextNodes;
  assert.equal(res.accepted, true);
  assert.equal(res.missedInGap, 0);

  // Llega 10 otra vez (10 -> 11 -> 10): no reemplaza 11, no suma muestra aceptada ni genera salto
  res = applyTelemetryEvent(state, makeMsg('bootA', 10, 1999), 6000);
  state = res.nextNodes;
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'duplicate');
  assert.equal(state.ESP32_FISICO_UNT.adc, 2110);
  assert.equal(state.ESP32_FISICO_UNT.packetCount, 2);
  assert.equal(state.ESP32_FISICO_UNT.receivedCount, 3);
  assert.equal(state.ESP32_FISICO_UNT.gapsDetected, 0);

  // Llega 12 (10 -> 11 -> 10 -> 12): secuencia continua desde 11, 0 saltos
  res = applyTelemetryEvent(state, makeMsg('bootA', 12, 2120), 9000);
  state = res.nextNodes;
  assert.equal(res.accepted, true);
  assert.equal(res.missedInGap, 0);
  assert.equal(state.ESP32_FISICO_UNT.adc, 2120);
  assert.equal(state.ESP32_FISICO_UNT.packetCount, 3);
  assert.equal(state.ESP32_FISICO_UNT.receivedCount, 4);

  // Duplicados consecutivos de 12
  res = applyTelemetryEvent(state, makeMsg('bootA', 12, 1500), 9500);
  state = res.nextNodes;
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'duplicate');
  assert.equal(state.ESP32_FISICO_UNT.adc, 2120);
  assert.equal(state.ESP32_FISICO_UNT.packetCount, 3);
  assert.equal(state.ESP32_FISICO_UNT.receivedCount, 5);

  // Llega 14 (salto 1) y luego 13 tardío (no reemplaza 14 ni genera falso salto)
  res = applyTelemetryEvent(state, makeMsg('bootA', 14, 2140), 17000);
  state = res.nextNodes;
  assert.equal(res.accepted, true);
  assert.equal(res.missedInGap, 1);
  res = applyTelemetryEvent(state, makeMsg('bootA', 13, 2130), 18000);
  state = res.nextNodes;
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'out_of_order');
  assert.equal(state.ESP32_FISICO_UNT.adc, 2140);
  assert.equal(state.ESP32_FISICO_UNT.gapsDetected, 1);
  assert.equal(state.ESP32_FISICO_UNT.packetCount, 4);
  assert.equal(state.ESP32_FISICO_UNT.receivedCount, 7);

  // Reinicio a bootB:1 y llegada tardía de bootA:15 (arranque anterior retrasado)
  res = applyTelemetryEvent(state, makeMsg('bootB', 1, 2200, 1796098650000), 25000);
  state = res.nextNodes;
  assert.equal(res.accepted, true);
  assert.equal(res.rebooted, true);
  res = applyTelemetryEvent(state, makeMsg('bootA', 15, 1800, 1796098602000), 26000);
  state = res.nextNodes;
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'stale_boot');
  assert.equal(state.ESP32_FISICO_UNT.bootId, 'bootB');
  assert.equal(state.ESP32_FISICO_UNT.adc, 2200);
  assert.equal(state.ESP32_FISICO_UNT.packetCount, 5);
  assert.equal(state.ESP32_FISICO_UNT.receivedCount, 9);

  console.log('[OK] APK parser y máquina 10->11->10->12, duplicados y arranque anterior verificados');
}

// 3. Verificar compatibilidad, orden y deduplicación en mobile/app.js con DOM mínimo simulado
{
  const appSource = fs.readFileSync(path.join(repoRoot, 'mobile/app.js'), 'utf8');
  const elements = new Map();
  const makeEl = (id, className = '') => {
    const subs = new Map();
    return {
      id,
      className,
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
      toggleAttribute() {},
      getAttribute() { return ''; },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          const findChild = node => {
            for (const ch of node.children || []) {
              if (ch && typeof ch === 'object') {
                if (typeof ch.className === 'string' && ch.className.split(/\s+/).includes(cls)) return ch;
                const deep = findChild(ch);
                if (deep) return deep;
              }
            }
            return null;
          };
          const found = findChild(this);
          if (found) return found;
        }
        if (!subs.has(sel)) subs.set(sel, makeEl(sel));
        return subs.get(sel);
      },
      querySelectorAll() { return []; },
      append(...items) {
        this.children.push(...items);
        if (!this.firstChild) this.firstChild = typeof items[0] === 'string' ? {nodeType: 3, nodeValue: items[0]} : (items[0] || null);
      },
      prepend(item) {
        this.children.unshift(item);
        this.firstChild = typeof item === 'string' ? {nodeType: 3, nodeValue: item} : item;
      },
      replaceChildren(...items) {
        this.children = [...items];
        this.firstChild = items[0] || null;
      },
      getClientRects() { return []; },
      getBoundingClientRect() { return {left: 0, right: 0, top: 0, bottom: 0}; },
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; },
      cloneNode() { return makeEl('clone'); },
      content: {firstElementChild: {cloneNode: () => makeEl('card')}},
      remove() {},
    };
  };
  const doc = {
    documentElement: {dataset: {}},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector(sel) { return makeEl(sel); },
    querySelectorAll() { return []; },
    createElement(tag, cls) { return makeEl(tag, cls || ''); },
    createElementNS(_ns, tag) { return makeEl(tag); },
    createTextNode(val) { return {nodeType: 3, nodeValue: val}; },
  };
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
    URLSearchParams,
  };
  const instrumented = appSource.replace(
    'function scheduleRender()',
    'globalThis.__testReceive = receive; globalThis.__testNodes = nodes; globalThis.__testRender = render; function scheduleRender()',
  );
  vm.runInNewContext(instrumented, ctx);
  const receive = ctx.__testReceive;
  const webNodes = ctx.__testNodes;
  const renderNow = ctx.__testRender;

  const sendWeb = (boot, seq, adc, tsMs = 1796098542000 + seq * 4000, extra = {}) =>
    receive(
      'cistern/ESP32_FISICO_UNT/telemetry',
      JSON.stringify({
        device_id: 'ESP32_FISICO_UNT',
        boot_id: boot,
        sequence: seq,
        origin: 'PHYSICAL_REAL',
        clock_sync_status: 'NTP_SYNCED',
        captured_at_utc_ms: tsMs,
        hardware_health: extra.health || 'OK',
        metrics: {
          adc_raw: adc,
          pin_voltage_v: 1.72,
          temperature_c: extra.tempValid === false ? null : 21.5,
          temperature_raw_c: extra.tempRaw ?? 21.5,
          temperature_valid: extra.tempValid ?? true,
        },
      }),
    );

  // Secuencia 10 -> 11 -> 10 -> 12 + duplicados consecutivos + retraso arranque anterior
  sendWeb('bootA', 10, 2100, undefined, {health: 'PROBE_DISCONNECTED', tempValid: false, tempRaw: -127.0});
  sendWeb('bootA', 11, 2110);
  sendWeb('bootA', 10, 1500);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').adc, 2110);
  sendWeb('bootA', 12, 2120);
  sendWeb('bootA', 12, 1600);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').adc, 2120);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').gaps, 0);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').count, 3);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').receivedCount, 5);

  sendWeb('bootB', 1, 2200, 1796098650000);
  sendWeb('bootA', 13, 1400, 1796098594000);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').bootId, 'bootB');
  assert.equal(webNodes.get('ESP32_FISICO_UNT').adc, 2200);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').count, 4);
  assert.equal(webNodes.get('ESP32_FISICO_UNT').receivedCount, 7);

  renderNow();
  assert.equal(doc.getElementById('sessionPackets').textContent, '4');
  assert.equal(doc.getElementById('sessionReceived').textContent, '7');
  assert.equal(doc.getElementById('brokerInput').value, 'ws://localhost:8084/mqtt');
  console.log('[OK] Panel web (mobile/app.js) verificado: 10->11->10->12, duplicados, arranque anterior y contadores');

  // Modo LAN (Laptop C): debe usar broker de A y NUNCA caer a la IP de C cuando falta brokerUrl
  const runBrokerInit = (hostname, cfgObj, storedBroker = null) => {
    const lanElements = new Map();
    const lanDoc = {
      ...doc,
      getElementById(id) {
        if (!lanElements.has(id)) lanElements.set(id, makeEl(id));
        return lanElements.get(id);
      },
      querySelector(sel) { return makeEl(sel); },
    };
    const lanCtx = {
      ...ctx,
      document: lanDoc,
      window: {addEventListener() {}, scrollTo() {}, mqtt: null, TURBISENSE_CONFIG: cfgObj},
      location: {protocol: 'http:', hostname, hash: '', search: ''},
      localStorage: {getItem: k => (k === 'turbisense.broker' ? storedBroker : null), setItem() {}},
      URLSearchParams,
    };
    vm.runInNewContext(appSource, lanCtx);
    return lanDoc.getElementById('brokerInput').value;
  };

  assert.equal(
    runBrokerInit('192.168.1.30', {mode: 'lan', brokerUrl: 'ws://192.168.1.10:8084/mqtt'}, 'ws://localhost:8084/mqtt'),
    'ws://192.168.1.10:8084/mqtt',
  );
  assert.equal(
    runBrokerInit('192.168.1.30', {mode: 'lan', brokerUrl: ''}, null),
    '',
  );
  console.log('[OK] Panel web en modo LAN usa broker de A y nunca hereda IP de C por defecto');
}
