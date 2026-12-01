"""Prueba de integración aislada contra MySQL 8.0 en base temporal emqx_db_mig_test.

Protecciones de aislamiento:
1. Rechaza TEST_DB == 'emqx_db' y exige prefijo 'emqx_db_mig_test'.
2. Reescribe las referencias de esquema y valida con regex que ninguna sentencia
   enviada a la conexión de prueba contenga el identificador 'emqx_db'.
3. Ejecuta las migraciones y pruebas con un usuario temporal ('u3_mig_test')
   que tiene privilegios únicamente sobre emqx_db_mig_test.* y cero permisos
   sobre emqx_db (verificado explícitamente en tiempo de ejecución).
"""

import os
from pathlib import Path
import re
import subprocess
import sys
import unittest

mysql = None
try:
    import mysql.connector  # type: ignore
except ImportError:
    mysql = None

pymysql = None
try:
    import pymysql  # type: ignore
except ImportError:
    pymysql = None

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "virtual_simulator"))

import simulator  # noqa: E402

TEST_DB = "emqx_db_mig_test"
TEST_USER = "u3_mig_test"
TEST_USER_PASS = "u3_mig_test_local_only_2026"
MYSQL_HOST = os.getenv("TEST_MYSQL_HOST", "127.0.0.1")
MYSQL_PORT = int(os.getenv("TEST_MYSQL_PORT", "3307"))
ADMIN_USER = os.getenv("TEST_MYSQL_USER", "root")
ADMIN_PASS = os.getenv("TEST_MYSQL_PASS", "rootpass")


def _connect(user: str, password: str, database=None):
    kwargs = {
        "host": MYSQL_HOST,
        "port": MYSQL_PORT,
        "user": user,
        "password": password,
        "autocommit": False,
    }
    if database:
        kwargs["database"] = database
    if mysql is not None:
        return mysql.connector.connect(**kwargs)
    if pymysql is not None:
        return pymysql.connect(**kwargs)
    raise RuntimeError("Ni mysql.connector ni pymysql estan disponibles")


def rewrite_sql_for_isolated_db(raw_sql: str, target_db: str) -> str:
    if target_db == "emqx_db" or not target_db.startswith("emqx_db_mig_test"):
        raise ValueError(f"Nombre de base aislada invalido: {target_db}")
    # Reescribir solo el identificador exacto de esquema emqx_db
    return re.sub(r"\bemqx_db\b", target_db, raw_sql)


def execute_sql_script(conn, raw_sql: str, target_db: str):
    sql = rewrite_sql_for_isolated_db(raw_sql, target_db)
    delimiter = ";"
    buf = []
    cur = conn.cursor()
    try:
        for line in sql.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("--"):
                continue
            if stripped.upper().startswith("DELIMITER "):
                delimiter = stripped.split(None, 1)[1].strip()
                continue
            buf.append(line)
            joined = "\n".join(buf)
            if joined.rstrip().endswith(delimiter):
                stmt = joined.rstrip()[: -len(delimiter)].strip()
                buf.clear()
                if stmt:
                    if re.search(r"\bemqx_db\b", stmt, re.IGNORECASE):
                        raise AssertionError(f"Sentencia sin aislar detectada: {stmt[:120]}")
                    cur.execute(stmt)
        leftover = "\n".join(buf).strip()
        if leftover:
            if re.search(r"\bemqx_db\b", leftover, re.IGNORECASE):
                raise AssertionError(f"Sentencia residual sin aislar detectada: {leftover[:120]}")
            cur.execute(leftover)
    finally:
        cur.close()
    conn.commit()


class TestMySQLIncrementalMigration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if TEST_DB == "emqx_db" or not TEST_DB.startswith("emqx_db_mig_test"):
            raise RuntimeError("Configuracion insegura de TEST_DB")
        try:
            admin_conn = _connect(ADMIN_USER, ADMIN_PASS)
        except Exception as exc:
            raise unittest.SkipTest(f"MySQL local no disponible en {MYSQL_HOST}:{MYSQL_PORT}: {exc}")

        cur = admin_conn.cursor()
        try:
            cur.execute(f"DROP DATABASE IF EXISTS `{TEST_DB}`;")
            cur.execute(f"CREATE DATABASE `{TEST_DB}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;")
            cur.execute(f"DROP USER IF EXISTS '{TEST_USER}'@'%';")
            cur.execute(f"CREATE USER '{TEST_USER}'@'%' IDENTIFIED BY '{TEST_USER_PASS}';")
            # Privilegios exclusivos sobre emqx_db_mig_test.*; cero acceso a emqx_db
            cur.execute(f"GRANT ALL PRIVILEGES ON `{TEST_DB}`.* TO '{TEST_USER}'@'%';")
            cur.execute("FLUSH PRIVILEGES;")
            admin_conn.commit()
        finally:
            cur.close()
            admin_conn.close()

        cls.conn = _connect(TEST_USER, TEST_USER_PASS, database=TEST_DB)

    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, "conn"):
            try:
                cls.conn.close()
            except Exception:
                pass
        try:
            admin_conn = _connect(ADMIN_USER, ADMIN_PASS)
            cur = admin_conn.cursor()
            try:
                cur.execute(f"DROP DATABASE IF EXISTS `{TEST_DB}`;")
                cur.execute(f"DROP USER IF EXISTS '{TEST_USER}'@'%';")
                cur.execute("FLUSH PRIVILEGES;")
                admin_conn.commit()
            finally:
                cur.close()
                admin_conn.close()
        except Exception:
            pass

    def test_01_isolation_guard_blocks_production_db_access(self):
        cur = self.conn.cursor()
        try:
            cur.execute("SELECT DATABASE();")
            self.assertEqual(cur.fetchone()[0], TEST_DB)

            cur.execute("SHOW GRANTS FOR CURRENT_USER();")
            grants_lines = [str(row[0]) for row in cur.fetchall()]
            grants_text = "\n".join(grants_lines)
            self.assertIn(f"ON `{TEST_DB}`.*", grants_text)
            self.assertNotIn("ON `emqx_db`", grants_text)
            for g in grants_lines:
                self.assertTrue(
                    g.startswith("GRANT USAGE ON *.*") or f"ON `{TEST_DB}`.*" in g,
                    f"Privilegio inesperado fuera de {TEST_DB}: {g}",
                )

            for forbidden_sql in (
                "USE emqx_db",
                "DROP DATABASE emqx_db",
                "SELECT COUNT(*) FROM emqx_db.telemetria",
                "DELETE FROM emqx_db.telemetria WHERE id = 1",
            ):
                with self.assertRaises(Exception, msg=f"Debio bloquearse: {forbidden_sql}"):
                    cur.execute(forbidden_sql)
        finally:
            cur.close()

    def test_02_migration_preserves_history_and_enforces_traceability(self):
        s01 = (REPO_ROOT / "database/01_schema.sql").read_text(encoding="utf-8")
        s02 = (REPO_ROOT / "database/02_esp32.sql").read_text(encoding="utf-8")
        s03 = (REPO_ROOT / "database/03_trazabilidad.sql").read_text(encoding="utf-8")

        cur = self.conn.cursor()
        try:
            # 1. Esquema inicial + dispositivo personalizado + datos históricos previos dentro de emqx_db_mig_test
            execute_sql_script(self.conn, s01, TEST_DB)
            cur.execute("SELECT DATABASE();")
            self.assertEqual(cur.fetchone()[0], TEST_DB)
            cur.execute("SET time_zone = '-05:00';")
            cur.execute(
                """UPDATE dispositivos
                   SET nombre_identificador = 'Sensor Personalizado Lab 2',
                       ubicacion = 'Cisterna Laboratorio 2',
                       estado_operativo = 'MANTENIMIENTO'
                   WHERE id_dispositivo = 'ESP32_FISICO_UNT';"""
            )
            cur.execute(
                """INSERT INTO telemetria (id_dispositivo, temperatura, turbidez_ntu, voltaje_sensor, estado_alerta)
                   VALUES ('ESP32_V1_BLOQUE_A', 21.40, 1.85, 3.010, 'NORMAL'),
                          ('ESP32_FISICO_UNT', 22.10, 2.10, 2.980, 'NORMAL');"""
            )
            self.conn.commit()

            # 1B. Si aún faltan columnas de trazabilidad, el proceso simulator.py debe abortar con código != 0
            env_sub = dict(os.environ)
            env_sub["DB_HOST"] = MYSQL_HOST
            env_sub["DB_PORT"] = str(MYSQL_PORT)
            env_sub["DB_NAME"] = TEST_DB
            env_sub["DB_USER"] = TEST_USER
            env_sub["DB_PASSWORD"] = TEST_USER_PASS
            gate_proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "virtual_simulator/simulator.py")],
                env=env_sub,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            self.assertNotEqual(gate_proc.returncode, 0, "simulator.py debio fallar si faltan columnas de trazabilidad")
            self.assertIn("FATAL ESQUEMA", gate_proc.stderr)

            # 2. Aplicar 02_esp32.sql y 03_trazabilidad.sql dos veces (idempotencia)
            execute_sql_script(self.conn, s02, TEST_DB)
            execute_sql_script(self.conn, s03, TEST_DB)
            execute_sql_script(self.conn, s02, TEST_DB)
            execute_sql_script(self.conn, s03, TEST_DB)

            cur.execute("SELECT DATABASE();")
            self.assertEqual(cur.fetchone()[0], TEST_DB)

            # Verificar que el dispositivo previamente personalizado conserva nombre, ubicación, tipo y estado
            cur.execute(
                """SELECT nombre_identificador, ubicacion, tipo_nodo, estado_operativo
                   FROM dispositivos WHERE id_dispositivo = 'ESP32_FISICO_UNT';"""
            )
            dev_row = cur.fetchone()
            self.assertEqual(dev_row[0], "Sensor Personalizado Lab 2")
            self.assertEqual(dev_row[1], "Cisterna Laboratorio 2")
            self.assertEqual(dev_row[2], "FISICO_REAL")
            self.assertEqual(dev_row[3], "MANTENIMIENTO")

            # Verificar que un nodo físico nuevo sí se inserta si no existía
            cur.execute("SELECT COUNT(*) FROM dispositivos WHERE id_dispositivo = 'ESP32_FISICO_HOGAR';")
            self.assertEqual(cur.fetchone()[0], 1)

            # Verificar preservación íntegra de filas históricas
            cur.execute(
                """SELECT id_dispositivo, temperatura, procedencia, clock_sync_status,
                          calidad_registro, latency_comparable, latency_status
                   FROM telemetria ORDER BY id ASC;"""
            )
            hist_rows = cur.fetchall()
            self.assertEqual(len(hist_rows), 2)
            self.assertEqual(float(hist_rows[0][1]), 21.40)
            self.assertEqual(float(hist_rows[1][1]), 22.10)
            self.assertEqual(hist_rows[0][2], "DESCONOCIDO")
            self.assertEqual(hist_rows[1][2], "DESCONOCIDO")
            self.assertEqual(hist_rows[1][3], "LEGACY_UNKNOWN")
            self.assertEqual(hist_rows[1][4], "LEGADO_V1")
            self.assertEqual(hist_rows[1][5], 0)
            self.assertEqual(hist_rows[1][6], "LEGACY_NO_COMPARABLE")

            missing = simulator.verify_traceability_schema(cur)
            self.assertEqual(missing, [], f"Columnas faltantes: {missing}")

            # 3A. Sin evidencia de receptor: conserva timestamps, pero latencia queda no validada
            stats = {"persisted": 0, "duplicates": 0, "errors": 0}
            rec_unverified = simulator.normalize_telemetry_record(
                {
                    "device_id": "ESP32_FISICO_UNT",
                    "boot_id": "cafe0001cafe0002",
                    "sequence": 1,
                    "origin": "PHYSICAL_REAL",
                    "clock_sync_status": "NTP_SYNCED",
                    "captured_at_utc_ms": 1796098542123,
                    "uptime_ms": 15200,
                    "hardware_health": "PROBE_DISCONNECTED",
                    "metrics": {
                        "adc_raw": 2133,
                        "pin_voltage_v": 1.72,
                        "temperature_c": None,
                        "temperature_raw_c": -127.0,
                        "temperature_valid": False,
                        "turbidity_calibrated": False,
                    },
                },
                1796098542500,
                receiver_clock_status="UNVERIFIED",
                receiver_clock_evidence="",
            )
            self.assertEqual(simulator.persist_telemetry_record(self.conn, cur, rec_unverified, stats), "inserted")
            # Duplicado exacto por event_id -> omitido sin error fatal
            self.assertEqual(simulator.persist_telemetry_record(self.conn, cur, rec_unverified, stats), "duplicate")
            self.assertEqual(stats["duplicates"], 1)

            # 3B. Con evidencia documentada del receptor y latencia positiva -> latency_comparable=1
            rec_verified = simulator.normalize_telemetry_record(
                {
                    "device_id": "ESP32_FISICO_UNT",
                    "boot_id": "cafe0001cafe0002",
                    "sequence": 2,
                    "origin": "PHYSICAL_REAL",
                    "clock_sync_status": "NTP_SYNCED",
                    "captured_at_utc_ms": 1796098546123,
                    "uptime_ms": 19200,
                    "hardware_health": "OK",
                    "metrics": {
                        "adc_raw": 2140,
                        "pin_voltage_v": 1.73,
                        "temperature_c": 21.8,
                        "temperature_raw_c": 21.8,
                        "temperature_valid": True,
                        "turbidity_calibrated": False,
                    },
                },
                1796098546500,
                receiver_clock_status="VERIFIED_NTP",
                receiver_clock_evidence="w32tm_pool.ntp.org_2026-11-30",
            )
            self.assertEqual(simulator.persist_telemetry_record(self.conn, cur, rec_verified, stats), "inserted")

            # 3C. Diferencia negativa con receptor verificado -> conserva timestamps, latency_comparable=0
            rec_negative = simulator.normalize_telemetry_record(
                {
                    "device_id": "ESP32_FISICO_UNT",
                    "boot_id": "cafe0001cafe0002",
                    "sequence": 3,
                    "origin": "PHYSICAL_REAL",
                    "clock_sync_status": "NTP_SYNCED",
                    "captured_at_utc_ms": 1796098550500,
                    "uptime_ms": 23200,
                    "hardware_health": "OK",
                    "metrics": {
                        "adc_raw": 2135,
                        "pin_voltage_v": 1.72,
                        "temperature_c": 21.9,
                        "temperature_raw_c": 21.9,
                        "temperature_valid": True,
                        "turbidity_calibrated": False,
                    },
                },
                1796098550100,
                receiver_clock_status="VERIFIED_NTP",
                receiver_clock_evidence="w32tm_pool.ntp.org_2026-11-30",
            )
            self.assertEqual(simulator.persist_telemetry_record(self.conn, cur, rec_negative, stats), "inserted")

            # 4. Verificar filas en BD
            cur.execute(
                """SELECT event_seq, temperatura, temperatura_raw, temperatura_valida, temperatura_estado,
                          captured_at_utc, received_at_utc, inserted_at_utc,
                          latency_ms, latency_comparable, receiver_clock_sync_status, latency_status
                   FROM telemetria WHERE boot_id = 'cafe0001cafe0002' ORDER BY event_seq ASC;"""
            )
            rows = cur.fetchall()
            self.assertEqual(len(rows), 3)

            # seq=1 (receptor UNVERIFIED, temp inválida -127)
            self.assertIsNone(rows[0][1])
            self.assertEqual(float(rows[0][2]), -127.0)
            self.assertEqual(rows[0][3], 0)
            self.assertEqual(rows[0][4], "INVALIDA_DESCONECTADA")
            self.assertIsNotNone(rows[0][5])  # captured_at_utc conservado
            self.assertIsNotNone(rows[0][6])  # received_at_utc conservado
            self.assertIsNotNone(rows[0][7])  # inserted_at_utc conservado
            self.assertIsNone(rows[0][8])     # latency_ms NULL
            self.assertEqual(rows[0][9], 0)   # latency_comparable 0
            self.assertEqual(rows[0][10], "UNVERIFIED")
            self.assertEqual(rows[0][11], "SIN_EVIDENCIA_RECEPTOR")

            # seq=2 (receptor VERIFIED_NTP + evidencia)
            self.assertEqual(rows[1][8], 377)
            self.assertEqual(rows[1][9], 1)
            self.assertEqual(rows[1][10], "VERIFIED_NTP")
            self.assertEqual(rows[1][11], "VALIDA")

            # seq=3 (diferencia negativa)
            self.assertIsNotNone(rows[2][5])
            self.assertIsNone(rows[2][8])
            self.assertEqual(rows[2][9], 0)
            self.assertEqual(rows[2][11], "DIFERENCIA_NEGATIVA_DESFASE")

            # 5. Otra violación de restricción (ej. voltaje_sensor NOT NULL=None) NO se oculta como duplicado
            bad_rec = dict(rec_verified, event_id="ESP32_FISICO_UNT:cafe0001cafe0002:99", event_seq=99, volt=None)
            with self.assertRaises(Exception):
                simulator.persist_telemetry_record(self.conn, cur, bad_rec, stats)
            self.assertEqual(stats["errors"], 1)

            # Vistas: 3 físicas nuevas, 5 totales (2 históricas DESCONOCIDO + 3 físicas)
            cur.execute("SELECT COUNT(*) FROM v_ultimas_lecturas_fisicas;")
            self.assertEqual(cur.fetchone()[0], 3)
            cur.execute("SELECT COUNT(*) FROM v_trazabilidad_eventos;")
            self.assertEqual(cur.fetchone()[0], 5)
        finally:
            cur.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
