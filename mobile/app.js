/* TurbiSense Web · Datos MQTT reales y lenguaje visual compartido con la APK. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const TOPIC = 'cistern/+/telemetry';
  const nodes = new Map();
  const cards = new Map();
  const recentRows = new Map();
  const series = {auto: [], physical: [], all: []};
  const animations = new WeakMap();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const systemTheme = matchMedia('(prefers-color-scheme: dark)');
  const clock = new Intl.DateTimeFormat('es-PE', {timeZone:'America/Lima',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  let client = null, status = 'idle', scope = 'auto', selectedId = null;
  let acceptedCount = 0, receivedCount = 0, connectedSince = null, frame = 0;
  let currentView = 'resumen', themeMode = 'light', lastErrorAt = 0;

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }
  function text(el, value) {
    if (el.textContent !== String(value)) el.textContent = value;
  }
  function storage(key, value) {
    try {
      if (value === undefined) return localStorage.getItem('turbisense.' + key);
      localStorage.setItem('turbisense.' + key, value);
    } catch (_) { /* El monitoreo también funciona sin almacenamiento local. */ }
    return null;
  }
  const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const average = values => {
    const valid = values.filter(v => v !== null && Number.isFinite(v));
    return valid.length ? valid.reduce((a,b) => a+b, 0) / valid.length : null;
  };
  const format = (value, decimals = 0) => value === null ? '—' : value.toFixed(decimals);
  const age = node => Math.max(0, (Date.now() - node.lastSeen) / 1000);
  const freshness = node => age(node) < 12 ? 'Al día · hace ' + Math.floor(age(node)) + ' s' :
    age(node) < 30 ? 'Última lectura hace ' + Math.floor(age(node)) + ' s' : 'Sin lecturas recientes';
  const duration = seconds => seconds < 60 ? Math.floor(seconds) + ' s' :
    Math.floor(seconds / 60) + ' min ' + String(Math.floor(seconds % 60)).padStart(2, '0') + ' s';
  function signalDescription(adc) {
    if (adc === null) return 'El monitoreo comienza con la primera lectura.';
    if (adc >= 2050) return 'Cercana a la línea base S1 · baja atenuación óptica';
    if (adc >= 1700) return 'Cercana al régimen S2 · señal asociada a sedimento';
    return 'Fuera del rango experimental · revisar señal y sensor';
  }
  function healthDescription(health) {
    if (health === 'OK') return 'Operativo';
    if (health.includes('STANDBY')) return 'En espera por orden del backend';
    if (health.includes('SHORT')) return 'Revisar sensor · posible cortocircuito';
    if (health.includes('DISCONNECT')) return 'Sonda desconectada';
    if (health.includes('TEMP')) return 'Revisar sonda de temperatura';
    return health === 'UNKNOWN' ? 'Estado no informado' : health;
  }
  function selectedNodes(key = scope) {
    const live = [...nodes.values()].filter(n => age(n) < 30);
    const physical = live.filter(n => n.physical);
    return key === 'physical' || (key === 'auto' && physical.length) ? physical : live;
  }

  // Movimiento breve de los valores; no altera ni inventa el dato recibido.
  function number(el, value, decimals = 0, unit = '') {
    const next = value === null ? 'empty' : value.toFixed(decimals);
    if (el.dataset.target === next) return;
    const previous = Number(el.dataset.target);
    el.dataset.target = next;
    const pending = animations.get(el);
    if (pending) cancelAnimationFrame(pending);
    if (!el.firstChild || el.firstChild.nodeType !== Node.TEXT_NODE) el.prepend(document.createTextNode(''));
    if (unit && !el.querySelector('small')) el.append(element('small', '', ' ' + unit));
    const output = el.firstChild;
    if (value === null) { output.nodeValue = '—'; return; }
    if (reducedMotion.matches || !Number.isFinite(previous) || !el.getClientRects().length) {
      output.nodeValue = next;
      return;
    }
    const start = performance.now();
    function step(now) {
      const progress = Math.min(1, (now - start) / 340);
      output.nodeValue = (previous + (value - previous) * (1 - Math.pow(1 - progress, 3))).toFixed(decimals);
      if (progress < 1) animations.set(el, requestAnimationFrame(step));
    }
    animations.set(el, requestAnimationFrame(step));
  }

  function setTheme(mode) {
    themeMode = ['light','dark','system'].includes(mode) ? mode : 'light';
    const dark = themeMode === 'dark' || (themeMode === 'system' && systemTheme.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]').content = dark ? '#171B1C' : '#F4F2EC';
    document.querySelectorAll('[data-theme-choice]').forEach(button =>
      button.setAttribute('aria-pressed', String(button.dataset.themeChoice === themeMode)));
    storage('theme', themeMode);
  }
  function positionNavigation() {
    const active = document.querySelector('.nav-button.active');
    $('navTrack').style.width = active.offsetWidth + 'px';
    $('navTrack').style.transform = 'translateX(' + active.offsetLeft + 'px)';
  }
  function navigate(view, scroll = true) {
    if (!['resumen','nodos','registro','ajustes'].includes(view)) view = 'resumen';
    currentView = view;
    document.querySelectorAll('.view').forEach(section => section.hidden = section.id !== 'view-' + view);
    document.querySelectorAll('.nav-button').forEach(button => {
      const active = button.dataset.view === view;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current','page');
      else button.removeAttribute('aria-current');
    });
    history.replaceState(null, '', '#' + view);
    positionNavigation();
    if (scroll) window.scrollTo({top:0, behavior:'instant'});
    scheduleRender();
  }
  function log(message, level = 'info') {
    const row = element('div','log-row');
    row.dataset.level = level;
    row.append(element('time','log-time',clock.format(Date.now())), element('span','log-message',message));
    $('eventLog').prepend(row);
    while ($('eventLog').children.length > 120) $('eventLog').lastElementChild.remove();
    $('logsEmpty').hidden = true;
    text($('logCount'), $('eventLog').children.length + ' eventos');
  }
  function feedback(message, tone = 'error') {
    $('formFeedback').hidden = !message;
    text($('formFeedback'), message);
    $('formFeedback').dataset.tone = tone;
  }
  function setStatus(next, label) {
    status = next;
    const busy = next === 'connecting';
    $('connectionStatus').dataset.state = next;
    text($('connectionLabel'), label);
    text($('connectionAnnouncement'), label);
    $('disconnectButton').disabled = !client;
    $('connectButton').disabled = busy;
    text($('connectButton').querySelector('span'), busy ? 'Conectando…' : next === 'online' ? 'Volver a conectar' : 'Conectar al broker');
    $('summaryConnect').hidden = next === 'online';
    $('connectionNotice').hidden = next === 'online';
    if (next !== 'online' && nodes.size) {
      text($('connectionNotice').querySelector('strong'), 'El enlace está pausado');
      text($('connectionNotice').querySelector('p'), 'Las lecturas anteriores no se actualizan hasta reconectar.');
    }
    scheduleRender();
  }
  function resetSession() {
    if ($('nodeDialog').open) $('nodeDialog').close();
    selectedId = null;
    nodes.clear(); cards.clear(); recentRows.clear();
    $('nodesGrid').replaceChildren();
    $('recentNodes').replaceChildren(element('div','inline-empty','Los dispositivos aparecerán al recibir su primera lectura.'));
    Object.values(series).forEach(history => history.length = 0);
    acceptedCount = 0;
    receivedCount = 0;
  }
  function disconnect(announce = true) {
    const previous = client;
    client = null;
    if (previous) { previous.removeAllListeners(); previous.end(true); }
    connectedSince = null;
    setStatus('idle','Sin conexión');
    if (announce) { feedback(''); log('Conexión cerrada por el operador.'); }
  }
  function connect() {
    if (!$('connectionForm').reportValidity()) return;
    let url;
    try {
      url = new URL($('brokerInput').value.trim());
      if (!['ws:','wss:'].includes(url.protocol) || url.username || url.password) throw new Error();
      if (url.pathname === '/') url.pathname = '/mqtt';
    } catch (_) {
      feedback('Usa una dirección ws:// o wss://. Introduce el usuario y la contraseña en sus campos.');
      log('Dirección de conexión no válida.','error');
      return;
    }
    if (!window.mqtt) { feedback('No se pudo cargar el cliente MQTT. Recarga el panel.'); return; }
    const username = $('usernameInput').value.trim();
    const password = $('passwordInput').value;
    disconnect(false);
    resetSession();
    feedback('');
    $('brokerInput').value = url.href;
    storage('broker', url.href);
    storage('username', username);
    const connection = window.mqtt.connect(url.href, {
      username, password, clientId:'turbisense_web_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), byte=>byte.toString(16).padStart(2,'0')).join(''),
      protocolVersion:4, clean:true, connectTimeout:8000, reconnectPeriod:3000, keepalive:30,
    });
    client = connection;
    setStatus('connecting','Conectando');
    log('Abriendo WebSocket ' + url.href);
    connection.on('connect', () => {
      if (client !== connection) return;
      connection.subscribe(TOPIC,{qos:0},(error, granted) => {
        if (client !== connection) return;
        if (error || !granted?.length || granted.some(item => item.qos >= 128)) {
          disconnect(false);
          setStatus('error','Permiso denegado');
          feedback('La cuenta no tiene permiso para recibir la telemetría.');
          log('El broker rechazó la suscripción a telemetría.','error');
          return;
        }
        connectedSince = Date.now();
        setStatus('online','En línea');
        feedback('Conexión activa. Ya puedes consultar el resumen y los nodos.','success');
        log('Conexión establecida. Suscripción de lectura a ' + TOPIC + '.','success');
      });
    });
    connection.on('message', (topic,payload) => {
      if (client !== connection) return;
      receive(topic,payload.toString());
    });
    connection.on('reconnect', () => {
      if (client !== connection) return;
      setStatus('connecting','Reintentando');
      if (Date.now() - lastErrorAt > 8000) { lastErrorAt = Date.now(); log('Reintentando conexión con el broker.','warn'); }
    });
    connection.on('offline', () => { if (client === connection) setStatus('connecting','Reconectando'); });
    connection.on('error', error => {
      if (client !== connection) return;
      const rejected = [4,5].includes(error.code) || /not authorized|bad user|refused.*(4|5)/i.test(error.message || '');
      if (rejected) {
        disconnect(false);
        setStatus('error','Acceso rechazado');
        feedback('El broker rechazó las credenciales. Revisa el usuario y la contraseña.');
        log('Autenticación rechazada por el broker.','error');
      } else {
        setStatus('error','Error de conexión');
        feedback('No se pudo abrir el enlace. Revisa la dirección, la red Wi-Fi y el broker.');
        if (Date.now() - lastErrorAt > 5000) { lastErrorAt = Date.now(); log('No se pudo abrir el enlace WebSocket.','error'); }
      }
    });
    connection.on('close', () => {
      if (client === connection && status === 'online') setStatus('connecting','Reconectando');
    });
  }

  function classifyProvenance(raw) {
    if (raw && raw.simulated === true) return 'virtual';
    const origin = String(raw?.origin ?? raw?.source_origin ?? '').trim().toUpperCase();
    if (origin === 'PHYSICAL_REAL' || origin === 'FISICO_REAL') return 'physical';
    if (origin === 'VIRTUAL_SIMULATED' || origin === 'VIRTUAL_DOCKER' || origin === 'SIMULATED') return 'virtual';
    return 'unknown';
  }
  function provenanceLabel(provenance) {
    if (provenance === 'physical') return 'ESP32 físico';
    if (provenance === 'virtual') return 'Simulación virtual';
    return 'Origen desconocido';
  }
  function parseTemperature(metrics) {
    const rawTemp = finite(metrics?.temperature_raw_c) ?? finite(metrics?.temperature_c);
    const declaredValid = typeof metrics?.temperature_valid === 'boolean' ? metrics.temperature_valid : null;
    const tempValid = rawTemp !== null && rawTemp >= 0 && rawTemp <= 60 && declaredValid !== false;
    return {
      temp: tempValid ? rawTemp : null,
      tempRaw: rawTemp,
      tempValid,
    };
  }
  function parseSyncLabel(syncStatus) {
    if (syncStatus === 'NTP_SYNCED') return 'NTP UTC';
    if (syncStatus === 'NTP_STALE') return 'NTP vencido';
    if (syncStatus === 'PLAUSIBLE_UNCONFIRMED') return 'Reloj sin confirmar';
    if (syncStatus === 'HOST_SYNCED') return 'Host UTC';
    if (syncStatus === 'UNSYNCED') return 'Sin sincronizar';
    return 'Legado sin marca';
  }
  function pushBounded(setObj, value, maxSize) {
    setObj.add(value);
    if (setObj.size > maxSize) {
      const oldest = setObj.values().next().value;
      setObj.delete(oldest);
    }
  }
  function receive(topic, payload) {
    let raw;
    try { raw = JSON.parse(payload); } catch (_) { log('Se descartó una trama con formato JSON no válido.','warn'); return; }
    if (!raw || typeof raw !== 'object' || !raw.metrics || typeof raw.metrics !== 'object') return;
    const m = raw.metrics;
    const voltage = finite(m.pin_voltage_v) ?? finite(m.sensor_voltage);
    const directAdc = finite(m.adc_raw);
    if (directAdc === null && voltage === null) return;
    const adc = Math.round(Math.max(0, Math.min(4095, directAdc ?? (voltage / 3.3) * 4095)));
    const id = String(raw.device_id || topic.split('/')[1] || 'Nodo').slice(0,128);
    const now = Date.now();
    const previous = nodes.get(id);
    const provenance = classifyProvenance(raw);
    const physical = provenance === 'physical';
    const bootId = typeof raw.boot_id === 'string' && raw.boot_id.trim() ? raw.boot_id.trim().slice(0, 64) : null;
    const rawSeq = raw.sequence ?? raw.seq;
    const seq = typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq >= 0 ? rawSeq : null;
    const eventId = typeof raw.event_id === 'string' && raw.event_id.trim()
      ? raw.event_id.trim().slice(0, 128)
      : (bootId && seq !== null ? id + ':' + bootId + ':' + seq : null);
    const syncStatus = typeof raw.clock_sync_status === 'string' && raw.clock_sync_status.trim()
      ? raw.clock_sync_status.trim().toUpperCase()
      : (raw.timestamp_synced === true ? 'NTP_SYNCED' : (raw.timestamp_synced === false ? 'UNSYNCED' : 'LEGACY_UNKNOWN'));
    const capMsRaw = finite(raw.captured_at_utc_ms);
    const capIsoMs = typeof raw.captured_at_utc === 'string' ? Date.parse(raw.captured_at_utc) : Number.NaN;
    const capturedAtMs = (syncStatus === 'NTP_SYNCED' || syncStatus === 'HOST_SYNCED')
      ? (capMsRaw !== null && capMsRaw > 1704067200000 ? Math.round(capMsRaw) : (Number.isFinite(capIsoMs) && capIsoMs > 1704067200000 ? capIsoMs : null))
      : null;

    receivedCount++;

    let rebooted = false;
    let missing = 0;
    if (previous) {
      if (bootId && previous.bootId) {
        if (bootId === previous.bootId) {
          if (seq !== null) {
            if (previous.seenSeqs.has(seq)) {
              previous.receivedCount++;
              log('Evento duplicado omitido en ' + id + ' (' + (eventId || seq) + ').', 'warn');
              scheduleRender();
              return;
            }
            if (previous.maxSeq !== null && seq < previous.maxSeq) {
              previous.receivedCount++;
              pushBounded(previous.seenSeqs, seq, 256);
              log('Secuencia tardía anterior omitida en ' + id + ' (' + (eventId || seq) + ').', 'warn');
              scheduleRender();
              return;
            }
            if (previous.maxSeq !== null && seq > previous.maxSeq + 1) {
              missing = seq - previous.maxSeq - 1;
            }
          }
        } else {
          const olderByTime = capturedAtMs !== null && previous.lastCapturedAtMs !== null && capturedAtMs < previous.lastCapturedAtMs - 1000;
          if (previous.retiredBoots.has(bootId) || olderByTime) {
            previous.receivedCount++;
            pushBounded(previous.retiredBoots, bootId, 32);
            log('Mensaje retrasado de arranque anterior omitido en ' + id + ' (' + (eventId || bootId) + ').', 'warn');
            scheduleRender();
            return;
          }
          rebooted = true;
        }
      } else if (previous.bootId && !bootId && capturedAtMs !== null && previous.lastCapturedAtMs !== null && capturedAtMs < previous.lastCapturedAtMs - 1000) {
        previous.receivedCount++;
        log('Mensaje tardío anterior omitido en ' + id + '.', 'warn');
        scheduleRender();
        return;
      }
    }

    const delta = previous ? Math.max(.1, (now - previous.lastSeen) / 1000) : null;
    const expected = previous?.averageDelta ?? (physical ? 4.5 : 3.5);
    if (!rebooted && previous && (!bootId || !previous.bootId) && delta !== null && delta > Math.max(10, expected * 2.2)) {
      missing = Math.max(1, Math.round(delta / expected) - 1);
    }

    const nextBootId = bootId ?? previous?.bootId ?? null;
    const nextMaxSeq = bootId ? (rebooted ? seq : (seq !== null ? seq : (previous?.maxSeq ?? null))) : (previous?.maxSeq ?? null);
    const seenSeqs = rebooted
      ? new Set(seq !== null ? [seq] : [])
      : new Set(previous?.seenSeqs ?? []);
    if (seq !== null) pushBounded(seenSeqs, seq, 256);
    const retiredBoots = new Set(previous?.retiredBoots ?? []);
    if (rebooted && previous?.bootId) pushBounded(retiredBoots, previous.bootId, 32);

    const {temp, tempRaw, tempValid} = parseTemperature(m);
    const sample = {adc, voltage, temp, at:now};
    const node = {
      id, physical, provenance, adc, voltage, temp, tempRaw, tempValid, derived:directAdc === null,
      bootId: nextBootId, seq: nextMaxSeq, maxSeq: nextMaxSeq, seenSeqs, retiredBoots,
      eventId: eventId ?? previous?.eventId ?? null, syncStatus,
      lastCapturedAtMs: capturedAtMs ?? previous?.lastCapturedAtMs ?? null,
      location:String(raw.location || id).replaceAll('_',' ').slice(0,160),
      health:String(raw.hardware_health || 'UNKNOWN').slice(0,100),
      trend:previous ? previous.trend + .3 * (adc - previous.trend) : adc,
      count:(previous?.count ?? 0) + 1,
      receivedCount:(previous?.receivedCount ?? 0) + 1,
      gaps:(previous?.gaps ?? 0) + missing,
      averageDelta:!rebooted && delta !== null && !missing && delta >= .8 && delta <= 12 ? .7 * expected + .3 * delta : expected,
      history:[...(previous?.history ?? []),sample].slice(-36), lastSeen:now,
    };
    nodes.set(id,node);
    acceptedCount++;
    if (!previous) log('Dispositivo detectado: ' + id + ' · ' + provenanceLabel(provenance) + '.','success');
    if (rebooted) log('Reinicio detectado en ' + id + ' (boot_id ' + bootId + ').','warn');
    if (missing) log('Salto de continuidad en ' + id + ': ' + missing + ' evento(s) ausente(s) (' + delta.toFixed(1) + ' s).','warn');
    if (tempRaw !== null && !tempValid) log('Temperatura inválida conservada en ' + id + ': ' + tempRaw.toFixed(2) + ' °C crudo.','warn');
    if (previous?.health !== node.health && !['OK','UNKNOWN'].includes(node.health)) log(id + ': ' + healthDescription(node.health) + '.','warn');
    for (const key of Object.keys(series)) {
      const active = selectedNodes(key);
      if (active.some(n => n.id === id)) {
        series[key].push({value:average(active.map(n=>n.adc)), at:now});
        if (series[key].length > 36) series[key].shift();
      }
    }
    scheduleRender();
  }

  function bars(container, history) {
    while (container.children.length < 36) container.append(element('span'));
    const values = history.map(h => h.adc);
    const low = Math.min(...values), high = Math.max(...values);
    [...container.children].forEach((bar,index) => {
      const sample = history[index];
      bar.hidden = !sample;
      if (sample) {
        bar.style.height = (22 + 78 * (sample.adc - low) / Math.max(80, high - low)) + '%';
        bar.style.opacity = String(.32 + .68 * (index + 1) / history.length);
      }
    });
  }
  function renderChart() {
    const history = series[scope];
    const line = $('mainChart').querySelector('.chart-line');
    const area = $('mainChart').querySelector('.chart-area');
    const dot = $('mainChart').querySelector('.chart-end');
    $('chartEmpty').hidden = !!history.length;
    dot.toggleAttribute('hidden', !history.length);
    if (!history.length) { line.setAttribute('d',''); area.setAttribute('d',''); return; }
    const values = history.map(h=>h.value);
    const min = Math.min(...values), max = Math.max(...values);
    const padding = Math.max(40,(max-min)*.25);
    const bottom = Math.max(0,Math.floor(min-padding)), top = Math.min(4095,Math.ceil(max+padding));
    const range = Math.max(1,top-bottom);
    const points = values.map((value,index) => [40 + (index / Math.max(1,values.length-1)) * 628,160-(value-bottom)/range*140]);
    const d = points.map((p,i)=>(i?'L':'M')+p[0].toFixed(1)+','+p[1].toFixed(1)).join(' ');
    if (line.getAttribute('d') !== d) {
      line.setAttribute('d',d);
      area.setAttribute('d',d+' L'+points.at(-1)[0]+',160 L40,160 Z');
      dot.setAttribute('cx',String(points.at(-1)[0])); dot.setAttribute('cy',String(points.at(-1)[1]));
    }
    text($('mainChart').querySelector('[data-axis=top]'),top);
    text($('mainChart').querySelector('[data-axis=middle]'),Math.round((top+bottom)/2));
    text($('mainChart').querySelector('[data-axis=bottom]'),bottom);
    text($('chartSamples'), 'Últimas ' + history.length + ' muestras del resumen');
    text($('chartTime'), clock.format(history[0].at) + ' — ' + clock.format(history.at(-1).at));
  }
  function createCard(node) {
    const card = $('nodeTemplate').content.firstElementChild.cloneNode(true);
    card.addEventListener('click',()=>openNode(node.id));
    $('nodesGrid').append(card);
    cards.set(node.id,card);
    return card;
  }
  function createRecent(node) {
    if (!recentRows.size) $('recentNodes').replaceChildren();
    const row = element('button','recent-row');
    row.type = 'button';
    const symbol = element('span','recent-icon'); symbol.append(icon('nodes'));
    const labels = element('span');
    labels.append(element('span','recent-name'),element('span','recent-description'));
    const value = element('span','recent-value');
    value.append(document.createTextNode('—'),element('small','','ADC'));
    row.append(symbol,labels,value,icon('arrow'));
    row.addEventListener('click',()=>openNode(node.id));
    $('recentNodes').append(row);
    recentRows.set(node.id,row);
    return row;
  }
  function renderNodes() {
    const sorted = [...nodes.values()].sort((a,b)=>Number(b.physical)-Number(a.physical));
    $('nodesEmpty').hidden = !!sorted.length;
    $('navNodeCount').hidden = !sorted.length;
    text($('navNodeCount'),sorted.length);
    text($('nodeCountLabel'),sorted.length + (sorted.length === 1 ? ' dispositivo' : ' dispositivos'));
    for (const node of sorted) {
      const card = cards.get(node.id) || createCard(node);
      text(card.querySelector('.node-title'),node.location);
      text(card.querySelector('.node-id'),node.id);
      text(card.querySelector('.node-badge'),provenanceLabel(node.provenance));
      card.querySelector('.node-badge').classList.toggle('physical',node.physical);
      number(card.querySelector('.node-adc'),node.adc);
      text(card.querySelector('.node-voltage'),format(node.voltage,2)+' V (pin)');
      text(card.querySelector('.node-temp'),node.temp !== null ? format(node.temp,1)+' °C' : (node.tempRaw !== null ? 'Inválida' : '— °C'));
      text(card.querySelector('.node-freshness'),status === 'online' ? freshness(node) : 'Enlace pausado');
      text(card.querySelector('.node-count'),node.count + ' aceptadas (' + node.receivedCount + ' recib.)');
      text(card.querySelector('.node-description'),node.health === 'OK' ? signalDescription(node.adc) : healthDescription(node.health));
      card.dataset.stale = String(age(node) >= 30 || status !== 'online');
      card.dataset.fault = String(!['OK','UNKNOWN'].includes(node.health) || (node.tempRaw !== null && !node.tempValid));
      card.setAttribute('aria-label','Ver detalle de '+node.location);
      if (card.dataset.samples !== String(node.count)) { bars(card.querySelector('.node-bars'),node.history); card.dataset.samples = String(node.count); }
      const recent = recentRows.get(node.id) || createRecent(node);
      text(recent.querySelector('.recent-name'),node.location);
      text(recent.querySelector('.recent-description'),provenanceLabel(node.provenance)+' · '+(status==='online'?freshness(node):'Enlace pausado'));
      // Este valor comparte su nodo de texto con la unidad ADC.
      if (recent.querySelector('.recent-value').firstChild.nodeValue !== String(node.adc)) recent.querySelector('.recent-value').firstChild.nodeValue = String(node.adc);
      recent.hidden = sorted.indexOf(node) > 2;
      card.style.order = String(sorted.indexOf(node));
      recent.style.order = String(sorted.indexOf(node));
    }
  }
  function openNode(id) {
    selectedId = id;
    renderDetail();
    if (!$('nodeDialog').open) $('nodeDialog').showModal();
  }
  function renderDetail() {
    const node = nodes.get(selectedId);
    if (!node) return;
    text($('detailName'),node.id);
    text($('detailType'),provenanceLabel(node.provenance));
    text($('detailLocation'),node.location);
    number($('detailAdc'),node.adc);
    number($('detailTrend'),node.trend);
    number($('detailVoltage'),node.voltage,3);
    number($('detailTemp'),node.temp,1);
    text($('detailAdcOrigin'),node.derived?'Derivado de tensión':'Lectura directa');
    const healthBase = healthDescription(node.health);
    text($('detailHealth'),node.tempRaw !== null && !node.tempValid ? healthBase + ' · Temp. inválida (' + node.tempRaw.toFixed(1) + ' °C crudo)' : healthBase);
    text($('detailLastSeen'),clock.format(node.lastSeen)+' · Lima · '+parseSyncLabel(node.syncStatus));
    text($('detailContinuity'),node.count+' aceptadas ('+node.receivedCount+' recib.) · '+(node.gaps?node.gaps+' saltos detectados':'sin saltos detectados')+(node.eventId?' · '+node.eventId:''));
    text($('detailHistoryCount'),node.history.length+' muestras');
    if ($('detailBars').dataset.samples !== node.id+node.count) {
      bars($('detailBars'),node.history);
      $('detailBars').dataset.samples = node.id+node.count;
      $('detailReadings').replaceChildren(...node.history.slice(-4).reverse().map(sample=>{
        const row = element('div','detail-reading');
        row.append(element('span','',clock.format(sample.at)),element('span','',sample.adc+' ADC · '+format(sample.voltage,2)+' V · '+format(sample.temp,1)+' °C'));
        return row;
      }));
    }
  }
  function render() {
    frame = 0;
    const active = selectedNodes();
    const adc = average(active.map(n=>n.adc));
    number($('signalValue'),adc);
    number($('voltageValue'),average(active.map(n=>n.voltage)),2,'V');
    number($('temperatureValue'),average(active.map(n=>n.temp)),1,'°C');
    number($('trendValue'),average(active.map(n=>n.trend)),0,'ADC');
    text($('signalInterpretation'),scope==='physical' && !active.length ? 'Esperando lecturas recientes del ESP32 físico.' : signalDescription(adc));
    const hasPhysical = active.some(n=>n.physical);
    const allUnknown = active.length > 0 && active.every(n=>n.provenance==='unknown');
    const singleSourceLabel = active.length === 1 ? (hasPhysical ? 'ESP32 físico · en vivo' : (allUnknown ? 'Origen desconocido · en vivo' : 'Nodo virtual · en vivo')) : '';
    text($('signalSource'),!active.length?'Esperando datos':status!=='online'?'Enlace pausado':active.length===1?singleSourceLabel:active.length+' nodos · promedio en vivo');
    $('signalSource').dataset.live = String(status==='online' && !!active.length);
    text($('sourceDescription'),hasPhysical && scope==='auto'?'Mostrando el ESP32 físico con prioridad.':scope==='physical'?'Solo lecturas del hardware ESP32 físico.':active.length?'Mostrando '+active.length+' '+(hasPhysical?'dispositivos del sistema.':(allUnknown?'nodos de origen no declarado.':'nodos virtuales de prueba.')):'El ESP32 físico tendrá prioridad al conectarse.');
    text($('sessionNodes'),status==='online'?[...nodes.values()].filter(n=>age(n)<30).length:0);
    text($('sessionPackets'),acceptedCount.toLocaleString('es-PE'));
    if ($('sessionReceived')) text($('sessionReceived'),receivedCount.toLocaleString('es-PE'));
    text($('sessionDuration'),status==='online' && connectedSince?duration((Date.now()-connectedSince)/1000):'—');
    renderChart();
    renderNodes();
    if ($('nodeDialog').open) renderDetail();
  }
  function scheduleRender() { if (!frame) frame = requestAnimationFrame(render); }

  document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>navigate(button.dataset.view)));
  document.querySelectorAll('[data-go]').forEach(button=>button.addEventListener('click',()=>{
    navigate(button.dataset.go);
    if (button.dataset.go==='ajustes') $('passwordInput').focus({preventScroll:true});
  }));
  document.querySelector('.brand').addEventListener('click',event=>{event.preventDefault();navigate('resumen');});
  document.querySelectorAll('[data-theme-choice]').forEach(button=>button.addEventListener('click',()=>setTheme(button.dataset.themeChoice)));
  document.querySelectorAll('[data-scope]').forEach(button=>button.addEventListener('click',()=>{
    scope = button.dataset.scope;
    document.querySelectorAll('[data-scope]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));
    scheduleRender();
  }));
  $('connectionForm').addEventListener('submit',event=>{event.preventDefault();connect();});
  $('disconnectButton').addEventListener('click',()=>disconnect());
  $('connectionStatus').addEventListener('click',()=>navigate(status==='online'?'nodos':'ajustes'));
  $('summaryConnect').addEventListener('click',()=>{navigate('ajustes');$('passwordInput').focus({preventScroll:true});});
  $('togglePassword').addEventListener('click',()=>{
    const visible = $('passwordInput').type==='password';
    $('passwordInput').type = visible?'text':'password';
    $('togglePassword').setAttribute('aria-pressed',String(visible));
    text($('togglePassword'),visible?'Ocultar':'Mostrar');
  });
  $('clearLogs').addEventListener('click',()=>{$('eventLog').replaceChildren();$('logsEmpty').hidden=false;text($('logCount'),'0 eventos');});
  $('closeDialog').addEventListener('click',()=>$('nodeDialog').close());
  $('backFromDialog').addEventListener('click',()=>$('nodeDialog').close());
  $('nodeDialog').addEventListener('close',()=>selectedId=null);
  $('nodeDialog').addEventListener('click',event=>{
    const rect = $('nodeDialog').getBoundingClientRect();
    if (event.target===$('nodeDialog') && (event.clientX<rect.left || event.clientX>rect.right || event.clientY<rect.top || event.clientY>rect.bottom)) $('nodeDialog').close();
  });
  systemTheme.addEventListener('change',()=>{if(themeMode==='system')setTheme('system');});
  window.addEventListener('resize',positionNavigation);
  window.addEventListener('hashchange',()=>navigate(location.hash.slice(1)));
  window.addEventListener('pagehide',()=>{if(client)client.end(true);});
  const cfg = (typeof window !== 'undefined' && window.TURBISENSE_CONFIG) || {};
  const queryBroker = new URLSearchParams(location.search || '').get('broker') || '';
  const configuredBroker = String(queryBroker || cfg.brokerUrl || '').trim();
  const isLanMode = String(cfg.mode || '').toLowerCase() === 'lan';
  const localBroker = isLanMode ? '' : (location.protocol==='https:'?'wss://':'ws://')+(location.hostname||'localhost')+':8084/mqtt';
  const savedBroker = storage('broker');
  const isLoopbackSaved = Boolean(savedBroker && /^wss?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(savedBroker));
  const resolvedBroker = queryBroker || (isLanMode && configuredBroker && (!savedBroker || isLoopbackSaved) ? configuredBroker : (savedBroker || configuredBroker || localBroker));
  $('brokerInput').value = resolvedBroker;
  $('usernameInput').value = storage('username') || 'mobile_monitor';
  setTheme(storage('theme') || 'light');
  navigate(location.hash.slice(1) || 'resumen',false);
  log(isLanMode && !resolvedBroker ? 'Modo LAN: introduce la dirección ws://<IP_A>:8084/mqtt del broker EMQX.' : 'Panel listo. Configura la conexión para recibir lecturas.');
  setInterval(scheduleRender,1000);
})();
