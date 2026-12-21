#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#if __has_include("sdkconfig.h")   // not in the host tests
#include "sdkconfig.h"
#endif
#if CONFIG_BOARD_NO_RADIO
#define CONFIG_BOARD_NO_RADIO_ON 1   // as a value (0/1) in C conditions
#else
#define CONFIG_BOARD_NO_RADIO_ON 0
#endif
// the core for the network, the page and the rest: core 1 on the two-core chips (core 0 hashes), the only one on the C3
#if CONFIG_FREERTOS_UNICORE
#define APP_CORE 0
#else
#define APP_CORE 1
#endif
// The settings, saved as one NVS blob (config.c). The blob says how many bytes of this struct it holds, and a firmware reads
// what is there and keeps its defaults for the rest. So a field is only ever ADDED, just above cfg_end, never moved,
// resized or removed: a change like that needs a new CFG_VER with its own conversion in cfg_from_blob()
typedef struct {
    char ssid[33], pass[65], bssid[18];
    char pool[64]; uint16_t port;
    char wallet[96], worker[32];
    double suggest;
    char tz[48];                  // POSIX TZ string for the board's clock, e.g. "CET-1CEST,M3.5.0,M10.5.0/3"; "" = UTC
    bool mining;                  // run the miner (a camera board can be a plain camera)
    // since 1.0.0
    char ppass[64];               // the pool's password (mining.authorize), "" = "x"
    char pool2[64]; uint16_t port2;   // the fallback pool, "" = none
    char ppass2[64];              // its password, "" = "x"
    double suggest2;              // its start difficulty, 0 = the main pool's
    char wallet2[96];             // its payout address, "" = the main one
    char name[32];                // the device name on the network (host name, Swarm), "" = 3BMiner-<MAC tail>
    uint8_t led;                  // the status LED: 0 = a blink on every accepted share, 1 = off (find-me blinks either way)
    // since 1.0.1
    uint8_t tls, tls2;            // the main / fallback pool over TLS (stratum+tls://), the certificate checked against the IDF root bundle
    // since 1.3.0
    uint8_t work;                 // what the board does while running: 0 = mine (stratum), 1 = search keys for puzzle.bumblebeam.org
    char pzaddr[96];              // the puzzle's payout address, "" = the mining wallet
    char pzurl[64];               // the puzzle pool, "" = https://puzzle.bumblebeam.org (a test server)
    // since 1.3.4
    uint8_t pzlink;               // the puzzle's way to its pool: 2 (default) = through a head on USB whenever one is there, the radio off while it answers; 1 = the head whenever it is there, Wi-Fi kept on; 0 = Wi-Fi, the head only while there is no Wi-Fi (link.h)
    char cfg_end[0];              // the end of the fields: new ones go above this line
} miner_cfg_t;
#define CFG_USED offsetof(miner_cfg_t, cfg_end)   // the bytes a blob holds: the fields, without the struct's tail padding
#define CFG_HDR 4                                 // blob header: version, 0, length (2 bytes, little-endian)
extern miner_cfg_t g_cfg;
void config_load(void);
bool config_save(void);
// the parts without NVS (cfgblob.c, host-tested)
void cfg_defaults(miner_cfg_t *c, const char *worker, bool mining);
size_t cfg_to_blob(const miner_cfg_t *c, uint8_t *blob);                      // blob: CFG_HDR + CFG_USED bytes; its length
bool cfg_from_blob(const uint8_t *blob, size_t n, miner_cfg_t *c);             // over the defaults in *c; false = not ours
// a device name the network takes as a host name: 1..31 of a-z, 0-9 and '-', not starting or ending with '-'
bool cfg_name_ok(const char *s);
