export type Provenance = 'physical' | 'virtual' | 'unknown';

export interface Reading {
  adc: number;
  volt: number | null;
  temp: number | null;
  deltaSec: number | null;
  at: number;
}

export interface ParsedTelemetry {
  id: string;
  location: string;
  provenance: Provenance;
  physical: boolean;
  adc: number;
  adcDerived: boolean;
  voltage: number | null;
  sensorVoltage: number | null;
  temperature: number | null;
  tempRaw: number | null;
  tempValid: boolean;
  health: string;
  bootId: string | null;
  sequence: number | null;
  eventId: string | null;
  syncStatus: string;
  ntpSynced: boolean | null;
  capturedAtUtc: string | null;
  capturedAtMs: number | null;
  raw: Record<string, unknown>;
}

export interface NodeData {
  id: string;
  location: string;
  provenance: Provenance;
  physical: boolean;
  adc: number;
  adcDerived: boolean;
  voltage: number | null;
  sensorVoltage: number | null;
  temperature: number | null;
  tempRaw: number | null;
  tempValid: boolean;
  health: string;
  bootId: string | null;
  sequence: number | null;
  eventId: string | null;
  syncStatus: string;
  ntpSynced: boolean | null;
  capturedAtUtc: string | null;
  capturedAtMs: number | null;
  seenSeqs: number[];
  retiredBoots: string[];
  trend: number;
  minAdc: number;
  maxAdc: number;
  packetCount: number;
  receivedCount: number;
  gapsDetected: number;
  lastDeltaSec: number | null;
  avgDeltaSec: number | null;
  lastSeen: number;
  history: Reading[];
  raw: unknown;
}

export interface ApplyEventResult {
  nextNodes: Record<string, NodeData>;
  accepted: boolean;
  reason: 'accepted' | 'duplicate' | 'out_of_order' | 'stale_boot';
  rebooted: boolean;
  missedInGap: number;
  deltaSec: number | null;
}

const MAX_SEEN_SEQS = 256;
const MAX_RETIRED_BOOTS = 32;

function finiteNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function appendBoundedUnique<T>(list: T[], item: T, maxLen: number): T[] {
  if (list.includes(item)) return list;
  const next = [...list, item];
  return next.length > maxLen ? next.slice(next.length - maxLen) : next;
}

export function classifyProvenance(raw: Record<string, unknown>): Provenance {
  if (raw.simulated === true) return 'virtual';
  const origin = String(raw.origin ?? raw.source_origin ?? '')
    .trim()
    .toUpperCase();
  if (origin === 'PHYSICAL_REAL' || origin === 'FISICO_REAL') return 'physical';
  if (
    origin === 'VIRTUAL_SIMULATED' ||
    origin === 'VIRTUAL_DOCKER' ||
    origin === 'SIMULATED'
  ) {
    return 'virtual';
  }
  return 'unknown';
}

export function provenanceLabel(provenance: Provenance): string {
  if (provenance === 'physical') return 'ESP32 Físico';
  if (provenance === 'virtual') return 'Simulación Virtual';
  return 'Origen Desconocido';
}

export function parseTelemetryPayload(
  topic: string,
  payload: string,
): ParsedTelemetry | null {
  const rawObj = JSON.parse(payload) as Record<string, unknown>;
  if (!rawObj || typeof rawObj !== 'object') return null;
  const m = (rawObj.metrics as Record<string, unknown>) || {};
  const id = String(rawObj.device_id || topic.split('/')[1] || 'nodo').slice(0, 128);

  const volt = finiteNum(m.pin_voltage_v) ?? finiteNum(m.sensor_voltage);
  const sensorVolt =
    finiteNum(m.sensor_voltage_v) ??
    (volt !== null ? Number((volt * 2).toFixed(3)) : null);

  const directAdc = finiteNum(m.adc_raw);
  let adc: number;
  let adcDerived = false;
  if (directAdc !== null) {
    adc = directAdc;
  } else if (volt !== null) {
    adc = Math.round((volt / 3.3) * 4095);
    adcDerived = true;
  } else {
    return null;
  }
  adc = Math.max(0, Math.min(4095, Math.round(adc)));

  const rawTemp = finiteNum(m.temperature_raw_c) ?? finiteNum(m.temperature_c);
  const declaredValid =
    typeof m.temperature_valid === 'boolean' ? m.temperature_valid : null;
  const tempValid =
    rawTemp !== null && rawTemp >= 0 && rawTemp <= 60 && declaredValid !== false;
  const temperature = tempValid ? rawTemp : null;

  const provenance = classifyProvenance(rawObj);
  const physical = provenance === 'physical';

  const bootId =
    typeof rawObj.boot_id === 'string' && rawObj.boot_id.trim()
      ? rawObj.boot_id.trim().slice(0, 64)
      : null;
  const rawSeq = rawObj.sequence ?? rawObj.seq;
  const sequence =
    typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq >= 0
      ? rawSeq
      : null;
  const eventId =
    typeof rawObj.event_id === 'string' && rawObj.event_id.trim()
      ? rawObj.event_id.trim().slice(0, 128)
      : bootId && sequence !== null
      ? `${id}:${bootId}:${sequence}`
      : null;

  const syncStatus =
    typeof rawObj.clock_sync_status === 'string' && rawObj.clock_sync_status.trim()
      ? rawObj.clock_sync_status.trim().toUpperCase()
      : rawObj.timestamp_synced === true
      ? 'NTP_SYNCED'
      : rawObj.timestamp_synced === false
      ? 'UNSYNCED'
      : 'LEGACY_UNKNOWN';

  const ntpSynced =
    syncStatus === 'NTP_SYNCED' || syncStatus === 'HOST_SYNCED'
      ? true
      : syncStatus === 'UNSYNCED' ||
        syncStatus === 'NTP_STALE' ||
        syncStatus === 'PLAUSIBLE_UNCONFIRMED'
      ? false
      : null;

  const capturedAtUtc =
    typeof rawObj.captured_at_utc === 'string' && rawObj.captured_at_utc.trim()
      ? rawObj.captured_at_utc.trim()
      : null;

  const capMs = finiteNum(rawObj.captured_at_utc_ms);
  const parsedIso = capturedAtUtc ? Date.parse(capturedAtUtc) : Number.NaN;
  const capturedAtMs =
    syncStatus === 'NTP_SYNCED' || syncStatus === 'HOST_SYNCED'
      ? capMs !== null && capMs > 1704067200000
        ? Math.round(capMs)
        : Number.isFinite(parsedIso) && parsedIso > 1704067200000
        ? parsedIso
        : null
      : null;

  return {
    id,
    location: String(rawObj.location || '—').replace(/_/g, ' '),
    provenance,
    physical,
    adc,
    adcDerived,
    voltage: volt,
    sensorVoltage: sensorVolt,
    temperature,
    tempRaw: rawTemp,
    tempValid,
    health: String(rawObj.hardware_health || 'OK'),
    bootId,
    sequence,
    eventId,
    syncStatus,
    ntpSynced,
    capturedAtUtc,
    capturedAtMs,
    raw: rawObj,
  };
}

export function applyTelemetryEvent(
  prevNodes: Record<string, NodeData>,
  parsed: ParsedTelemetry,
  nowMs: number,
): ApplyEventResult {
  const {id, bootId, sequence, capturedAtMs, physical, adc, voltage, temperature, raw} = parsed;
  const old = prevNodes[id];

  if (!old) {
    const node: NodeData = {
      id,
      location: parsed.location,
      provenance: parsed.provenance,
      physical,
      adc,
      adcDerived: parsed.adcDerived,
      voltage,
      sensorVoltage: parsed.sensorVoltage,
      temperature,
      tempRaw: parsed.tempRaw,
      tempValid: parsed.tempValid,
      health: parsed.health,
      bootId,
      sequence,
      eventId: parsed.eventId,
      syncStatus: parsed.syncStatus,
      ntpSynced: parsed.ntpSynced,
      capturedAtUtc: parsed.capturedAtUtc,
      capturedAtMs,
      seenSeqs: sequence !== null ? [sequence] : [],
      retiredBoots: [],
      trend: adc,
      minAdc: adc,
      maxAdc: adc,
      packetCount: 1,
      receivedCount: 1,
      gapsDetected: 0,
      lastDeltaSec: null,
      avgDeltaSec: null,
      lastSeen: nowMs,
      history: [{adc, volt: voltage, temp: temperature, deltaSec: null, at: nowMs}],
      raw,
    };
    return {
      nextNodes: {...prevNodes, [id]: node},
      accepted: true,
      reason: 'accepted',
      rebooted: false,
      missedInGap: 0,
      deltaSec: null,
    };
  }

  let rebooted = false;
  let missedInGap = 0;

  if (bootId && old.bootId) {
    if (bootId === old.bootId) {
      if (sequence !== null) {
        if (old.seenSeqs.includes(sequence)) {
          return {
            nextNodes: {
              ...prevNodes,
              [id]: {...old, receivedCount: old.receivedCount + 1},
            },
            accepted: false,
            reason: 'duplicate',
            rebooted: false,
            missedInGap: 0,
            deltaSec: null,
          };
        }
        if (old.sequence !== null && sequence < old.sequence) {
          return {
            nextNodes: {
              ...prevNodes,
              [id]: {
                ...old,
                receivedCount: old.receivedCount + 1,
                seenSeqs: appendBoundedUnique(old.seenSeqs, sequence, MAX_SEEN_SEQS),
              },
            },
            accepted: false,
            reason: 'out_of_order',
            rebooted: false,
            missedInGap: 0,
            deltaSec: null,
          };
        }
        if (old.sequence !== null && sequence > old.sequence + 1) {
          missedInGap = sequence - old.sequence - 1;
        }
      }
    } else {
      const olderByTimestamp =
        capturedAtMs !== null &&
        old.capturedAtMs !== null &&
        capturedAtMs < old.capturedAtMs - 1000;
      if (old.retiredBoots.includes(bootId) || olderByTimestamp) {
        return {
          nextNodes: {
            ...prevNodes,
            [id]: {
              ...old,
              receivedCount: old.receivedCount + 1,
              retiredBoots: appendBoundedUnique(old.retiredBoots, bootId, MAX_RETIRED_BOOTS),
            },
          },
          accepted: false,
          reason: 'stale_boot',
          rebooted: false,
          missedInGap: 0,
          deltaSec: null,
        };
      }
      rebooted = true;
    }
  } else if (
    old.bootId &&
    !bootId &&
    capturedAtMs !== null &&
    old.capturedAtMs !== null &&
    capturedAtMs < old.capturedAtMs - 1000
  ) {
    return {
      nextNodes: {
        ...prevNodes,
        [id]: {...old, receivedCount: old.receivedCount + 1},
      },
      accepted: false,
      reason: 'out_of_order',
      rebooted: false,
      missedInGap: 0,
      deltaSec: null,
    };
  }

  const deltaSec = Math.max(0.1, Number(((nowMs - old.lastSeen) / 1000).toFixed(1)));
  let avgDelta = old.avgDeltaSec;
  if (!rebooted) {
    if (!bootId && !old.bootId) {
      const expected = old.avgDeltaSec ?? (physical ? 4.5 : 3.5);
      if (deltaSec > Math.max(10, expected * 2.2)) {
        missedInGap = Math.max(1, Math.round(deltaSec / expected) - 1);
      }
    }
    if (missedInGap === 0 && deltaSec >= 0.8 && deltaSec <= 12) {
      avgDelta = old.avgDeltaSec
        ? Number((0.7 * old.avgDeltaSec + 0.3 * deltaSec).toFixed(1))
        : deltaSec;
    }
  }

  const nextBootId = bootId ?? old.bootId;
  const nextSeq = bootId
    ? rebooted
      ? sequence
      : sequence ?? old.sequence
    : old.sequence;
  const nextSeenSeqs = rebooted
    ? sequence !== null
      ? [sequence]
      : []
    : sequence !== null
    ? appendBoundedUnique(old.seenSeqs, sequence, MAX_SEEN_SEQS)
    : old.seenSeqs;
  const nextRetiredBoots =
    rebooted && old.bootId
      ? appendBoundedUnique(old.retiredBoots, old.bootId, MAX_RETIRED_BOOTS)
      : old.retiredBoots;

  const history = [
    ...old.history,
    {adc, volt: voltage, temp: temperature, deltaSec, at: nowMs},
  ].slice(-30);
  const trend = old.trend + 0.3 * (adc - old.trend);

  return {
    nextNodes: {
      ...prevNodes,
      [id]: {
        id,
        location: parsed.location,
        provenance: parsed.provenance,
        physical,
        adc,
        adcDerived: parsed.adcDerived,
        voltage,
        sensorVoltage: parsed.sensorVoltage,
        temperature,
        tempRaw: parsed.tempRaw,
        tempValid: parsed.tempValid,
        health: parsed.health,
        bootId: nextBootId,
        sequence: nextSeq,
        eventId: parsed.eventId ?? old.eventId,
        syncStatus: parsed.syncStatus,
        ntpSynced: parsed.ntpSynced,
        capturedAtUtc: parsed.capturedAtUtc,
        capturedAtMs: capturedAtMs ?? old.capturedAtMs,
        seenSeqs: nextSeenSeqs,
        retiredBoots: nextRetiredBoots,
        trend,
        minAdc: Math.min(old.minAdc, adc),
        maxAdc: Math.max(old.maxAdc, adc),
        packetCount: old.packetCount + 1,
        receivedCount: old.receivedCount + 1,
        gapsDetected: old.gapsDetected + missedInGap,
        lastDeltaSec: deltaSec,
        avgDeltaSec: avgDelta,
        lastSeen: nowMs,
        history,
        raw,
      },
    },
    accepted: true,
    reason: 'accepted',
    rebooted,
    missedInGap,
    deltaSec,
  };
}
