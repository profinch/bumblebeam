#include "logbuf.h"
#include "esp_log.h"
#include "esp_attr.h"
#include "esp_system.h"
#if CONFIG_SPIRAM_ALLOW_NOINIT_SEG_EXTERNAL_MEMORY
#include "esp_cache.h"
#endif
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <stddef.h>
#define CAP LOGBUF_CAP
#define MAGIC 0x3B106B0FU
// not cleared at start: a software restart (a watchdog, a panic, an update, esp_restart) keeps the lines from before it.
// The magic and the bounds tell a ring left by the last run from what a power-up leaves in RAM
// the first KBs of PSRAM do not survive a restart on the P4 (start-up writes there: seen, not documented): the ring starts 4 KB in
#if CONFIG_SPIRAM_ALLOW_NOINIT_SEG_EXTERNAL_MEMORY
#define PAD 4096
#else
#define PAD 4      // in internal RAM (noinit there too) the start is not overwritten: no 4 KB of padding off the heap
#endif
static EXT_RAM_NOINIT_ATTR struct { char pad[PAD]; uint32_t magic; uint32_t head, len; char ring[CAP]; } s;   // head: where the next byte goes
static SemaphoreHandle_t s_lock; static vprintf_like_t s_prev;
// PSRAM sits behind a write-back cache that a restart does not write out: each line is pushed to the chip as it is put
// (a few hundred bytes every few seconds), or the ring after a restart would hold what the cache last let go of
static void sync(const void *a, size_t n) {
#if CONFIG_SPIRAM_ALLOW_NOINIT_SEG_EXTERNAL_MEMORY
    if (n) esp_cache_msync((void *)a, n, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
#else
    (void)a; (void)n;
#endif
}
static void put(const char *b, int n) {
    const uint32_t from = s.head;
    for (int i = 0; i < n; i++) { s.ring[s.head] = b[i]; s.head = (s.head + 1) % CAP; }
    if (n > 0) s.len = s.len + n > CAP ? CAP : s.len + n;
    if (n <= 0) return;
    if (from < s.head) sync(s.ring + from, s.head - from);
    else { sync(s.ring + from, CAP - from); sync(s.ring, s.head); }   // wrapped
    sync(&s.magic, 12);   // magic, head, len
}
// every log line goes to the serial port as before and into the ring (sdkconfig: no colour codes). The line is formatted
// into a static buffer under a lock taken without waiting: a line logged while another is being copied misses the ring
// (only the ring: the serial port still gets it), and no task's stack pays for a second copy of the line
static int tee(const char *fmt, va_list ap) {
    if (xSemaphoreTake(s_lock, 0) == pdTRUE) {
        static char line[200]; va_list c; va_copy(c, ap); int n = vsnprintf(line, sizeof line, fmt, c); va_end(c);
        if (n >= (int)sizeof line) { n = sizeof line - 1; line[n - 1] = '\n'; }
        put(line, n);
        xSemaphoreGive(s_lock);
    }
    return s_prev(fmt, ap);
}
static const char *why(esp_reset_reason_t r) {
    switch (r) {
    case ESP_RST_POWERON: return "power on"; case ESP_RST_SW: return "software restart"; case ESP_RST_PANIC: return "crash";
    case ESP_RST_INT_WDT: return "interrupt watchdog"; case ESP_RST_TASK_WDT: return "task watchdog"; case ESP_RST_WDT: return "watchdog";
    case ESP_RST_BROWNOUT: return "brownout"; case ESP_RST_DEEPSLEEP: return "deep sleep"; case ESP_RST_EXT: return "reset pin";
    default: return "other";
    }
}
void logbuf_start(void) {
    const esp_reset_reason_t r = esp_reset_reason();
    const bool kept = s.magic == MAGIC && s.head < CAP && s.len <= CAP && r != ESP_RST_POWERON;
    if (!kept) { s.magic = MAGIC; s.head = 0; s.len = 0; sync(&s.magic, 12); }
    else { char b[80]; put(b, snprintf(b, sizeof b, "---- restarted (%s): the lines above are from before ----\n", why(r))); }
    s_lock = xSemaphoreCreateMutex(); s_prev = esp_log_set_vprintf(tee);
}
size_t logbuf_read(char *dst, size_t cap) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t n = s.len < cap ? s.len : cap, from = (s.head + CAP - n) % CAP;
    for (size_t i = 0; i < n; i++) dst[i] = s.ring[(from + i) % CAP];
    bool cut = n < s.len || s.len == CAP;
    xSemaphoreGive(s_lock);
    if (cut) { char *nl = memchr(dst, '\n', n); if (nl) { size_t k = nl + 1 - dst; memmove(dst, nl + 1, n - k); n -= k; } }   // start at a whole line
    return n;
}
