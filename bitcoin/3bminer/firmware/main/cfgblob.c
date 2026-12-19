// The settings blob without NVS (config.c stores it), so the host tests can check that settings survive a firmware with
// more or fewer fields
#include "config.h"
#include <string.h>
#include <stdio.h>
#define CFG_VER 1
void cfg_defaults(miner_cfg_t *c, const char *worker, bool mining) {
    memset(c, 0, sizeof *c);
    strcpy(c->pool, "solobtc.nmminer.com"); c->port = 3333; c->port2 = 3333; c->suggest = 0.001; strcpy(c->tz, "UTC0");
    snprintf(c->worker, sizeof c->worker, "%s", worker); c->mining = mining;
    c->pzlink = 2;   // a head on USB, when there is one, carries the puzzle's requests (faster: the TLS runs on the head), Wi-Fi off meanwhile
}
size_t cfg_to_blob(const miner_cfg_t *c, uint8_t *blob) {
    blob[0] = CFG_VER; blob[1] = 0; blob[2] = CFG_USED & 0xff; blob[3] = CFG_USED >> 8; memcpy(blob + CFG_HDR, c, CFG_USED);
    return CFG_HDR + CFG_USED;
}
// an older firmware's blob is shorter: its fields are taken, the newer ones keep the defaults; a newer firmware's is longer:
// the fields this one knows are taken. Every string ends inside its field, whatever the blob held
bool cfg_from_blob(const uint8_t *blob, size_t n, miner_cfg_t *c) {
    if (n < CFG_HDR || blob[0] != CFG_VER) return false;
    size_t len = blob[2] | blob[3] << 8; if (len > n - CFG_HDR) return false;
    memcpy(c, blob + CFG_HDR, len < CFG_USED ? len : CFG_USED);
    #define T(f) c->f[sizeof c->f - 1] = 0;
    T(ssid) T(pass) T(bssid) T(pool) T(wallet) T(worker) T(tz) T(ppass) T(pool2) T(ppass2) T(wallet2) T(name) T(pzaddr) T(pzurl)
    #undef T
    return true;
}
bool cfg_name_ok(const char *s) {
    size_t n = strlen(s); if (n < 1 || n > 31 || s[0] == '-' || s[n - 1] == '-') return false;
    for (; *s; s++) if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '-')) return false;
    return true;
}
