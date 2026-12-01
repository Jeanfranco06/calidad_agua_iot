# TurbiSense IoT

Monitoreo de temperatura y variaciones de la señal óptica del agua para apoyar la inspección, limpieza y mantenimiento preventivo de cisternas y tanques. La señal permite observar cambios asociados a partículas o sedimentos; el proyecto no determina potabilidad.

## Componentes

```text
ESP32 / nodos simulados -> EMQX (MQTT) -> Python -> MySQL
                              |
                              +-> panel web / app Android
```

El backend guarda las lecturas, registra comandos y aplica reglas de atención. Está integrado en `virtual_simulator/simulator.py`, junto con tres nodos virtuales de prueba. El sistema físico envía ADC, voltaje y temperatura; su turbidez permanece identificada como estimada mientras no exista calibración experimental.

## Estructura

| Ruta | Contenido |
| --- | --- |
| `database/` | Esquema de telemetría y migración del nodo físico. |
| `deploy/auth/` | Aprovisionamiento de usuarios y permisos MQTT mediante MySQL. |
| `scripts/` | Inicio, diagnóstico MQTT y acceso desde la red local. |
| `virtual_simulator/` | Backend Python y simulación de sensores, con Dockerfile. |
| `firmware_esp32/` | Firmware y plantilla de configuración del ESP32. |
| `docs/` | Guías de respaldo, puesta a punto, verificación física y despliegue LAN en tres laptops. |
| `mobile/` | Aplicación web y sus recursos estáticos. |
| `mobile-rn/` | Código React Native y proyectos nativos Android/iOS. |
| `.github/workflows/` | Compilación de la APK Android en GitHub Actions. |

## Iniciar en Windows

Requisitos: Docker Desktop en modo Linux, Docker Compose y PowerShell 7 (`pwsh`). Para esta entrega se utiliza una red Wi-Fi privada compartida por el PC, el teléfono y el ESP32.

Desde la raíz del repositorio, con Docker Desktop iniciado:

```powershell
pwsh -File .\scripts\start.ps1
```

El script conserva el `.env` existente, genera las contraseñas ausentes, inicia MySQL y EMQX, espera su disponibilidad, aplica la migración, configura autenticación y permisos y finalmente inicia el backend y el simulador. Para configurar EMQX crea una cuenta administrativa temporal y la retira al terminar; conserva la contraseña de consola existente. No borra los volúmenes de datos. En una instalación nueva, MySQL aplica primero `database/01_schema.sql` y después `database/02_esp32.sql` mediante los montajes de Compose.

Los nombres de usuario MQTT son los definidos por el aprovisionador (`esp32_nodes`, `backend_rules` y `mobile_monitor`). `.env.example` documenta las variables; el script de inicio genera `.env` automáticamente y sustituye los marcadores `CAMBIAR_POR_...` si se copió la plantilla.

| Servicio | Dirección desde el PC |
| --- | --- |
| Panel web | `http://localhost:8086` |
| MQTT WebSocket | `ws://localhost:8084/mqtt` |
| MQTT TCP (ESP32) | `localhost:1883` |
| Consola EMQX | `http://localhost:18084` |
| phpMyAdmin | `http://localhost:8080` |
| MySQL | `localhost:3307` |

Los valores iniciales de administración del laboratorio están definidos en Compose: EMQX `admin` / `public`; MySQL `root` / `rootpass` y cuenta de aplicación `emqx_user` / `emqx_pass`. Un volumen existente de EMQX puede conservar una contraseña de consola distinta. Esta configuración es para demostración en LAN privada; publicar en Internet requiere configurar TLS/WSS y cambiar esas credenciales.

### Conectar el teléfono

1. Ejecutar `ipconfig` en el PC y obtener la IPv4 del adaptador Wi-Fi.
2. Abrir `http://<IP-DEL-PC>:8086` desde el teléfono, o instalar la APK compilada.
3. En la app, introducir `ws://<IP-DEL-PC>:8084/mqtt`, usuario `mobile_monitor` y la clave `MQTT_PASS_MOBILE` del `.env` local.
4. Conectar. Los nodos virtuales permiten comprobar el flujo sin un ESP32 físico.

Si Windows bloquea las conexiones, ejecutar desde PowerShell con permisos de administrador:

```powershell
pwsh -File .\scripts\open_firewall.ps1
```

El script habilita únicamente los puertos de MQTT y del panel para la subred local en el perfil de red privado.

### Conectar el ESP32

Seguir el cableado de `firmware_esp32/README.md`. Para actualizar un montaje existente con las mejoras de trazabilidad de la Etapa 1, consultar [docs/PUESTA_A_PUNTO_ETAPA_1.md](docs/PUESTA_A_PUNTO_ETAPA_1.md). Para desplegar en tres laptops Windows separadas (MySQL en B, EMQX en A, backend/panel en C), seguir [docs/DESPLIEGUE_LAN_TRES_SERVIDORES.md](docs/DESPLIEGUE_LAN_TRES_SERVIDORES.md). Copiar `firmware_esp32/config.h.example` a `firmware_esp32/config.h`, completar Wi-Fi, IPv4 del PC, puerto TCP `1883`, usuario `esp32_nodes` y contraseña `MQTT_PASS_NODES` del `.env`. Compilar y cargar el sketch `firmware_esp32.ino` con Arduino IDE.

`SIMULATE_PHYSICAL_NODE=false` evita que un nodo simulado utilice el identificador del ESP32. Los tres nodos virtuales siguen funcionando. Para simular también el nodo físico durante una demostración sin hardware, establecer `SIMULATE_PHYSICAL_NODE=true` en `.env` y ejecutar de nuevo el inicio. No activar esa opción mientras se use un ESP32 con el mismo identificador.

## Compilar Android

La versión de Node requerida está en `mobile-rn/package.json` (22.11 o superior). El workflow utiliza Node 22 y Java 21. El proyecto Android configura SDK 36, Build Tools 36.0.0 y NDK 27.1.12297006; también se necesita Android SDK instalado y sus licencias aceptadas.

```powershell
cd mobile-rn
npm ci
cd android
.\gradlew.bat assembleRelease
```

La APK se genera en `mobile-rn/android/app/build/outputs/apk/release/app-release.apk`. Se firma con la clave debug local para la entrega académica. No requiere Metro para ejecutarse. Introducir la IP y la contraseña MQTT desde su pantalla de conexión.

También puede compilarse desde **Actions > Build React Native Android APK > Run workflow** en GitHub. Al finalizar, descargar el artefacto `agua-clara-react-native-apk`. El workflow se ejecuta además cuando se suben cambios de la app a `master`. Los APK generados no forman parte del código fuente versionado.

## Verificar y detener

```powershell
docker compose config --quiet
docker compose ps
docker compose logs --tail 50 virtual_nodes
```

La consola del backend debe mostrar recepción y persistencia de telemetría. Para revisar los registros en phpMyAdmin, consultar `emqx_db.telemetria` y `emqx_db.bitacora_ordenes_mqtt`.

Se conserva un diagnóstico funcional de permisos y recepción MQTT. Con Python y las dependencias de `virtual_simulator/requirements.txt` instaladas:

```powershell
python scripts/check_mqtt.py
```

Detener sin borrar datos:

```powershell
docker compose down
```

Después de un reinicio, utilizar `scripts/start.ps1` para volver a comprobar la configuración y arrancar todos los servicios. Evitar `docker compose down -v` si se desea conservar el histórico.

## Entrega

Entregar el código fuente versionado y, si se solicita, la APK recién compilada por separado. No incluir `.env`, `firmware_esp32/config.h`, dependencias, cachés ni compilaciones intermedias. La carpeta local `.local/` conserva material histórico y documentos personales, está ignorada por Git y queda fuera de la entrega. Las instrucciones de compilación se refieren al código; el inicio completo debe verificarse con Docker Desktop disponible.
