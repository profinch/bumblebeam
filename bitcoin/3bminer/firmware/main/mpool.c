#include "mpool.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "cJSON.h"
#include "wifi.h"
#include <string.h>
#include <stdlib.h>
#include <time.h>
static const char *TAG = "mpool";
static const char *const HOSTS[] = { "https://mempool.bumblebeam.org/api", "https://mempool.space/api" };
static int64_t s_bad[2];                 // when a host last failed: skipped for 10 minutes (the last one never)
static mpool_t s_d; static SemaphoreHandle_t s_lock;
// the chart: one price per half hour, by the half hour's number since 1970
static double s_px[MP_CHART]; static int64_t s_slot[MP_CHART];
static void chart_put(int64_t t, double usd) { int64_t k = t / 1800; s_px[k % MP_CHART] = usd; s_slot[k % MP_CHART] = k; }
static void chart_build(void) {   // the last 24 h in order, from the first known half hour; a gap is a straight line
    int64_t now = time(NULL) / 1800; int n = 0; int64_t pk = -1; double pv = 0;
    for (int64_t k = now - MP_CHART + 1; k <= now; k++) {
        int i = k % MP_CHART; if (s_slot[i] != k) continue;
        if (pk >= 0) for (int64_t g = pk + 1; g < k && n < MP_CHART; g++) s_d.chart[n++] = (float)(pv + (s_px[i] - pv) * (g - pk) / (k - pk));
        if (n < MP_CHART) s_d.chart[n++] = (float)s_px[i];
        pk = k; pv = s_px[i];
    }
    s_d.chart_n = n;
}
typedef struct { char *b; int n, cap; } buf_t;
static esp_err_t on_data(esp_http_client_event_t *e) {
    buf_t *b = *(buf_t **)e->user_data;
    if (e->event_id == HTTP_EVENT_ON_DATA && b->n + e->data_len < b->cap) { memcpy(b->b + b->n, e->data, e->data_len); b->n += e->data_len; b->b[b->n] = 0; }
    return ESP_OK;
}
// GET path from the first host that answers 200: its first 12 KB as text (a longer answer is cut), or NULL
#define MEM 12288
static char *mem;   // in PSRAM (mpool_start)
static const char *get_text(const char *path) {
    buf_t b = { mem, 0, MEM };
    for (int h = 0; h < 2; h++) {
        if (h == 0 && s_bad[0] && esp_timer_get_time() - s_bad[0] < 600LL * 1000000) continue;
        char url[160]; snprintf(url, sizeof url, "%s%s", HOSTS[h], path); b.n = 0; mem[0] = 0;
        // one client a host, kept open between requests: a TLS handshake costs the core seconds, a request on it nothing
        static esp_http_client_handle_t cl[2]; static buf_t *cur;
        if (!cl[h]) {
            esp_http_client_config_t c = { .url = url, .crt_bundle_attach = esp_crt_bundle_attach, .timeout_ms = 8000, .event_handler = on_data, .user_data = &cur, .buffer_size = 2048, .keep_alive_enable = true };
            if (!(cl[h] = esp_http_client_init(&c))) continue;
        } else esp_http_client_set_url(cl[h], url);
        cur = &b; esp_err_t e = esp_http_client_perform(cl[h]); int st = esp_http_client_get_status_code(cl[h]);
        if (e != ESP_OK) { esp_http_client_cleanup(cl[h]); cl[h] = NULL; }
        if (e == ESP_OK && st == 200 && b.n) { if (!h) s_bad[0] = 0; return mem; }
        ESP_LOGW(TAG, "%s: %s, status %d", url, esp_err_to_name(e), st); if (!h) s_bad[0] = esp_timer_get_time();
    }
    return NULL;
}
static cJSON *get(const char *path) { const char *s = get_text(path); return s ? cJSON_Parse(s) : NULL; }   // cJSON_Delete it
// the number after the next "key": at or after *p, moving *p past it; false when there is none
static bool next_num(const char **p, const char *key, double *v) {
    char k[24]; snprintf(k, sizeof k, "\"%s\":", key); const char *q = strstr(*p, k); if (!q) return false;
    char *e; *v = strtod(q + strlen(k), &e); *p = e; return e != q + strlen(k);
}
static double num(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k); return cJSON_IsNumber(v) ? v->valuedouble : 0; }
static double hist_price(int64_t t) {   // the USD price at a time (the explorer keeps one an hour)
    char p[96]; snprintf(p, sizeof p, "/v1/historical-price?currency=USD&timestamp=%lld", (long long)t);
    cJSON *j = get(p); double v = 0;
    if (j) { const cJSON *a = cJSON_GetObjectItemCaseSensitive(j, "prices"); if (cJSON_IsArray(a) && cJSON_GetArraySize(a) > 0) v = num(cJSON_GetArrayItem(a, 0), "USD"); cJSON_Delete(j); }
    return v;
}
static void task(void *a) {
    int64_t t_price = 0, t_24h = 0, t_blocks = 0, t_fees = 0, t_avg = 0; bool seeded = false;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        if (!wifi_connected() || time(NULL) < 1700000000) continue;   // no network or no clock yet
        int64_t now = time(NULL);
        if (now - t_price >= 120) {   // the price, as often as the explorer updates it
            cJSON *j = get("/v1/prices");
            if (j) { double u = num(j, "USD"); cJSON_Delete(j); if (u > 0) { t_price = now; xSemaphoreTake(s_lock, portMAX_DELAY); s_d.usd = u; s_d.price_ok = true; chart_put(now, u); chart_build(); xSemaphoreGive(s_lock); } }
            else t_price = now - 60;   // again in a minute
        }
        if (!seeded && s_d.price_ok) {   // the chart's past: one price every 2 h of the last day
            for (int k = 12; k >= 1; k--) { double u = hist_price(now - k * 7200); if (u > 0) { xSemaphoreTake(s_lock, portMAX_DELAY); chart_put(now - k * 7200, u); xSemaphoreGive(s_lock); } }
            xSemaphoreTake(s_lock, portMAX_DELAY); chart_build(); xSemaphoreGive(s_lock); seeded = true;
        }
        if (now - t_24h >= 1800) { double u = hist_price(now - 86400); if (u > 0) { t_24h = now; xSemaphoreTake(s_lock, portMAX_DELAY); s_d.usd_24h = u; xSemaphoreGive(s_lock); } else t_24h = now - 1500; }
        if (now - t_blocks >= 60) {
            // ~3 KB a block with the explorer's extras: the first ones' "height" and "timestamp" read from the text
            const char *s = get_text("/blocks");
            if (s) {
                int32_t hh[3]; int64_t tt[3]; int n = 0; double v;
                for (const char *p = s; n < 3; n++) { if (!next_num(&p, "height", &v)) break; hh[n] = (int32_t)v; if (!next_num(&p, "timestamp", &v)) break; tt[n] = (int64_t)v; }
                if (n) { xSemaphoreTake(s_lock, portMAX_DELAY); memcpy(s_d.height, hh, sizeof hh); memcpy(s_d.time, tt, sizeof tt); s_d.blocks_n = n; xSemaphoreGive(s_lock); t_blocks = now; }
            }
        }
        if (now - t_fees >= 60) {
            cJSON *j = get("/v1/fees/recommended");
            if (j) { xSemaphoreTake(s_lock, portMAX_DELAY); s_d.fee_fast = (int)num(j, "fastestFee"); s_d.fee_hour = (int)num(j, "hourFee"); s_d.fees_ok = true; xSemaphoreGive(s_lock); cJSON_Delete(j); t_fees = now; }
        }
        if (now - t_avg >= 600) {
            cJSON *j = get("/v1/difficulty-adjustment");
            if (j) { int ms = (int)num(j, "timeAvg"); cJSON_Delete(j); if (ms > 0) { s_d.block_avg_s = ms / 1000; t_avg = now; } }
        }
    }
}
void mpool_start(void) {
    s_lock = xSemaphoreCreateMutex(); mem = heap_caps_malloc(MEM, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); if (!mem) return;
    xTaskCreatePinnedToCoreWithCaps(task, "mpool", 8192, NULL, 1, NULL, 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);   // TLS needs the stack; no flash access from it
}
void mpool_get(mpool_t *out) { xSemaphoreTake(s_lock, portMAX_DELAY); *out = s_d; xSemaphoreGive(s_lock); }
