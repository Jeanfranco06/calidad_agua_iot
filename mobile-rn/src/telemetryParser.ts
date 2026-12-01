export type Provenance = 'physical' | 'virtual' | 'unknown';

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
  raw: Record<string, unknown>;
}

function finiteNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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
      : syncStatus === 'UNSYNCED'
      ? false
      : null;

  const capturedAtUtc =
    typeof rawObj.captured_at_utc === 'string' && rawObj.captured_at_utc.trim()
      ? rawObj.captured_at_utc.trim()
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
    raw: rawObj,
  };
}
