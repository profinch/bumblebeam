#include "logbuf.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#define CAP LOGBUF_CAP
static char s_ring[CAP]; static size_t s_head, s_len;   // s_head: where the next byte goes
static SemaphoreHandle_t s_lock; static vprintf_like_t s_prev;
// every log line goes to the serial port as before and into the ring (sdkconfig: no colour codes). The line is formatted
// into a static buffer under a lock taken without waiting: a line logged while another is being copied misses the ring
// (only the ring: the serial port still gets it), and no task's stack pays for a second copy of the line
static int tee(const char *fmt, va_list ap) {
    if (xSemaphoreTake(s_lock, 0) == pdTRUE) {
        static char line[200]; va_list c; va_copy(c, ap); int n = vsnprintf(line, sizeof line, fmt, c); va_end(c);
        if (n >= (int)sizeof line) { n = sizeof line - 1; line[n - 1] = '\n'; }
        for (int i = 0; i < n; i++) { s_ring[s_head] = line[i]; s_head = (s_head + 1) % CAP; }
        if (n > 0) s_len = s_len + n > CAP ? CAP : s_len + n;
        xSemaphoreGive(s_lock);
    }
    return s_prev(fmt, ap);
}
void logbuf_start(void) { s_lock = xSemaphoreCreateMutex(); s_prev = esp_log_set_vprintf(tee); }
size_t logbuf_read(char *dst, size_t cap) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t n = s_len < cap ? s_len : cap, from = (s_head + CAP - n) % CAP;
    for (size_t i = 0; i < n; i++) dst[i] = s_ring[(from + i) % CAP];
    bool cut = n < s_len || s_len == CAP;
    xSemaphoreGive(s_lock);
    if (cut) { char *nl = memchr(dst, '\n', n); if (nl) { size_t s = nl + 1 - dst; memmove(dst, nl + 1, n - s); n -= s; } }   // start at a whole line
    return n;
}
