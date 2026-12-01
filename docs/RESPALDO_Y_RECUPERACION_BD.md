# Respaldo, migración segura y recuperación de `emqx_db`

Este procedimiento protege las filas históricas de `emqx_db` antes de aplicar las migraciones incrementales (`database/02_esp32.sql` y `database/03_trazabilidad.sql`) y permite detectar alteraciones accidentales o pérdidas de filas sobre los campos originales cubiertos.

## 1. Alcance exacto de la comparación histórica

La verificación reproducible (`-Mode Verify`) compara los siguientes subconjuntos hasta el `cutoff_id` capturado en el snapshot:

| Tabla | Campos cubiertos (`WHERE id <= cutoff_id`) | Métricas comparadas | Fuera de cobertura |
| --- | --- | --- | --- |
| `telemetria` | `id`, `id_dispositivo`, `temperatura`, `turbidez_ntu`, `voltaje_sensor`, `estado_alerta`, `fecha_hora` | `COUNT(*)`, `MIN(id)`, `MAX(id)`, `SUM(temperatura)`, `SUM(voltaje_sensor)`, `SUM(turbidez_ntu)`, `SUM(CRC32(...))` y `BIT_XOR(CRC32(...))` globales y por `id_dispositivo` | Filas con `id > cutoff_id` y columnas nuevas añadidas por migraciones |
| `bitacora_ordenes_mqtt` | `id`, `id_dispositivo`, `orden_enviada`, `motivo`, `fecha_emision` | `COUNT(*)`, `SUM(CRC32(...))`, `BIT_XOR(CRC32(...))` | Filas con `id > cutoff_id` |
| `dispositivos`, `mqtt_user`, `mqtt_acl` | — | Solo conteo informativo en `table_counts` del snapshot | Comparación de contenido campo por campo (además `02_esp32.sql` actualiza catálogo esperado en `dispositivos`) |

**Limitación técnica de `CRC32`:** `CRC32` es una suma de comprobación no criptográfica de 32 bits. Combinada con conteos, extremos y sumas numéricas por dispositivo ofrece alta sensibilidad práctica ante fallos de migración o pérdidas de filas, pero **no garantiza matemáticamente detectar toda modificación posible** frente a colisiones teóricas. Para una verificación criptográfica exhaustiva fila a fila se debe comparar `SHA-256` o un `diff` directo sobre un volcado SQL ordenado.

## 2. Respaldo y línea base reproducible (previo a migrar)

1. Detener el escritor local para fijar un corte exacto de filas (obligatorio antes de migrar):
   ```powershell
   docker compose stop virtual_nodes
   ```
2. Ejecutar el respaldo lógico (`mysqldump --single-transaction`) y registrar la línea base:
   ```powershell
   pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Backup
   ```
   Genera en `backups/` (excluido de Git):
   - `emqx_db_pre_u3_<timestamp>.sql` y `.sha256`
   - `emqx_db_baseline_<timestamp>.json`

## 3. Migración incremental (sin borrar volúmenes)

No usar `docker compose down -v`. Aplicar:
```powershell
pwsh -File .\scripts\start.ps1
```
O manualmente sobre MySQL en ejecución:
```powershell
Get-Content -LiteralPath .\database\02_esp32.sql -Raw | docker exec -i mysql_server mysql -uroot -prootpass emqx_db
Get-Content -LiteralPath .\database\03_trazabilidad.sql -Raw | docker exec -i mysql_server mysql -uroot -prootpass emqx_db
```

## 4. Verificación reproducible post-migración

Comparar los campos históricos cubiertos (`id <= cutoff_id`) contra el `baseline` capturado antes de migrar:
```powershell
pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Verify -SnapshotFile .\backups\emqx_db_baseline_<timestamp>.json
```

## 5. Procedimiento de recuperación ante fallo (probado en entorno aislado)

1. Detener el backend para evitar nuevas escrituras:
   ```powershell
   docker compose stop virtual_nodes
   ```
2. Verificar la huella SHA-256 del respaldo antes de restaurar:
   ```powershell
   Get-FileHash .\backups\emqx_db_pre_u3_<timestamp>.sql -Algorithm SHA256
   Get-Content .\backups\emqx_db_pre_u3_<timestamp>.sql.sha256
   ```
3. Restaurar el respaldo en `emqx_db` sin eliminar el volumen `emqx_data` de EMQX:
   ```powershell
   docker exec mysql_server mysql -uroot -prootpass -e "DROP DATABASE IF EXISTS emqx_db; CREATE DATABASE emqx_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
   Get-Content -LiteralPath .\backups\emqx_db_pre_u3_<timestamp>.sql -Raw | docker exec -i mysql_server mysql -uroot -prootpass emqx_db
   ```
4. Reejecutar `-Mode Verify` contra el mismo `baseline` para comprobar los conteos y sumas de los campos históricos cubiertos.
