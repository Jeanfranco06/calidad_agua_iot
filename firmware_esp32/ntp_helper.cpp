#include "ntp_helper.h"
#include "config.h"
#include <sys/time.h>
#include <esp_timer.h>

static bool ntp_started = false;
static const time_t MIN_VALID_EPOCH_SEC = 1704067200L; // 2024-01-01T00:00:00Z

void initNtp() {
    if (!ntp_started) {
        configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER_1, NTP_SERVER_2);
        ntp_started = true;
        Serial.println("[NTP] Cliente SNTP configurado e iniciado (intercambio en UTC).");
    }
}

bool isNtpSynced() {
    time_t now = time(nullptr);
    return (now > MIN_VALID_EPOCH_SEC);
}

unsigned long getUnixEpoch() {
    time_t now = time(nullptr);
    if (now > MIN_VALID_EPOCH_SEC) {
        return (unsigned long)now;
    }
    return 0;
}

bool getUtcTimestampMs(uint64_t* outEpochMs, char* outIsoUtc, size_t isoLen) {
    struct timeval tv;
    if (gettimeofday(&tv, nullptr) != 0 || tv.tv_sec <= MIN_VALID_EPOCH_SEC) {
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
    return true;
}

uint64_t getUptimeMs() {
    return (uint64_t)(esp_timer_get_time() / 1000ULL);
}
