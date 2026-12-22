#pragma once
#include <stdbool.h>
void wifi_start(void);
bool wifi_connected(void);
bool wifi_ap_active(void);              // the set-up network (3BMiner-xxxxxx) is open
// the radio off while a head on USB carries the puzzle's requests (link.c, setting pzlink 2), and on again; not kept
// over a restart (a board always starts with Wi-Fi on)
void wifi_pause(bool off);
bool wifi_paused(void);
#include <stdint.h>
// 32 bytes the RNG gave while the radio was still on (true random then), taken at the last radio-off, and that radio-off's
// number (from 1): false while the radio has not been turned off since start (the RNG is true random itself then).
// puzzle.c keys the seal's random numbers with them while the radio is off
bool wifi_noise(uint8_t out[32], uint32_t *gen);
extern volatile int64_t g_ntp_sync;      // the board clock's last NTP sync (Unix seconds), 0 = never
extern const char *volatile g_ntp_server;   // the time server that set the clock last
int wifi_rssi(void);
const char *wifi_ip(void);
const char *wifi_hostname(void);   // the board's name on the network: the device name from the settings, else 3BMiner-<MAC tail>
