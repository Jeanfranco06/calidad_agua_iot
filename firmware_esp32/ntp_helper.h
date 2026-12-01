#ifndef NTP_HELPER_H
#define NTP_HELPER_H

#include <Arduino.h>
#include <stdint.h>
#include <time.h>

enum ClockSyncState {
    CLOCK_UNSYNCED = 0,
    CLOCK_PLAUSIBLE_UNCONFIRMED = 1,
    CLOCK_NTP_SYNCED = 2,
    CLOCK_NTP_STALE = 3
};

void initNtp();
ClockSyncState getClockSyncState(uint64_t* outSyncAgeMs);
const char* clockSyncStateName(ClockSyncState state);
bool isNtpSynced();
unsigned long getUnixEpoch();
bool getUtcTimestampMs(uint64_t* outEpochMs, char* outIsoUtc, size_t isoLen, ClockSyncState* outState, uint64_t* outSyncAgeMs);
uint64_t getUptimeMs();

#endif // NTP_HELPER_H
