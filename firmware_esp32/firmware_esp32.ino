// =============================================================================
// PROYECTO UNIVERSITARIO: MONITOREO Y PREDICCIÓN DE TURBIDEZ EN CISTERNAS UNT
// FIRMWARE NODO FÍSICO REAL ESP32 DEVKIT V1
// Arquitectura: FreeRTOS / Arduino C++
// Sensores: Turbidez TS-300B (GPIO 34) + Temperatura DS18B20 (GPIO 4)
// Comunicación: Wi-Fi STA -> MQTT (Broker EMQX) -> Backend / MySQL
// =============================================================================

#include <WiFi.h>
#include <PubSubClient.h>
#include <esp_system.h>
#include <math.h>
#include "config.h"
#include "sensors.h"
#include "ntp_helper.h"

// -------------------------------------------------------------
// OBJETOS Y VARIABLES GLOBALES
// -------------------------------------------------------------
static WiFiClient espWifiClient;
static PubSubClient mqttClient(espWifiClient);

static unsigned long lastTelemetryMillis = 0;
static unsigned long lastWifiRetryMillis = 0;
static unsigned long lastMqttRetryMillis = 0;

static int currentIntervalSec = DEFAULT_INTERVAL_SEC;
static bool nodeInStandby = false;

// Trazabilidad por arranque y contadores separados (adquisición / intento / resultado local)
static char bootId[17] = {0};
static uint32_t eventSequence = 0;
static uint32_t publishAttempts = 0;
static uint32_t publishAccepted = 0;
static uint32_t publishRejected = 0;
static uint32_t publishSkippedOffline = 0;

static const uint16_t MQTT_PACKET_BUFFER_BYTES = 1024;
static const size_t JSON_PAYLOAD_BUFFER_BYTES = 896;

// -------------------------------------------------------------
// MANEJO DE COMANDOS ENTRANTES MQTT (cistern/<dev_id>/commands)
// -------------------------------------------------------------
void onMqttCommandReceived(char* topic, byte* payload, unsigned int length) {
    char message[256];
    if (length >= sizeof(message)) {
        length = sizeof(message) - 1;
    }
    memcpy(message, payload, length);
    message[length] = '\0';

    Serial.printf("[MQTT RX] Comando recibido en topico [%s]: %s\n", topic, message);

    // Detección de comando "set_sampling_rate"
    char* ratePtr = strstr(message, "\"set_sampling_rate\":");
    if (ratePtr) {
        int newRate = atoi(ratePtr + 20);
        if (newRate >= MIN_INTERVAL_SEC && newRate <= MAX_INTERVAL_SEC) {
            currentIntervalSec = newRate;
            Serial.printf("[CONTROL] Frecuencia de muestreo actualizada dinamicamente a %d s\n", currentIntervalSec);
        }
    }

    // Detección de órdenes de acción ("STANDBY", "RESUME", "INTENSIVE_SAMPLING")
    if (strstr(message, "\"STANDBY\"")) {
        nodeInStandby = true;
        currentIntervalSec = 10; // Modo reposo / diagnóstico a 10s en vez de apagar
        Serial.println("[CONTROL] Directiva STANDBY recibida. Ajustando a modo reposo y diagnóstico (10 s).");
    } else if (strstr(message, "\"RESUME\"")) {
        nodeInStandby = false;
        currentIntervalSec = DEFAULT_INTERVAL_SEC;
        Serial.println("[CONTROL] Nodo REACTIVADO a régimen nominal de muestreo.");
    }
}

// -------------------------------------------------------------
// GESTIÓN NO BLOQUEANTE DE CONEXIÓN WI-FI
// -------------------------------------------------------------
void checkWifiConnection() {
    if (WiFi.status() == WL_CONNECTED) {
        return;
    }

    unsigned long now = millis();
    if (now - lastWifiRetryMillis >= WIFI_RECONNECT_MS) {
        lastWifiRetryMillis = now;
        Serial.printf("[WIFI] Conectando a red: %s ...\n", WIFI_SSID);
        WiFi.disconnect();
        WiFi.mode(WIFI_STA);
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
}

// -------------------------------------------------------------
// GESTIÓN NO BLOQUEANTE DE CONEXIÓN MQTT
// -------------------------------------------------------------
void checkMqttConnection() {
    if (WiFi.status() != WL_CONNECTED) {
        return; // Requiere Wi-Fi activo
    }

    if (mqttClient.connected()) {
        return;
    }

    unsigned long now = millis();
    if (now - lastMqttRetryMillis >= 5000) {
        lastMqttRetryMillis = now;
        Serial.printf("[MQTT] Intentando conexion al broker %s:%d (Client ID: %s)...\n",
                      MQTT_BROKER_HOST, MQTT_BROKER_PORT, MQTT_CLIENT_ID);

        bool connected = false;
        if (strlen(MQTT_USER) > 0) {
            connected = mqttClient.connect(MQTT_CLIENT_ID, MQTT_USER, MQTT_PASSWORD);
        } else {
            connected = mqttClient.connect(MQTT_CLIENT_ID);
        }

        if (connected) {
            Serial.println("[MQTT] Conectado exitosamente al broker EMQX.");
            mqttClient.subscribe(TOPIC_COMMANDS, 1);
            Serial.printf("[MQTT] Suscrito a ordenes en: %s\n", TOPIC_COMMANDS);
        } else {
            Serial.printf("[MQTT] Fallo de conexion. Codigo de error rc=%d\n", mqttClient.state());
            Serial.println("  (rc=-2: Broker inalcanzable; rc=4/5: Credenciales no autorizadas)");
        }
    }
}

// -------------------------------------------------------------
// ADQUISICIÓN Y ENVÍO DE TELEMETRÍA CIBERFÍSICA TRAZABLE
// -------------------------------------------------------------
void publishTelemetry() {
    // El contador aumenta exactamente una vez por cada ciclo de adquisición programado.
    eventSequence++;

    SensorData sensors = readSensors();
    uint64_t uptimeMs = getUptimeMs();
    uint64_t capturedEpochMs = 0;
    uint64_t syncAgeMs = 0;
    ClockSyncState syncState = CLOCK_UNSYNCED;
    char capturedIsoUtc[32] = {0};
    bool ntpSynced = getUtcTimestampMs(&capturedEpochMs, capturedIsoUtc, sizeof(capturedIsoUtc), &syncState, &syncAgeMs);

    char eventId[96];
    snprintf(eventId, sizeof(eventId), "%s:%s:%lu",
             DEVICE_ID, bootId, (unsigned long)eventSequence);

    char tempStr[16];
    if (sensors.temp_valid && isfinite(sensors.temperature_c)) {
        snprintf(tempStr, sizeof(tempStr), "%.2f", sensors.temperature_c);
    } else {
        snprintf(tempStr, sizeof(tempStr), "null");
    }

    char tempRawStr[16];
    if (isfinite(sensors.temperature_c)) {
        snprintf(tempRawStr, sizeof(tempRawStr), "%.2f", sensors.temperature_c);
    } else {
        snprintf(tempRawStr, sizeof(tempRawStr), "null");
    }

    char epochSecStr[24];
    char epochMsStr[28];
    char isoUtcJson[40];
    char syncAgeStr[24];
    const char* syncStatus = clockSyncStateName(syncState);
    bool hasConfirmedOrStaleTime = (syncState == CLOCK_NTP_SYNCED || syncState == CLOCK_NTP_STALE) && (capturedEpochMs > 0);
    if (hasConfirmedOrStaleTime) {
        snprintf(epochSecStr, sizeof(epochSecStr), "%lu", (unsigned long)(capturedEpochMs / 1000ULL));
        snprintf(epochMsStr, sizeof(epochMsStr), "%llu", (unsigned long long)capturedEpochMs);
        snprintf(isoUtcJson, sizeof(isoUtcJson), "\"%s\"", capturedIsoUtc);
        snprintf(syncAgeStr, sizeof(syncAgeStr), "%llu", (unsigned long long)syncAgeMs);
    } else {
        snprintf(epochSecStr, sizeof(epochSecStr), "null");
        snprintf(epochMsStr, sizeof(epochMsStr), "null");
        snprintf(isoUtcJson, sizeof(isoUtcJson), "null");
        snprintf(syncAgeStr, sizeof(syncAgeStr), "null");
    }

    Serial.printf(
        "[ADQUISICION] event_id=%s seq=%lu uptime_ms=%llu ntp=%s sync_age_ms=%s utc=%s adc=%d v_pin=%.3f temp_raw=%s temp_valid=%s salud=%s\n",
        eventId,
        (unsigned long)eventSequence,
        (unsigned long long)uptimeMs,
        syncStatus,
        syncAgeStr,
        hasConfirmedOrStaleTime ? capturedIsoUtc : syncStatus,
        sensors.raw_adc,
        sensors.pin_voltage_v,
        tempRawStr,
        sensors.temp_valid ? "true" : "false",
        sensors.hardware_health
    );

    if (!mqttClient.connected()) {
        publishSkippedOffline++;
        Serial.printf(
            "[PUBLICACION_OMITIDA_OFFLINE] event_id=%s acq=%lu att=%lu ok=%lu fail=%lu skip_offline=%lu\n",
            eventId,
            (unsigned long)eventSequence,
            (unsigned long)publishAttempts,
            (unsigned long)publishAccepted,
            (unsigned long)publishRejected,
            (unsigned long)publishSkippedOffline
        );
        return;
    }

    // Construcción del payload JSON con trazabilidad y rigor científico:
    // turbidity_ntu es estrictamente NULL al no contar con curva nefelométrica certificada.
    char jsonBuffer[JSON_PAYLOAD_BUFFER_BYTES];
    int written = snprintf(jsonBuffer, sizeof(jsonBuffer),
        "{"
          "\"schema_version\":2,"
          "\"device_id\":\"%s\","
          "\"boot_id\":\"%s\","
          "\"sequence\":%lu,"
          "\"event_id\":\"%s\","
          "\"location\":\"%s\","
          "\"origin\":\"%s\","
          "\"timestamp\":%s,"
          "\"timestamp_synced\":%s,"
          "\"captured_at_utc_ms\":%s,"
          "\"captured_at_utc\":%s,"
          "\"uptime_ms\":%llu,"
          "\"clock_sync_status\":\"%s\","
          "\"ntp_sync_age_ms\":%s,"
          "\"clock_offset_ms\":null,"
          "\"hardware_health\":\"%s\","
          "\"metrics\":{"
            "\"turbidity_ntu\":null,"
            "\"turbidity_estimated_ntu\":%.2f,"
            "\"turbidity_calibrated\":false,"
            "\"temperature_c\":%s,"
            "\"temperature_raw_c\":%s,"
            "\"temperature_valid\":%s,"
            "\"pin_voltage_v\":%.3f,"
            "\"sensor_voltage_v\":%.3f,"
            "\"adc_raw\":%d"
          "}"
        "}",
        DEVICE_ID,
        bootId,
        (unsigned long)eventSequence,
        eventId,
        DEVICE_LOCATION,
        NODE_ORIGIN,
        epochSecStr,
        ntpSynced ? "true" : "false",
        epochMsStr,
        isoUtcJson,
        (unsigned long long)uptimeMs,
        syncStatus,
        syncAgeStr,
        sensors.hardware_health,
        sensors.turbidity_estimated_ntu,
        tempStr,
        tempRawStr,
        sensors.temp_valid ? "true" : "false",
        sensors.pin_voltage_v,
        sensors.sensor_voltage_v,
        sensors.raw_adc
    );

    if (written < 0 || (size_t)written >= sizeof(jsonBuffer)) {
        publishRejected++;
        Serial.printf("[PUBLICACION_ERROR] Payload JSON truncado (%d bytes >= %u). event_id=%s\n",
                      written, (unsigned)sizeof(jsonBuffer), eventId);
        return;
    }

    publishAttempts++;
    bool ok = mqttClient.publish(TOPIC_TELEMETRY, jsonBuffer, false);

    if (ok) {
        publishAccepted++;
        Serial.printf("[PUBLICACION_OK] topico=%s event_id=%s bytes=%d qos=0 acq=%lu att=%lu ok=%lu fail=%lu skip=%lu\n",
                      TOPIC_TELEMETRY, eventId, written,
                      (unsigned long)eventSequence,
                      (unsigned long)publishAttempts,
                      (unsigned long)publishAccepted,
                      (unsigned long)publishRejected,
                      (unsigned long)publishSkippedOffline);
    } else {
        publishRejected++;
        Serial.printf("[PUBLICACION_ERROR] Fallo local PubSubClient (state=%d, bytes=%d, buf=%u) event_id=%s acq=%lu att=%lu ok=%lu fail=%lu skip=%lu\n",
                      mqttClient.state(), written, (unsigned)MQTT_PACKET_BUFFER_BYTES, eventId,
                      (unsigned long)eventSequence,
                      (unsigned long)publishAttempts,
                      (unsigned long)publishAccepted,
                      (unsigned long)publishRejected,
                      (unsigned long)publishSkippedOffline);
    }
}

// -------------------------------------------------------------
// SETUP
// -------------------------------------------------------------
void setup() {
    Serial.begin(115200);
    delay(1500);

    Serial.println("\n========================================================");
    Serial.println("   SISTEMA IOT DE CALIDAD DE AGUA - TANQUE RESIDENCIAL   ");
    Serial.println("   Monitoreo Ciberfisico en Tiempo Real (ESP32)          ");
    Serial.println("========================================================");

    // Inicialización de hardware y sensores
    initSensors();

    // Inicialización de conexión Wi-Fi (no bloqueante; también habilita RNG hardware)
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    Serial.printf("[INICIO] Conectando a Wi-Fi: %s ...\n", WIFI_SSID);

    // Identificador de arranque de 64 bits (evita colisiones de secuencia tras reinicios)
    uint32_t r1 = esp_random();
    uint32_t r2 = esp_random();
    snprintf(bootId, sizeof(bootId), "%08lx%08lx", (unsigned long)r1, (unsigned long)r2);
    Serial.printf("[INICIO] Boot ID unico: %s | Buffer MQTT: %u bytes | Buffer JSON: %u bytes\n",
                  bootId, (unsigned)MQTT_PACKET_BUFFER_BYTES, (unsigned)JSON_PAYLOAD_BUFFER_BYTES);

    // Configuración del cliente MQTT
    mqttClient.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
    mqttClient.setCallback(onMqttCommandReceived);
    mqttClient.setBufferSize(MQTT_PACKET_BUFFER_BYTES);

    // Iniciar servicio NTP para marcas temporales UTC
    initNtp();
}

// -------------------------------------------------------------
// LOOP PRINCIPAL
// -------------------------------------------------------------
void loop() {
    // 1. Mantener conectividad de red y mensajería
    checkWifiConnection();
    checkMqttConnection();
    mqttClient.loop();

    // 2. Transmisión periódica según frecuencia configurada
    unsigned long now = millis();
    if (now - lastTelemetryMillis >= (unsigned long)(currentIntervalSec * 1000)) {
        lastTelemetryMillis = now;
        publishTelemetry();
    }
}
