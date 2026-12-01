#include "ntp_helper.h"
#include "config.h"
#include <sys/time.h>
#include <esp_timer.h>
#include <esp_sntp.h>

#ifndef NTP_SYNC_MAX_AGE_MS
#define NTP_SYNC_MAX_AGE_MS 3600000ULL
#endif

static bool ntp_started = false;
static const time_t MIN_VALID_EPOCH_SEC = 1704067200L; // 2024-01-01T00:00:00Z

// Confirmación explícita de SNTP en el arranque actual (diferenciada de fecha meramente plausible)
static volatile bool sntp_sync_confirmed = false;
static volatile uint64_t last_sntp_sync_uptime_ms = 0;

static void onSntpTimeSync(struct timeval* tv) {
    (void)tv;
    last_sntp_sync_uptime_ms = (uint64_t)(esp_timer_get_time() / 1000ULL);
    sntp_sync_confirmed = true;
}

void initNtp() {
    if (!ntp_started) {
        sntp_set_time_sync_notification_cb(onSntpTimeSync);
        configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER_1, NTP_SERVER_2);
        ntp_started = true;
        Serial.println("[NTP] Cliente SNTP configurado con confirmacion de callback (intercambio UTC).");
    }
}

uint64_t getUptimeMs() {
    return (uint64_t)(esp_timer_get_time() / 1000ULL);
}

ClockSyncState getClockSyncState(uint64_t* outSyncAgeMs) {
    struct timeval tv;
    if (gettimeofday(&tv, nullptr) != 0 || tv.tv_sec <= MIN_VALID_EPOCH_SEC) {
        if (outSyncAgeMs) *outSyncAgeMs = 0;
        return CLOCK_UNSYNCED;
    }

    // Fecha plausible (> 2024) sin callback SNTP confirmado en este arranque
    if (!sntp_sync_confirmed) {
        if (outSyncAgeMs) *outSyncAgeMs = 0;
        return CLOCK_PLAUSIBLE_UNCONFIRMED;
    }

    uint64_t nowUptime = getUptimeMs();
    uint64_t ageMs = (nowUptime >= last_sntp_sync_uptime_ms) ? (nowUptime - last_sntp_sync_uptime_ms) : 0ULL;
    if (outSyncAgeMs) {
        *outSyncAgeMs = ageMs;
    }

    // Vigencia: tras perder Wi-Fi/NTP, el reloj sigue avanzando por cristal interno;
    // al superar NTP_SYNC_MAX_AGE_MS pasa a NTP_STALE para invalidar comparaciones de latencia.
    if (ageMs > (uint64_t)NTP_SYNC_MAX_AGE_MS) {
        return CLOCK_NTP_STALE;
    }
    return CLOCK_NTP_SYNCED;
}

const char* clockSyncStateName(ClockSyncState state) {
    switch (state) {
        case CLOCK_NTP_SYNCED: return "NTP_SYNCED";
        case CLOCK_NTP_STALE: return "NTP_STALE";
        case CLOCK_PLAUSIBLE_UNCONFIRMED: return "PLAUSIBLE_UNCONFIRMED";
        default: return "UNSYNCED";
    }
}

bool isNtpSynced() {
    return getClockSyncState(nullptr) == CLOCK_NTP_SYNCED;
}

unsigned long getUnixEpoch() {
    if (!isNtpSynced()) {
        return 0;
    }
    time_t now = time(nullptr);
    return (now > MIN_VALID_EPOCH_SEC) ? (unsigned long)now : 0;
}

bool getUtcTimestampMs(
    uint64_t* outEpochMs,
    char* outIsoUtc,
    size_t isoLen,
    ClockSyncState* outState,
    uint64_t* outSyncAgeMs
) {
    uint64_t ageMs = 0;
    ClockSyncState state = getClockSyncState(&ageMs);
    if (outState) *outState = state;
    if (outSyncAgeMs) *outSyncAgeMs = ageMs;

    struct timeval tv;
    if (gettimeofday(&tv, nullptr) != 0 || tv.tv_sec <= MIN_VALID_EPOCH_SEC ||
        (state != CLOCK_NTP_SYNCED && state != CLOCK_NTP_STALE)) {
        if (outEpochMs) *outEpochMs = 0;
        if (outIsoUtc && isoLen > 0) outIsoUtc[0] = '\0';
        return false;
    }

    uint64_t ms = (uint64_t)tv.tv_sec * 1000ULL + (uint64_t)(tv.tv_usec / 1000L);
    if (outEpochMs) {
        *outEpochMs = ms;
    }

    if (outIsoUtc && isoLen >= 25) {
        struct tm tmUtc;
        gmtime_r(&tv.tv_sec, &tmUtc);
        snprintf(outIsoUtc, isoLen, "%04d-%02d-%02dT%02d:%02d:%02d.%03ldZ",
                 tmUtc.tm_year + 1900,
                 tmUtc.tm_mon + 1,
                 tmUtc.tm_mday,
                 tmUtc.tm_hour,
                 tmUtc.tm_min,
                 tmUtc.tm_sec,
                 (long)(tv.tv_usec / 1000L));
    }
    return (state == CLOCK_NTP_SYNCED);
}
