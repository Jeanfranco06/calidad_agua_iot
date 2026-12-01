"""Pruebas unitarias (simuladas/sin hardware) para trazabilidad e integridad U3."""

import json
from pathlib import Path
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "virtual_simulator"))

import simulator  # noqa: E402


class FakeDbError(Exception):
    def __init__(self, message, errno):
        super().__init__(message)
        self.errno = errno


class FakeCursor:
    def __init__(self, fail_on_insert_errno=None, fail_on_insert_msg=None, schema_columns=None):
        self.fail_on_insert_errno = fail_on_insert_errno
        self.fail_on_insert_msg = fail_on_insert_msg
        self.schema_columns = list(schema_columns) if schema_columns is not None else list(simulator.REQUIRED_TELEMETRIA_COLUMNS)
        self.executed = []

    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        if "INSERT INTO telemetria" in sql and self.fail_on_insert_errno is not None:
            msg = self.fail_on_insert_msg or f"Simulated MySQL error {self.fail_on_insert_errno}"
            raise FakeDbError(msg, self.fail_on_insert_errno)

    def fetchall(self):
        return [(col,) for col in self.schema_columns]


class FakeConn:
    def __init__(self):
        self.committed = 0
        self.rolled_back = 0

    def commit(self):
        self.committed += 1

    def rollback(self):
        self.rolled_back += 1


class TestTraceabilityNormalization(unittest.TestCase):
    def test_event_id_avoids_collisions_across_reboots(self):
        rx_ms = 1796098542500
        p1 = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "a1b2c3d4e5f60001",
            "sequence": 1,
            "origin": "PHYSICAL_REAL",
            "clock_sync_status": "NTP_SYNCED",
            "captured_at_utc_ms": 1796098542120,
            "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 22.1, "temperature_valid": True},
        }
        p2 = dict(p1, boot_id="ffeeddccbbaa0002", sequence=1)

        r1 = simulator.normalize_telemetry_record(p1, rx_ms)
        r2 = simulator.normalize_telemetry_record(p2, rx_ms)

        self.assertEqual(r1["event_id"], "ESP32_FISICO_UNT:a1b2c3d4e5f60001:1")
        self.assertEqual(r2["event_id"], "ESP32_FISICO_UNT:ffeeddccbbaa0002:1")
        self.assertNotEqual(r1["event_id"], r2["event_id"])
        self.assertEqual(r1["calidad_registro"], "COMPLETO_V2")

    def test_invalid_temperature_never_replaced_by_25_celsius(self):
        rx_ms = 1796098542500
        for raw_temp, expected_status in [
            (-127.0, "INVALIDA_DESCONECTADA"),
            (85.0, "INVALIDA_POWER_ON_85"),
            (-5.0, "INVALIDA_FUERA_RANGO"),
            (65.5, "INVALIDA_FUERA_RANGO"),
        ]:
            payload = {
                "device_id": "ESP32_FISICO_UNT",
                "boot_id": "1111222233334444",
                "sequence": 7,
                "origin": "PHYSICAL_REAL",
                "clock_sync_status": "NTP_SYNCED",
                "captured_at_utc_ms": 1796098542100,
                "hardware_health": "PROBE_DISCONNECTED",
                "metrics": {
                    "adc_raw": 2100,
                    "pin_voltage_v": 1.69,
                    "temperature_c": None,
                    "temperature_raw_c": raw_temp,
                    "temperature_valid": False,
                    "turbidity_calibrated": False,
                },
            }
            rec = simulator.normalize_telemetry_record(payload, rx_ms)
            self.assertIsNone(rec["temp_validated"])
            self.assertEqual(rec["temp_raw"], raw_temp)
            self.assertEqual(rec["temp_valid"], 0)
            self.assertEqual(rec["temp_status"], expected_status)
            self.assertFalse(rec["is_virtual_incident"])

    def test_timestamps_utc_and_receiver_comparability_and_negative_skew(self):
        rx_ms = 1796098542500
        synced_payload = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "1111222233334444",
            "sequence": 2,
            "origin": "PHYSICAL_REAL",
            "clock_sync_status": "NTP_SYNCED",
            "captured_at_utc_ms": 1796098542125,
            "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 21.5, "temperature_valid": True},
        }

        # Sin evidencia documentada del receptor: conserva timestamps, pero latencia NO comparable
        r_unverified = simulator.normalize_telemetry_record(
            synced_payload,
            rx_ms,
            receiver_clock_status="UNVERIFIED",
            receiver_clock_evidence="",
        )
        self.assertEqual(r_unverified["clock_sync_status"], "NTP_SYNCED")
        self.assertEqual(r_unverified["captured_at_utc"], "2026-12-01 04:15:42.125")
        self.assertEqual(r_unverified["received_at_utc"], "2026-12-01 04:15:42.500")
        self.assertEqual(r_unverified["latency_comparable"], 0)
        self.assertIsNone(r_unverified["latency_ms"])
        self.assertEqual(r_unverified["latency_status"], "SIN_EVIDENCIA_RECEPTOR")

        # Si se declara VERIFIED_NTP pero falta evidencia textual, sigue rechazándose
        r_no_ev = simulator.normalize_telemetry_record(
            synced_payload,
            rx_ms,
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="   ",
        )
        self.assertEqual(r_no_ev["latency_comparable"], 0)
        self.assertIsNone(r_no_ev["latency_ms"])
        self.assertEqual(r_no_ev["receiver_clock_sync_status"], "UNVERIFIED")
        self.assertEqual(r_no_ev["latency_status"], "SIN_EVIDENCIA_RECEPTOR")

        # Con evidencia documentada del receptor: latencia válida
        r_sync = simulator.normalize_telemetry_record(
            synced_payload,
            rx_ms,
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="chronyc_pool.ntp.org_2026-11-30",
        )
        self.assertEqual(r_sync["latency_comparable"], 1)
        self.assertEqual(r_sync["latency_ms"], 375)
        self.assertEqual(r_sync["latency_status"], "VALIDA")

        # Diferencia negativa (captura > recepción): conserva timestamps, marca desfase negativo sin recortar a 0
        r_neg = simulator.normalize_telemetry_record(
            synced_payload,
            1796098542000,  # 125 ms antes de la captura reportada
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="chronyc_pool.ntp.org_2026-11-30",
        )
        self.assertEqual(r_neg["captured_at_utc"], "2026-12-01 04:15:42.125")
        self.assertEqual(r_neg["received_at_utc"], "2026-12-01 04:15:42.000")
        self.assertEqual(r_neg["latency_comparable"], 0)
        self.assertIsNone(r_neg["latency_ms"])
        self.assertEqual(r_neg["latency_status"], "DIFERENCIA_NEGATIVA_DESFASE")

        # Emisor no sincronizado (aunque envíe timestamp numérico)
        unsynced_payload = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "1111222233334444",
            "sequence": 3,
            "origin": "PHYSICAL_REAL",
            "timestamp": 120,
            "timestamp_synced": False,
            "clock_sync_status": "UNSYNCED",
            "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 21.5, "temperature_valid": True},
        }
        r_unsync = simulator.normalize_telemetry_record(
            unsynced_payload,
            rx_ms,
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="chronyc_pool.ntp.org_2026-11-30",
        )
        self.assertEqual(r_unsync["clock_sync_status"], "UNSYNCED")
        self.assertIsNone(r_unsync["captured_at_utc"])
        self.assertIsNone(r_unsync["captured_epoch_ms"])
        self.assertEqual(r_unsync["latency_comparable"], 0)
        self.assertIsNone(r_unsync["latency_ms"])
        self.assertEqual(r_unsync["latency_status"], "EMISOR_NO_SINCRONIZADO")

        # Fecha plausible sin callback SNTP confirmado -> no se confía en captura ni latencia
        plausible_payload = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "1111222233334444",
            "sequence": 4,
            "origin": "PHYSICAL_REAL",
            "timestamp": 1796098542,
            "timestamp_synced": False,
            "clock_sync_status": "PLAUSIBLE_UNCONFIRMED",
            "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 21.5, "temperature_valid": True},
        }
        r_plaus = simulator.normalize_telemetry_record(
            plausible_payload,
            rx_ms,
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="chronyc_pool.ntp.org_2026-11-30",
        )
        self.assertEqual(r_plaus["clock_sync_status"], "PLAUSIBLE_UNCONFIRMED")
        self.assertIsNone(r_plaus["captured_at_utc"])
        self.assertEqual(r_plaus["latency_comparable"], 0)
        self.assertIsNone(r_plaus["latency_ms"])

        # Sincronización NTP vencida tras desconexión (NTP_STALE): conserva captura y edad, invalida latencia
        stale_payload = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "1111222233334444",
            "sequence": 5,
            "origin": "PHYSICAL_REAL",
            "captured_at_utc_ms": 1796098542125,
            "timestamp_synced": False,
            "clock_sync_status": "NTP_STALE",
            "ntp_sync_age_ms": 3750000,
            "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 21.5, "temperature_valid": True},
        }
        r_stale = simulator.normalize_telemetry_record(
            stale_payload,
            rx_ms,
            receiver_clock_status="VERIFIED_NTP",
            receiver_clock_evidence="chronyc_pool.ntp.org_2026-11-30",
        )
        self.assertEqual(r_stale["clock_sync_status"], "NTP_STALE")
        self.assertEqual(r_stale["ntp_sync_age_ms"], 3750000)
        self.assertEqual(r_stale["captured_at_utc"], "2026-12-01 04:15:42.125")
        self.assertEqual(r_stale["latency_comparable"], 0)
        self.assertIsNone(r_stale["latency_ms"])
        self.assertEqual(r_stale["latency_status"], "EMISOR_NO_SINCRONIZADO")

    def test_schema_validation_blocks_startup_when_columns_missing(self):
        cur_ok = FakeCursor()
        simulator.validate_schema_or_fail(cur_ok)

        incomplete = [c for c in simulator.REQUIRED_TELEMETRIA_COLUMNS if c not in ("event_id", "ntp_sync_age_ms")]
        cur_missing = FakeCursor(schema_columns=incomplete)
        with self.assertRaises(RuntimeError):
            simulator.validate_schema_or_fail(cur_missing)

    def test_explicit_provenance_and_legacy_unknown_handling(self):
        rx_ms = 1796098542500

        # Simulador con nombre FISICO no debe clasificarse como FISICO_REAL
        sim_named_fisico = {
            "device_id": "ESP32_FISICO_UNT",
            "boot_id": "abcd1234abcd1234",
            "sequence": 1,
            "origin": "VIRTUAL_SIMULATED",
            "simulated": True,
            "clock_sync_status": "HOST_SYNCED",
            "captured_at_utc_ms": 1796098542000,
            "metrics": {"adc_raw": 2100, "pin_voltage_v": 1.69, "temperature_c": 21.8, "temperature_valid": True, "turbidity_calibrated": False},
        }
        r_sim = simulator.normalize_telemetry_record(sim_named_fisico, rx_ms)
        self.assertEqual(r_sim["origin"], "VIRTUAL_DOCKER")
        self.assertIsNone(r_sim["turb_ntu"])

        # Mensaje antiguo sin origin ni boot_id (incluso si trae FISICO en el nombre o adc_raw)
        legacy_payload = {
            "device_id": "ESP32_FISICO_UNT",
            "timestamp": 1796098542,
            "metrics": {"adc_raw": 2100, "pin_voltage_v": 1.69, "temperature_c": 22.0},
        }
        r_leg = simulator.normalize_telemetry_record(legacy_payload, rx_ms)
        self.assertEqual(r_leg["origin"], "DESCONOCIDO")
        self.assertEqual(r_leg["calidad_registro"], "LEGADO_V1")
        self.assertEqual(r_leg["clock_sync_status"], "LEGACY_UNKNOWN")
        self.assertEqual(r_leg["latency_comparable"], 0)
        self.assertIsNone(r_leg["latency_ms"])
        self.assertIsNone(r_leg["event_id"])

        # Mensaje con origin desconocido explícito
        unknown_origin = {
            "device_id": "NODO_EXTERNO",
            "boot_id": "deadbeefdeadbeef",
            "sequence": 4,
            "origin": "LAB_PROTO_X",
            "clock_sync_status": "NTP_SYNCED",
            "captured_at_utc_ms": 1796098542000,
            "metrics": {"pin_voltage_v": 2.9, "temperature_c": 21.0, "temperature_valid": True},
        }
        r_unk = simulator.normalize_telemetry_record(unknown_origin, rx_ms)
        self.assertEqual(r_unk["origin"], "DESCONOCIDO")
        self.assertEqual(r_unk["calidad_registro"], "ORIGEN_DESCONOCIDO")

    def test_persistence_errors_visible_and_no_partial_fallback(self):
        rec = simulator.normalize_telemetry_record(
            {
                "device_id": "ESP32_FISICO_UNT",
                "boot_id": "1111222233334444",
                "sequence": 9,
                "origin": "PHYSICAL_REAL",
                "clock_sync_status": "NTP_SYNCED",
                "captured_at_utc_ms": 1796098542100,
                "metrics": {"adc_raw": 2133, "pin_voltage_v": 1.72, "temperature_c": 22.0, "temperature_valid": True},
            },
            1796098542500,
        )

        # 1. Duplicado confirmado en uq_telemetria_event_id con event_id no nulo -> se omite
        stats_dup = {"persisted": 0, "duplicates": 0, "errors": 0}
        conn_dup = FakeConn()
        cur_dup = FakeCursor(
            fail_on_insert_errno=1062,
            fail_on_insert_msg="Duplicate entry 'ESP32_FISICO_UNT:1111222233334444:9' for key 'telemetria.uq_telemetria_event_id'",
        )
        res = simulator.persist_telemetry_record(conn_dup, cur_dup, rec, stats_dup)
        self.assertEqual(res, "duplicate")
        self.assertEqual(stats_dup["duplicates"], 1)
        self.assertEqual(conn_dup.rolled_back, 1)
        self.assertEqual(len([q for q, _ in cur_dup.executed if "INSERT INTO telemetria" in q]), 1)

        # 2. Error 1062 en otra clave (ej. PRIMARY o sin uq_telemetria_event_id) NO debe ocultarse como duplicado
        stats_other_dup = {"persisted": 0, "duplicates": 0, "errors": 0}
        conn_other = FakeConn()
        cur_other = FakeCursor(
            fail_on_insert_errno=1062,
            fail_on_insert_msg="Duplicate entry '999' for key 'telemetria.PRIMARY'",
        )
        with self.assertRaises(FakeDbError):
            simulator.persist_telemetry_record(conn_other, cur_other, rec, stats_other_dup)
        self.assertEqual(stats_other_dup["duplicates"], 0)
        self.assertEqual(stats_other_dup["errors"], 1)
        self.assertEqual(conn_other.rolled_back, 1)

        # 3. Error 1062 cuando event_id es None tampoco debe ocultarse
        rec_legacy = dict(rec, event_id=None)
        stats_leg_dup = {"persisted": 0, "duplicates": 0, "errors": 0}
        conn_leg = FakeConn()
        cur_leg = FakeCursor(
            fail_on_insert_errno=1062,
            fail_on_insert_msg="Duplicate entry 'x' for key 'telemetria.uq_telemetria_event_id'",
        )
        with self.assertRaises(FakeDbError):
            simulator.persist_telemetry_record(conn_leg, cur_leg, rec_legacy, stats_leg_dup)
        self.assertEqual(stats_leg_dup["duplicates"], 0)
        self.assertEqual(stats_leg_dup["errors"], 1)

        # 4. Error de esquema/columna (errno 1054) o FK (1452): visible, rollback, SIN fallback incompleto
        stats_err = {"persisted": 0, "duplicates": 0, "errors": 0}
        conn_err = FakeConn()
        cur_err = FakeCursor(fail_on_insert_errno=1054)
        with self.assertRaises(FakeDbError):
            simulator.persist_telemetry_record(conn_err, cur_err, rec, stats_err)
        self.assertEqual(stats_err["errors"], 1)
        self.assertEqual(conn_err.rolled_back, 1)
        insert_queries = [q for q, _ in cur_err.executed if "INSERT INTO telemetria" in q]
        self.assertEqual(len(insert_queries), 1, "No debe existir insercion alternativa incompleta")


if __name__ == "__main__":
    unittest.main(verbosity=2)
