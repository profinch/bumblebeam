#include "config.h"
// No Wi-Fi or payout defaults are compiled in (an image stays free of anybody's password): a new board comes up as its
// own access point (wifi.c) and is set up from its page. The blob's format: cfgblob.c
#include "nvs_flash.h"
#include "nvs.h"
#include <string.h>
#include <stdlib.h>
#include "sdkconfig.h"
miner_cfg_t g_cfg;
#ifdef CONFIG_BOARD_MINING_DEFAULT
#define MINE_DEF true
#else
#define MINE_DEF false
#endif
static void config_load_nvs(void);
static void gets_(nvs_handle_t h, const char *k, char *dst, size_t n) { size_t l = n; nvs_get_str(h, k, dst, &l); }   // left as it was when missing or too long
void config_load(void) {
    cfg_defaults(&g_cfg, CONFIG_BOARD_DEFAULT_WORKER, MINE_DEF);
    config_load_nvs();
#if CONFIG_BOARD_NO_RADIO
    g_cfg.work = 1; g_cfg.mining = true;   // no radio: the puzzle search through a head is all it can do, and it has no page to start it from
#endif
}
static void config_load_nvs(void) {
    nvs_handle_t h; if (nvs_open("miner", NVS_READONLY, &h) != ESP_OK) return;
    size_t n = 0; uint8_t *b = NULL;
    if (nvs_get_blob(h, "cfg", NULL, &n) == ESP_OK && n && (b = malloc(n)) && nvs_get_blob(h, "cfg", b, &n) == ESP_OK && cfg_from_blob(b, n, &g_cfg)) { free(b); nvs_close(h); return; }
    free(b);
    // before 1.0: one key per setting
    gets_(h, "ssid", g_cfg.ssid, sizeof g_cfg.ssid); gets_(h, "pass", g_cfg.pass, sizeof g_cfg.pass); gets_(h, "bssid", g_cfg.bssid, sizeof g_cfg.bssid);
    gets_(h, "pool", g_cfg.pool, sizeof g_cfg.pool); gets_(h, "wallet", g_cfg.wallet, sizeof g_cfg.wallet); gets_(h, "worker", g_cfg.worker, sizeof g_cfg.worker);
    gets_(h, "tz", g_cfg.tz, sizeof g_cfg.tz); nvs_get_u16(h, "port", &g_cfg.port);
    char sd[16] = ""; gets_(h, "suggest", sd, sizeof sd); if (sd[0]) g_cfg.suggest = atof(sd);
    uint8_t mine; if (nvs_get_u8(h, "mine", &mine) == ESP_OK) g_cfg.mining = mine;
    nvs_close(h);
}
// the settings as one blob: NVS writes a blob as a single entry, so a power cut or a full NVS leaves either the old settings
// or the new ones, never half of each (separate keys are each written at once; nvs_commit cannot undo them)
bool config_save(void) {
    nvs_handle_t h; if (nvs_open("miner", NVS_READWRITE, &h) != ESP_OK) return false;
    uint8_t *b = malloc(CFG_HDR + CFG_USED); if (!b) { nvs_close(h); return false; }
    esp_err_t e = nvs_set_blob(h, "cfg", b, cfg_to_blob(&g_cfg, b)); if (!e) e = nvs_commit(h);
    free(b); nvs_close(h); return e == ESP_OK;
}
