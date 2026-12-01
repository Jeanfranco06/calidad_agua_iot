#ifndef NTP_HELPER_H
#define NTP_HELPER_H

#include <Arduino.h>
#include <stdint.h>
#include <time.h>

void initNtp();
bool isNtpSynced();
unsigned long getUnixEpoch();
bool getUtcTimestampMs(uint64_t* outEpochMs, char* outIsoUtc, size_t isoLen);
uint64_t getUptimeMs();

#endif // NTP_HELPER_H
