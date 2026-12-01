"""Prueba aislada de recuperación del respaldo SQL en base temporal emqx_db_restore_test.

Garantías de aislamiento:
1. Inspecciona el archivo .sql para verificar ausencia de USE emqx_db o CREATE DATABASE emqx_db.
2. Restaura el volcado usando un usuario MySQL temporal ('u3_restore_test') con
   privilegios exclusivos sobre emqx_db_restore_test.* y cero permisos sobre emqx_db.
3. Verifica la integridad de los campos históricos cubiertos en la base restaurada
   frente al snapshot baseline correspondiente.
"""

import json
import os
from pathlib import Path
import re
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKUPS_DIR = REPO_ROOT / "backups"
RESTORE_DB = "emqx_db_restore_test"
RESTORE_USER = "u3_restore_test"
RESTORE_PASS = "u3_restore_test_local_only_2026"
MYSQL_CONTAINER = os.getenv("TEST_MYSQL_CONTAINER", "mysql_server")
ADMIN_USER = os.getenv("TEST_MYSQL_USER", "root")
ADMIN_PASS = os.getenv("TEST_MYSQL_PASS", "rootpass")


def _run_mysql(user: str, password: str, sql_text: str, database: str = ""):
    cmd = ["docker", "exec", "-i", MYSQL_CONTAINER, "mysql", "-u", user, f"-p{password}"]
    if database:
        cmd.append(database)
    return subprocess.run(cmd, input=sql_text.encode("utf-8"), capture_output=True, check=False)


def _find_latest_backup_pair():
    baselines = sorted(BACKUPS_DIR.glob("emqx_db_baseline_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not baselines:
        return None, None
    baseline = baselines[0]
    data = json.loads(baseline.read_text(encoding="utf-8-sig"))
    sql_name = data.get("backup_sql_file")
    if not sql_name:
        return None, None
    sql_path = BACKUPS_DIR / sql_name
    if not sql_path.exists():
        return None, None
    return sql_path, baseline


class TestIsolatedBackupRecovery(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sql_path, cls.baseline_path = _find_latest_backup_pair()
        if cls.sql_path is None:
            raise unittest.SkipTest("No existe par respaldo/baseline en backups/ para probar recuperacion.")

        setup_sql = f"""
DROP DATABASE IF EXISTS `{RESTORE_DB}`;
CREATE DATABASE `{RESTORE_DB}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
DROP USER IF EXISTS '{RESTORE_USER}'@'%';
CREATE USER '{RESTORE_USER}'@'%' IDENTIFIED BY '{RESTORE_PASS}';
GRANT ALL PRIVILEGES ON `{RESTORE_DB}`.* TO '{RESTORE_USER}'@'%';
FLUSH PRIVILEGES;
"""
        proc = _run_mysql(ADMIN_USER, ADMIN_PASS, setup_sql)
        if proc.returncode != 0:
            raise unittest.SkipTest(
                f"No se pudo preparar {RESTORE_DB} en {MYSQL_CONTAINER}: {proc.stderr.decode('utf-8', errors='replace')}"
            )

    @classmethod
    def tearDownClass(cls):
        cleanup_sql = f"""
DROP DATABASE IF EXISTS `{RESTORE_DB}`;
DROP USER IF EXISTS '{RESTORE_USER}'@'%';
FLUSH PRIVILEGES;
"""
        _run_mysql(ADMIN_USER, ADMIN_PASS, cleanup_sql)

    def test_backup_sql_has_no_emqx_db_target_and_restores_in_isolated_db(self):
        # 1. Revisión estática del volcado SQL: sin CREATE DATABASE / USE emqx_db ni escrituras calificadas a emqx_db
        sql_bytes = self.sql_path.read_bytes()
        sql_text = sql_bytes.decode("utf-8", errors="replace")
        self.assertIsNone(re.search(r"^\s*USE\s+`?emqx_db`?\s*;", sql_text, re.IGNORECASE | re.MULTILINE))
        self.assertIsNone(re.search(r"^\s*CREATE\s+DATABASE\b", sql_text, re.IGNORECASE | re.MULTILINE))
        self.assertIsNone(re.search(r"\bemqx_db\s*\.", sql_text, re.IGNORECASE))

        # 2. Comprobar bloqueo de acceso a emqx_db bajo u3_restore_test
        for forbidden in ("USE emqx_db;", "SELECT COUNT(*) FROM emqx_db.telemetria;"):
            blocked = _run_mysql(RESTORE_USER, RESTORE_PASS, forbidden, database=RESTORE_DB)
            self.assertNotEqual(blocked.returncode, 0, f"Debio bloquearse bajo {RESTORE_USER}: {forbidden}")

        # 3. Restaurar el respaldo REAL usando exclusivamente el usuario restringido u3_restore_test
        proc = subprocess.run(
            ["docker", "exec", "-i", MYSQL_CONTAINER, "mysql", "-u", RESTORE_USER, f"-p{RESTORE_PASS}", RESTORE_DB],
            input=sql_bytes,
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"Fallo restauracion aislada: {proc.stderr.decode('utf-8', errors='replace')}")

        # 4. Verificar integridad de campos históricos cubiertos en emqx_db_restore_test contra el baseline
        verify_proc = subprocess.run(
            [
                "pwsh",
                "-NoProfile",
                "-File",
                str(REPO_ROOT / "scripts/backup_and_verify_emqx_db.ps1"),
                "-Mode",
                "Verify",
                "-DatabaseName",
                RESTORE_DB,
                "-SnapshotFile",
                str(self.baseline_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            verify_proc.returncode,
            0,
            f"Verificacion post-restauracion fallo:\nSTDOUT:\n{verify_proc.stdout}\nSTDERR:\n{verify_proc.stderr}",
        )
        self.assertIn("[OK] Verificacion reproducible aprobada", verify_proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
