// The head link (link.h): a board's puzzle requests carried over its console port by a head that is on the network
#include "link.h"
#include "config.h"
#include "wifi.h"
#include "version.h"
#include "swarm.h"   // g_ota_busy
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_ota_ops.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#include "hal/usb_serial_jtag_ll.h"
#else
#include "driver/uart.h"
#endif
static const char *TAG = "link";
#define LK_LINE_MAX (20 * 1024 + 64)   // the head's longest answer line (its 20 KB cap + "R n status "); a lease with 256 targets is ~12 KB
#define UP_S 30
static volatile int32_t s_hello_s;   // the last hello (now_s below), 0 = never
static char s_head[32];
static SemaphoreHandle_t s_req, s_got;
// the answer handed from rx_task to link_post: published under s_mux with the request number it answers, so a late
// answer to a request given up on is never taken for the next one
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static int s_want_n = -1, s_got_n = -1, s_status; static char *s_body; static volatile int s_cap;
static int s_n; static unsigned s_posts, s_fails;
// the radio (pzlink 2): off once the head has been up 30 s and answers; on again when the head goes (no hello for 30 s),
// for the minutes the head asks ("@3B W <s>", the Head card's Wi-Fi button: the board's page and its updates are over
// Wi-Fi), or when its requests have failed for 60 s on end (the last one within 25 s) (pzlink 1 too): then 10 min on the board's own Wi-Fi, the
// head tried again after that (no flapping on a head whose pool is away). Times in whole seconds since boot: 32 bits,
// read whole on the other core
#define RADIO_UP_S 30
#define RADIO_DEAD_S 60
#define RADIO_BACKOFF_S 600
static volatile int32_t s_up_since, s_ok_s, s_fail_since, s_fail_last, s_hold_until, s_backoff_until;
static int32_t now_s(void) { return (int32_t)(esp_timer_get_time() / 1000000) + 1; }   // from 1: 0 stays "never"

bool link_up(void) { return s_hello_s && now_s() - s_hello_s < UP_S; }
// in the backoff the board's own Wi-Fi carries the requests once it is on its network
bool link_use(void) { return link_up() && (g_cfg.pzlink >= 1 || !wifi_connected()) && !(now_s() < s_backoff_until && wifi_connected()); }

// one line out, whole: one fwrite holds stdout's lock for all of it, and the log prints through the same stream, so no
// log line lands inside it
static void send_line(const char *s, size_t n) { fwrite(s, 1, n, stdout); fflush(stdout); }
// a string into JSON as it is: no quote, backslash or control character
static void jsafe(char *d, size_t n, const char *s) { size_t k = 0; for (; *s && k + 1 < n; s++) d[k++] = *s == '"' ? '\'' : (*s == '\\' || (unsigned char)*s < 32) ? ' ' : *s; d[k] = 0; }

static int rx(uint8_t *b, int n) {
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    // the FIFO read straight (no driver: with one the log would block while nobody reads the port); USB holds the
    // host's data back while the 64-byte FIFO is full, so nothing is lost by polling
    if (!usb_serial_jtag_ll_rxfifo_data_available()) return 0;
    return usb_serial_jtag_ll_read_rxfifo(b, n);
#else
    return uart_read_bytes(UART_NUM_0, b, n, 0);
#endif
}

static void hello(const char *a) {
    long long t = 0; char name[32] = "";
    if (sscanf(a, "%lld %31s", &t, name) < 1) return;
    // the clock from the head when it was never set, and kept to it while the radio is off (no NTP then)
    const time_t me = time(NULL);
    if (t > 1700000000 && (me < 1700000000 || (wifi_paused() && llabs(t - (long long)me) > 5))) { struct timeval tv = { .tv_sec = t }; settimeofday(&tv, NULL); ESP_LOGI(TAG, "clock set by the head"); }
    if (!link_up()) { ESP_LOGI(TAG, "head %s on the console port", name[0] ? name : "?"); s_up_since = now_s(); s_fail_since = 0; }   // failures from before the head went count no more
    jsafe(s_head, sizeof s_head, name); s_hello_s = now_s();
    char nm[48]; jsafe(nm, sizeof nm, g_cfg.name[0] ? g_cfg.name : g_cfg.worker);
    const int32_t hold = (s_hold_until > s_backoff_until ? s_hold_until : s_backoff_until) - now_s();
    char b[240]; int n = snprintf(b, sizeof b, "@3B I {\"board\":\"%s\",\"name\":\"%s\",\"ver\":\"%s\",\"wifi\":%s,\"ip\":\"%s\",\"off\":%s,\"hold\":%lld%s}\n", CONFIG_BOARD_ID,
                                  nm, FW_VERSION, wifi_connected() ? "true" : "false", wifi_connected() ? wifi_ip() : "", wifi_paused() ? "true" : "false", hold > 0 ? (long long)hold : 0LL,
                                  CONFIG_BOARD_NO_RADIO_ON ? ",\"radio\":false" : "");   // no Wi-Fi at all: the head's card offers no button
    send_line(b, n);
}
// "@3B W <s>": Wi-Fi on for s seconds (at most an hour; 0 ends it)
static void hold(const char *a) {
    long s = strtol(a, NULL, 10); if (s < 0) s = 0; if (s > 3600) s = 3600;
    s_hold_until = now_s() + (int32_t)s;
    ESP_LOGI(TAG, "the head asks for Wi-Fi for %ld s", s);
}
static void answer(char *a) {
    int n = -1, st = 0, k = 0;
    if (sscanf(a, "%d %d %n", &n, &st, &k) < 2 || n != s_want_n) return;   // an answer nobody waits for any more
    const char *body = k ? a + k : "";
    const int cap = s_cap; char *o = malloc(cap + 1);
    if (o) { size_t l = strlen(body); if (l > (size_t)cap) l = cap; memcpy(o, body, l); o[l] = 0; }
    bool taken = false;
    portENTER_CRITICAL(&s_mux);
    if (n == s_want_n) { s_body = o; s_status = o ? st : 0; s_got_n = n; s_want_n = -1; taken = true; }
    portEXIT_CRITICAL(&s_mux);
    if (taken) xSemaphoreGive(s_got); else free(o);   // given up on in between
}
static void rx_task(void *arg) {
    (void)arg;
    char *line = NULL; int len = 0; bool ours = false, skip = false; char head[4]; int hn = 0;
    uint8_t b[64];
    for (;;) {
        int n = rx(b, sizeof b);
        if (n <= 0) { vTaskDelay(pdMS_TO_TICKS(n < 0 ? 100 : 5)); continue; }
        for (int i = 0; i < n; i++) {
            char c = b[i];
            if (c == '\n' || c == '\r') {
                if (ours && line && !skip) {
                    line[len] = 0;
                    if (line[0] == 'H' && line[1] == ' ') hello(line + 2);
                    else if (line[0] == 'R' && line[1] == ' ') answer(line + 2);
                    else if (line[0] == 'W' && line[1] == ' ') hold(line + 2);
                }
                free(line); line = NULL; len = 0; ours = false; skip = false; hn = 0; continue;
            }
            if (!ours) {   // the start of a line: is it "@3B "?
                if (hn < 4) head[hn++] = c;
                if (hn == 4) { if (!memcmp(head, "@3B ", 4)) { ours = true; line = malloc(LK_LINE_MAX + 1); skip = !line; } else hn = 5; }
                continue;
            }
            if (skip) continue;
            if (len < LK_LINE_MAX) line[len++] = c; else skip = true;   // too long: dropped whole
        }
    }
}

int link_post(const char *path, const char *json, char **body, int cap) {
    *body = NULL;
    if (!link_up() || !s_req) return 0;
    xSemaphoreTake(s_req, portMAX_DELAY);   // one request at a time (the search loop and the find's sender)
    const size_t jl = strlen(json), pl = strlen(path);
    char *b = malloc(jl + pl + 32); int st = 0;
    if (b) {
        xSemaphoreTake(s_got, 0);   // a give from before: cleared
        const int me = ++s_n;
        portENTER_CRITICAL(&s_mux); s_cap = cap; s_body = NULL; s_status = 0; s_got_n = -1; s_want_n = me; portEXIT_CRITICAL(&s_mux);
        int n = sprintf(b, "@3B P %d %s ", me, path);
        for (size_t i = 0; i < jl; i++) b[n++] = json[i] == '\n' || json[i] == '\r' ? ' ' : json[i];
        b[n++] = '\n';
        send_line(b, n); free(b); s_posts++;
        const bool got = xSemaphoreTake(s_got, pdMS_TO_TICKS(30000)) == pdTRUE;
        char *mine = NULL, *stale = NULL;
        portENTER_CRITICAL(&s_mux);
        if (s_got_n == me) { mine = s_body; st = s_status; }   // the answer to this request (it may land just after the 30 s too)
        else stale = s_body;
        s_body = NULL; s_got_n = -1; s_want_n = -1;
        portEXIT_CRITICAL(&s_mux);
        if (!got && mine) xSemaphoreTake(s_got, 0);   // landed after the wait: its give cleared
        free(stale); *body = mine; if (!mine) st = 0;
    }
    if (!st) { s_fails++; s_fail_last = now_s(); if (!s_fail_since) s_fail_since = s_fail_last; } else { s_ok_s = now_s(); s_fail_since = 0; }
    xSemaphoreGive(s_req);
    return st;
}

#if !CONFIG_PZ_HEAD && !CONFIG_BOARD_NO_RADIO   // a head keeps its radio (its boards' pool is through it); a board with none has nothing to turn
// a new image keeps its radio until it is marked valid (main.c does that on Wi-Fi only: the next update comes that way);
// once kept it stays so until the next restart, so otadata is no longer read
static bool image_kept(void) {
    static bool kept;
    if (kept) return true;
    const esp_partition_t *r = esp_ota_get_running_partition(); esp_ota_img_states_t st;
    kept = !(r && esp_ota_get_state_partition(r, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY);
    return kept;
}
static void radio_task(void *arg) {
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        const int32_t now = now_s(); const int32_t fs = s_fail_since;
        if (link_up() && g_cfg.pzlink >= 1 && fs && now - fs >= RADIO_DEAD_S && now - s_fail_last < 25 && now >= s_backoff_until) {   // still failing now, not one old failure
            ESP_LOGW(TAG, "requests through the head failing for %d s: own Wi-Fi for %d min", RADIO_DEAD_S, RADIO_BACKOFF_S / 60);
            s_backoff_until = now + RADIO_BACKOFF_S; s_fail_since = 0;
        }
        const bool held = now < s_hold_until || now < s_backoff_until;
        if (wifi_paused()) {
            if (!link_up() || held || g_cfg.pzlink != 2) { ESP_LOGI(TAG, "Wi-Fi back on: %s", !link_up() ? "the head is gone" : now < s_backoff_until ? "the head fails" : held ? "the head asked" : "setting"); wifi_pause(false); }
        } else if (g_cfg.pzlink == 2 && g_cfg.ssid[0] && !held && !g_ota_busy && link_up() && now - s_up_since > RADIO_UP_S
                   && s_ok_s > s_up_since && now - s_ok_s < 25 && image_kept()) {
            wifi_pause(true);   // a board with no network saved keeps its set-up network; never in an upload
        }
    }
}
#endif

size_t link_json(char *b, size_t n) {
    const int32_t now = now_s(), hold = (s_hold_until > s_backoff_until ? s_hold_until : s_backoff_until) - now;
    return snprintf(b, n, "{\"up\":%s,\"use\":%s,\"head\":\"%s\",\"posts\":%u,\"failed\":%u,\"setting\":%u,\"radioOff\":%s,\"hold\":%lld}", link_up() ? "true" : "false",
                    link_use() ? "true" : "false", s_head, s_posts, s_fails, g_cfg.pzlink, wifi_paused() ? "true" : "false", hold > 0 ? (long long)hold : 0LL);
}

void link_start(void) {
#if !CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    // UART0's receive side through the driver (the log keeps going out as it did: the console writes the FIFO itself)
    if (!uart_is_driver_installed(UART_NUM_0) && uart_driver_install(UART_NUM_0, 2048, 0, 0, NULL, 0) != ESP_OK) { ESP_LOGW(TAG, "no UART driver: no head link"); return; }
#endif
    s_req = xSemaphoreCreateMutex(); s_got = xSemaphoreCreateBinary();
    xTaskCreatePinnedToCore(rx_task, "link", 3072, NULL, 4, NULL, APP_CORE);
#if !CONFIG_PZ_HEAD && !CONFIG_BOARD_NO_RADIO
    xTaskCreatePinnedToCore(radio_task, "linkradio", 3072, NULL, 2, NULL, APP_CORE);
#endif
}
