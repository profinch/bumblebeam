// Head mode (head.h): the P4's USB host, the boards on its hub as serial ports, their puzzle requests carried to the pool
#include "head.h"
#include "config.h"
#include "wifi.h"
#include "version.h"
#include "esp_log.h"
#include "nvs.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "esp_rom_crc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "usb/usb_host.h"
#include "usb/cdc_acm_host.h"
#include "usb/vcp_ch34x.h"
#include "cJSON.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <math.h>
static const char *TAG = "head";

#define PORTS 8                     // hub ports tracked (a hub has 4; a second hub behind it adds more)
#define LINE_CAP (24 * 1024)        // a board's line: a report with all its check keys fits
#define ANSWER_CAP (20 * 1024)      // the pool's answer: a lease with 256 targets is ~12 KB
#define HELLO_S 10
#define JOB_MAX_AGE_US (25LL * 1000000)   // a board gives up on its request after 30 s: older jobs are not sent
#define PZ_URL_DEFAULT "https://puzzle.bumblebeam.org"

typedef struct {
    bool open; uint8_t addr, hub_port; uint16_t vid, pid;
    cdc_acm_dev_hdl_t h; SemaphoreHandle_t tx;
    char *line; int len; bool ours, skip; char pre[4]; int pn;
    char info[224];                 // the board's "@3B I" answer (JSON), "" before one
    int64_t info_us, req_us;
    unsigned posts, failed; int last_status; char last_path[48];
    double rate;                    // keys/s from its last ping
    char log[120];                  // its last log line
    cdc_acm_dev_hdl_t gone;         // a board gone from the hub: its handle, closed by usb_task (not in the driver's callback)
    int64_t gone_at; int gone_tries;
    SemaphoreHandle_t ota;          // the board's "@3B O" reply during a firmware push (head_board_update)
    char ota_key; char ota_val[16];
    char *dump; size_t dump_n, dump_cap; SemaphoreHandle_t dump_done;   // the board's log ring while /api/head/log fetches it ("@3B L")
    int64_t open_us, rx_us;         // when it was opened, when it last sent anything (0: nothing since): the silence watch
    volatile bool upd;              // a firmware push to it under way (head_board_update)
    // a camera snapshot while /api/head/camera fetches it ("@3B C"): the request's number, the JPEG as it comes in, its
    // header's length, CRC and size, and how it ended (0 under way, 1 whole, -1 failed: why in cam_why)
    int cam_n; uint8_t *cam; size_t cam_got, cam_cap, cam_len; uint32_t cam_crc, cam_w, cam_h; int cam_end; char cam_why[24];
    int64_t cam_heard; SemaphoreHandle_t cam_done;
    // a stream from its camera (/api/head/stream, "@3B S"): on while a viewer watches; frames assemble in cam (as a
    // snapshot) and the whole one is swapped into frm: the latest frame, its number, size and time
    int kr_n; char *kr; size_t kr_cap; SemaphoreHandle_t kr_done;   // a camera settings answer ("@3B KR") while /api/head/camera/control waits
    bool st_on; int st_id, st_div, st_q, st_fps; uint8_t *frm; size_t frm_len; uint32_t frm_seq, frm_w, frm_h; int64_t frm_at, st_sent; unsigned st_bad;
    // the silence watch (watch_silent), by slot: kept while the same device comes back to it (a reattach), afresh for another
    bool was_board, wb_new;         // it answered the hello: now, or before on this hub port (NVS "wb<port>" = vid:pid); wb_new: to be written (usb_task)
    uint8_t r_step; int64_t r_at, r_next_ok, r_ok_since; int r_wait_s;   // step 0 quiet, 1 reattach asked, 2 reset done
} port_t;
static port_t P[PORTS];
static volatile int64_t s_hello_since;   // since when hellos go out without a break (0: not now, the head's Wi-Fi down): the silence watch counts from it
// a hub port's last device that answered the hello, kept over a restart of the head: vid << 16 | pid, 0 none
static uint32_t wb_get(int port) { nvs_handle_t h; uint32_t v = 0; char k[8]; snprintf(k, sizeof k, "wb%d", port); if (nvs_open("head", NVS_READONLY, &h) == ESP_OK) { nvs_get_u32(h, k, &v); nvs_close(h); } return v; }
static void wb_put(int port, uint32_t v) { nvs_handle_t h; char k[8]; snprintf(k, sizeof k, "wb%d", port); if (nvs_open("head", NVS_READWRITE, &h) == ESP_OK) { nvs_set_u32(h, k, v); nvs_commit(h); nvs_close(h); } }
static SemaphoreHandle_t s_lock;    // P's fields read by /api/head while the USB tasks write them
typedef struct { int port; int n; char path[48]; char *body; int64_t at; } job_t;
static QueueHandle_t s_jobs, s_new;
typedef struct { uint8_t addr, hub_port; uint16_t vid, pid; } newdev_t;
static usb_host_client_handle_t s_client;
static unsigned s_jobs_dropped;

static const char *kind(uint16_t vid, uint16_t pid) {
    if (vid == 0x303a) return "usb-serial-jtag";
    if (vid == 0x10c4) return "cp210x";
    if (vid == 0x1a86 && (pid == 0x55d3 || pid == 0x55d4)) return "ch343";
    if (vid == 0x1a86) return "ch34x";
    return "cdc";
}

// a string into JSON as it is: no quote, backslash or control character
static void jsafe(char *d, size_t n, const char *s) { size_t k = 0; for (; *s && k + 1 < n; s++) d[k++] = *s == '"' ? '\'' : (*s == '\\' || (unsigned char)*s < 32) ? ' ' : *s; d[k] = 0; }

// ---------------------------------------------------------------- to a board

// false when the line did not go out whole: the board then has a cut line, which the next "\n" ends (dropped there as
// garbage), so a failed write is followed by one
static bool port_write(port_t *p, const char *s, size_t n) {
    if (!p->open) return false;
    bool ok = true;
    xSemaphoreTake(p->tx, portMAX_DELAY);
    for (size_t o = 0; p->open && o < n;) {
        size_t k = n - o > 512 ? 512 : n - o;
        const esp_err_t e = cdc_acm_host_data_tx_blocking(p->h, (const uint8_t *)s + o, k, 3000);
        if (e != ESP_OK) {
            ESP_LOGW(TAG, "port %u: write failed: %s", p->hub_port, esp_err_to_name(e)); ok = false;
            // the board's endpoint no longer there (its "gone" event lost, as when the client queue overflowed in a hub drop):
            // taken for gone, as the event would have (closed by usb_task), so the slot is free when it comes back
            if (e == ESP_ERR_INVALID_STATE) {
                xSemaphoreTake(s_lock, portMAX_DELAY);
                if (p->open && !p->gone) { ESP_LOGW(TAG, "port %u: board gone (its endpoint is)", p->hub_port); p->open = false; p->info[0] = 0; p->gone = p->h; p->gone_at = esp_timer_get_time() + 100000; p->gone_tries = 0; }
                xSemaphoreGive(s_lock);
                break;
            }
            if (o) cdc_acm_host_data_tx_blocking(p->h, (const uint8_t *)"\n", 1, 500);
            break;
        }
        o += k;
    }
    xSemaphoreGive(p->tx);
    return ok && p->open;
}

// ---------------------------------------------------------------- from a board

// base64 decoded in place (3 bytes out for every 4 characters in); the bytes, or -1 on a bad character
static int b64dec(char *s) {
    static int8_t T[256]; static bool init;
    if (!init) { static const char AL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; for (int i = 0; i < 256; i++) T[i] = -1; for (int i = 0; i < 64; i++) T[(uint8_t)AL[i]] = i; init = true; }
    uint8_t *o = (uint8_t *)s; int acc = 0, bits = 0, k = 0;
    for (const char *c = s; *c && *c != '='; c++) {
        const int8_t v = T[(uint8_t)*c]; if (v < 0) return -1;
        acc = (acc << 6 | v) & 0xFFFFFF; bits += 6;
        if (bits >= 8) { bits -= 8; o[k++] = (acc >> bits) & 0xFF; }
    }
    return k;
}
// a snapshot's line ("@3B C<k> <n> ..."), taken only for the request being fetched; called from the USB driver's task
static void cam_fail(port_t *p, const char *why) { if (p->cam_end) return; snprintf(p->cam_why, sizeof p->cam_why, "%s", why); p->cam_end = -1; xSemaphoreGive(p->cam_done); }
// a stream's frame line: a whole frame swapped into frm (the viewer's wait woken); a damaged one dropped, the next CH
// starts afresh. CX ends the stream (why in cam_why)
static void st_line(port_t *p, char k, char *e) {
    p->cam_heard = esp_timer_get_time();
    if (k == 'H') {
        unsigned long len = 0, crc = 0, w = 0, h = 0;
        if (sscanf(e, " %lu %lx %lu %lu", &len, &crc, &w, &h) < 4 || len == 0 || len > p->cam_cap) { p->cam_len = 0; p->st_bad++; return; }
        p->cam_len = len; p->cam_crc = crc; p->cam_w = w; p->cam_h = h; p->cam_got = 0;
    } else if (k == 'D') {
        if (!p->cam_len) return;   // the rest of a frame already dropped
        char *d = e + (*e == ' ');
        const int m = b64dec(d);
        if (m < 0 || p->cam_got + m > p->cam_len) { p->cam_len = 0; p->st_bad++; return; }
        memcpy(p->cam + p->cam_got, d, m); p->cam_got += m;
    } else if (k == 'E') {
        if (!p->cam_len) return;
        if (p->cam_got != p->cam_len || esp_rom_crc32_le(0, p->cam, p->cam_len) != p->cam_crc) { p->cam_len = 0; p->st_bad++; return; }
        uint8_t *t = p->frm; p->frm = p->cam; p->cam = t;
        p->frm_len = p->cam_len; p->frm_w = p->cam_w; p->frm_h = p->cam_h; p->frm_seq++; p->frm_at = esp_timer_get_time();
        p->cam_len = 0; xSemaphoreGive(p->cam_done);
    } else if (k == 'X') {
        snprintf(p->cam_why, sizeof p->cam_why, "%s", e + (*e == ' ')); p->cam_end = -1; xSemaphoreGive(p->cam_done);
    }
}
static void cam_line(port_t *p, char k, char *a) {
    char *e; const long n = strtol(a, &e, 10);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!p->cam || n != p->cam_n || p->cam_end || e == a) { xSemaphoreGive(s_lock); return; }
    if (p->st_on) { st_line(p, k, e); xSemaphoreGive(s_lock); return; }
    p->cam_heard = esp_timer_get_time();
    if (k == 'H') {
        unsigned long len = 0, crc = 0, w = 0, h = 0;
        if (sscanf(e, " %lu %lx %lu %lu", &len, &crc, &w, &h) < 4) cam_fail(p, "bad header");
        else if (len == 0 || len > p->cam_cap) cam_fail(p, "too large");
        else { p->cam_len = len; p->cam_crc = crc; p->cam_w = w; p->cam_h = h; p->cam_got = 0; }
    } else if (k == 'D') {
        char *d = e + (*e == ' ');
        const int m = b64dec(d);
        if (!p->cam_len) cam_fail(p, "data before header");
        else if (m < 0 || p->cam_got + m > p->cam_len) cam_fail(p, m < 0 ? "bad data" : "too much data");
        else { memcpy(p->cam + p->cam_got, d, m); p->cam_got += m; }
    } else if (k == 'E') {
        if (!p->cam_len || p->cam_got != p->cam_len) cam_fail(p, "short");
        else if (esp_rom_crc32_le(0, p->cam, p->cam_len) != p->cam_crc) cam_fail(p, "checksum");
        else { p->cam_end = 1; xSemaphoreGive(p->cam_done); }
    } else if (k == 'X') {
        char why[24]; snprintf(why, sizeof why, "%s", e + (*e == ' ')); cam_fail(p, why);
    }
    xSemaphoreGive(s_lock);
}
static void on_line(int i, char *l) {
    port_t *p = &P[i];
    if (!p->ours) {   // the board's log: printable lines only (a UART board's boot ROM, or a reset, sends bytes at another speed)
        for (const char *c = l; *c; c++) if ((unsigned char)*c < 0x20 || (unsigned char)*c > 0x7e) return;
        if (l[0]) snprintf(p->log, sizeof p->log, "%s", l);
        return;
    }
    if (l[0] == 'I' && l[1] == ' ') {
        // kept only as a JSON object that parses and fits (/api/head writes it as it is; any USB device can send this)
        const size_t n = strlen(l + 2); cJSON *j = n < sizeof p->info ? cJSON_ParseWithOpts(l + 2, NULL, true) : NULL;   // nothing after the object
        const bool ok = cJSON_IsObject(j); cJSON_Delete(j);
        if (!ok) return;
        xSemaphoreTake(s_lock, portMAX_DELAY); memcpy(p->info, l + 2, n + 1); p->info_us = esp_timer_get_time(); xSemaphoreGive(s_lock);
        if (!p->was_board) { p->was_board = true; p->wb_new = true; }   // written to NVS by usb_task (not in the USB driver's task)
    } else if (l[0] == 'L' && (l[1] == ' ' || l[1] == 'E')) {   // the board's log ring, line by line, "LE <lines>" at its end
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (p->dump && l[1] == ' ') {
            const size_t k = strlen(l + 2);
            if (p->dump_n + k + 1 < p->dump_cap) { memcpy(p->dump + p->dump_n, l + 2, k); p->dump_n += k; p->dump[p->dump_n++] = '\n'; }
        }
        const bool end = p->dump && l[1] == 'E';
        xSemaphoreGive(s_lock);
        if (end && p->dump_done) xSemaphoreGive(p->dump_done);
    } else if (l[0] == 'K' && l[1] == 'R' && l[2] == ' ') {   // a camera settings answer: "KR <n> <JSON>"
        char *e; const long n = strtol(l + 3, &e, 10);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (p->kr && n == p->kr_n && e != l + 3) { snprintf(p->kr, p->kr_cap, "%s", e + (*e == ' ')); p->kr = NULL; xSemaphoreGive(p->kr_done); }
        xSemaphoreGive(s_lock);
    } else if (l[0] == 'C' && l[1] && l[2] == ' ') {   // a camera snapshot: "CH" header, "CD" data lines, "CE" end, "CX" failed
        cam_line(p, l[1], l + 3);
    } else if (l[0] == 'O' && l[1] == ' ') {   // a reply to a firmware push: "O <key> <value>"
        xSemaphoreTake(s_lock, portMAX_DELAY); p->ota_key = l[2]; snprintf(p->ota_val, sizeof p->ota_val, "%s", l[3] == ' ' ? l + 4 : ""); xSemaphoreGive(s_lock);
        if (p->ota) xSemaphoreGive(p->ota);
    } else if (l[0] == 'P' && l[1] == ' ') {
        job_t j = { .port = i, .at = esp_timer_get_time() };
        int k = 0;
        if (sscanf(l + 2, "%d %47s %n", &j.n, j.path, &k) < 2 || !k) return;
        const char *body = l + 2 + k; size_t bl = strlen(body);
        j.body = heap_caps_malloc(bl + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); if (!j.body) return;
        memcpy(j.body, body, bl + 1);
        if (xQueueSend(s_jobs, &j, 0) != pdTRUE) { free(j.body); s_jobs_dropped++; }
    }
}
static bool on_rx(const uint8_t *d, size_t n, void *arg) {
    const int i = (int)(intptr_t)arg; port_t *p = &P[i];
    if (n) p->rx_us = esp_timer_get_time();
    for (size_t k = 0; k < n; k++) {
        const char c = d[k];
        if (c == '\n' || c == '\r') {
            if (p->len && !p->skip) { p->line[p->len] = 0; on_line(i, p->line); }
            p->len = 0; p->ours = false; p->skip = false; p->pn = 0; continue;
        }
        if (p->pn < 4) {   // the line's first 4 bytes: "@3B " makes it ours (not kept in the line)
            p->pre[p->pn++] = c;
            if (p->pn == 4) {
                if (!memcmp(p->pre, "@3B ", 4)) p->ours = true;
                else { memcpy(p->line, p->pre, 4); p->len = 4; }
            }
            continue;
        }
        if (p->len < LINE_CAP) p->line[p->len++] = c; else p->skip = true;
    }
    return true;
}
static void on_event(const cdc_acm_host_dev_event_data_t *e, void *arg) {
    const int i = (int)(intptr_t)arg; port_t *p = &P[i];
    if (e->type == CDC_ACM_HOST_DEVICE_DISCONNECTED) {
        ESP_LOGI(TAG, "port %u: board gone", p->hub_port);
        // closed later by usb_task: the close waits for the driver's task to finish the board's IN transfer, and this
        // callback runs in that task (closing here failed and, before the vendor/ patch, aborted the head)
        xSemaphoreTake(s_lock, portMAX_DELAY);
        p->open = false; p->info[0] = 0;
        if (!p->gone) { p->gone = e->data.cdc_hdl; p->gone_at = esp_timer_get_time() + 100000; p->gone_tries = 0; }
        xSemaphoreGive(s_lock);
    }
}

// ---------------------------------------------------------------- the pool

static const char *pool_url(void) { return g_cfg.pzurl[0] ? g_cfg.pzurl : PZ_URL_DEFAULT; }
// One HTTPS connection to the pool kept open for every board's requests (the relay is one task: one request at a time).
// A TLS handshake a request cost the P4 ~18% of a core with four boards pinging every 20 s, taken from its own search.
// A connection idle for 30 s is not trusted (the server may have dropped it): a new one. A request that fails on a kept
// connection before its answer's headers is tried once more on a new one (the server closed it in between)
static esp_http_client_handle_t s_http; static int64_t s_http_us;
static char s_why[96];   // why the last pool_post gave no answer (for the relay's log line)
static void http_drop(void) { if (s_http) { esp_http_client_close(s_http); esp_http_client_cleanup(s_http); s_http = NULL; } }
static int pool_post(const char *path, const char *body, char *ans, int cap, int *len) {
    char url[128]; snprintf(url, sizeof url, "%s%s", pool_url(), path);
    *len = 0; ans[0] = 0; s_why[0] = 0;
    if (s_http && esp_timer_get_time() - s_http_us > 30000000LL) http_drop();
    const int n = strlen(body); const int64_t t0 = esp_timer_get_time();
    for (int attempt = 0; attempt < 2; attempt++) {
        if (attempt && esp_timer_get_time() - t0 > 5000000LL) break;   // the first try took long: no time for a second within the board's wait
        const bool kept = s_http != NULL;
        if (!s_http) {
            esp_http_client_config_t c = { .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 20000, .crt_bundle_attach = esp_crt_bundle_attach,
                                           .buffer_size = 2048, .buffer_size_tx = 1024, .user_agent = "3BMiner-head/" FW_VERSION };
            if (!(s_http = esp_http_client_init(&c))) { snprintf(s_why, sizeof s_why, "client init failed"); return 0; }
            esp_http_client_set_header(s_http, "Content-Type", "application/json");
        } else esp_http_client_set_url(s_http, url);
        esp_http_client_set_method(s_http, HTTP_METHOD_POST);
        esp_err_t oe = ESP_OK; int wr = -2, fh = -2;
        if ((oe = esp_http_client_open(s_http, n)) == ESP_OK && (wr = esp_http_client_write(s_http, body, n)) == n
            && (fh = esp_http_client_fetch_headers(s_http)) >= 0) {
            int got = 0, k; while (got < cap && (k = esp_http_client_read(s_http, ans + got, cap - got)) > 0) got += k;
            ans[got] = 0; *len = got;
            const int st = esp_http_client_get_status_code(s_http);
            // an answer not read to its end (over cap) or not complete leaves the connection unusable
            if (!esp_http_client_is_complete_data_received(s_http)) http_drop(); else s_http_us = esp_timer_get_time();
            return st;
        }
        {   // which step failed, on which connection, after how long (appended per try: "try 1 ...; try 2 ...")
            const int en = esp_http_client_get_errno(s_http); size_t w = strlen(s_why);
            snprintf(s_why + w, sizeof s_why - w, "%stry %d %s conn: %s %s errno %d at %lld ms", w ? "; " : "", attempt + 1, kept ? "kept" : "new",
                     oe != ESP_OK ? "open" : wr != n ? "write" : "headers", oe != ESP_OK ? esp_err_to_name(oe) : "", en,
                     (long long)((esp_timer_get_time() - t0) / 1000));
        }
        http_drop();
        if (!kept) break;   // a new connection failed: no second try
    }
    return 0;
}
static void relay_task(void *arg) {
    char *ans = heap_caps_malloc(ANSWER_CAP + 64, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char *out = heap_caps_malloc(ANSWER_CAP + 64, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!ans || !out) { ESP_LOGE(TAG, "no memory for the relay"); vTaskDelete(NULL); }
    job_t j;
    for (;;) {
        if (xQueueReceive(s_jobs, &j, portMAX_DELAY) != pdTRUE) continue;
        port_t *p = &P[j.port]; int st = 0, len = 0;
        // only the puzzle pool's API: a board cannot use the head to reach anything else
        // a job its board has given up on by now (the relay was busy with others: a slow pool) is answered 0 unsent
        const bool path_ok = !strncmp(j.path, "/api/pool/", 10) && strspn(j.path, "abcdefghijklmnopqrstuvwxyz/") == strlen(j.path);
        // no Wi-Fi yet (the head just started, or it is reconnecting): the job is held while the board still waits for it
        // (its first ping comes ~5 s after the head's start, the Wi-Fi a few seconds later), not answered 0 at once
        while (path_ok && !wifi_connected() && esp_timer_get_time() - j.at < JOB_MAX_AGE_US - 2000000LL) vTaskDelay(pdMS_TO_TICKS(250));
        const int64_t t_pick = esp_timer_get_time(); const long waited = (long)((t_pick - j.at) / 1000);
        const bool wifi = wifi_connected();
        if (path_ok && wifi && t_pick - j.at < JOB_MAX_AGE_US) {
            st = pool_post(j.path, j.body, ans, ANSWER_CAP, &len);
            const long took = (long)((esp_timer_get_time() - t_pick) / 1000);
            if (!st) ESP_LOGW(TAG, "port %u: %s failed after %ld ms (waited %ld ms): %s", p->hub_port, j.path, took, waited, s_why);
            else if (took > 5000 || st != 200) ESP_LOGW(TAG, "port %u: %s answered %d in %ld ms (waited %ld ms)", p->hub_port, j.path, st, took, waited);
        } else {
            s_jobs_dropped++;
            ESP_LOGW(TAG, "port %u: %s not sent: %s (waited %ld ms, %u queued)", p->hub_port, j.path,
                     !path_ok ? "path refused" : !wifi ? "no wifi" : "too old", waited, (unsigned)uxQueueMessagesWaiting(s_jobs));
        }
        double rate = -1;
        if (!strcmp(j.path, "/api/pool/ping")) { const char *r = strstr(j.body, "\"rate\":"); if (r) { rate = atof(r + 7); if (!isfinite(rate) || rate > 1e12) rate = -1; } }
        free(j.body);
        int k = snprintf(out, 48, "@3B R %d %d ", j.n, st);
        for (int i = 0; i < len; i++) out[k++] = ans[i] == '\n' || ans[i] == '\r' ? ' ' : ans[i];
        out[k++] = '\n';
        port_write(p, out, k);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        p->posts++; if (!st) p->failed++; p->last_status = st; p->req_us = esp_timer_get_time(); if (rate >= 0) p->rate = rate;
        jsafe(p->last_path, sizeof p->last_path, j.path + 10);   // a refused path lands here too: no quote in /api/head
        xSemaphoreGive(s_lock);
    }
}

// ---------------------------------------------------------------- USB

static void open_board(const newdev_t *d) {
    int i = -1;
    // one device can be queued twice (its new-device event and adopt_orphans in one 2 s look at a reused address): the
    // second finds it open already and is let go without a word
    bool dup = false;
    xSemaphoreTake(s_lock, portMAX_DELAY); for (int k = 0; k < PORTS; k++) if (P[k].open && P[k].addr == d->addr) dup = true; xSemaphoreGive(s_lock);
    if (dup) return;
    // its old slot if it had one, else a free one; never a slot whose gone board's close is still pending (its handle
    // would be lost)
    for (int k = 0; k < PORTS; k++) if (!P[k].open && !P[k].gone && (P[k].hub_port == d->hub_port || i < 0)) { i = k; if (P[k].hub_port == d->hub_port) break; }
    if (i < 0) { ESP_LOGW(TAG, "no slot for the board on port %u", d->hub_port); return; }
    port_t *p = &P[i];
    if (!p->line) p->line = heap_caps_malloc(LINE_CAP + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!p->tx) p->tx = xSemaphoreCreateMutex();
    if (!p->ota) p->ota = xSemaphoreCreateBinary();
    if (!p->line || !p->tx || !p->ota) return;
    p->len = 0; p->pn = 0; p->ours = p->skip = false;
    cdc_acm_dev_hdl_t h = NULL; esp_err_t e;
    const bool jtag = d->vid == 0x303a, cp = d->vid == 0x10c4, ch34x = d->vid == 0x1a86 && d->pid != 0x55d3 && d->pid != 0x55d4;
    if (ch34x) {   // the CH340 family: its own driver (the first such device on the bus)
        cdc_acm_host_device_config_t dc = { .connection_timeout_ms = 1000, .out_buffer_size = 512, .in_buffer_size = 512,
                                            .event_cb = on_event, .data_cb = on_rx, .user_arg = (void *)(intptr_t)i };
        e = ch34x_vcp_open(d->pid, 0, &dc, &h);
    } else {
        // by its USB address (two boards of a kind on the hub both open). USB Serial/JTAG: its data interface (1) straight,
        // without the notification pipe: the P4 has 16 host channels and each open pipe holds one. CP210x: its bulk pair,
        // the UART switched on by hand below (its own driver opens only the first CP210x it finds)
        cdc_acm_host_open_config_t oc = { .vid = d->vid, .pid = d->pid, .interface_idx = jtag ? 1 : 0, .dev_addr = d->addr,
                                          .connection_timeout_ms = 1000, .out_buffer_size = 512, .in_buffer_size = 512,
                                          .event_cb = on_event, .data_cb = on_rx, .user_arg = (void *)(intptr_t)i };
        e = cdc_acm_host_open(&oc, &h);
        if (e == ESP_OK && cp) {
            uint32_t baud = 115200;   // CP210x vendor requests: IFC_ENABLE, SET_BAUDRATE (8N1 is its default)
            e = cdc_acm_host_send_custom_request(h, 0x41, 0x00, 1, 0, 0, NULL);
            if (e == ESP_OK) e = cdc_acm_host_send_custom_request(h, 0x41, 0x1E, 0, 0, 4, (uint8_t *)&baud);
            if (e != ESP_OK) { cdc_acm_host_close(h); h = NULL; }
        }
    }
    if (e != ESP_OK || !h) { ESP_LOGW(TAG, "port %u: %04x:%04x not opened: %s", d->hub_port, d->vid, d->pid, esp_err_to_name(e)); return; }
    if (!jtag && !cp) {   // a USB-UART bridge: 115200 8N1, as 3BMiner's UART log (USB Serial/JTAG has no baud)
        cdc_acm_line_coding_t lc = { .dwDTERate = 115200, .bCharFormat = 0, .bParityType = 0, .bDataBits = 8 };
        cdc_acm_host_line_coding_set(h, &lc);
    }
    const bool same = p->vid == d->vid && p->pid == d->pid && p->hub_port == d->hub_port;   // the slot's last device back (a reattach)
    // a reattach asked (step 1) carries over only for the board coming back from it (within 30 s): a board plugged in
    // later, even of the same kind, starts afresh with its 90 s grace
    if (same && p->r_step == 1 && esp_timer_get_time() - p->r_at > 30 * 1000000LL) p->r_step = 0;
    if (!same) { p->r_step = 0; p->r_at = p->r_next_ok = p->r_ok_since = 0; p->r_wait_s = 600; p->was_board = false; }
    if (!p->was_board) p->was_board = wb_get(d->hub_port) == ((uint32_t)d->vid << 16 | d->pid);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    p->h = h; p->addr = d->addr; p->hub_port = d->hub_port; p->vid = d->vid; p->pid = d->pid; p->info[0] = 0; p->log[0] = 0; p->open = true;
    p->open_us = esp_timer_get_time(); p->rx_us = 0;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "port %u: %s %04x:%04x open", d->hub_port, kind(d->vid, d->pid), d->vid, d->pid);
    {   // every address on the bus: the hub's own changing after a drop = the hub itself re-attached
        uint8_t a[16]; int n = 0; char b[80]; int k = 0;
        if (usb_host_device_addr_list_fill(sizeof a, a, &n) == ESP_OK) for (int i = 0; i < n && k < (int)sizeof b - 5; i++) k += snprintf(b + k, sizeof b - k, " %u", a[i]);
        b[k] = 0; ESP_LOGW(TAG, "bus addresses:%s (board %u)", b, d->addr);
    }
}
// what a board shows the head: Espressif's USB Serial/JTAG (303a), a CP210x (10c4), a CH34x/CH343 (1a86), or any device
// with a CDC interface (a USB serial port by the standard). Anything else (a hub, a memory stick, a keyboard, an FTDI
// chip) the head cannot open as a board at all. Decided by the descriptors, never by failed opens: a real board that
// fails to open a few times (a hub blip, an update) is still offered (adopt_orphans' backoff), never written off
static bool boardlike(const usb_device_desc_t *dd, const usb_config_desc_t *cd) {
    if (dd->idVendor == 0x303a || dd->idVendor == 0x10c4 || dd->idVendor == 0x1a86 || dd->bDeviceClass == USB_CLASS_COMM) return true;
    if (!cd) return true;   // its configuration not readable: cannot tell, so offered as before (the backoff bounds it)
    const uint8_t *b = (const uint8_t *)cd; const int total = cd->wTotalLength;
    for (int o = 0; o + 2 <= total && b[o] >= 2; o += b[o])   // every descriptor in the configuration: an interface's class
        if (b[o + 1] == USB_B_DESCRIPTOR_TYPE_INTERFACE && o + 6 <= total && (b[o + 5] == USB_CLASS_COMM || b[o + 5] == USB_CLASS_CDC_DATA)) return true;
    return false;
}
// per USB address, only ever touched by the USB task (client_cb runs in usb_host_client_handle_events there, as
// adopt_orphans does). s_skip: the device there is no board (boardlike false) or a hub: adopt_orphans leaves it alone
// until it leaves the bus. The rest is adopt_orphans' backoff, in seconds from 1 (0: none): first seen unheld, last
// offered, held since, and the offers counted. All of it starts afresh on a new-device event (an address used again)
static bool s_skip[128];
static uint32_t s_since[128], s_tried[128], s_kept[128]; static uint8_t s_tries[128];
static void addr_reset(uint8_t x) { if (x < 128) { s_skip[x] = false; s_since[x] = s_tried[x] = s_kept[x] = 0; s_tries[x] = 0; } }
// a device at this address queued for open_board if it looks like a board; one log line when one does not
static void offer(uint8_t addr) {
    usb_device_handle_t dev; usb_device_info_t info; const usb_device_desc_t *dd; const usb_config_desc_t *cd = NULL;
    if (addr >= 128 || usb_host_device_open(s_client, addr, &dev) != ESP_OK) return;
    if (usb_host_device_info(dev, &info) == ESP_OK && usb_host_get_device_descriptor(dev, &dd) == ESP_OK) {
        if (usb_host_get_active_config_descriptor(dev, &cd) != ESP_OK) cd = NULL;
        if (dd->bDeviceClass != USB_CLASS_HUB && boardlike(dd, cd)) {
            s_skip[addr] = false;
            // the hub port from parent.port_num alone: esp-usb's usb 1.7 leaves parent.dev_hdl NULL for devices behind a hub too
            // (hub.c, IDF-10023); a device on the root port has port_num 0
            newdev_t nd = { addr, info.parent.port_num, dd->idVendor, dd->idProduct };
            xQueueSend(s_new, &nd, 0);
        } else {
            if (!s_skip[addr] && dd->bDeviceClass != USB_CLASS_HUB)
                ESP_LOGW(TAG, "port %u: %04x:%04x is no board (no serial interface): left alone", info.parent.port_num, dd->idVendor, dd->idProduct);
            s_skip[addr] = true;
        }
    }
    usb_host_device_close(s_client, dev);
}
static void client_cb(const usb_host_client_event_msg_t *m, void *arg) {
    if (m->event == USB_HOST_CLIENT_EVENT_NEW_DEV) { addr_reset(m->new_dev.address); offer(m->new_dev.address); }
}
// a device still on the bus that no slot holds for 5 s (its board closed on a dead endpoint, a halted pipe through a
// flaky hub, while it stayed enumerated: no new-device event comes for it) is offered again: 5 s after it is left unheld,
// then no sooner than 30 s after the last offer, the wait doubling up to 10 min. So a board-like device that never opens
// logs a line every 10 min at most, not one every 30 s, a board that opens and dies again at once is not reopened every
// few seconds, and one kept out by a passing cause (host channels still held by a closing handle) is back within 10 min.
// The count starts again once it has been held for a minute or leaves the bus
static void adopt_orphans(const uint8_t *a, int n) {
    const uint32_t now = (uint32_t)(esp_timer_get_time() / 1000000) + 1;
    bool held[128] = { false }, here[128] = { false };
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < PORTS; i++) if ((P[i].open || P[i].gone) && P[i].addr < 128) held[P[i].addr] = true;
    xSemaphoreGive(s_lock);
    for (int i = 0; i < n; i++) if (a[i] < 128) here[a[i]] = true;
    for (int x = 1; x < 128; x++) {
        if (!here[x]) { addr_reset((uint8_t)x); continue; }
        if (s_skip[x]) continue;   // no board, or a hub (offer looked): not offered again while it stays
        if (held[x]) {
            s_since[x] = 0; if (!s_kept[x]) s_kept[x] = now;
            if (now - s_kept[x] >= 60) { s_tried[x] = 0; s_tries[x] = 0; }
            continue;
        }
        s_kept[x] = 0; if (!s_since[x]) s_since[x] = now;
        const uint32_t wait = s_tries[x] >= 6 ? 600 : 30u << (s_tries[x] ? s_tries[x] - 1 : 0);   // after try 1: 30 s, 1, 2, 4, 8 min, then 10
        if (now - s_since[x] >= 5 && (!s_tried[x] || now - s_tried[x] >= wait)) { s_tried[x] = now; if (s_tries[x] < 6) s_tries[x]++; offer((uint8_t)x); }
    }
}
// the handles of boards gone from the hub, closed here: retried every second, given up after 10 tries (the handle and
// its host channels then stay taken, logged; the slot is free again for a board that comes back)
static void close_gone(void) {
    const int64_t now = esp_timer_get_time();
    for (int i = 0; i < PORTS; i++) {
        port_t *p = &P[i];
        if (!p->gone || now < p->gone_at) continue;
        cdc_acm_dev_hdl_t h = p->gone;
        xSemaphoreTake(p->tx, portMAX_DELAY);   // a write in progress on it ends first (it fails on a gone board)
        const esp_err_t e = cdc_acm_host_close(h);
        xSemaphoreGive(p->tx);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (p->gone != h) {}   // not this handle any more (cannot happen while open_board skips such slots): left alone
        else if (e == ESP_OK) p->gone = NULL;
        else if (++p->gone_tries >= 10) { ESP_LOGE(TAG, "port %u: the gone board's handle could not be closed: %s", p->hub_port, esp_err_to_name(e)); p->gone = NULL; }
        else p->gone_at = now + 1000000;
        xSemaphoreGive(s_lock);
    }
}
bool head_board_wifi(int hub_port, int seconds) {
    for (int i = 0; i < PORTS; i++) {
        port_t *p = &P[i];
        if (!p->open || p->hub_port != hub_port) continue;
        char b[24]; int n = seconds < 0 ? snprintf(b, sizeof b, "@3B X\n") : snprintf(b, sizeof b, "@3B W %d\n", seconds);   // < 0: a USB reattach ("@3B X")
        port_write(p, b, n);
        return true;
    }
    return false;
}

// the board's log ring ("@3B L"; link.c sends it line by line): into buf, at most cap bytes. 0 and why in msg when no board is
// open there or it did not answer (a board from before 1.3.7 knows no "L"). One fetch at a time
int head_board_log(int hub_port, char *buf, size_t cap, char *msg, size_t msgn) {
    static SemaphoreHandle_t one; if (!one) one = xSemaphoreCreateMutex();
    if (xSemaphoreTake(one, pdMS_TO_TICKS(20000)) != pdTRUE) { snprintf(msg, msgn, "busy"); return -1; }
    port_t *p = NULL; int n = -1;
    for (int i = 0; i < PORTS; i++) if (P[i].open && P[i].hub_port == hub_port) { p = &P[i]; break; }
    if (!p) { snprintf(msg, msgn, "no board open on port %d", hub_port); goto out; }
    if (!p->dump_done) p->dump_done = xSemaphoreCreateBinary();
    xSemaphoreTake(p->dump_done, 0);
    xSemaphoreTake(s_lock, portMAX_DELAY); p->dump = buf; p->dump_n = 0; p->dump_cap = cap; xSemaphoreGive(s_lock);
    if (!port_write(p, "@3B L\n", 6)) snprintf(msg, msgn, "write failed");
    else {
        // the end mark, or 3 s with no new line (an old board sends none: it never starts), or 30 s in all (a device that
        // keeps sending would hold the web server)
        size_t seen = 0; int quiet = 0; bool done = false, capped = false; const int64_t t0 = esp_timer_get_time();
        while (!(done = xSemaphoreTake(p->dump_done, pdMS_TO_TICKS(250)) == pdTRUE)) {
            size_t now; xSemaphoreTake(s_lock, portMAX_DELAY); now = p->dump_n; xSemaphoreGive(s_lock);
            if (now != seen) { seen = now; quiet = 0; } else if (++quiet >= 12) break;
            if (esp_timer_get_time() - t0 > 30000000LL) { capped = true; break; }
        }
        xSemaphoreTake(s_lock, portMAX_DELAY); n = (int)p->dump_n; xSemaphoreGive(s_lock);
        if (!done) snprintf(msg, msgn, capped ? "cut short: still sending after 30 s" : n ? "cut short: the board went quiet" : "no answer (firmware before 1.3.7?)");
        else if (!n) snprintf(msg, msgn, "the board sent no lines");
        else msg[0] = 0;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY); p->dump = NULL; xSemaphoreGive(s_lock);
out:
    xSemaphoreGive(one);
    return n;
}

static SemaphoreHandle_t s_cam_one;   // one snapshot fetch or stream start at a time
static int seq;                       // the number of each snapshot or stream asked for
// a camera snapshot from the board on hub_port ("@3B C", the board's camcsi.c): the JPEG into buf (at most cap bytes),
// its width and height in *w, *h; the bytes, or -1 with why in msg ("no board", "nocam", "busy", "timeout", ...).
// div 1, 2 or 4 scales it down on the board, q is the JPEG quality. One fetch at a time
int head_board_camera(int hub_port, int div, int q, uint8_t *buf, size_t cap, int *w, int *h, char *msg, size_t msgn) {
    if (!s_cam_one) { snprintf(msg, msgn, "busy"); return -1; }
    if (xSemaphoreTake(s_cam_one, pdMS_TO_TICKS(15000)) != pdTRUE) { snprintf(msg, msgn, "busy"); return -1; }
    port_t *p = NULL; int n = -1;
    for (int i = 0; i < PORTS; i++) if (P[i].open && P[i].hub_port == hub_port) { p = &P[i]; break; }
    if (!p) { snprintf(msg, msgn, "no board open on port %d", hub_port); goto out; }
    if (!p->cam_done) p->cam_done = xSemaphoreCreateBinary();
    if (!p->cam_done) { snprintf(msg, msgn, "no memory"); goto out; }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (p->st_on) {   // a stream is running: its next frame (its size and quality, not the ones asked for)
        const uint32_t from = p->frm_seq; xSemaphoreGive(s_lock);
        for (int i = 0; i < 40; i++) {
            vTaskDelay(pdMS_TO_TICKS(100));
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (!p->st_on) { xSemaphoreGive(s_lock); snprintf(msg, msgn, "busy"); goto out; }
            if (p->frm_seq != from && p->frm_len <= cap) { memcpy(buf, p->frm, p->frm_len); n = (int)p->frm_len; *w = (int)p->frm_w; *h = (int)p->frm_h; msg[0] = 0; xSemaphoreGive(s_lock); goto out; }
            xSemaphoreGive(s_lock);
        }
        snprintf(msg, msgn, "timeout (the stream sent no frame)"); goto out;
    }
    xSemaphoreGive(s_lock);
    xSemaphoreTake(p->cam_done, 0);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    p->cam_n = ++seq; p->cam = buf; p->cam_cap = cap; p->cam_got = p->cam_len = 0; p->cam_end = 0; p->cam_why[0] = 0; p->cam_heard = esp_timer_get_time();
    xSemaphoreGive(s_lock);
    char b[40]; const int k = snprintf(b, sizeof b, "@3B C %d %d %d\n", p->cam_n, div, q);
    if (!port_write(p, b, k)) snprintf(msg, msgn, "write failed");
    else {
        // its end, or 4 s with nothing from it (a board without a camera answers at once; an older one never: it knows no "C"),
        // or 20 s in all
        const int64_t t0 = esp_timer_get_time(); bool done = false;
        while (!(done = xSemaphoreTake(p->cam_done, pdMS_TO_TICKS(250)) == pdTRUE)) {
            int64_t heard; xSemaphoreTake(s_lock, portMAX_DELAY); heard = p->cam_heard; xSemaphoreGive(s_lock);
            const int64_t now = esp_timer_get_time();
            if (now - heard > 4000000LL || now - t0 > 20000000LL) break;
        }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (done && p->cam_end > 0) { n = (int)p->cam_len; *w = (int)p->cam_w; *h = (int)p->cam_h; msg[0] = 0; }
        else if (done) snprintf(msg, msgn, "%s", p->cam_why);
        else snprintf(msg, msgn, p->cam_got ? "timeout (cut short)" : "timeout (no answer: firmware without a camera?)");
        p->cam_end = -1;   // late lines for it are dropped
        xSemaphoreGive(s_lock);
    }
    xSemaphoreTake(s_lock, portMAX_DELAY); p->cam = NULL; xSemaphoreGive(s_lock);
out:
    xSemaphoreGive(s_cam_one);
    return n;
}

// the camera's settings on the board on hub_port ("@3B K <n> <cmd>": "get", "save", "reset" or "<var> <val>"): its JSON
// answer into out; false with why in msg (no board, no answer within 4 s: a board before this knows no "K")
bool head_board_control(int hub_port, const char *cmd, char *out, size_t cap, char *msg, size_t msgn) {
    port_t *p = NULL;
    for (int i = 0; i < PORTS; i++) if (P[i].open && P[i].hub_port == hub_port) { p = &P[i]; break; }
    if (!p) { snprintf(msg, msgn, "no board open on port %d", hub_port); return false; }
    static SemaphoreHandle_t one; if (!one) one = xSemaphoreCreateMutex();
    if (!p->kr_done) p->kr_done = xSemaphoreCreateBinary();
    if (!one || !p->kr_done || xSemaphoreTake(one, pdMS_TO_TICKS(5000)) != pdTRUE) { snprintf(msg, msgn, "busy"); return false; }
    xSemaphoreTake(p->kr_done, 0);
    xSemaphoreTake(s_lock, portMAX_DELAY); p->kr_n = ++seq; p->kr = out; p->kr_cap = cap; out[0] = 0; xSemaphoreGive(s_lock);
    char l[96]; const int k = snprintf(l, sizeof l, "@3B K %d %s\n", p->kr_n, cmd);
    bool ok = port_write(p, l, k) && xSemaphoreTake(p->kr_done, pdMS_TO_TICKS(4000)) == pdTRUE;
    xSemaphoreTake(s_lock, portMAX_DELAY); p->kr = NULL; xSemaphoreGive(s_lock);
    if (!ok) snprintf(msg, msgn, "no answer (firmware without camera settings?)");
    xSemaphoreGive(one);
    return ok;
}

// ---------------------------------------------------------------- a camera stream (/api/head/stream; the board's camcsi.c)
// One viewer a port. begin: "@3B S <id> <div> <q> <fps>" and two frame buffers; frame: the next whole frame copied out
// (the line repeated every 2 s, so the board keeps sending); end: "@3B S <id> 0 0 0" and the buffers freed. The board
// itself stops 5 s after the last line, so a head that went away leaves nothing running
#define ST_CAP (1024 * 1024)
int head_stream_begin(int hub_port, int div, int q, int fps, char *msg, size_t msgn) {
    if (!s_cam_one) { snprintf(msg, msgn, "busy"); return -1; }
    if (xSemaphoreTake(s_cam_one, pdMS_TO_TICKS(15000)) != pdTRUE) { snprintf(msg, msgn, "busy"); return -1; }   // not during a snapshot fetch
    int i = -1;
    for (int k = 0; k < PORTS; k++) if (P[k].open && P[k].hub_port == hub_port) { i = k; break; }
    port_t *p = i >= 0 ? &P[i] : NULL;
    if (!p) snprintf(msg, msgn, "no board open on port %d", hub_port);
    else if (p->st_on) { snprintf(msg, msgn, "busy"); i = -1; }
    else {
        uint8_t *a = heap_caps_malloc(ST_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT), *b = heap_caps_malloc(ST_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!p->cam_done) p->cam_done = xSemaphoreCreateBinary();
        if (!a || !b || !p->cam_done) { free(a); free(b); snprintf(msg, msgn, "no memory"); i = -1; }
        else {
            xSemaphoreTake(p->cam_done, 0);
            xSemaphoreTake(s_lock, portMAX_DELAY);
            p->st_on = true; p->st_id = p->cam_n = ++seq; p->cam = a; p->frm = b; p->cam_cap = ST_CAP; p->cam_len = p->cam_got = p->frm_len = 0;
            p->frm_seq = 0; p->cam_end = 0; p->cam_why[0] = 0; p->st_bad = 0; p->cam_heard = p->st_sent = esp_timer_get_time();
            xSemaphoreGive(s_lock);
            char l[48]; const int k = snprintf(l, sizeof l, "@3B S %d %d %d %d\n", p->st_id, div, q, fps);
            if (!port_write(p, l, k)) { snprintf(msg, msgn, "write failed"); head_stream_end(i); i = -1; }
            else { p->st_div = div; p->st_q = q; p->st_fps = fps; }
        }
    }
    xSemaphoreGive(s_cam_one);
    return i;
}
// the next frame after *seq into buf (at most cap): its bytes (and *seq, *w, *h), 0 when none came within wait_ms, -1 when
// the stream ended (why in msg: the board's CX, no frame for 5 s, the board gone)
int head_stream_frame(int slot, uint32_t *seq, uint8_t *buf, size_t cap, int *w, int *h, int wait_ms, char *msg, size_t msgn) {
    port_t *p = &P[slot];
    const int64_t until = esp_timer_get_time() + wait_ms * 1000LL;
    for (;;) {
        const int64_t now = esp_timer_get_time();
        if (now - p->st_sent > 2000000LL) {   // keep the board sending
            char l[48]; const int k = snprintf(l, sizeof l, "@3B S %d %d %d %d\n", p->st_id, p->st_div, p->st_q, p->st_fps);
            p->st_sent = now; port_write(p, l, k);
        }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int n = 0;
        if (!p->open) { snprintf(msg, msgn, "the board is gone"); n = -1; }
        else if (p->cam_end < 0) { snprintf(msg, msgn, "%s", p->cam_why[0] ? p->cam_why : "ended"); n = -1; }
        else if (p->frm_seq != *seq && p->frm_len) {
            if (p->frm_len > cap) n = -1, snprintf(msg, msgn, "frame too large");
            else { memcpy(buf, p->frm, p->frm_len); n = (int)p->frm_len; *seq = p->frm_seq; *w = (int)p->frm_w; *h = (int)p->frm_h; }
        } else if (now - p->cam_heard > 5000000LL) { snprintf(msg, msgn, "timeout (no frame for 5 s)"); n = -1; }
        xSemaphoreGive(s_lock);
        if (n || now >= until) return n;
        xSemaphoreTake(p->cam_done, pdMS_TO_TICKS(100));
    }
}
void head_stream_end(int slot) {
    port_t *p = &P[slot];
    if (!p->st_on) return;
    char l[48]; const int k = snprintf(l, sizeof l, "@3B S %d 0 0 0\n", p->st_id);
    if (p->open) port_write(p, l, k);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint8_t *a = p->cam, *b = p->frm;
    p->st_on = false; p->cam = p->frm = NULL; p->frm_len = p->cam_len = 0; p->cam_end = -1;
    xSemaphoreGive(s_lock);
    free(a); free(b);
}
unsigned head_stream_bad(int slot) { return P[slot].st_bad; }

// ---------------------------------------------------------------- a firmware push to a board on the hub (link.c receives it)
static SemaphoreHandle_t s_upd_lock;   // one push at a time
static void b64enc(const uint8_t *in, int n, char *out) {
    static const char AL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    int k = 0;
    for (int i = 0; i < n; i += 3) {
        uint32_t v = in[i] << 16 | (i + 1 < n ? in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
        out[k++] = AL[v >> 18 & 63]; out[k++] = AL[v >> 12 & 63];
        out[k++] = i + 1 < n ? AL[v >> 6 & 63] : '='; out[k++] = i + 2 < n ? AL[v & 63] : '=';
    }
    out[k] = 0;
}
// wait up to ms for the board's "@3B O <key> ..." (a reply with another key is passed over, but a B, a failed block,
// ends the wait at once); its value into v. 'B' back means the board stopped on a block, 0 a timeout
static char upd_wait(port_t *p, char key, int ms, char *v, size_t vn) {
    const int64_t until = esp_timer_get_time() + ms * 1000LL;
    for (;;) {
        int64_t left = until - esp_timer_get_time(); if (left < 0) left = 0;
        if (xSemaphoreTake(p->ota, pdMS_TO_TICKS(left / 1000)) != pdTRUE) return 0;
        xSemaphoreTake(s_lock, portMAX_DELAY); char k = p->ota_key; snprintf(v, vn, "%s", p->ota_val); xSemaphoreGive(s_lock);
        if (k == key || k == 'B') return k;
    }
}
// push the image to the board on hub_port; msg gets the outcome. "@3B U <len>", "@3B B <offset> <base64>" blocks, "@3B E";
// the board answers "@3B O U|B|E ...". On any failure "@3B A" drops the board's half-written update. Runs in the web
// task, one at a time
bool head_board_update(int hub_port, const uint8_t *img, int len, char *msg, size_t msgn) {
    port_t *p = NULL;
    for (int i = 0; i < PORTS; i++) if (P[i].open && P[i].hub_port == hub_port) { p = &P[i]; break; }
    if (!p) { snprintf(msg, msgn, "no board open on port %d", hub_port); return false; }
    if (!s_upd_lock) s_upd_lock = xSemaphoreCreateMutex();
    if (!s_upd_lock || xSemaphoreTake(s_upd_lock, 0) != pdTRUE) { snprintf(msg, msgn, "another update is running"); return false; }
    bool ok = false, sent_u = false; char v[16]; char k;
    p->upd = true;
    const int CH = 12288; char *b = malloc(24 + ((CH + 2) / 3) * 4 + 2);
    if (!b) { snprintf(msg, msgn, "no memory"); goto out; }
    while (xSemaphoreTake(p->ota, 0) == pdTRUE) {}   // a stale reply out of the way
    { char u[32]; int n = snprintf(u, sizeof u, "@3B U %d\n", len); sent_u = true; if (!port_write(p, u, n)) { snprintf(msg, msgn, "write failed"); goto out; } }
    k = upd_wait(p, 'U', 30000, v, sizeof v);
    if (k != 'U' || strcmp(v, "ok")) { snprintf(msg, msgn, "board refused: %s", k ? v : "no answer"); if (k == 'U') sent_u = false; goto out; }
    for (int off = 0; off < len; off += CH) {
        int c = len - off > CH ? CH : len - off;
        int h = snprintf(b, 24, "@3B B %d ", off); b64enc(img + off, c, b + h); int bl = strlen(b); b[bl++] = '\n';
        if (!port_write(p, b, bl)) { snprintf(msg, msgn, p->open ? "write failed at %d" : "board went away", off); goto out; }
        if (xSemaphoreTake(p->ota, 0) == pdTRUE) {
            xSemaphoreTake(s_lock, portMAX_DELAY); k = p->ota_key; snprintf(v, sizeof v, "%s", p->ota_val); xSemaphoreGive(s_lock);
            if (k == 'B') { snprintf(msg, msgn, "board error: %s", v); sent_u = false; goto out; }
        }
    }
    if (!port_write(p, "@3B E\n", 6)) { snprintf(msg, msgn, "write failed"); goto out; }
    k = upd_wait(p, 'E', 60000, v, sizeof v);
    if (k == 'E' && !strcmp(v, "ok")) { ok = true; snprintf(msg, msgn, "done, %d bytes, board restarting", len); }
    else { snprintf(msg, msgn, "%s: %s", k == 'B' ? "board error" : "end failed", k ? v : "no answer"); if (k) sent_u = false; }
out:
    if (!ok && sent_u && p->open) port_write(p, "@3B A\n", 6);   // the board's update dropped now, not after its 30 s
    p->upd = false; free(b); xSemaphoreGive(s_upd_lock); return ok;
}
// ---------------------------------------------------------------- a board reset from the head
// The modem lines as esptool drives them for a hard reset into the app: RTS on with DTR off holds the chip in reset (the
// USB Serial/JTAG of an S3, C3, C6 or P4 does it in its own logic, so a board whose firmware hangs is reset too; on a
// CP210x or CH34x board the auto-reset transistors pull EN low), then both off: EN back up with IO0 not held low, so
// it boots its app, not the download mode. USB Serial/JTAG takes the CDC request on its interface 0 (the head opens its
// data interface only), a CP210x its vendor request SET_MHS, the rest the CDC driver's call
static esp_err_t lines(port_t *p, bool dtr, bool rts) {
    if (p->vid == 0x303a) return cdc_acm_host_send_custom_request(p->h, 0x21, 0x22, (dtr ? 1 : 0) | (rts ? 2 : 0), 0, 0, NULL);
    if (p->vid == 0x10c4) return cdc_acm_host_send_custom_request(p->h, 0x41, 0x07, (dtr ? 1 : 0) | (rts ? 2 : 0) | 0x0300, 0, 0, NULL);
    return cdc_acm_host_set_control_line_state(p->h, dtr, rts);
}
static bool board_reset(port_t *p, char *msg, size_t msgn) {
    xSemaphoreTake(p->tx, portMAX_DELAY);   // not in the middle of a write to it
    esp_err_t e = lines(p, false, false);
    if (e == ESP_OK) { vTaskDelay(pdMS_TO_TICKS(20)); e = lines(p, false, true); }
    if (e == ESP_OK) { vTaskDelay(pdMS_TO_TICKS(200)); lines(p, false, false); }   // the release may find the chip already off the bus: it boots its app either way
    xSemaphoreGive(p->tx);
    if (e != ESP_OK) snprintf(msg, msgn, "the reset request failed: %s", esp_err_to_name(e));
    else snprintf(msg, msgn, "reset");
    return e == ESP_OK;
}
// POST /api/head/reset?port=N: the board there reset into its app (not during an update pushed to it)
bool head_board_reset(int hub_port, char *msg, size_t msgn) {
    port_t *p = NULL;
    for (int i = 0; i < PORTS; i++) if (P[i].open && P[i].hub_port == hub_port) { p = &P[i]; break; }
    if (!p) { snprintf(msg, msgn, "no board open on port %d", hub_port); return false; }
    if (p->upd) { snprintf(msg, msgn, "an update is being pushed to it"); return false; }
    const bool ok = board_reset(p, msg, msgn);
    ESP_LOGW(TAG, "port %u: board reset asked from the page: %s", p->hub_port, msg);
    return ok;
}
// A board that says nothing at all (no log, no answer) while its port is open: 90 s since it was opened with nothing
// from it, or 90 s since it last sent anything. Then, once each: "@3B X" (it leaves the bus and comes back: a board
// whose USB is stuck but whose firmware runs); 60 s later, nothing from it since, a reset into its app; after that a
// reset at most every 10 min for that port, the wait doubling to 1 h, and back to 10 min once it has been heard for an
// hour. Counted only while hellos go out (s_hello_since: the head's Wi-Fi up), never during an update, a log dump or a
// camera fetch or stream, and only for a device that answered the hello on its hub port (was_board, kept in NVS over a
// restart of the head). Looked at every 5 s
#define QUIET_US (90 * 1000000LL)
#define REATTACH_WAIT_US (60 * 1000000LL)
static void watch_silent(void) {
    static int64_t last; const int64_t now = esp_timer_get_time();
    if (now - last < 5000000) return;
    last = now;
    // no hellos (the head's Wi-Fi down): a board then has nothing to answer and may well say nothing; not counted as silence
    const int64_t hs = s_hello_since;
    for (int i = 0; i < PORTS; i++) {
        port_t *p = &P[i];
        if (!p->open || p->gone) continue;
        if (p->wb_new) { p->wb_new = false; const uint32_t id = (uint32_t)p->vid << 16 | p->pid; if (wb_get(p->hub_port) != id) wb_put(p->hub_port, id); }
        if (!hs) { if (p->r_step == 1) p->r_step = 0; continue; }
        if (!p->r_wait_s) p->r_wait_s = 600;
        const int64_t heard = p->rx_us, q0 = heard ? heard : p->open_us, quiet_from = q0 > hs ? q0 : hs;
        const bool talks = heard && now - heard < QUIET_US && (p->r_step != 1 || heard > p->r_at);
        if (talks) {
            if (p->r_step) { ESP_LOGI(TAG, "port %u: the board is heard again", p->hub_port); p->r_step = 0; p->r_ok_since = now; }
            if (p->r_ok_since && now - p->r_ok_since > 3600 * 1000000LL && p->r_wait_s != 600) { p->r_wait_s = 600; p->r_ok_since = 0; }
            continue;
        }
        if (p->r_step != 1 && now - quiet_from < QUIET_US) continue;   // not quiet for long enough yet (a port just opened)
        if (p->upd || p->dump || p->cam || p->st_on) continue;   // busy: never touched then
        if (!p->was_board) continue;   // never answered a hello on this port: not known to be a board (any device may be quiet)
        if (p->r_step == 0) {
            ESP_LOGW(TAG, "port %u: nothing from the board for %lld s: asking it to leave the USB bus and come back", p->hub_port, (long long)((now - quiet_from) / 1000000));
            port_write(p, "@3B X\n", 6); p->r_step = 1; p->r_at = now;
        } else if (p->r_step == 1 && now - p->r_at >= REATTACH_WAIT_US && heard <= p->r_at) {
            if (now < p->r_next_ok) continue;   // a reset not long ago: wait
            char m[64]; const bool ok = board_reset(p, m, sizeof m);
            ESP_LOGW(TAG, "port %u: still nothing 60 s after the reattach: board reset (%s); the next one no sooner than %d min", p->hub_port, ok ? "done" : m, p->r_wait_s / 60);
            p->r_next_ok = now + p->r_wait_s * 1000000LL; p->r_wait_s = p->r_wait_s * 2 > 3600 ? 3600 : p->r_wait_s * 2;
            p->r_step = 2; p->r_at = now; p->r_ok_since = 0;
        } else if (p->r_step == 2 && now - p->r_at >= QUIET_US) p->r_step = 0;   // silent again after the reset: a new round (its reset waits for next_ok)
    }
}

// the root port's power off for 1 s, then on: the hub and every board behind it go away mid-transfer and come back, as
// when the hub loses power (a restart of the hub from the page; the test for the gone-hub paths). In usb_task's loop
static volatile bool s_cycle;
void head_hub_cycle(void) { s_cycle = true; }
static void hub_cycle(void) {
    s_cycle = false;
    ESP_LOGI(TAG, "hub power off");
    usb_host_lib_set_root_port_power(false);
    for (int i = 0; i < 5; i++) { usb_host_client_handle_events(s_client, pdMS_TO_TICKS(200)); close_gone(); }
    usb_host_lib_set_root_port_power(true);
    ESP_LOGI(TAG, "hub power on");
}
static void lib_task(void *arg) { for (;;) { uint32_t f; usb_host_lib_handle_events(portMAX_DELAY, &f); } }
static void usb_task(void *arg) {
    newdev_t d; int64_t hello = 0;
    for (;;) {
        usb_host_client_handle_events(s_client, pdMS_TO_TICKS(200));
        close_gone();
        if (s_cycle) hub_cycle();
        watch_silent();
        {   // the addresses on the bus whenever they change (the hub is one of them), looked at every 2 s
            static int64_t seen; static char was[80];
            if (esp_timer_get_time() - seen > 2000000) {
                seen = esp_timer_get_time(); uint8_t a[16]; int n = 0; char b[80]; int k = 0;
                if (usb_host_device_addr_list_fill(sizeof a, a, &n) == ESP_OK) for (int i = 0; i < n && k < (int)sizeof b - 5; i++) k += snprintf(b + k, sizeof b - k, " %u", a[i]);
                b[k] = 0; if (strcmp(b, was)) { ESP_LOGW(TAG, "bus now:%s", k ? b : " nothing"); strcpy(was, b); }
                adopt_orphans(a, n);
            }
        }
        while (xQueueReceive(s_new, &d, 0) == pdTRUE) open_board(&d);
        // the hello only while this head reaches the pool: without it the boards' link goes down within 30 s and they use
        // their own Wi-Fi (a head that said hello would hold them on a dead path)
        if (!wifi_connected()) s_hello_since = 0; else if (!s_hello_since) s_hello_since = esp_timer_get_time();
        if (esp_timer_get_time() - hello > HELLO_S * 1000000LL && wifi_connected()) {
            hello = esp_timer_get_time();
            char b[64]; int n = snprintf(b, sizeof b, "@3B H %lld %s\n", (long long)time(NULL), wifi_hostname());
            for (int i = 0; i < PORTS; i++) if (P[i].open) port_write(&P[i], b, n);
        }
    }
}

void head_start(void) {
    s_cam_one = xSemaphoreCreateMutex();   // made here, not at first use from two servers' tasks
    s_lock = xSemaphoreCreateMutex(); s_jobs = xQueueCreate(16, sizeof(job_t)); s_new = xQueueCreate(8, sizeof(newdev_t));
    // Full Speed only (esp-usb's fsls_only: HCFG.FSLSSupp, kept through every port reset and recovery): the hub then
    // connects at Full Speed and passes the boards on without a transaction translator, which the host library lacks.
    // The root port gets power once the CDC driver is in (below)
    usb_host_config_t hc = { .root_port_unpowered = true, .intr_flags = ESP_INTR_FLAG_LEVEL1, .fsls_only = true };
    if (usb_host_install(&hc) != ESP_OK) { ESP_LOGE(TAG, "USB host not installed: no head mode"); return; }
    xTaskCreatePinnedToCore(lib_task, "usblib", 4096, NULL, 6, NULL, APP_CORE);
    usb_host_client_config_t cc = { .is_synchronous = false, .max_num_event_msg = 64, .async = { .client_event_callback = client_cb } };
    if (usb_host_client_register(&cc, &s_client) != ESP_OK || cdc_acm_host_install(NULL) != ESP_OK) { ESP_LOGE(TAG, "USB client not registered"); return; }
    usb_host_lib_set_root_port_power(true);
    xTaskCreatePinnedToCore(usb_task, "head", 6144, NULL, 5, NULL, APP_CORE);
    xTaskCreatePinnedToCore(relay_task, "headrel", 8192, NULL, 5, NULL, APP_CORE);
    ESP_LOGI(TAG, "head mode: boards on the USB hub reach %s through this board", pool_url());
}

size_t head_json(char *b, size_t n) {
    size_t k = snprintf(b, n, "{\"pool\":\"%s\",\"dropped\":%u,\"ports\":[", pool_url(), s_jobs_dropped);
    const int64_t now = esp_timer_get_time(); bool first = true;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < PORTS && k + 700 < n; i++) {   // a port's entry is under 700 bytes: never a cut one
        const port_t *p = &P[i]; if (!p->vid) continue;
        char lg[sizeof p->log]; jsafe(lg, sizeof lg, p->log);
        k += snprintf(b + k, n - k, "%s{\"port\":%u,\"usb\":\"%04x:%04x\",\"kind\":\"%s\",\"open\":%s,\"board\":%s,\"heard\":%lld,\"posts\":%u,\"failed\":%u,"
                      "\"last\":\"%s\",\"status\":%d,\"lastAgo\":%lld,\"rate\":%.0f,\"log\":\"%s\"}", first ? "" : ",",
                      p->hub_port, p->vid, p->pid, kind(p->vid, p->pid), p->open ? "true" : "false", p->info[0] ? p->info : "null",
                      p->info_us ? (long long)((now - p->info_us) / 1000000) : -1LL, p->posts, p->failed, p->last_path, p->last_status,
                      p->req_us ? (long long)((now - p->req_us) / 1000000) : -1LL, p->rate, lg);
        first = false;
    }
    xSemaphoreGive(s_lock);
    if (k < n) k += snprintf(b + k, n - k, "]}");
    return k;
}
