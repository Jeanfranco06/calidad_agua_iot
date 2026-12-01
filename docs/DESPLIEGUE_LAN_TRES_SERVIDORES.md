# Despliegue distribuido en tres laptops Windows sobre red local (LAN)

Guía operativa para separar **TurbiSense** en tres equipos Windows conectados a la misma red Wi-Fi/LAN privada, manteniendo la opción de volver al despliegue local en una sola laptop sin perder datos.

## Arquitectura y asignación de puertos

| Rol | Equipo | Servicio(s) | Puerto anfitrión → contenedor | Alcance en LAN |
| --- | --- | --- | --- | --- |
| **B** | Laptop con la BD existente | MySQL 8.0 (`mysql_server`) | `3307 → 3306` | Solo `IP_A` e `IP_C` |
| **A** | Laptop broker MQTT | EMQX 5.8 (`emqx_broker`) | `1883 → 1883` (MQTT TCP)<br>`8084 → 8083` (MQTT WebSocket)<br>`18084 → 18083` (Consola/API local) | `1883` y `8084` desde LAN (ESP32, C, navegador) |
| **C** | Laptop aplicación | Backend Python (`iot_virtual_nodes`) + Panel web (`water_mobile_app`) | `8086 → 80` (Panel HTTP) | `8086` en LAN; conecta hacia `IP_A` (`1883`/`8084`) e `IP_B` (`3307`) |
| **Cliente** | ESP32 DevKit V1 | Firmware TS-300B + DS18B20 | Conecta a `IP_A:1883` | Mismo montaje y cableado |

> **Seguridad:** no uses `docker compose down -v`, no publiques credenciales reales ni expongas el puerto `3307` de MySQL fuera de `IP_A` e `IP_C` ni a Internet.

---

## Requisitos previos en las tres laptops

- **Laptops A, B y C:** Windows con **Docker Desktop** (contenedores Linux), **Docker Compose**, **PowerShell 7 (`pwsh`)** y **Git**, conectadas a la misma red privada.
- **Laptop que compila/carga el ESP32:** además Arduino IDE 2.x con soporte ESP32 y librerías `PubSubClient`, `OneWire` y `DallasTemperature`.
- Anotar la IPv4 Wi-Fi/LAN de cada equipo con `ipconfig` (`IP_A`, `IP_B`, `IP_C`).

En **A** y **C** (si aún no tienen el repositorio), clonar y ubicarse en la rama desde la raíz:

```powershell
git clone https://github.com/Jeanfranco06/calidad_agua_iot.git
cd calidad_agua_iot
git checkout despliegue-lan-tres-servidores
```

En **B** (donde ya existe el repositorio y el volumen `mysql_data`), conservar `.env` y `backups/`, cambiar a la rama sin descartar archivos propios y ejecutar todos los comandos desde la **raíz del repositorio**.

---

## Orden de despliegue: B → A → C → ESP32

### Paso 1 — Laptop B (MySQL existente)

1. **Detener el backend anterior y verificar identidad antes de migrar:**
   ```powershell
   docker compose stop virtual_nodes emqx mobile_app
   ```
   ```powershell
   pwsh -File .\deploy\lan\start-b-mysql.ps1
   ```
   *(El script reutiliza el proyecto Compose raíz `docker-compose.yml`, comprueba la existencia del volumen `calidad_agua_iot_mysql_data`, muestra `SHOW TABLES`, conteos y fechas de `telemetria` y sincroniza `emqx_ro_user` y los usuarios MQTT con `provision_auth_db.ps1`).*
   Comando equivalente directo de arranque solo de MySQL en el mismo proyecto Compose:
   ```powershell
   docker compose up -d mysql
   ```

2. **Respaldo, migración incremental y verificación histórica (si aún no se aplicaron `02_esp32.sql` y `03_trazabilidad.sql`):**
   ```powershell
   pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Backup
   ```
   ```powershell
   Get-Content -LiteralPath .\database\02_esp32.sql -Raw | docker exec -i mysql_server mysql -uroot -prootpass emqx_db
   Get-Content -LiteralPath .\database\03_trazabilidad.sql -Raw | docker exec -i mysql_server mysql -uroot -prootpass emqx_db
   ```
   ```powershell
   pwsh -File .\scripts\backup_and_verify_emqx_db.ps1 -Mode Verify -SnapshotFile .\backups\<ARCHIVO_BASELINE>.json
   ```
   *(Ver detalles de recuperación ante fallos en [RESPALDO_Y_RECUPERACION_BD.md](RESPALDO_Y_RECUPERACION_BD.md)).*

3. **Restringir firewall LAN de MySQL únicamente a `IP_A` e `IP_C`** *(PowerShell como Administrador)*:
   ```powershell
   Copy-Item .\deploy\lan\.env.b.example .\deploy\lan\.env.b
   ```
   Edita `deploy/lan/.env.b` con `IP_A` e `IP_C`, y ejecuta:
   ```powershell
   pwsh -File .\deploy\lan\open_firewall_lan.ps1 -Role B
   ```

4. **Compartir por canal privado** hacia A y C las claves generadas en el `.env` de B: `EMQX_RO_DB_PASS` (para A), `MQTT_PASS_NODES` y `MQTT_PASS_BACKEND` (para C), y `MQTT_PASS_MOBILE` (para abrir el panel/APK).

---

### Paso 2 — Laptop A (EMQX)

1. Desde la raíz del repo, copiar y completar la plantilla de A:
   ```powershell
   Copy-Item .\deploy\lan\.env.a.example .\deploy\lan\.env.a
   ```
   En `deploy/lan/.env.a` configurar `DB_HOST=<IP_B>`, `DB_PORT=3307`, `DB_NAME=emqx_db`, `EMQX_RO_DB_USER=emqx_ro_user` y `EMQX_RO_DB_PASS`.

2. Abrir puertos MQTT en firewall *(PowerShell como Administrador)*:
   ```powershell
   pwsh -File .\deploy\lan\open_firewall_lan.ps1 -Role A
   ```

3. Iniciar EMQX y registrar autenticación/ACL contra el MySQL de B:
   ```powershell
   pwsh -File .\deploy\lan\start-a-emqx.ps1
   ```
   *(El script ejecuta `docker compose -f deploy/lan/docker-compose.a.yml --env-file deploy/lan/.env.a up -d` y parametriza `deploy/auth/configure_emqx_auth.ps1` hacia `<IP_B>:3307` sin requerir `docker exec` sobre B).*

---

### Paso 3 — Laptop C (Backend Python y Panel web)

1. Desde la raíz del repo, copiar y completar la plantilla de C:
   ```powershell
   Copy-Item .\deploy\lan\.env.c.example .\deploy\lan\.env.c
   ```
   En `deploy/lan/.env.c` configurar:
   - `BROKER_HOST=<IP_A>` y `BROKER_PORT=1883`
   - `DB_HOST=<IP_B>` y `DB_PORT=3307`
   - `MQTT_PASS_NODES` y `MQTT_PASS_BACKEND` (de B)
   - `SIMULATE_PHYSICAL_NODE=false`
   - `ENABLE_VIRTUAL_NODES=false` *(solo backend para prueba con ESP32 real; usar `true` únicamente si se desea simular nodos virtuales sin hardware)*
   - `PANEL_BROKER_WS_URL=ws://<IP_A>:8084/mqtt`

2. Abrir puerto del panel web (`8086`) *(PowerShell como Administrador)*:
   ```powershell
   pwsh -File .\deploy\lan\open_firewall_lan.ps1 -Role C
   ```

3. Iniciar backend y panel web:
   ```powershell
   pwsh -File .\deploy\lan\start-c-app.ps1
   ```

---

### Paso 4 — ESP32 (cliente MQTT de A)

- Mantener el mismo montaje y cableado (TS-300B en `GPIO 34`, DS18B20 en `GPIO 4`).
- En `firmware_esp32/config.h`:
  - `MQTT_BROKER_HOST`: `"<IP_A>"`
  - `MQTT_BROKER_PORT`: `1883`
  - `NODE_ORIGIN`: `"PHYSICAL_REAL"`
  - `MQTT_USER`: `"esp32_nodes"` y `MQTT_PASSWORD`: `MQTT_PASS_NODES` (de B).
- Compilar/cargar `firmware_esp32/firmware_esp32.ino` y abrir Monitor Serie a `115200` baudios.

---

## Verificaciones por tramo y demostración final

1. **A llega a MySQL de B:**
   - En A: `Test-NetConnection -ComputerName <IP_B> -Port 3307` (`TcpTestSucceeded : True`) y salida de `start-a-emqx.ps1` mostrando `password_based:mysql` y `authz:mysql` habilitados (`no_match: deny`).
2. **C llega a A y B:**
   - En C:
     ```powershell
     docker compose -f .\deploy\lan\docker-compose.c.yml --env-file .\deploy\lan\.env.c logs --tail 40 virtual_nodes
     ```
     Debe mostrar `[ESQUEMA OK]` y `Motor de Reglas Offline conectado a EMQX y suscrito a 'cistern/+/telemetry' (rc=0)`.
3. **Panel abierto desde C recibe telemetría desde A:**
   - Abrir `http://localhost:8086` (o `http://<IP_C>:8086`), ir a **Ajustes** y comprobar que la URL precargada es `ws://<IP_A>:8084/mqtt` (nunca `<IP_C>`), conectar con `mobile_monitor` y `MQTT_PASS_MOBILE`.
4. **Demostración final e inventario de evidencias:**
   - Seleccionar un `event_id` reciente del ESP32 y comprobar su coincidencia exacta en:
     1. Monitor Serie del ESP32 (`[PUBLICACION_OK] ... event_id=...`).
     2. Logs del backend en C (`[TELEMETRÍA PERSISTIDA] ... event_id=...`).
     3. Consulta SQL en B (`SELECT event_id, id_dispositivo, procedencia, temperatura, temperatura_raw, captured_at_utc, received_at_utc, inserted_at_utc, latency_comparable FROM v_trazabilidad_eventos LIMIT 10;`).
   - Guardar **una captura por laptop** (`A`, `B` y `C`) donde se distinga `ipconfig` + `docker compose ps`, más la captura del panel web mostrando la lectura y los logs/SQL del `event_id`.

---

## Volver al despliegue local en una sola laptop (sin borrar volúmenes)

1. En **C**:
   ```powershell
   docker compose -f .\deploy\lan\docker-compose.c.yml --env-file .\deploy\lan\.env.c down
   ```
2. En **A**:
   ```powershell
   docker compose -f .\deploy\lan\docker-compose.a.yml --env-file .\deploy\lan\.env.a down
   ```
3. En la laptop que operará en modo local (con su volumen `mysql_data` conservado):
   ```powershell
   pwsh -File .\scripts\start.ps1
   ```
   *(No usar `docker compose down -v` en ningún equipo para preservar `mysql_data` y `emqx_data`).*
