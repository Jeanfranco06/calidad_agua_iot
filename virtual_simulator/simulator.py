from datetime import datetime, timezone
import json
import math
import os
import random
import sys
from threading import Thread
import time
import uuid

try:
    import paho.mqtt.client as mqtt
except ImportError:  # Permite pruebas unitarias de logica pura fuera del contenedor
    mqtt = None

try:
    import mysql.connector
except ImportError:
    mysql = None

BROKER_HOST = os.getenv("BROKER_HOST", "emqx_broker")
BROKER_PORT = int(os.getenv("BROKER_PORT", 1883))

# Credenciales MQTT de Servicio (Autenticación EMQX 5.8)
MQTT_NODES_USER = os.getenv("MQTT_USER_NODES", "esp32_nodes")
MQTT_NODES_PASS = os.getenv("MQTT_PASS_NODES", "")

MQTT_BACKEND_USER = os.getenv("MQTT_USER_BACKEND", "backend_rules")
MQTT_BACKEND_PASS = os.getenv("MQTT_PASS_BACKEND", "")

DB_CONFIG = {
    "host": os.getenv("DB_HOST", "mysql_server"),
    "port": int(os.getenv("DB_PORT", 3306)),
    "user": os.getenv("DB_USER", "emqx_user"),
    "password": os.getenv("DB_PASSWORD", "emqx_pass"),
    "database": os.getenv("DB_NAME", "emqx_db"),
}

MIN_VALID_EPOCH_SEC = 1704067200  # 2024-01-01T00:00:00Z
MIN_VALID_EPOCH_MS = MIN_VALID_EPOCH_SEC * 1000
MAX_COMPARABLE_LATENCY_MS = 86_400_000
EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)

REQUIRED_TELEMETRIA_COLUMNS = (
    "id_dispositivo",
    "temperatura",
    "temperatura_raw",
    "temperatura_valida",
    "temperatura_estado",
    "turbidez_ntu",
    "turbidez_estimada",
    "voltaje_sensor",
    "estado_alerta",
    "adc_raw",
    "turbidez_calibrada",
    "procedencia",
    "event_id",
    "boot_id",
    "event_seq",
    "uptime_ms",
    "captured_at_utc",
    "captured_epoch_ms",
    "clock_sync_status",
    "ntp_sync_age_ms",
    "clock_offset_ms",
    "received_at_utc",
    "received_epoch_ms",
    "inserted_at_utc",
    "inserted_epoch_ms",
    "time_zone_ref",
    "latency_ms",
    "latency_comparable",
    "receiver_clock_sync_status",
    "receiver_clock_evidence",
    "latency_status",
    "hardware_health",
    "calidad_registro",
)

SQL_INSERT_TRACEABLE = """INSERT INTO telemetria (
    id_dispositivo, temperatura, temperatura_raw, temperatura_valida, temperatura_estado,
    turbidez_ntu, turbidez_estimada, voltaje_sensor, estado_alerta,
    adc_raw, turbidez_calibrada, procedencia,
    event_id, boot_id, event_seq, uptime_ms,
    captured_at_utc, captured_epoch_ms, clock_sync_status, ntp_sync_age_ms, clock_offset_ms,
    received_at_utc, received_epoch_ms,
    inserted_at_utc, inserted_epoch_ms, time_zone_ref,
    latency_ms, latency_comparable, receiver_clock_sync_status, receiver_clock_evidence, latency_status,
    hardware_health, calidad_registro
) VALUES (
    %s, %s, %s, %s, %s,
    %s, %s, %s, %s,
    %s, %s, %s,
    %s, %s, %s, %s,
    %s, %s, %s, %s, %s,
    %s, %s,
    UTC_TIMESTAMP(3), TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(3)) DIV 1000, 'UTC',
    %s, %s, %s, %s, %s,
    %s, %s
)"""

CONFIG_NODES = [
    {
        "device_id": "ESP32_FISICO_UNT",
        "location": "Cisterna Comedor UNT",
        "turb_base": 1.95,
        "temp_base": 21.8,
        "interval": 5,
        "mode": "PHYSICAL_REAL",
        "degradation_rate": 0.0,
        "active": True,
    },
    {
        "device_id": "ESP32_V1_BLOQUE_A",
        "location": "Cisterna_Principal_Bloque_A",
        "turb_base": 1.80,
        "temp_base": 20.8,
        "interval": 3,
        "mode": "NOMINAL",
        "degradation_rate": 0.0,
        "active": True,
    },
    {
        "device_id": "ESP32_V2_BLOQUE_B",
        "location": "Cisterna_Secundaria_Bloque_B",
        "turb_base": 3.80,
        "temp_base": 22.4,
        "interval": 4,
        "mode": "DEGRADATION",
        "degradation_rate": 0.04,
        "active": True,
    },
    {
        "device_id": "ESP32_V3_INCIDENTE",
        "location": "Tanque_Elevado_Comedor",
        "turb_base": 6.20,
        "temp_base": 23.5,
        "interval": 3,
        "mode": "FAULT_INJECTION",
        "degradation_rate": 0.0,
        "active": True,
    },
]


def _finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    val = float(value)
    return val if math.isfinite(val) else None


def _nonneg_int(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, float) and math.isfinite(value) and value >= 0 and value.is_integer():
        return int(value)
    return None


def utc_ms_to_mysql_str(epoch_ms: int) -> str:
    sec, ms = divmod(int(epoch_ms), 1000)
    dt = datetime.fromtimestamp(sec, tz=timezone.utc)
    return f"{dt:%Y-%m-%d %H:%M:%S}.{ms:03d}"


def utc_ms_to_iso_str(epoch_ms: int) -> str:
    sec, ms = divmod(int(epoch_ms), 1000)
    dt = datetime.fromtimestamp(sec, tz=timezone.utc)
    return f"{dt:%Y-%m-%dT%H:%M:%S}.{ms:03d}Z"


def parse_iso_utc_to_ms(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            return None
        dt_utc = dt.astimezone(timezone.utc)
        ms = int((dt_utc - EPOCH_UTC).total_seconds() * 1000)
        return ms if ms >= MIN_VALID_EPOCH_MS else None
    except ValueError:
        return None


def classify_origin(raw_payload: dict):
    """Clasifica procedencia explícita; no infiere físico por nombre o adc_raw."""
    if raw_payload.get("simulated") is True:
        return ("VIRTUAL_DOCKER", True, True)

    origin_raw = raw_payload.get("origin", raw_payload.get("source_origin"))
    origin_norm = str(origin_raw).strip().upper() if origin_raw is not None else ""

    if origin_norm in ("PHYSICAL_REAL", "FISICO_REAL"):
        return ("FISICO_REAL", True, True)
    if origin_norm in ("VIRTUAL_SIMULATED", "VIRTUAL_DOCKER", "SIMULATED"):
        return ("VIRTUAL_DOCKER", True, True)
    if origin_norm == "":
        return ("DESCONOCIDO", False, False)
    return ("DESCONOCIDO", True, False)


def extract_event_identity(raw_payload: dict, dev_id: str) -> dict:
    raw_boot = raw_payload.get("boot_id")
    boot_id = raw_boot.strip()[:64] if isinstance(raw_boot, str) and raw_boot.strip() else None

    event_seq = _nonneg_int(raw_payload.get("sequence", raw_payload.get("seq")))

    raw_event_id = raw_payload.get("event_id")
    if isinstance(raw_event_id, str) and raw_event_id.strip():
        event_id = raw_event_id.strip()[:128]
    elif boot_id is not None and event_seq is not None:
        event_id = f"{dev_id}:{boot_id}:{event_seq}"[:128]
    else:
        event_id = None

    uptime_ms = _nonneg_int(raw_payload.get("uptime_ms"))
    return {
        "event_id": event_id,
        "boot_id": boot_id,
        "event_seq": event_seq,
        "uptime_ms": uptime_ms,
    }


def parse_temperature(metrics: dict) -> dict:
    """Conserva temperatura cruda y validez sin imputar silenciosamente 25 °C."""
    raw_val = _finite_number(metrics.get("temperature_raw_c"))
    if raw_val is None:
        raw_val = _finite_number(metrics.get("temperature_c"))

    declared_valid = metrics.get("temperature_valid")
    if not isinstance(declared_valid, bool):
        declared_valid = None

    if raw_val is None:
        return {
            "temp_validated": None,
            "temp_raw": None,
            "temp_valid": 0,
            "temp_status": "NULA",
        }

    temp_raw = round(raw_val, 2)
    if temp_raw <= -100.0:
        return {
            "temp_validated": None,
            "temp_raw": temp_raw,
            "temp_valid": 0,
            "temp_status": "INVALIDA_DESCONECTADA",
        }
    if abs(temp_raw - 85.0) < 1e-6:
        return {
            "temp_validated": None,
            "temp_raw": temp_raw,
            "temp_valid": 0,
            "temp_status": "INVALIDA_POWER_ON_85",
        }
    if temp_raw < 0.0 or temp_raw > 60.0 or declared_valid is False:
        return {
            "temp_validated": None,
            "temp_raw": temp_raw,
            "temp_valid": 0,
            "temp_status": "INVALIDA_FUERA_RANGO",
        }
    return {
        "temp_validated": temp_raw,
        "temp_raw": temp_raw,
        "temp_valid": 1,
        "temp_status": "VALIDA",
    }


def get_receiver_clock_policy(receiver_clock_status=None, receiver_clock_evidence=None):
    """Obtiene la evidencia documentada de sincronización del reloj del receptor/backend."""
    raw_status = (
        receiver_clock_status
        if receiver_clock_status is not None
        else os.getenv("BACKEND_CLOCK_SYNC_STATUS", "UNVERIFIED")
    )
    status = str(raw_status or "UNVERIFIED").strip().upper()
    if status not in ("VERIFIED_NTP", "VERIFIED_HOST_SHARED", "UNVERIFIED"):
        status = "UNVERIFIED"

    raw_ev = (
        receiver_clock_evidence
        if receiver_clock_evidence is not None
        else os.getenv("BACKEND_CLOCK_EVIDENCE", "")
    )
    evidence = str(raw_ev or "").strip()[:160] or None

    # Sin evidencia documental explícita, el reloj receptor no se declara comparable.
    if status != "UNVERIFIED" and not evidence:
        status = "UNVERIFIED"

    return status, evidence


def parse_timestamps_and_sync(
    raw_payload: dict,
    received_epoch_ms: int,
    receiver_clock_status=None,
    receiver_clock_evidence=None,
) -> dict:
    received_at_utc = utc_ms_to_mysql_str(received_epoch_ms)
    sync_raw = str(raw_payload.get("clock_sync_status") or "").strip().upper()
    ts_synced_flag = raw_payload.get("timestamp_synced")

    if sync_raw in (
        "NTP_SYNCED",
        "NTP_STALE",
        "PLAUSIBLE_UNCONFIRMED",
        "HOST_SYNCED",
        "UNSYNCED",
        "LEGACY_UNKNOWN",
    ):
        clock_sync_status = sync_raw
    elif ts_synced_flag is True:
        clock_sync_status = "NTP_SYNCED"
    elif ts_synced_flag is False:
        clock_sync_status = "UNSYNCED"
    else:
        clock_sync_status = "LEGACY_UNKNOWN"

    ntp_sync_age_ms = _nonneg_int(raw_payload.get("ntp_sync_age_ms"))
    offset_num = _finite_number(raw_payload.get("clock_offset_ms"))
    clock_offset_ms = int(round(offset_num)) if offset_num is not None else None

    captured_epoch_ms = None
    if clock_sync_status in ("NTP_SYNCED", "NTP_STALE", "HOST_SYNCED"):
        cap_ms = _finite_number(raw_payload.get("captured_at_utc_ms"))
        if cap_ms is not None and cap_ms >= MIN_VALID_EPOCH_MS:
            captured_epoch_ms = int(round(cap_ms))
        else:
            iso_ms = parse_iso_utc_to_ms(raw_payload.get("captured_at_utc"))
            if iso_ms is not None:
                captured_epoch_ms = iso_ms
            else:
                ts_sec = _finite_number(raw_payload.get("timestamp"))
                if ts_sec is not None and ts_sec >= MIN_VALID_EPOCH_SEC:
                    captured_epoch_ms = int(round(ts_sec * 1000))

        if captured_epoch_ms is None:
            clock_sync_status = "UNSYNCED"

    captured_at_utc = (
        utc_ms_to_mysql_str(captured_epoch_ms) if captured_epoch_ms is not None else None
    )

    recv_status, recv_evidence = get_receiver_clock_policy(
        receiver_clock_status, receiver_clock_evidence
    )
    sender_fresh = clock_sync_status in ("NTP_SYNCED", "HOST_SYNCED")
    receiver_comparable = (
        (recv_status == "VERIFIED_NTP" and sender_fresh)
        or (recv_status == "VERIFIED_HOST_SHARED" and clock_sync_status == "HOST_SYNCED")
    )

    latency_comparable = 0
    latency_ms = None
    if not sender_fresh or captured_epoch_ms is None:
        latency_status = "EMISOR_NO_SINCRONIZADO"
    elif not receiver_comparable:
        latency_status = "SIN_EVIDENCIA_RECEPTOR"
    else:
        diff_ms = int(received_epoch_ms - captured_epoch_ms)
        if diff_ms < 0:
            # Diferencia negativa indica desfase entre relojes; no se valida ni se recorta a 0.
            latency_status = "DIFERENCIA_NEGATIVA_DESFASE"
        elif diff_ms > MAX_COMPARABLE_LATENCY_MS:
            latency_status = "FUERA_DE_RANGO"
        else:
            latency_comparable = 1
            latency_ms = diff_ms
            latency_status = "VALIDA"

    return {
        "captured_at_utc": captured_at_utc,
        "captured_epoch_ms": captured_epoch_ms,
        "clock_sync_status": clock_sync_status,
        "ntp_sync_age_ms": ntp_sync_age_ms,
        "clock_offset_ms": clock_offset_ms,
        "received_at_utc": received_at_utc,
        "received_epoch_ms": int(received_epoch_ms),
        "latency_ms": latency_ms,
        "latency_comparable": latency_comparable,
        "receiver_clock_sync_status": recv_status,
        "receiver_clock_evidence": recv_evidence,
        "latency_status": latency_status,
    }


def determine_record_quality(origin_declared: bool, origin_known: bool, event_id, raw_payload: dict) -> str:
    metrics = raw_payload.get("metrics") or {}
    if not origin_known:
        if origin_declared or event_id is not None:
            return "ORIGEN_DESCONOCIDO"
        return "LEGADO_V1"
    if (
        event_id is not None
        and isinstance(metrics.get("temperature_valid"), bool)
        and "clock_sync_status" in raw_payload
    ):
        return "COMPLETO_V2"
    return "LEGADO_V1"


def normalize_telemetry_record(
    raw_payload: dict,
    received_epoch_ms: int,
    receiver_clock_status=None,
    receiver_clock_evidence=None,
) -> dict:
    """Normaliza un payload MQTT (v2 o legado v1) preservando trazabilidad y datos crudos."""
    dev_id = str(raw_payload.get("device_id") or "").strip()[:50]
    if not dev_id:
        raise ValueError("Payload sin device_id valido")

    metrics = raw_payload.get("metrics")
    if not isinstance(metrics, dict):
        raise ValueError("Payload sin objeto metrics")

    origin, origin_declared, origin_known = classify_origin(raw_payload)
    identity = extract_event_identity(raw_payload, dev_id)
    temp_info = parse_temperature(metrics)
    time_info = parse_timestamps_and_sync(
        raw_payload,
        received_epoch_ms,
        receiver_clock_status=receiver_clock_status,
        receiver_clock_evidence=receiver_clock_evidence,
    )
    quality = determine_record_quality(origin_declared, origin_known, identity["event_id"], raw_payload)

    adc_num = _finite_number(metrics.get("adc_raw"))
    adc_raw = int(round(adc_num)) if adc_num is not None else None

    volt_num = _finite_number(metrics.get("pin_voltage_v"))
    if volt_num is None:
        volt_num = _finite_number(metrics.get("sensor_voltage"))
    volt = round(volt_num, 3) if volt_num is not None else 0.0

    is_calibrated_flag = metrics.get("turbidity_calibrated", False)
    turb_calibrated = 1 if is_calibrated_flag is True else 0

    raw_turb_ntu = _finite_number(metrics.get("turbidity_ntu"))
    raw_turb_est = _finite_number(metrics.get("turbidity_estimated_ntu"))
    if raw_turb_est is None:
        raw_turb_est = _finite_number(metrics.get("turbidez_estimada"))

    if turb_calibrated == 1:
        turb_ntu = round(raw_turb_ntu, 2) if raw_turb_ntu is not None else None
        turb_est = round(raw_turb_est, 2) if raw_turb_est is not None else None
    else:
        turb_ntu = None
        if raw_turb_est is not None:
            turb_est = round(raw_turb_est, 2)
        elif volt > 0.1:
            turb_est = round(max(0.1, (3.25 - volt) / 0.13), 2)
        else:
            turb_est = None

    # Regla offline de laboratorio únicamente para nodos virtuales simulados
    is_virtual_incident = False
    incident_reason = ""
    if origin == "VIRTUAL_DOCKER":
        if temp_info["temp_valid"] == 0:
            is_virtual_incident = True
            incident_reason = "Sonda de temperatura desconectada o fuera de rango [0-60°C]"
        elif volt <= 0.0:
            is_virtual_incident = True
            incident_reason = "Cortocircuito o lectura nula de voltaje en sensor"
        elif turb_calibrated == 1 and (turb_ntu is None or turb_ntu <= 0.0):
            is_virtual_incident = True
            incident_reason = "Lectura de turbidez calibrada corrupta o nula"

    # Conservar umbrales vigentes de etapa actual (sin modificar criterios de alerta aún)
    eval_val = turb_ntu if turb_ntu is not None else (turb_est if turb_est is not None else 0.0)
    alert_flag = "ALERTA" if eval_val >= 5.0 else ("PRECAUCION" if eval_val >= 4.0 else "NORMAL")

    hw_health_raw = raw_payload.get("hardware_health")
    hardware_health = str(hw_health_raw).strip()[:40] if hw_health_raw is not None else None
    location = str(raw_payload.get("location") or "Sin ubicacion").strip()[:150]

    return {
        "device_id": dev_id,
        "location": location,
        "origin": origin,
        "calidad_registro": quality,
        "adc_raw": adc_raw,
        "volt": volt,
        "turb_ntu": turb_ntu,
        "turb_est": turb_est,
        "turb_calibrated": turb_calibrated,
        "alert_flag": alert_flag,
        "hardware_health": hardware_health,
        "is_virtual_incident": is_virtual_incident,
        "incident_reason": incident_reason,
        **temp_info,
        **identity,
        **time_info,
    }


def build_insert_params(record: dict) -> tuple:
    return (
        record["device_id"],
        record["temp_validated"],
        record["temp_raw"],
        record["temp_valid"],
        record["temp_status"],
        record["turb_ntu"],
        record["turb_est"],
        record["volt"],
        record["alert_flag"],
        record["adc_raw"],
        record["turb_calibrated"],
        record["origin"],
        record["event_id"],
        record["boot_id"],
        record["event_seq"],
        record["uptime_ms"],
        record["captured_at_utc"],
        record["captured_epoch_ms"],
        record["clock_sync_status"],
        record["ntp_sync_age_ms"],
        record["clock_offset_ms"],
        record["received_at_utc"],
        record["received_epoch_ms"],
        record["latency_ms"],
        record["latency_comparable"],
        record["receiver_clock_sync_status"],
        record["receiver_clock_evidence"],
        record["latency_status"],
        record["hardware_health"],
        record["calidad_registro"],
    )


def verify_traceability_schema(db_cursor) -> list:
    db_cursor.execute(
        """SELECT COLUMN_NAME
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria'"""
    )
    existing = {row[0] for row in db_cursor.fetchall()}
    return [col for col in REQUIRED_TELEMETRIA_COLUMNS if col not in existing]


def validate_schema_or_fail(db_cursor) -> None:
    missing_cols = verify_traceability_schema(db_cursor)
    if missing_cols:
        msg = (
            f"[FATAL ESQUEMA] Faltan columnas obligatorias de trazabilidad en emqx_db.telemetria: {missing_cols}. "
            "Se detiene el arranque para evitar procesamiento incompleto. "
            "Aplique database/02_esp32.sql y database/03_trazabilidad.sql."
        )
        print(msg, file=sys.stderr, flush=True)
        raise RuntimeError(msg)


def ensure_device_catalog(db_cursor, record: dict) -> None:
    sql_dev = """INSERT INTO dispositivos (id_dispositivo, nombre_identificador, ubicacion, tipo_nodo, estado_operativo)
                 VALUES (%s, %s, %s, %s, 'ACTIVO')
                 ON DUPLICATE KEY UPDATE estado_operativo = 'ACTIVO'"""
    dev_name = (
        f"Sensor Cisterna Hogar ({record['device_id']})"
        if record["origin"] == "FISICO_REAL"
        else f"Nodo {record['device_id']}"
    )
    db_cursor.execute(sql_dev, (record["device_id"], dev_name, record["location"], record["origin"]))


def is_event_id_duplicate_error(db_err: Exception, record: dict) -> bool:
    """Solo omite duplicados confirmados sobre uq_telemetria_event_id con event_id no nulo."""
    if getattr(db_err, "errno", None) != 1062:
        return False
    if not record.get("event_id"):
        return False
    msg = str(db_err)
    return "uq_telemetria_event_id" in msg


def persist_telemetry_record(db_conn, db_cursor, record: dict, stats: dict) -> str:
    """Persiste de forma estricta sin fallback incompleto ni ocultamiento de otras restricciones."""
    try:
        ensure_device_catalog(db_cursor, record)
    except Exception as dev_err:
        try:
            db_conn.rollback()
        except Exception:
            pass
        stats["errors"] += 1
        print(
            f"[CATÁLOGO DISPOSITIVOS ERROR] dev={record['device_id']} errno={getattr(dev_err, 'errno', None)} detalle={dev_err}",
            flush=True,
        )
        raise

    try:
        db_cursor.execute(SQL_INSERT_TRACEABLE, build_insert_params(record))
        db_conn.commit()
        stats["persisted"] += 1
        return "inserted"
    except Exception as db_err:
        errno = getattr(db_err, "errno", None)
        try:
            db_conn.rollback()
        except Exception:
            pass
        if is_event_id_duplicate_error(db_err, record):
            stats["duplicates"] += 1
            print(
                f"[PERSISTENCIA DUPLICADA] event_id={record['event_id']} dev={record['device_id']} ya registrado (uq_telemetria_event_id); se omite reinsercion.",
                flush=True,
            )
            return "duplicate"
        stats["errors"] += 1
        print(
            f"[PERSISTENCIA ERROR] event_id={record['event_id']} dev={record['device_id']} errno={errno} detalle={db_err}",
            flush=True,
        )
        raise


def on_command_received(client, userdata, message):
    try:
        command = json.loads(message.payload.decode("utf-8"))
        dev_id = userdata["device_id"]
        print(f"[ORDEN RECIBIDA] ({dev_id}) Topic: {message.topic} -> {command}", flush=True)

        if "set_sampling_rate" in command:
            userdata["interval"] = max(1, int(command["set_sampling_rate"]))
            print(f"[{dev_id}] Intervalo reconfigurado a: {userdata['interval']} s", flush=True)

        if "action" in command:
            if command["action"] == "STANDBY":
                userdata["active"] = False
                print(f"[{dev_id}] Sensor puesto en STANDBY por orden de servidor.", flush=True)
            elif command["action"] == "RESUME":
                userdata["active"] = True
                print(f"[{dev_id}] Sensor reactivado.", flush=True)
    except Exception as ex:
        print(f"Error procesando orden en {userdata.get('device_id')}: {ex}", flush=True)


def run_simulated_node(profile):
    if mqtt is None:
        raise RuntimeError("paho-mqtt no esta disponible en este entorno")

    client = mqtt.Client(client_id=profile["device_id"], userdata=profile)
    if MQTT_NODES_USER and MQTT_NODES_PASS:
        client.username_pw_set(MQTT_NODES_USER, MQTT_NODES_PASS)

    command_topic = f"cistern/{profile['device_id']}/commands"

    def on_connect(c, userdata, flags, rc):
        if rc == 0:
            c.subscribe(command_topic, qos=1)
            print(f"[{userdata.get('device_id')}] Conectado a EMQX y suscrito a {command_topic} (rc=0)", flush=True)
        else:
            print(f"[{userdata.get('device_id')}] Fallo de conexión MQTT: rc={rc}", flush=True)

    client.on_connect = on_connect
    client.on_message = on_command_received

    connected = False
    while not connected:
        try:
            client.connect(BROKER_HOST, BROKER_PORT, keepalive=60)
            connected = True
        except Exception:
            time.sleep(2)

    client.loop_start()

    telemetry_topic = f"cistern/{profile['device_id']}/telemetry"
    boot_id = uuid.uuid4().hex[:16]
    start_mono_ns = time.monotonic_ns()
    tick_count = 0
    sequence = 0

    while True:
        if not profile["active"]:
            time.sleep(2)
            continue

        tick_count += 1
        sequence += 1
        captured_ms = time.time_ns() // 1_000_000
        uptime_ms = max(0, (time.monotonic_ns() - start_mono_ns) // 1_000_000)

        # Simulación de falla en Nodo V3 tras varios ciclos de telemetría inicial
        if profile["mode"] == "FAULT_INJECTION" and tick_count > 4:
            if tick_count % 2 == 0:
                turb_value = None
                turb_est_value = None
                turb_calibrated_flag = True
                sensor_voltage = 0.0
                temp_raw = -999.0
                temp_value = None
                temp_valid = False
                adc_sim = None
                hw_status = "PROBE_DISCONNECTED"
            else:
                turb_value = 0.0
                turb_est_value = None
                turb_calibrated_flag = True
                sensor_voltage = 0.0
                temp_raw = 0.0
                temp_value = 0.0
                temp_valid = True
                adc_sim = None
                hw_status = "SHORT_CIRCUIT"
        elif profile["mode"] == "PHYSICAL_REAL":
            # Simulación explícita sin suplantar calibración ni origen físico real
            turb_value = None
            turb_est_value = round(max(0.1, profile["turb_base"] + random.gauss(0, 0.18)), 2)
            turb_calibrated_flag = False
            temp_raw = round(profile["temp_base"] + random.gauss(0, 0.10), 2)
            temp_value = temp_raw
            temp_valid = True
            sensor_voltage = round(max(0.3, min(3.3, 3.25 - (turb_est_value * 0.13))), 3)
            adc_sim = int(round((sensor_voltage / 3.3) * 4095))
            hw_status = "OK"
        else:
            profile["turb_base"] += profile["degradation_rate"]
            turb_value = round(max(0.1, profile["turb_base"] + random.gauss(0, 0.18)), 2)
            turb_est_value = None
            turb_calibrated_flag = True
            temp_raw = round(profile["temp_base"] + random.gauss(0, 0.10), 2)
            temp_value = temp_raw
            temp_valid = True
            sensor_voltage = round(max(0.3, min(3.3, 3.25 - (turb_value * 0.13))), 3)
            adc_sim = None
            hw_status = "OK"

        metrics_payload = {
            "turbidity_ntu": turb_value,
            "turbidity_calibrated": turb_calibrated_flag,
            "temperature_c": temp_value,
            "temperature_raw_c": temp_raw,
            "temperature_valid": temp_valid,
            "pin_voltage_v": sensor_voltage,
        }
        if turb_est_value is not None:
            metrics_payload["turbidity_estimated_ntu"] = turb_est_value
        if adc_sim is not None:
            metrics_payload["adc_raw"] = adc_sim

        payload = {
            "schema_version": 2,
            "device_id": profile["device_id"],
            "boot_id": boot_id,
            "sequence": sequence,
            "event_id": f"{profile['device_id']}:{boot_id}:{sequence}",
            "location": profile["location"],
            "origin": "VIRTUAL_SIMULATED",
            "simulated": True,
            "timestamp": captured_ms // 1000,
            "timestamp_synced": True,
            "captured_at_utc_ms": captured_ms,
            "captured_at_utc": utc_ms_to_iso_str(captured_ms),
            "uptime_ms": uptime_ms,
            "clock_sync_status": "HOST_SYNCED",
            "clock_offset_ms": None,
            "hardware_health": hw_status,
            "metrics": metrics_payload,
        }

        client.publish(telemetry_topic, json.dumps(payload), qos=1)
        time.sleep(profile["interval"])


# ----------------- MOTOR DE REGLAS Y BACKEND -----------------


def get_db_connection():
    if mysql is None:
        raise RuntimeError("mysql-connector-python no esta disponible en este entorno")
    while True:
        try:
            conn = mysql.connector.connect(**DB_CONFIG)
            cur = conn.cursor()
            cur.execute("SET time_zone = '-05:00';")
            cur.close()
            return conn
        except Exception:
            time.sleep(2)


def run_backend_rules():
    if mqtt is None or mysql is None:
        raise RuntimeError("Se requieren paho-mqtt y mysql-connector-python para ejecutar el backend")

    db_conn = get_db_connection()
    db_cursor = db_conn.cursor()

    validate_schema_or_fail(db_cursor)
    print("[ESQUEMA OK] Columnas de trazabilidad U3 verificadas en emqx_db.telemetria.", flush=True)

    recv_status, recv_evidence = get_receiver_clock_policy()
    print(
        f"[RELOJ RECEPTOR] estado={recv_status} evidencia={recv_evidence or 'NINGUNA'} "
        "(sin evidencia documentada, latency_comparable=0 y latency_ms=NULL)",
        flush=True,
    )

    boosted_nodes = set()
    stats = {"rx": 0, "persisted": 0, "duplicates": 0, "errors": 0, "virtual_discarded": 0}

    def on_telemetry_received(client, userdata, msg):
        nonlocal db_conn, db_cursor
        received_epoch_ms = time.time_ns() // 1_000_000
        stats["rx"] += 1

        try:
            raw_payload = json.loads(msg.payload.decode("utf-8"))
            record = normalize_telemetry_record(raw_payload, received_epoch_ms)
            dev_id = record["device_id"]

            if record["is_virtual_incident"]:
                stats["virtual_discarded"] += 1
                print(
                    f"[REGLA OFFLINE] Incidente virtual en {dev_id} (event_id={record['event_id']}). "
                    f"{record['incident_reason']}. Se descarta inserción.",
                    flush=True,
                )

                ensure_device_catalog(db_cursor, record)
                order_topic = f"cistern/{dev_id}/commands"
                incident_order = {
                    "target_device": dev_id,
                    "action": "STANDBY",
                    "reason": "HARDWARE_DATA_CORRUPTION",
                }
                client.publish(order_topic, json.dumps(incident_order), qos=1)

                sql_log = """INSERT INTO bitacora_ordenes_mqtt (id_dispositivo, orden_enviada, motivo)
                             VALUES (%s, %s, %s)"""
                db_cursor.execute(sql_log, (dev_id, "STANDBY", f"Falla virtual/simulada: {record['incident_reason']}"))
                db_cursor.execute("UPDATE dispositivos SET estado_operativo = 'STANDBY' WHERE id_dispositivo = %s", (dev_id,))
                db_conn.commit()
                return

            result = persist_telemetry_record(db_conn, db_cursor, record, stats)
            if result == "duplicate":
                return

            if record["latency_status"] == "DIFERENCIA_NEGATIVA_DESFASE":
                print(
                    f"[RELOJ DESFASE NEGATIVO] event_id={record['event_id']} dev={dev_id} "
                    f"captured_ms={record['captured_epoch_ms']} > received_ms={record['received_epoch_ms']}; "
                    "se conserva captura/recepcion y se deja latency_comparable=0, latency_ms=NULL.",
                    flush=True,
                )

            print(
                f"[TELEMETRÍA PERSISTIDA] ({dev_id} | {record['origin']} | {record['calidad_registro']}) "
                f"event_id={record['event_id']}, Temp={record['temp_validated']}°C (raw={record['temp_raw']}°C, {record['temp_status']}), "
                f"Sync={record['clock_sync_status']}/{record['receiver_clock_sync_status']}, "
                f"LatenciaMs={record['latency_ms']} ({record['latency_status']}), "
                f"ADC={record['adc_raw']}, Volt={record['volt']}V, Estado={record['alert_flag']} "
                f"[rx={stats['rx']} ok={stats['persisted']} dup={stats['duplicates']} err={stats['errors']}]",
                flush=True,
            )

            eval_val = (
                record["turb_ntu"]
                if record["turb_ntu"] is not None
                else (record["turb_est"] if record["turb_est"] is not None else 0.0)
            )
            if eval_val >= 4.0 and dev_id not in boosted_nodes:
                boosted_nodes.add(dev_id)
                cmd_topic = f"cistern/{dev_id}/commands"
                boost_order = {
                    "target_device": dev_id,
                    "set_sampling_rate": 1,
                    "action": "INTENSIVE_SAMPLING",
                    "reason": "PREVENTIVE_TURBIDITY_SPIKE",
                }
                client.publish(cmd_topic, json.dumps(boost_order), qos=1)
                print(f"[CONDUCTA AUTÓNOMA] Elevando frecuencia de muestreo a 1s para {dev_id}", flush=True)

                sql_log = """INSERT INTO bitacora_ordenes_mqtt (id_dispositivo, orden_enviada, motivo)
                             VALUES (%s, %s, %s)"""
                db_cursor.execute(sql_log, (dev_id, "INTENSIVE_SAMPLING (1s)", "Turbidez preventiva superada (>= 4.0 NTU)"))
                db_conn.commit()

        except mysql.connector.Error as db_err:
            errno = getattr(db_err, "errno", None)
            if errno in (2006, 2013, 2055):
                print(f"[BD RECONEXION] Conexión perdida ({db_err}). Reconectando...", flush=True)
                db_conn = get_db_connection()
                db_cursor = db_conn.cursor()
        except Exception as ex:
            stats["errors"] += 1
            print(f"[PROCESAMIENTO ERROR] Mensaje descartado sin inserción parcial: {ex}", flush=True)

    backend_client = mqtt.Client(client_id="BACKEND_RULES_ENGINE")
    if MQTT_BACKEND_USER and MQTT_BACKEND_PASS:
        backend_client.username_pw_set(MQTT_BACKEND_USER, MQTT_BACKEND_PASS)

    def on_backend_connect(c, userdata, flags, rc):
        if rc == 0:
            c.subscribe("cistern/+/telemetry", qos=1)
            print("Motor de Reglas Offline conectado a EMQX y suscrito a 'cistern/+/telemetry' (rc=0)", flush=True)
        else:
            print(f"Motor de Reglas Offline fallo de conexión MQTT: rc={rc}", flush=True)

    backend_client.on_connect = on_backend_connect
    backend_client.on_message = on_telemetry_received

    connected = False
    while not connected:
        try:
            backend_client.connect(BROKER_HOST, BROKER_PORT, 60)
            connected = True
        except Exception:
            time.sleep(2)

    print("Motor de Reglas Offline iniciado y escuchando telemetría en 'cistern/+/telemetry'...", flush=True)
    backend_client.loop_forever()


if __name__ == "__main__":
    print("Iniciando contenedor de virtualización y backend de IoT...", flush=True)

    # Compuerta obligatoria previa al arranque de simuladores y suscriptor MQTT:
    # si faltan columnas de trazabilidad, el proceso aborta con código != 0.
    try:
        preflight_conn = get_db_connection()
        preflight_cur = preflight_conn.cursor()
        try:
            validate_schema_or_fail(preflight_cur)
        finally:
            preflight_cur.close()
            preflight_conn.close()
    except Exception as schema_err:
        print(f"[SALIDA FATAL] {schema_err}", file=sys.stderr, flush=True)
        raise SystemExit(1)

    # Control de simulación de nodos virtuales y del nodo físico:
    # ENABLE_VIRTUAL_NODES=true conserva el comportamiento local por defecto;
    # false permite ejecutar solo el motor de reglas backend (ej. demostración con ESP32 real).
    enable_virtual = os.getenv("ENABLE_VIRTUAL_NODES", "true").strip().lower() in ("true", "1", "yes")
    simulate_physical = os.getenv("SIMULATE_PHYSICAL_NODE", "false").strip().lower() in ("true", "1", "yes")

    nodes_to_run = []
    if not enable_virtual:
        print(
            "[SIMULADOR] Nodos virtuales DESACTIVADOS (ENABLE_VIRTUAL_NODES=false); ejecutando solo backend de reglas.",
            flush=True,
        )
    else:
        for node_cfg in CONFIG_NODES:
            if node_cfg["device_id"] == "ESP32_FISICO_UNT" and not simulate_physical:
                print(
                    "[SIMULADOR] Simulación de 'ESP32_FISICO_UNT' DESACTIVADA para permitir conexión de hardware físico real.",
                    flush=True,
                )
                continue
            nodes_to_run.append(node_cfg)

    threads = []
    for node_cfg in nodes_to_run:
        t = Thread(target=run_simulated_node, args=(node_cfg,))
        t.daemon = True
        t.start()
        threads.append(t)

    backend_t = Thread(target=run_backend_rules)
    backend_t.daemon = True
    backend_t.start()
    threads.append(backend_t)

    for t in threads:
        t.join()
