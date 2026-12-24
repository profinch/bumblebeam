// The head link (link.h): a board's puzzle requests carried over its console port by a head that is on the network
#include "link.h"
#include "config.h"
#include "wifi.h"
#include "version.h"
#include "swarm.h"   // g_ota_busy
#include "logbuf.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_ota_ops.h"
#include "esp_app_format.h"
#include "puzzle.h"   // puzzle_before_restart
#include "camcsi.h"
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
#include "esp_intr_alloc.h"
#include "soc/interrupts.h"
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
static void send_str(const char *s) { send_line(s, strlen(s)); }
void link_send(const char *s, size_t n) { send_line(s, n); }
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
// Bulk data out (a camera snapshot: hundreds of KB): written to the USB Serial/JTAG FIFO here, 64 bytes at a time, the
// task asleep until the host has taken the last packet (the FIFO-empty interrupt), so the search on this core runs
// meanwhile. The console's own write spins on the FIFO byte by byte (the core lost to the search for the whole send) and
// drops what it cannot place within 50 ms (a cut line). stdout is held for the line, so no log line lands inside it.
// False when the host took nothing for 500 ms (the line is then cut: the head drops it)
static SemaphoreHandle_t s_tx_sem; static intr_handle_t s_tx_intr;
static void tx_isr(void *arg) {
    (void)arg;
    usb_serial_jtag_ll_disable_intr_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY); usb_serial_jtag_ll_clr_intsts_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY);
    BaseType_t w = pdFALSE; xSemaphoreGiveFromISR(s_tx_sem, &w); if (w) portYIELD_FROM_ISR();
}
bool link_send_bulk(const char *s, size_t n) {
    if (!s_tx_sem) {
        s_tx_sem = xSemaphoreCreateBinary();
        if (!s_tx_sem || esp_intr_alloc(ETS_USB_SERIAL_JTAG_INTR_SOURCE, 0, tx_isr, NULL, &s_tx_intr) != ESP_OK) { ESP_LOGW(TAG, "no FIFO interrupt: bulk sends go through the console"); s_tx_intr = NULL; }
    }
    if (!s_tx_intr) { send_line(s, n); return true; }
    bool ok = true;
    flockfile(stdout); fflush(stdout);
    // to its end, and then until the FIFO takes data again: the console's write drops a byte at once when the FIFO is full
    // and its own last write was over 50 ms ago (as it is after a bulk send), so the next log line would lose its start
    for (size_t o = 0; o < n || !usb_serial_jtag_ll_txfifo_writable();) {
        if (!usb_serial_jtag_ll_txfifo_writable()) {
            xSemaphoreTake(s_tx_sem, 0);
            usb_serial_jtag_ll_clr_intsts_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY); usb_serial_jtag_ll_ena_intr_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY);
            const bool got = usb_serial_jtag_ll_txfifo_writable() || xSemaphoreTake(s_tx_sem, pdMS_TO_TICKS(500)) == pdTRUE;
            usb_serial_jtag_ll_disable_intr_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY);
            if (!got) { ok = false; break; }
            continue;
        }
        o += usb_serial_jtag_ll_write_txfifo((const uint8_t *)s + o, n - o);
        usb_serial_jtag_ll_txfifo_flush();
    }
    funlockfile(stdout);
    return ok;
}
#else
bool link_send_bulk(const char *s, size_t n) { send_line(s, n); return true; }
#endif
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
    char b[240]; int n = snprintf(b, sizeof b, "@3B I {\"board\":\"%s\",\"name\":\"%s\",\"ver\":\"%s\",\"wifi\":%s,\"ip\":\"%s\",\"off\":%s,\"hold\":%lld%s%s}\n", CONFIG_BOARD_ID,
                                  nm, FW_VERSION, wifi_connected() ? "true" : "false", wifi_connected() ? wifi_ip() : "", wifi_paused() ? "true" : "false", hold > 0 ? (long long)hold : 0LL,
                                  CONFIG_BOARD_NO_RADIO_ON ? ",\"radio\":false" : "",   // no Wi-Fi at all: the head's card offers no button
                                  camcsi_present() ? ",\"cam\":true" : "");   // a camera: the head's card offers a snapshot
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
// ---------------------------------------------------------------- firmware update over the link (head -> board)
// The head pushes a new image here, so a board with no network of its own (wt0132-p4) is updated without a computer:
//   "@3B U <total>"         begin: esp_ota_begin on the other slot (an update left half-done is dropped first); the
//                           board answers "@3B O U ok|<why>"
//   "@3B B <offset> <b64>"  a block of the image at that offset; on an error (a gap included) "@3B O B <why>" and stop
//   "@3B E"                 end: the board marker and the image's own SHA (esp_ota_end) checked, the boot slot set;
//                           "@3B O E ok", then it restarts into it (the bootloader takes the old one back if it fails)
//   "@3B A"                 the head gave up: the update is dropped
// The search keeps running meanwhile (rx_task outranks it). An update with no block for 30 s is dropped, so a head that
// went away mid-way does not leave the board unable to take the next one.
#define OTA_IDLE_US (30LL * 1000000)
static esp_ota_handle_t s_ota; static const esp_partition_t *s_ota_part; static bool s_ota_on;
static int s_ota_got, s_ota_total; static bool s_mark; static int64_t s_ota_last;
static char s_mtail[sizeof FW_BOARD_MARKER]; static int s_mtl;
static void ota_reply(const char *k, const char *v) { char b[48]; int n = snprintf(b, sizeof b, "@3B O %s %s\n", k, v); send_line(b, n); }
static void ota_drop(void) { if (s_ota_on) { esp_ota_abort(s_ota); s_ota_on = false; g_ota_busy = false; } }
static void ota_abort(const char *why) {
    ota_drop();
    if (why) { ESP_LOGW(TAG, "link update stopped: %s", why); ota_reply("B", why); }
}
// the board marker (version.h) scanned across the blocks: an image for another board is refused (the anchored
// "=id;" keeps one board id from matching inside another)
static void mark_scan(const uint8_t *d, int n) {
    if (s_mark) return;
    static const char MK[] = FW_BOARD_MARKER; const int ml = sizeof MK - 1;
    for (int i = 0; i < n && !s_mark; i++) {
        if (s_mtl < ml) { s_mtail[s_mtl++] = d[i]; }
        else { memmove(s_mtail, s_mtail + 1, ml - 1); s_mtail[ml - 1] = d[i]; }
        if (s_mtl == ml && !memcmp(s_mtail, MK, ml)) s_mark = true;
    }
}
// base64 decoded in place (3 bytes out for every 4 characters in, so the output never overtakes the input); returns the
// bytes, or -1 on a bad character; '=' pads the tail
static int b64dec(char *s) {
    static const char AL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    static int8_t T[256]; static bool init;
    if (!init) { for (int i = 0; i < 256; i++) T[i] = -1; for (int i = 0; i < 64; i++) T[(uint8_t)AL[i]] = i; init = true; }
    uint8_t *o = (uint8_t *)s; int acc = 0, bits = 0, k = 0;
    for (const char *p = s; *p; p++) {
        if (*p == '=') break;
        int8_t v = T[(uint8_t)*p]; if (v < 0) return -1;
        acc = (acc << 6 | v) & 0xFFFFFF; bits += 6;
        if (bits >= 8) { bits -= 8; o[k++] = (acc >> bits) & 0xFF; }
    }
    return k;
}
static void ota_begin(const char *a) {
    long total = strtol(a, NULL, 10);
    if (s_ota_on) { ESP_LOGW(TAG, "link update: a new one replaces the one under way"); ota_drop(); }
    if (!ota_claim()) { ota_reply("U", "busy"); return; }   // a Wi-Fi upload under way, or its restart
    const esp_partition_t *run = esp_ota_get_running_partition(); esp_ota_img_states_t st;
    if (run && esp_ota_get_state_partition(run, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY) { g_ota_busy = false; ota_reply("U", "pending"); return; }
    s_ota_part = esp_ota_get_next_update_partition(NULL);
    if (!s_ota_part || total < 65536 || total > (long)s_ota_part->size) { g_ota_busy = false; ota_reply("U", "range"); return; }
    if (esp_ota_begin(s_ota_part, total, &s_ota) != ESP_OK) { g_ota_busy = false; ota_reply("U", "beginfail"); return; }
    s_ota_on = true; s_ota_got = 0; s_ota_total = (int)total; s_mark = false; s_mtl = 0; s_ota_last = esp_timer_get_time();
    ESP_LOGI(TAG, "link update: %ld bytes -> %s", total, s_ota_part->label);
    ota_reply("U", "ok");
}
static void ota_block(char *a) {
    if (!s_ota_on) return;
    char *e; long off = strtol(a, &e, 10);
    if (e == a || *e != ' ') { ota_abort("syntax"); return; }
    if (off != s_ota_got) { ota_abort("gap"); return; }   // a line lost or cut on the way
    int n = b64dec(e + 1); const uint8_t *d = (const uint8_t *)(e + 1);
    if (n < 0) { ota_abort("b64"); return; }
    if (s_ota_got + n > s_ota_total) { ota_abort("size"); return; }
    if (s_ota_got == 0 && (n == 0 || d[0] != ESP_IMAGE_HEADER_MAGIC)) { ota_abort("notimage"); return; }
    mark_scan(d, n);
    if (esp_ota_write(s_ota, d, n) != ESP_OK) { ota_abort("writefail"); return; }
    s_ota_got += n; s_ota_last = esp_timer_get_time();
}
// the restart in a task of its own: puzzle_before_restart hands the slices back through the head, and their answers
// come in through rx_task, which must keep reading
static void ota_restart_task(void *arg) {
    (void)arg; vTaskDelay(pdMS_TO_TICKS(300)); puzzle_before_restart(3000); esp_restart();
}
static void ota_end(void) {
    if (!s_ota_on) { ota_reply("E", "noupd"); return; }
    const char *why = !s_mark ? "marker" : s_ota_got != s_ota_total ? "short" : NULL;
    if (why) { ota_drop(); ota_reply("E", why); return; }
    s_ota_on = false;   // esp_ota_end frees the handle whatever it returns
    if (esp_ota_end(s_ota) != ESP_OK) { g_ota_busy = false; ota_reply("E", "endfail"); return; }
    if (esp_ota_set_boot_partition(s_ota_part) != ESP_OK) { g_ota_busy = false; ota_reply("E", "bootfail"); return; }
    ESP_LOGI(TAG, "link update done, %d bytes -> %s, restarting", s_ota_got, s_ota_part->label);
    ota_reply("E", "ok");   // g_ota_busy stays: no upload starts in the restart's shadow
    if (xTaskCreatePinnedToCore(ota_restart_task, "linkrst", 4096, NULL, 3, NULL, APP_CORE) != pdPASS) { puzzle_keep_find(); vTaskDelay(pdMS_TO_TICKS(300)); esp_restart(); }
}

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
// The USB port watched once a second: what the host did on the bus - frames (SOF), IN tokens (the host asking for our
// data), OUT packets (its data to us), bus resets - while a head that was there says nothing, logged when it is heard
// again. A reattach (off the bus for half a second, so the hub sees the board unplugged and plugged in again) is only on
// the head's "@3B X" (POST /api/head/wifi?port=N&x=1); USB_STUCK_S > 0 would do it by itself after that many seconds of
// silence: off, as that has not yet been seen to help a board the head lost
#define USB_STUCK_S 0
static struct { uint32_t sof, in, out, reset, fifo_full; } s_us;   // seconds in which each was seen, since the head went silent
static uint32_t s_reattach;
// off the bus for half a second, then back: D+ pull-up off (both lines pulled down, as a host's), then the reset values
// put back (D+ pull-up on, no pull-downs) before the override is let go - letting go alone leaves the pads as last set
static void usb_reattach(void) {
    s_reattach++;
    const usb_serial_jtag_pull_override_vals_t off = { .dp_pu = false, .dm_pu = false, .dp_pd = true, .dm_pd = true };
    const usb_serial_jtag_pull_override_vals_t on = { .dp_pu = true, .dm_pu = false, .dp_pd = false, .dm_pd = false };
    usb_serial_jtag_ll_phy_enable_pull_override(&off); vTaskDelay(pdMS_TO_TICKS(500));
    usb_serial_jtag_ll_phy_enable_pull_override(&on); vTaskDelay(pdMS_TO_TICKS(10)); usb_serial_jtag_ll_phy_disable_pull_override();
}
static void usb_watch(void) {
    static int64_t last; static int32_t silent_since; static bool was_up; static int32_t last_fix;
    const int64_t t = esp_timer_get_time(); if (t - last < 1000000) return; last = t;
    const uint32_t m = USB_SERIAL_JTAG_INTR_SOF | USB_SERIAL_JTAG_INTR_TOKEN_REC_IN_EP1 | USB_SERIAL_JTAG_INTR_SERIAL_OUT_RECV_PKT | USB_SERIAL_JTAG_INTR_BUS_RESET;
    const uint32_t r = usb_serial_jtag_ll_get_intraw_mask() & m; usb_serial_jtag_ll_clr_intsts_mask(r);
    const bool full = !usb_serial_jtag_ll_txfifo_writable();
    const int32_t now = now_s(), quiet = s_hello_s ? now - s_hello_s : 0;
    if (s_hello_s && quiet > 15) {   // the head silent (it says hello every 10 s)
        if (!silent_since) { silent_since = now; memset(&s_us, 0, sizeof s_us); }
        s_us.sof += !!(r & USB_SERIAL_JTAG_INTR_SOF); s_us.in += !!(r & USB_SERIAL_JTAG_INTR_TOKEN_REC_IN_EP1);
        s_us.out += !!(r & USB_SERIAL_JTAG_INTR_SERIAL_OUT_RECV_PKT); s_us.reset += !!(r & USB_SERIAL_JTAG_INTR_BUS_RESET); s_us.fifo_full += full;
        if (USB_STUCK_S > 0 && quiet > USB_STUCK_S && now - last_fix > USB_STUCK_S) { last_fix = now; usb_reattach(); }
        was_up = true;
    } else if (was_up && quiet <= 15) {
        ESP_LOGW(TAG, "usb: head silent %ld s: frames %lu s, IN tokens %lu s, OUT packets %lu s, bus resets %lu s, tx FIFO full %lu s; reattached %lu times so far",
                 (long)(now - silent_since), (unsigned long)s_us.sof, (unsigned long)s_us.in, (unsigned long)s_us.out, (unsigned long)s_us.reset, (unsigned long)s_us.fifo_full, (unsigned long)s_reattach);
        was_up = false; silent_since = 0;
    }
}
#else
static void usb_watch(void) {}
static void usb_reattach(void) {}
#endif
// "@3B L": the board's log ring (logbuf.c) to the head, one "@3B L <line>" per line, then "@3B LE <lines>". Sent from a
// task of its own at a low priority, so the link keeps reading (an answer to a request is not held up) and the search
// loses nothing it would notice: ~350 lines once, when someone opens the log
static volatile bool s_dumping;
static void dump_body(void) {
#if CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY
    // in PSRAM: such a board may have only ~2 KB of internal RAM free (malloc tries internal first for small blocks)
    char *t = malloc(LOGBUF_CAP + 1), *o = heap_caps_malloc(260, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); int lines = 0;
#else
    char *t = malloc(LOGBUF_CAP + 1), *o = malloc(260); int lines = 0;
#endif
    if (t && o) {
        const size_t n = logbuf_read(t, LOGBUF_CAP); t[n] = 0;
        for (char *a = t; *a;) {
            char *e = strchr(a, '\n'); if (e) *e = 0;
            int k = snprintf(o, 260 - 1, "@3B L %s", a); if (k > 258) k = 258;
            for (int i = 6; i < k; i++) if ((unsigned char)o[i] < 0x20) o[i] = ' ';
            o[k++] = '\n'; send_line(o, k); lines++;
            if (!e) break;
            a = e + 1;
        }
    }
    else { send_str("@3B L (the board had no memory for its log just now)\n"); lines = 1; }
    char b[32]; send_line(b, snprintf(b, sizeof b, "@3B LE %d\n", lines));
    free(t); free(o);
}
#if CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY
// one task for good, made at the first fetch, its stack in PSRAM: an S3 with its hot code in IRAM (the s3-mini) has
// ~2 KB of internal RAM free, too little for a 3 KB stack there (1.3.7 answered such a fetch with no lines). Never
// deleted: deleting a task with an external stack needs a helper task in internal RAM, the very thing missing
static TaskHandle_t s_dump_task;
static void dump_task(void *arg) { (void)arg; for (;;) { ulTaskNotifyTake(pdTRUE, portMAX_DELAY); dump_body(); s_dumping = false; } }
static void dump_log(void) {   // the task's stack: 3 KB, 1.5 KB of it left after a dump on a wt0132-p4, 1.2 KB on an s3-mini (measured)
    if (s_dumping) return;
    s_dumping = true;
    if (!s_dump_task) {
        // its control block in internal RAM (FreeRTOS wants it there, ~350 B), taken only when a log is first fetched
        StackType_t *st = heap_caps_malloc(3072, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        StaticTask_t *tcb = heap_caps_malloc(sizeof(StaticTask_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (st && tcb) s_dump_task = xTaskCreateStatic(dump_task, "logdump", 3072, NULL, 1, st, tcb);
        if (!s_dump_task) { free(st); free(tcb); }
    }
    if (s_dump_task) xTaskNotifyGive(s_dump_task);
    else { s_dumping = false; send_str("@3B L (the board had no memory for its log task)\n"); send_str("@3B LE 1\n"); }
}
#else
static void dump_task(void *arg) { (void)arg; dump_body(); s_dumping = false; vTaskDelete(NULL); }
static void dump_log(void) {   // the task's stack: 3 KB, 1.5 KB of it left after a dump on a wt0132-p4, 1.2 KB on an s3-mini (measured)
    if (s_dumping) return;
    s_dumping = true;
    if (xTaskCreate(dump_task, "logdump", 3072, NULL, 1, NULL) != pdPASS) {
        s_dumping = false; send_str("@3B L (the board had no memory for its log task)\n"); send_str("@3B LE 1\n");
    }
}
#endif
static void rx_task(void *arg) {
    (void)arg;
    char *line = NULL; int len = 0; bool ours = false, skip = false; char head[4]; int hn = 0;
    uint8_t b[64];
    for (;;) {
        int n = rx(b, sizeof b);
        if (n <= 0) {
            usb_watch();
            if (s_ota_on && esp_timer_get_time() - s_ota_last > OTA_IDLE_US) ota_abort("timeout");   // the head went away
            vTaskDelay(n < 0 ? pdMS_TO_TICKS(100) : s_ota_on ? 1 : pdMS_TO_TICKS(5)); continue;   // an update: the FIFO drained each tick
        }
        for (int i = 0; i < n; i++) {
            char c = b[i];
            if (c == '\n' || c == '\r') {
                if (ours && line && !skip) {
                    line[len] = 0;
                    if (line[0] == 'H' && line[1] == ' ') hello(line + 2);
                    else if (line[0] == 'R' && line[1] == ' ') answer(line + 2);
                    else if (line[0] == 'W' && line[1] == ' ') hold(line + 2);
                    else if (line[0] == 'U' && line[1] == ' ') ota_begin(line + 2);
                    else if (line[0] == 'B' && line[1] == ' ') ota_block(line + 2);
                    else if (line[0] == 'E' && (line[1] == ' ' || line[1] == 0)) ota_end();
                    else if (line[0] == 'L' && line[1] == 0) dump_log();
#if CONFIG_BOARD_HAS_CSI_CAMERA
                    else if (line[0] == 'C' && line[1] == ' ') camcsi_request(line + 2);   // a snapshot (camcsi.h); "@3B CX <n> nocam" when a look finds no camera
                    else if (line[0] == 'S' && line[1] == ' ') camcsi_stream(line + 2);   // a stream of frames (camcsi.h)
                    else if (line[0] == 'K' && line[1] == ' ') camcsi_control(line + 2);   // the camera's settings (camcsi.h)
#else
                    // no camera in this build: said at once, so the head answers 404 now, not 504 after its wait
                    else if ((line[0] == 'C' || line[0] == 'S' || line[0] == 'K') && line[1] == ' ') {
                        const int n = atoi(line + 2); char b[64];
                        if (line[0] == 'K') link_send(b, snprintf(b, sizeof b, "@3B KR %d {\"error\":\"nocam\"}\n", n));
                        else link_send(b, snprintf(b, sizeof b, "@3B CX %d nocam\n", n));
                    }
#endif
                    else if (line[0] == 'X' && line[1] == 0) { ESP_LOGW(TAG, "usb: reattach asked by the head"); usb_reattach(); }
                    else if (line[0] == 'A' && (line[1] == ' ' || line[1] == 0)) { if (s_ota_on) { ota_drop(); ESP_LOGW(TAG, "link update dropped by the head"); } }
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
    if (xTaskCreatePinnedToCore(rx_task, "link", 8192, NULL, 4, NULL, APP_CORE) != pdPASS) ESP_LOGE(TAG, "no memory for the link task: no head link");
#if !CONFIG_PZ_HEAD && !CONFIG_BOARD_NO_RADIO
    xTaskCreatePinnedToCore(radio_task, "linkradio", 3072, NULL, 2, NULL, APP_CORE);
#endif
}
