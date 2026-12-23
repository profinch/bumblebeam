#include "nvs_flash.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "config.h"
#include "wifi.h"
#include "stratum.h"
#include "miner.h"
#include "web.h"
#include "camera.h"
#include "camcsi.h"
#include "version.h"
#include "history.h"
#include "puzzle.h"
#include "link.h"
#include "head.h"
#include <stdlib.h>
#include <time.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "esp_attr.h"
#include "lwip/sockets.h"
#include "swarm.h"
#include "led.h"
#include "logbuf.h"
#include "chiptemp.h"
#include <math.h>
#ifdef CONFIG_BOARD_HAS_DISPLAY
#include "display.h"
#endif
#include <string.h>
static const char *TAG = "main";
#if CONFIG_PUZZLE
#define PZ_LINK_UP() link_up()
#else
#define PZ_LINK_UP() false
#endif
// Why the firmware restarted itself, kept in RTC memory across that restart (not across power): shown in /api/system/info
static RTC_NOINIT_ATTR char s_why[32]; static RTC_NOINIT_ATTR uint32_t s_why_magic;
static char s_last_why[32];
const char *main_restart_why(void) { return s_last_why; }
static void restart_because(const char *why) { ESP_LOGE(TAG, "restarting: %s", why); puzzle_keep_find(); strncpy(s_why, why, sizeof s_why - 1); s_why[sizeof s_why - 1] = 0; s_why_magic = 0x3B3B3B3B; vTaskDelay(pdMS_TO_TICKS(200)); esp_restart(); }
// the web server answers its own /alive over loopback within 3 s (an OTA or an engine check holds it longer, hence 5 misses in a row)
static bool web_alive(void) {
#if CONFIG_BOARD_NO_RADIO
    return true;   // no web server there (below): nothing to check, and no network stack linked in to check it with
#else
    int s = socket(AF_INET, SOCK_STREAM, 0); if (s < 0) return false;
    struct timeval tv = { .tv_sec = 3 }; setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv); setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(80), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    bool ok = false; char b[16];
    if (connect(s, (struct sockaddr *)&a, sizeof a) == 0) { const char q[] = "GET /probe HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"; ok = send(s, q, sizeof q - 1, 0) == sizeof q - 1 && recv(s, b, sizeof b, 0) > 0; }
    close(s); return ok;
#endif
}
void app_main(void) {
    // under the task watchdog (60 s) from the first line: a new image that hangs while starting restarts, and the bootloader
    // takes the previous one back, instead of hanging unconfirmed until someone pulls the plug
    esp_task_wdt_add(NULL);
    logbuf_start();   // from the first line: /api/logs (or the head's /api/head/log for a board on its hub) shows the start too
    if (s_why_magic == 0x3B3B3B3B) { memcpy(s_last_why, s_why, sizeof s_last_why); s_last_why[sizeof s_last_why - 1] = 0; ESP_LOGW(TAG, "restarted itself: %s", s_last_why); } s_why_magic = 0;
    esp_err_t e = nvs_flash_init(); if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }
    config_load();
    setenv("TZ", g_cfg.tz[0] ? g_cfg.tz : "UTC0", 1); tzset();   // the board's clock (NTP) in the chosen time zone
    ESP_LOGI(TAG, "3BMiner %s on %s: pool %s:%u wallet %s", FW_VERSION, CONFIG_BOARD_ID, g_cfg.pool, g_cfg.port, g_cfg.wallet);
    led_start(); wifi_start();
#if !CONFIG_BOARD_NO_RADIO
    web_start();   // a board with no radio has nobody to serve: no page, no server (the linker drops them)
#endif
#ifdef CONFIG_BOARD_HAS_CAMERA
    camera_start();   // core 1 (main task affinity): its grab task and ISR stay off the mining core
#endif
    camcsi_start();   // a CSI camera looked for once (camcsi.h), before the link answers the head's hello with it
#if CONFIG_PUZZLE
    const bool pz = g_cfg.mining && g_cfg.work == 1;
    if (pz) { link_start(); puzzle_start(); }   // puzzle mode: both cores search keys, no stratum; the pool through Wi-Fi or a head on USB (link.h)
    else puzzle_send_pending();   // a find of puzzle mode not yet with its pool goes on being sent, whatever the work now
#else
    const bool pz = false;
#endif
#if !CONFIG_BOARD_NO_RADIO   // no radio: puzzle mode always (config.c), no stratum or miner to link in
    if (!pz) { if (g_cfg.mining) { stratum_start(); miner_start(); history_start(); } else ESP_LOGW(TAG, "mining is off (settings: mining=true to start)"); }
#endif
#if !CONFIG_BOARD_NO_RADIO
    swarm_start();   // the boards on the network finding each other: none to find without one
#endif
    head_start();   // the P4: boards on its USB hub reach their pool through it (head.h), whatever this board's own work
#ifdef CONFIG_BOARD_HAS_DISPLAY
    display_start();   // core 1, once a second; the mempool data for its pages too
#endif
    const esp_partition_t *run = esp_ota_get_running_partition(); ESP_LOGI(TAG, "running from %s", run ? run->label : "?");
    esp_ota_img_states_t st; bool trial = run && esp_ota_get_state_partition(run, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY;   // a new image, not yet kept
    // health, every 30 s: this loop itself under the task watchdog (2 min), Wi-Fi back within 5 min, the web server answering.
    // A board that loses one of them restarts and says why, instead of mining on unreachable until someone pulls the plug.
    int64_t wifi_ok = esp_timer_get_time(); int web_miss = 0;
#if CONFIG_BOARD_NO_RADIO   // no web server, no stratum: nothing asks for a restart, no mining totals to save
#define RESTART_ASKED false
#define HISTORY_SAVE()
#else
#define RESTART_ASKED web_restart_asked
#define HISTORY_SAVE() history_save()
#endif
    for (int first = 1;; first = 0) {
        for (int w = first || trial ? 5 : 30; w-- > 0 && !RESTART_ASKED;) vTaskDelay(pdMS_TO_TICKS(1000));
        if (RESTART_ASKED) { esp_task_wdt_reset(); vTaskDelay(pdMS_TO_TICKS(600)); puzzle_before_restart(5000); restart_because("asked for (low memory)"); }
        esp_task_wdt_reset(); HISTORY_SAVE();   // the first look early, a new image every 5 s: kept within seconds
        int64_t now = esp_timer_get_time();
        // with the set-up network open the board waits for its own (and for whoever is setting it up), no restarts; a new
        // image does not: one that cannot reach the saved network in 5 min restarts, which takes the previous one back
        // a head on USB carries the puzzle's requests (link.h): no Wi-Fi needed then, except for a new image (it must reach
        // Wi-Fi, which updates come over, or go back)
        // a board with no radio has nothing to wait for: it searches whenever a head is there
        // (a new image too, once a head has said hello: the link is what its next update comes over)
        if (wifi_connected() || (wifi_ap_active() && !trial) || (PZ_LINK_UP() && !trial) || (CONFIG_BOARD_NO_RADIO_ON && (!trial || PZ_LINK_UP()))) wifi_ok = now;
        else if (now - wifi_ok > 300LL * 1000000) restart_because(!trial ? "wifi down 5 min" : CONFIG_BOARD_NO_RADIO_ON ? "new image: no head 5 min" : "new image: no wifi 5 min");
#if !CONFIG_BOARD_NO_RADIO
        if (!g_ota_busy && !g_web_long) { if (web_alive()) web_miss = 0; else if (++web_miss >= 5) restart_because("web server not answering"); }
        else web_miss = 0;   // a long request holds the server: no verdict
#endif
        // a new image is kept once it is on the network and its page answers (the bootloader goes back to the previous one if
        // it never gets here): Wi-Fi and the web server are what the next update needs. The page alone answered over loopback
        // with no network at all. A board with no network saved is reached on its set-up network only. A head on USB does
        // not count: updates come over Wi-Fi, so an image whose Wi-Fi is broken must not be kept. A board with no radio is
        // updated over the link only: its image is kept once a head has said hello to it
        if (trial && web_miss == 0 && (CONFIG_BOARD_NO_RADIO_ON ? PZ_LINK_UP() : wifi_connected() || !g_cfg.ssid[0]) && web_alive()) { trial = false; esp_ota_mark_app_valid_cancel_rollback(); ESP_LOGI(TAG, "this image marked valid"); }
        chip_temp_update(); float tc = chip_temp(); char ts[16] = ""; if (!isnan(tc)) snprintf(ts, sizeof ts, ", %.1f C", tc);
#if CONFIG_PUZZLE
        // puzzle mode: the search in the periodic line (a head shows a board's last line in its Head card)
        if (pz) ESP_LOGI(TAG, "puzzle #%d %s: %.1f K keys/s, slices %u (%u not credited), heap %u%s", g_pz.puzzle, puzzle_state_name(g_pz.state), g_pz.rate / 1e3,
                         (unsigned)g_pz.slices, (unsigned)g_pz.slices_failed, (unsigned)esp_get_free_heap_size(), ts); else
#endif
#if CONFIG_BOARD_NO_RADIO
        {}   // no radio: always puzzle mode, no miner linked in
#else
        ESP_LOGI(TAG, "hashrate %.1f KH/s (engine) + %.1f KH/s (sw core1), shares %u/%u, best %.4g, jobs %u, kernel %u cyc/nonce, heap %u, rssi %d%s", g_miner.hashrate / 1e3, g_miner.sw_hashrate / 1e3, (unsigned)g_stratum.accepted, (unsigned)g_stratum.rejected, g_stratum.best_session, (unsigned)g_stratum.jobs, (unsigned)g_miner.kernel_cycles, (unsigned)esp_get_free_heap_size(), wifi_rssi(), ts);
#endif
    }
}
