// The head link (link.h): a board's puzzle requests carried over its console port by a head that is on the network
#include "link.h"
#include "config.h"
#include "wifi.h"
#include "version.h"
#include "esp_log.h"
#include "esp_timer.h"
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
#define UP_US (30LL * 1000000)
static volatile int64_t s_hello_us;   // the last hello
static char s_head[32];
static SemaphoreHandle_t s_req, s_got;
// the answer handed from rx_task to link_post: published under s_mux with the request number it answers, so a late
// answer to a request given up on is never taken for the next one
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static int s_want_n = -1, s_got_n = -1, s_status; static char *s_body; static volatile int s_cap;
static int s_n; static unsigned s_posts, s_fails;

bool link_up(void) { return s_hello_us && esp_timer_get_time() - s_hello_us < UP_US; }
bool link_use(void) { return link_up() && (g_cfg.pzlink == 1 || !wifi_connected()); }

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
    if (time(NULL) < 1700000000 && t > 1700000000) { struct timeval tv = { .tv_sec = t }; settimeofday(&tv, NULL); ESP_LOGI(TAG, "clock set by the head"); }
    if (!link_up()) ESP_LOGI(TAG, "head %s on the console port", name[0] ? name : "?");
    jsafe(s_head, sizeof s_head, name); s_hello_us = esp_timer_get_time();
    char nm[48]; jsafe(nm, sizeof nm, g_cfg.name[0] ? g_cfg.name : g_cfg.worker);
    char b[200]; int n = snprintf(b, sizeof b, "@3B I {\"board\":\"%s\",\"name\":\"%s\",\"ver\":\"%s\",\"wifi\":%s}\n", CONFIG_BOARD_ID,
                                  nm, FW_VERSION, wifi_connected() ? "true" : "false");
    send_line(b, n);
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
    if (!st) s_fails++;
    xSemaphoreGive(s_req);
    return st;
}

size_t link_json(char *b, size_t n) {
    return snprintf(b, n, "{\"up\":%s,\"use\":%s,\"head\":\"%s\",\"posts\":%u,\"failed\":%u,\"setting\":%u}", link_up() ? "true" : "false",
                    link_use() ? "true" : "false", s_head, s_posts, s_fails, g_cfg.pzlink);
}

void link_start(void) {
#if !CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    // UART0's receive side through the driver (the log keeps going out as it did: the console writes the FIFO itself)
    if (!uart_is_driver_installed(UART_NUM_0) && uart_driver_install(UART_NUM_0, 2048, 0, 0, NULL, 0) != ESP_OK) { ESP_LOGW(TAG, "no UART driver: no head link"); return; }
#endif
    s_req = xSemaphoreCreateMutex(); s_got = xSemaphoreCreateBinary();
    xTaskCreatePinnedToCore(rx_task, "link", 3072, NULL, 4, NULL, APP_CORE);
}
