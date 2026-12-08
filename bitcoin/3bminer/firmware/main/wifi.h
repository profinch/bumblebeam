#pragma once
#include <stdbool.h>
void wifi_start(void);
bool wifi_connected(void);
bool wifi_ap_active(void);              // the set-up network (3BMiner-xxxxxx) is open
#include <stdint.h>
extern volatile int64_t g_ntp_sync;      // the board clock's last NTP sync (Unix seconds), 0 = never
extern const char *volatile g_ntp_server;   // the time server that set the clock last
int wifi_rssi(void);
const char *wifi_ip(void);
const char *wifi_hostname(void);   // the board's name on the network: the device name from the settings, else 3BMiner-<MAC tail>
