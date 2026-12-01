# Puesta a punto · Etapa 1 (Trazabilidad e integridad)

Guía breve para actualizar el entorno físico de **TurbiSense** desde la versión anterior hacia la rama `cierre-u3-trazabilidad` y ejecutar las comprobaciones físicas pendientes.

> **Nota de montaje:** para estas mejoras **no se requieren cambios de sensores, pines ni cableado** respecto del montaje existente correctamente configurado (TS-300B en `GPIO 34` con divisor resistivo y DS18B20 en `GPIO 4` con pull-up de `4.7 kΩ`).

---

## A. Qué cambió

- **Firmware (`firmware_esp32/`):**
  - Identificador único por arranque y lectura (`boot_id` aleatorio de 64 bits + `sequence` por adquisición + `event_id` con formato `<device_id>:<boot_id>:<sequence>`).
  - Confirmación explícita de sincronización NTP mediante callback SNTP (`onSntpTimeSync`), diferenciando `NTP_SYNCED`, `NTP_STALE` (tras vencer `NTP_SYNC_MAX_AGE_MS`, por defecto `1 h` sin re-sincronizar), `PLAUSIBLE_UNCONFIRMED` y `UNSYNCED`, junto con marcas UTC en ms y `uptime_ms`.
  - Contadores separados por adquisición, intento, aceptación/fallo local de `PubSubClient` y omisión sin enlace (`acq`, `att`, `ok`, `fail`, `skip_offline`), y buffers ampliados (`1024 B` MQTT / `896 B` JSON).
- **Backend (`virtual_simulator/simulator.py`):**
  - Conservación de `temperatura_raw`, `temperatura_valida` y `temperatura_estado`, dejando `temperatura = NULL` si la lectura es inválida (sin sustituir silenciosamente por `25 °C`).
  - Procedencia explícita (`FISICO_REAL`, `VIRTUAL_DOCKER`, `DESCONOCIDO`) y `calidad_registro` (`COMPLETO_V2`, `LEGADO_V1`, `ORIGEN_DESCONOCIDO`), sin clasificar por nombre ni por `adc_raw`.
  - Inserción única estricta con `UTC_TIMESTAMP(3)`, compuerta bloqueante si faltan columnas al arrancar y deduplicación restringida a `uq_telemetria_event_id`.
- **Base de datos (`database/02_esp32.sql`, `database/03_trazabilidad.sql`):**
  - Migraciones incrementales e idempotentes que conservan filas y volúmenes existentes, preservan nodos ya registrados en `dispositivos` y añaden columnas/índices de trazabilidad y las vistas `v_ultimas_lecturas_fisicas` y `v_trazabilidad_eventos`.
- **Panel web y APK (`mobile/`, `mobile-rn/`):**
  - Deduplicación por evento, descarte de secuencias anteriores (`seq < maxSeq`) y de mensajes retrasados de un arranque previo sin sobrescribir la lectura vigente ni generar falsos saltos, diferenciando muestras aceptadas y mensajes recibidos.
- **Pruebas y documentación:**
  - Pruebas unitarias, de migración/aislamiento en MySQL, de recuperación de respaldo y de clientes en `tests/`, además de las guías detalladas [RESPALDO_Y_RECUPERACION_BD.md](RESPALDO_Y_RECUPERACION_BD.md) y [VERIFICACION_TRAZABILIDAD_ESP32.md](VERIFICACION_TRAZABILIDAD_ESP32.md).

---

## B. Puesta a punto

Ejecuta los comandos desde la raíz del repositorio en **PowerShell 7 (`pwsh`)**. **No ejecutes `docker compose down -v`** si deseas conservar la base de datos y la configuración de EMQX.

1. **Obtener la rama publicada protegiendo cambios locales:**
   Ejecuta primero una revisión del estado local:
   ```powershell
   git status -sb
   ```
   Si tienes cambios locales sin guardar, resérvalos antes de cambiar de rama:
   ```powershell
   git stash push -m "respaldo-local-antes-etapa1"
   ```
   Actualiza referencias y posiciona la rama `cierre-u3-trazabilidad` (comandos individuales):
   ```powershell
   git fetch origin --prune
   ```
   ```powershell
   git checkout -B cierre-u3-trazabilidad origin/cierre-u3-trazabilidad
   ```
   *(Si guardaste algo en stash, revísalo luego con `git stash list` sin sobrescribir archivos sensibles).*

2. **Conservar credenciales y contrastar plantillas:**
   - Conserva tus archivos privados `.env` y `firmware_esp32/config.h` (ambos excluidos de Git).
   - Compara `.env` contra [.env.example](../.env.example): confirma `SIMULATE_PHYSICAL_NODE=false` y revisa las variables opcionales `BACKEND_CLOCK_SYNC_STATUS=UNVERIFIED` y `BACKEND_CLOCK_EVIDENCE=`.
   - Compara `firmware_esp32/config.h` contra [config.h.example](../firmware_esp32/config.h.example): verifica red Wi-Fi de 2.4 GHz, la IPv4 LAN actual de tu PC en `MQTT_BROKER_HOST` (`ipconfig`), `MQTT_USER "esp32_nodes"`, `MQTT_PASSWORD` igual a `MQTT_PASS_NODES` de tu `.env`, `NODE_ORIGIN "PHYSICAL_REAL"` y la vigencia `#define NTP_SYNC_MAX_AGE_MS 3600000ULL`.

3. **Detener `virtual_nodes` antes del respaldo de corte** *(comando individual)*:
   ```powershell
   docker compose stop virtual_nodes
   ```

4. **Generar respaldo lógico y línea base reproducible** *(comando individual)*:
   ```powershell
   pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Backup
   ```
   Anota la ruta exacta del archivo generado en `backups\emqx_db_baseline_<FECHA_HORA>.json`. Para detalles de recuperación ante fallos y alcance exacto de campos cubiertos, consulta [RESPALDO_Y_RECUPERACION_BD.md](RESPALDO_Y_RECUPERACION_BD.md).

5. **Aplicar migraciones incrementales y reconstruir el backend** *(comando individual)*:
   ```powershell
   pwsh -File .\scripts\start.ps1
   ```

6. **Verificar integridad histórica contra el snapshot capturado** *(comando individual; reemplaza `<NOMBRE_BASELINE>.json` por el archivo creado en el paso 4)*:
   ```powershell
   pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Verify -SnapshotFile .\backups\<NOMBRE_BASELINE>.json
   ```

7. **Confirmar esquema y reloj receptor en los logs del backend** *(comando individual)*:
   ```powershell
   docker compose logs --tail 50 virtual_nodes
   ```
   Deben verse `[ESQUEMA OK]` y `[RELOJ RECEPTOR]` (sin `[FATAL ESQUEMA]`).

8. **Compilar, cargar el firmware y abrir interfaces:**
   - Compila y sube `firmware_esp32/firmware_esp32.ino` con Arduino IDE 2.x (ver requisitos de librerías en [firmware_esp32/README.md](../firmware_esp32/README.md)).
   - Abre el **Monitor Serie** a `115200` baudios y comprueba el panel web en `http://localhost:8086`.

---

## C. Pruebas físicas pendientes

Ejecuta los ensayos detallados en [VERIFICACION_TRAZABILIDAD_ESP32.md](VERIFICACION_TRAZABILIDAD_ESP32.md) y valida estos puntos con el hardware real:

1. **Reinicio y cambio de `boot_id`:** observar `seq=1..N`, reiniciar el ESP32 (`EN/RST`) y comprobar un nuevo `boot_id` sin colisión de `event_id`.
2. **Confirmación NTP y timestamps UTC:** verificar transición hasta `NTP_SYNCED` y conservación de `captured_at_utc`, `received_at_utc` e `inserted_at_utc`.
3. **Temperatura inválida sin reemplazo por `25 °C`:** desconectar brevemente el DS18B20 y verificar `temperatura = NULL`, `temperatura_raw = -127.00` y `temperatura_valida = 0`.
4. **Pérdida y recuperación de enlace:** provocar un corte breve de Wi-Fi o broker y contrastar contadores `acq`, `att`, `ok`, `fail` y `skip_offline` junto con el salto en `event_seq`.
5. **Correspondencia de `event_id`:** cruzar un mismo `event_id` entre Monitor Serie, logs de `virtual_nodes` y filas en `v_ultimas_lecturas_fisicas` / `v_trazabilidad_eventos`.
6. **Visualización web y APK:** comprobar recepción en el panel web (`http://localhost:8086`); la **APK** solo reflejará las mejoras de deduplicación/procedencia si se recompila e instala la versión nueva desde `mobile-rn/`.

> **Importante:** `[PUBLICACION_OK]` en el ESP32 solo indica **aceptación local de la biblioteca** (`PubSubClient`, QoS 0) y **no prueba recepción en el broker ni persistencia remota**. Además, la **latencia queda sin validar** (`latency_comparable = 0`, `latency_ms = NULL`) mientras no exista evidencia documentada de comparabilidad entre el reloj del emisor y el del receptor.

---

## D. Evidencias y alcance

- Conserva los logs del Monitor Serie, los registros de `docker compose logs virtual_nodes`, las consultas o exportaciones SQL y las capturas web/APK indicando **fecha, hora y SHA de versión probada**.
- Las **pruebas físicas reales**, la **migración del entorno habitual (`emqx_db`)** y la **compilación/instalación de la APK actualizada** permanecen **pendientes** hasta ejecutarse realmente.
- Ajustes de umbrales de alerta, comparación manual–IoT, nuevas evaluaciones predictivas (Ridge en vivo) e infraestructura distribuida quedan fuera de esta etapa como **trabajo futuro**.
