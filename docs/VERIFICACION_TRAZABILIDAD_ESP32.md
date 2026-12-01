# Procedimiento breve de verificación física con ESP32 (Etapa 1: Trazabilidad)

Este procedimiento valida sobre hardware real **ESP32 DevKit V1 + TS-300B + DS18B20** los cambios de trazabilidad e integridad de la Etapa 1, diferenciando claramente las pruebas simuladas previas de la evidencia física real.

## 1. Preparación de entorno y migración incremental (en el PC)

1. Confirmar en `.env` que la simulación del nodo físico está desactivada:
   - `SIMULATE_PHYSICAL_NODE=false`
2. Respaldar la base existente si es necesario y aplicar las migraciones incrementales sin borrar volúmenes (`NO` usar `docker compose down -v`):
   ```powershell
   pwsh -File .\scripts\start.ps1
   ```
   *(El script aplica `database/02_esp32.sql` y `database/03_trazabilidad.sql` de forma idempotente, conserva filas históricas y reconstruye `virtual_nodes`).*
3. Verificar en los logs del backend que el esquema quedó validado:
   ```powershell
   docker compose logs --tail 30 virtual_nodes
   ```
   Debe aparecer `[ESQUEMA OK] Columnas de trazabilidad U3 verificadas en emqx_db.telemetria.`

## 2. Compilación y carga del firmware en el ESP32

1. Verificar que `firmware_esp32/config.h` tenga `MQTT_BROKER_HOST` con la IPv4 LAN del PC, `MQTT_USER "esp32_nodes"`, `MQTT_PASS_NODES` de `.env` y `NODE_ORIGIN "PHYSICAL_REAL"`.
2. Compilar y subir `firmware_esp32/firmware_esp32.ino` con Arduino IDE 2.x (placa `DOIT ESP32 DEVKIT V1`).
3. Abrir el **Monitor Serie** a `115200` baudios y guardar la salida en un archivo de bitácora.

## 3. Comprobaciones físicas mínimas (5 pasos)

1. **Identificador único tras reinicio (`boot_id + sequence`):**
   - Observar 5 eventos consecutivos (`seq=1..5`) con un `boot_id` inicial.
   - Presionar el botón **EN / RST** del ESP32 y observar otros 5 eventos (`seq=1..5`) con un **nuevo** `boot_id` distinto.
   - Comprobar en MySQL que no hay colisión ni sobrescritura y existen 10 filas distintas en `v_ultimas_lecturas_fisicas`.
2. **Marcas temporales UTC, confirmación SNTP, vigencia tras desconexión y diferencias negativas:**
   - Verificar en el Monitor Serie la transición `UNSYNCED` (o `PLAUSIBLE_UNCONFIRMED` si hubiera fecha previa sin callback SNTP en el arranque actual) -> `NTP_SYNCED` tras confirmarse `onSntpTimeSync`.
   - **Vigencia y comportamiento tras perder conexión:** la confirmación `NTP_SYNCED` tiene vigencia configurable (`NTP_SYNC_MAX_AGE_MS`, por defecto `3600000 ms` = 1 h). Si el ESP32 pierde Wi-Fi o acceso NTP, el reloj local continúa avanzando con el cristal interno pero, al superar `NTP_SYNC_MAX_AGE_MS` sin re-sincronización SNTP confirmada, pasa a `NTP_STALE` (conserva `captured_at_utc` como referencia con `ntp_sync_age_ms`, pero `latency_comparable = 0` y `latency_ms = NULL`).
   - Consultar `v_trazabilidad_eventos` en MySQL y confirmar:
     - Cuando `clock_sync_status` es `'UNSYNCED'` o `'PLAUSIBLE_UNCONFIRMED'`: `captured_at_utc IS NULL`, `latency_comparable = 0`, `latency_ms IS NULL`, `latency_status = 'EMISOR_NO_SINCRONIZADO'`.
     - Cuando `clock_sync_status = 'NTP_STALE'`: conserva `captured_at_utc` y `ntp_sync_age_ms`, con `latency_comparable = 0` y `latency_ms IS NULL`.
     - Cuando `clock_sync_status = 'NTP_SYNCED'` pero el receptor mantiene `BACKEND_CLOCK_SYNC_STATUS=UNVERIFIED` (por defecto sin evidencia documentada): **se conservan** `captured_at_utc`, `received_at_utc` e `inserted_at_utc` en UTC (ms), pero `latency_comparable = 0`, `latency_ms IS NULL` y `latency_status = 'SIN_EVIDENCIA_RECEPTOR'`.
     - Solo si se verifica y documenta previamente la sincronización del anfitrión receptor (`BACKEND_CLOCK_SYNC_STATUS=VERIFIED_NTP` y `BACKEND_CLOCK_EVIDENCE=<referencia/fecha>`), las diferencias `>= 0` quedan con `latency_comparable = 1` y `latency_status = 'VALIDA'`.
     - **Tratamiento de diferencias negativas (`received_epoch_ms < captured_epoch_ms`):** se conservan ambos timestamps intactos, no se recorta a `0`, se registra `latency_comparable = 0`, `latency_ms = NULL` y `latency_status = 'DIFERENCIA_NEGATIVA_DESFASE'` (además de `[RELOJ DESFASE NEGATIVO]` en el log del backend).
3. **Temperatura inválida sin reemplazo silencioso por 25 °C:**
   - Desconectar temporalmente la línea de datos del DS18B20 (GPIO 4) durante 2–3 ciclos y volver a conectarla.
   - Confirmar en Monitor Serie y en `v_trazabilidad_eventos` que los eventos desconectados registran `temperatura IS NULL`, `temperatura_raw = -127.00`, `temperatura_valida = 0`, `temperatura_estado = 'INVALIDA_DESCONECTADA'`, y `hardware_health = 'PROBE_DISCONNECTED'` (sin poner el ESP32 en `STANDBY` ni imputar `25.00`).
4. **Contadores separados ante pérdida de enlace (denominador exacto):**
   - Desconectar brevemente el Wi-Fi o detener `emqx` por ~15 s y restaurarlo.
   - Verificar en el Monitor Serie la diferencia entre `acq` (`eventSequence`), `att` (`publishAttempts`), `ok` (`publishAccepted`), `fail` (`publishRejected`) y `skip` (`publishSkippedOffline`), y comprobar el salto correspondiente en `event_seq` en MySQL y en el panel web / APK.
5. **Compatibilidad web y APK:**
   - Abrir `http://localhost:8086` (y la APK si se recompila desde `mobile-rn`) y confirmar que `ESP32_FISICO_UNT` aparece etiquetado como `ESP32 físico`, con continuidad y diagnóstico de temperatura inválido cuando la sonda se desconectó.
