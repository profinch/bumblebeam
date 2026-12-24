// Bench build (PZ_BENCH): the walk timed on the board with no pool. Two workers as puzzle.c starts them (priority 1, one a
// core, 2^18-key blocks, core 1 on its own copy of the iG table) on a fixed range of puzzle #71 with 256 targets, Wi-Fi up.
// First a guard: a walk that must hit known keys (their hash160s from Python) and nothing else
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "config.h"
#include "wifi.h"
#include "pz_engine.h"
static const char *TAG = "bench";
#include "pz_bench_vec.inc"
#define NGUARD ((int)(sizeof GUARD_OFF / sizeof GUARD_OFF[0]))
static const uint32_t BASE[8] = { 0x12345678, 0x9abcdef0, 0x40 };   // 2^70 + 0x9abcdef012345678

static pz_tables_t *T;
static fe_t *s_scratch[2]; static ge_t *s_tbl[2];
static volatile int s_mask, s_stop, s_busy;
static volatile uint32_t s_in_block[2]; static volatile uint64_t s_walked[2];
static volatile uint32_t s_next;
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static void no_hit(void *a, const uint32_t k[8], int t) { (void)a; (void)k; (void)t; }

static void worker(void *arg) {
    const int core = (int)(intptr_t)arg;
    pz_walk_t w = { T, no_hit, NULL, &s_stop, &s_in_block[core], s_scratch[core], s_tbl[core], NULL };
    for (;;) {
        uint32_t from[8], cnt = 0;
        portENTER_CRITICAL(&s_mux);
        if (!s_stop && (s_mask >> core & 1)) {
            cnt = 1u << 18; uint64_t c = s_next; s_next += cnt; s_busy++;
            for (int i = 0; i < 8; i++) { c += BASE[i]; from[i] = (uint32_t)c; c >>= 32; }
        }
        portEXIT_CRITICAL(&s_mux);
        if (!cnt) { vTaskDelay(pdMS_TO_TICKS(10)); continue; }
        const uint32_t got = pz_walk(&w, from, cnt);
        portENTER_CRITICAL(&s_mux); s_walked[core] += got; s_in_block[core] = 0; s_busy--; portEXIT_CRITICAL(&s_mux);
        vTaskDelay(1);
    }
}
static uint64_t walked(int core) { portENTER_CRITICAL(&s_mux); const uint64_t v = s_walked[core] + s_in_block[core]; portEXIT_CRITICAL(&s_mux); return v; }
static void set_mask(int mask) {
    s_mask = 0; s_stop = 1; while (s_busy) vTaskDelay(pdMS_TO_TICKS(5));
    s_next = 0; s_stop = 0; s_mask = mask;
}
static void phase(const char *name, int mask, int secs) {
    set_mask(mask); vTaskDelay(pdMS_TO_TICKS(1500));
    const uint64_t a0 = walked(0), a1 = walked(1); const int64_t t0 = esp_timer_get_time();
    vTaskDelay(pdMS_TO_TICKS(secs * 1000));
    const uint64_t b0 = walked(0), b1 = walked(1); const double dt = (esp_timer_get_time() - t0) / 1e6;
    const double r0 = (b0 - a0) / dt, r1 = (b1 - a1) / dt;
    ESP_LOGI(TAG, "BENCH %s: core0 %.0f k/s (%.0f cyc)  core1 %.0f k/s (%.0f cyc)  total %.0f k/s", name, r0, r0 > 0 ? 240e6 / r0 : 0, r1, r1 > 0 ? 240e6 / r1 : 0, r0 + r1);
}
void pz_bench_micro(uint32_t out[8]);   // pz_engine.c: mean cycles of the walk's pieces (not the metric)
static void micro(const char *name, int mask) {
    set_mask(mask); vTaskDelay(pdMS_TO_TICKS(1500));
    uint32_t m[8]; pz_bench_micro(m);
    ESP_LOGI(TAG, "BENCH micro %s: mul %u sqr %u add %u sub %u inv %u h160 %u rmd %u sha %u", name, (unsigned)m[0], (unsigned)m[1], (unsigned)m[2], (unsigned)m[3], (unsigned)m[4], (unsigned)m[5], (unsigned)m[6], (unsigned)m[7]);
}

// the guard: the known keys hit, each once, with the right key, and no decoy; through the shared table and core 1's copy
static struct { int n, bad; uint8_t seen[NGUARD]; } s_g;
static void guard_hit(void *a, const uint32_t k[8], int t) {
    (void)a; s_g.n++;
    uint32_t want[8]; uint64_t c = t < NGUARD ? GUARD_OFF[t] : 0; for (int i = 0; i < 8; i++) { c += BASE[i]; want[i] = (uint32_t)c; c >>= 32; }
    if (t >= NGUARD || memcmp(want, k, 32) || s_g.seen[t]++) s_g.bad++;
}
static bool guard(void) {
    pz_targets_set(T, GUARD_H160, NGUARD + 3);
    bool ok = true;
    for (int v = 0; v < 2; v++) {
        volatile int stop = 0; volatile uint32_t done = 0;
        pz_walk_t w = { T, guard_hit, NULL, &stop, &done, s_scratch[v], v ? s_tbl[1] : NULL, NULL };
        memset(&s_g, 0, sizeof s_g);
        const uint32_t got = pz_walk_copy(&w, BASE, GUARD_CNT, v < PZ_COPIES ? v : 0);
        const bool good = got == GUARD_CNT && s_g.n == NGUARD && !s_g.bad;
        ESP_LOGI(TAG, "BENCH guard %d: %d/%d keys hit, %d bad: %s", v, s_g.n, NGUARD, s_g.bad, good ? "OK" : "FAILED");
        ok &= good;
    }
    return ok;
}

static void task(void *arg) {
    (void)arg;
    for (int i = 0; i < 20 && !wifi_connected(); i++) vTaskDelay(pdMS_TO_TICKS(1000));
    const bool hw = pz_hw_init();
    ESP_LOGI(TAG, "BENCH start: K %d, SHA engine %s, wifi %s, heap %u, core 1 table copy %s", PZ_K, hw ? "on" : "off", wifi_connected() ? "up" : "down",
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT), s_tbl[1] ? "yes" : "no");
    const bool ok = guard();
    static uint8_t tg[PZ_MAX_TARGETS][20]; uint32_t x = 0x9E3779B9;
    for (int i = 0; i < PZ_MAX_TARGETS; i++) for (int j = 0; j < 20; j++) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; tg[i][j] = x; }
    pz_targets_set(T, tg, PZ_MAX_TARGETS);
    for (int c = 0; c < 2; c++) xTaskCreatePinnedToCore(worker, c ? "pz1" : "pz0", 4096, (void *)(intptr_t)c, 1, NULL, c);
    for (int pass = 1;; pass++) {
        phase(ok ? "both" : "both (GUARD FAILED)", 3, 30);
        if (pass == 1) { phase("core0 alone", 1, 8); phase("core1 alone", 2, 8); micro("idle", 0); micro("core 0 walking", 1); ESP_LOGI(TAG, "BENCH end of pass 1"); }
    }
}

void pz_bench_start(void) {
    T = heap_caps_malloc(sizeof *T, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    pz_tables_init(T);
    for (int c = 0; c < 2; c++) s_scratch[c] = heap_caps_malloc(PZ_SCRATCH_FE * sizeof(fe_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t n = (PZ_K + 1) * sizeof(ge_t);
    s_tbl[1] = heap_caps_malloc(n, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    memcpy(s_tbl[1], T->tbl, PZ_K * sizeof(ge_t)); s_tbl[1][PZ_K] = T->jump;
    xTaskCreatePinnedToCore(task, "pzbench", 8192, NULL, 5, NULL, APP_CORE);
}
