// The classic ESP32: core 0 drives the SHA engine kernel (mine*.S) with interrupts disabled in chunks, core 1 runs the
// software hasher. Other chips (ESP32-S3: its SHA engine is another design, no kernel for it yet): the software hasher on
// both cores, core 0 standing in for the engine (hashRate, total hashes) and core 1 as the software side
#include "miner.h"
#include "stratum.h"
#include "job.h"
#include "swarm.h"   // g_ota_busy
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_cpu.h"
#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ESP32
#define HW_ENGINE 1   // the classic ESP32's engine and its kernels (mine*.S)
#include "esp_private/periph_ctrl.h"
#include "soc/periph_defs.h"
#endif
#include <string.h>
#include <stdlib.h>
#include <math.h>
#include "sha256.h"
#include "esp_heap_caps.h"
#include "esp_random.h"
#if CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32C3 || CONFIG_IDF_TARGET_ESP32C6 || CONFIG_IDF_TARGET_ESP32P4 || CONFIG_IDF_TARGET_ESP32S31
#define HW_MID 1   // an engine that continues from a midstate (hwsha.c)
#include "hwsha.h"
#endif
static const char *TAG = "miner";
miner_stats_t g_miner;
#if HW_ENGINE
extern uint32_t hwmine(uint32_t *tbl, uint32_t nonce_start, uint32_t count, uint32_t E, uint32_t d2);
// mine2.S (tools/gen_mine2.py): START of block 1 after K header words + deferred hit test; same interface
extern uint32_t hwmine_k6(uint32_t *, uint32_t, uint32_t, uint32_t, uint32_t);
typedef uint32_t (*kernel_fn)(uint32_t *, uint32_t, uint32_t, uint32_t, uint32_t);
// the index is the API's kernel number (info "kernel", /api/bench?k=); 1, 2, 4, 5 were k8, k7, k5, k4, no longer built (1.3 KB of IRAM)
static const kernel_fn s_kernels[] = { hwmine, NULL, NULL, hwmine_k6 };
#define NKERNELS (sizeof s_kernels / sizeof s_kernels[0])
bool miner_kernel_ok(uint32_t k) { return k < NKERNELS && s_kernels[k]; }
// hwmine_k6 (index 3): START after 6 words + deferred hit test. Swept: W1 passes 23..40, W2 >= 35, W3 >= 22, L1 >= 3, L2 8 (reads word 7 one cycle
// earlier than hwmine, so L2 needs +1); 25/36/23/6/8 = 251.7 bench cycles/nonce, misses at the same ~1 per 4-30M noise level as hwmine.
// k5/k4 (START after 5 or 4 words) never pass: the stores lose the race against the engine reading W[i].
volatile uint32_t g_kernel = 3;
#else
bool miner_kernel_ok(uint32_t k) { (void)k; return false; }
volatile uint32_t g_kernel = 0;
#endif
volatile uint32_t g_sw_enabled = 1;   // core-1 software hasher on/off (A/B against the engine rate)
#define ENGINE_E 68
#define LOAD_D2  8
#define CHUNK    16384
#if HW_ENGINE
static uint32_t DRAM_ATTR s_tbl[32];   // the kernel's table: header words 0..18, padding 19..22, hit mask 23, hit flag 24, waits 25..29
#endif
static const uint8_t genesis[80] = {
    0x01,0x00,0x00,0x00, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
    0x3b,0xa3,0xed,0xfd,0x7a,0x7b,0x12,0xb2,0x7a,0xc7,0x2c,0x3e,0x67,0x76,0x8f,0x61,0x7f,0xc8,0x1b,0xc3,0x88,0x8a,0x51,0x32,0x3a,0x9f,0xb8,0xaa,0x4b,0x1e,0x5e,0x4a,
    0x29,0xab,0x5f,0x49, 0xff,0xff,0x00,0x1d, 0x1d,0xac,0x2b,0x7c };
bench_t g_bench;
volatile uint32_t g_timing[5] = { 24, 35, 22, 4, 8 };   // live waits for g_kernel (hwmine itself: 30/36/23/6/7)
#if HW_ENGINE
// live per-stage waits (tbl[25..29]): before CONTINUE, before LOAD H1, before LOAD H2, settle after LOAD H1, after LOAD H2.
// Swept with /api/bench (fixed header, 8-bit mask, hit set vs a reference run): hard limits 30/35/22/3-4/6;
// 30/36/23/6/7 gave 0 errors in 64M nonces = 258.4 bench cycles/nonce vs 272.4 for the old uniform E=68/d2=8.
// 24/35/22/4/8 (0.8.0): over ~100M nonces each against 25/36/23/6/8, as few engine errors (2 to 4) and 5 cycles a nonce
// less (246.75 against 251.77); 23 for the first wait already gives 10-16 errors in 16M, 7 for the last breaks it
static void set_timing(const volatile uint32_t *t) { for (int i = 0; i < 5; i++) s_tbl[25 + i] = t[i]; }
static void run_bench(void) {
    // fixed header (genesis words) and an 8-bit mask: ~n/256 hits, each re-verified in software; the hit set must match a reference run
    uint32_t save[32]; memcpy(save, s_tbl, sizeof save);
    uint32_t w[19]; for (int i = 0; i < 19; i++) w[i] = s_tbl[i] = ((uint32_t)genesis[4*i] << 24) | ((uint32_t)genesis[4*i+1] << 16) | ((uint32_t)genesis[4*i+2] << 8) | genesis[4*i+3];
    s_tbl[23] = 0x000000FFu; set_timing(g_bench.t);
    uint32_t hits = 0, bad = 0, sum = 0; uint64_t cyc = 0; const uint32_t base = 0x40000000u, end = base + g_bench.n; uint32_t n = base;
    while (n < end) {
        uint32_t cnt = end - n < CHUNK ? end - n : CHUNK;
        s_tbl[24] = 0; portDISABLE_INTERRUPTS(); uint32_t c0 = esp_cpu_get_cycle_count(); uint32_t r = s_kernels[miner_kernel_ok(g_bench.k) ? g_bench.k : 0](s_tbl, n, cnt, ENGINE_E, LOAD_D2); cyc += esp_cpu_get_cycle_count() - c0; portENABLE_INTERRUPTS();
        if (s_tbl[24]) { uint32_t H[8]; job_hash(w, r, H); hits++; if (H[7] & 0xFF) bad++; sum = sum * 31 + r; n = r + 1; } else n = r;
        if ((hits & 63) == 0) taskYIELD();
        if (hits > (g_bench.n >> 6) + 64) { bad += 1000000; break; }   // broken timing reports ~every nonce as a hit: bail out instead of crawling
    }
    memcpy(s_tbl, save, sizeof save);
    g_bench.cyc_per_kn = (uint32_t)(cyc * 1000 / g_bench.n); g_bench.hits = hits; g_bench.bad = bad; g_bench.sum = sum;
    if (g_bench.apply && bad == 0) { for (int i = 0; i < 5; i++) g_timing[i] = g_bench.t[i]; if (miner_kernel_ok(g_bench.k)) g_kernel = g_bench.k; }
    set_timing(g_timing);
    ESP_LOGI(TAG, "bench k=%u t=%u/%u/%u/%u/%u n=%u: %u.%03u cyc/nonce hits %u bad %u sum %08x", (unsigned)g_bench.k, (unsigned)g_bench.t[0], (unsigned)g_bench.t[1], (unsigned)g_bench.t[2], (unsigned)g_bench.t[3], (unsigned)g_bench.t[4], (unsigned)g_bench.n, (unsigned)(g_bench.cyc_per_kn / 1000), (unsigned)(g_bench.cyc_per_kn % 1000), (unsigned)hits, (unsigned)bad, (unsigned)sum);
}
#endif
// hashes are checked down to this difficulty even when the pool asks for more, so the best difficulty keeps moving on a
// pool that sets 1 or higher (public-pool); stratum submits only those that reach the pool's (about 1 in 4 s at 1 MH/s)
#define SEEN_DIFF 0.001
// extranonce2: the engine takes the even values, the software hasher the odd ones, so they never hash the same header even
// when the pool gives a 1-byte extranonce2 (it goes out as its lowest bytes); a random start per job spreads restarts
#define EN2_START(odd) ((esp_random() & 0x7fffff) << 1 | (odd))
static uint32_t hit_mask_for(double pool_diff) {
    if (pool_diff > SEEN_DIFF) pool_diff = SEEN_DIFF;
    // a share needs >= 32 + floor(log2(diff)) leading zero bits of the hash number, whose top 32 bits are bswap(word7)
    int bits = 32 + (int)floor(log2(pool_diff > 0 ? pool_diff : 1e-9));
    if (bits >= 32) return 0xFFFFFFFFu;
    if (bits <= 8) return 0x000000FFu;
    return __builtin_bswap32(~(0xFFFFFFFFu >> bits));
}
#if HW_ENGINE
static bool selftest(void) {
    for (int i = 0; i < 19; i++) s_tbl[i] = ((uint32_t)genesis[4*i] << 24) | ((uint32_t)genesis[4*i+1] << 16) | ((uint32_t)genesis[4*i+2] << 8) | genesis[4*i+3];
    s_tbl[23] = 0xFFFFFFFFu; const uint32_t tgt = 0x1dac2b7cu; uint32_t hits = 0, hitn = 0, cyc = 0, total = 0;
    for (uint32_t n0 = tgt - 100000; n0 < tgt + 100000; n0 += 20000) {
        uint32_t n = n0, endn = n0 + 20000;
        while (n < endn) { s_tbl[24] = 0; portDISABLE_INTERRUPTS(); uint32_t c0 = esp_cpu_get_cycle_count(); uint32_t r = s_kernels[g_kernel](s_tbl, n, endn - n, ENGINE_E, LOAD_D2); cyc += esp_cpu_get_cycle_count() - c0; portENABLE_INTERRUPTS(); if (s_tbl[24]) { hits++; hitn = r; n = r + 1; } else n = endn; }
        total += 20000; vTaskDelay(1);
    }
    bool ok = (hits == 1 && hitn == tgt);
    // single-nonce digest check: after hwmine returns, TEXT[0..7] holds H2 of the last nonce processed
    { uint32_t w[19]; for (int i = 0; i < 19; i++) w[i] = s_tbl[i]; uint32_t H[8]; job_hash(w, tgt, H);
      s_tbl[24] = 0; portDISABLE_INTERRUPTS(); uint32_t r = s_kernels[g_kernel](s_tbl, tgt, 1, ENGINE_E, LOAD_D2); portENABLE_INTERRUPTS();
      volatile uint32_t *T = (volatile uint32_t *)0x3ff03000; uint32_t E[8]; for (int i = 0; i < 8; i++) E[i] = T[i];
      ESP_LOGI(TAG, "single nonce: ret %08x hit %u | engine %08x %08x .. %08x | sw %08x %08x .. %08x", (unsigned)r, (unsigned)s_tbl[24], (unsigned)E[0], (unsigned)E[1], (unsigned)E[7], (unsigned)H[0], (unsigned)H[1], (unsigned)H[7]); }
    ESP_LOGI(TAG, "SELFTEST %s: %.1f cycles/nonce = %.1f KH/s (hits %u, nonce %08x)", ok ? "OK" : "WRONG", (double)cyc / total, 240000.0 * total / cyc, (unsigned)hits, (unsigned)hitn);
    return ok;
}
static void task(void *arg) {
    periph_module_enable(PERIPH_SHA_MODULE);
    s_tbl[19] = 0x80000000u; s_tbl[20] = 640; s_tbl[21] = 256; s_tbl[22] = 1; s_tbl[23] = 0xFFFFFFFFu; set_timing(g_timing);
    selftest();
    static job_t job; static session_t sess; uint32_t seq = 0; static uint32_t w[19]; uint32_t en2 = 0; uint64_t next = 0; bool have = false;
    int64_t win_t = esp_timer_get_time(); uint64_t win_h = 0;
    s_tbl[19] = 0x80000000u; s_tbl[20] = 640; s_tbl[21] = 256; s_tbl[22] = 1; s_tbl[23] = 0xFFFFFFFFu;
    for (;;) {
        if (g_bench.req) { g_bench.req = 0; run_bench(); g_bench.done = 1; }
        if (stratum_get_job(&job, &sess, &seq)) {
            en2 = EN2_START(0);
            next = 0; job_build_words(&job, &sess, en2, w); memcpy(s_tbl, w, 19 * 4); have = true;
            ESP_LOGI(TAG, "new job seq %u en2 %08x", (unsigned)seq, (unsigned)en2);
        }
        if (!have || !g_stratum.connected || !stratum_job_live(seq)) { have = false; vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        // all 2^32 nonces of an extranonce2, then the next one of this hasher
        if (next > 0xFFFFFFFFull) { en2 += 2; next = 0; job_build_words(&job, &sess, en2, w); memcpy(s_tbl, w, 19 * 4); continue; }
        s_tbl[23] = hit_mask_for(stratum_pool_diff());
        uint32_t nonce = (uint32_t)next, count = 0x100000000ull - next < CHUNK ? (uint32_t)(0x100000000ull - next) : CHUNK;
        s_tbl[24] = 0;
        portDISABLE_INTERRUPTS();
        uint32_t c0 = esp_cpu_get_cycle_count();
        uint32_t r = s_kernels[g_kernel](s_tbl, nonce, count, ENGINE_E, LOAD_D2);
        uint32_t cyc = esp_cpu_get_cycle_count() - c0;
        portENABLE_INTERRUPTS();
        uint32_t done = (s_tbl[24] ? r + 1 : r) - nonce;   // modulo 2^32: the last chunk ends at nonce 0
        win_h += done; g_miner.total_hashes += done; if (done) g_miner.kernel_cycles = cyc / done;
        if (s_tbl[24]) { candidate_t c = { .job_seq = seq, .en2 = en2, .nonce_word = r }; memcpy(c.w, w, sizeof w); stratum_submit_candidate(&c); g_miner.candidates++; }
        next += done;
        int64_t now = esp_timer_get_time();
        if (now - win_t >= 5000000) { g_miner.hashrate = (double)win_h * 1e6 / (now - win_t); win_t = now; win_h = 0; }
        if ((g_miner.total_hashes & 0xFFFFF) < done) taskYIELD();   // let core-0 housekeeping run occasionally
    }
}
#endif
// core 1: software sha256d in idle time, own extranonce2 range. A compact rolled SHA-256 (sha256.c, ~1 KB of code) with a
// midstate per job: it stays in the flash cache whatever the layout of the image. The unrolled nerdSHA256plus (20 KB) did 8.2k
// cycles a hash in one build and 44k in the next, when other code happened to share its cache lines; this one does ~10k always.
// A hit is word 7 under the engine's mask for the pool difficulty, so its shares count like the engine's.
typedef struct { uint32_t w[19], mid[8]; sha256d_pre_t pre; } swjob_t;
static void sw_prep(swjob_t *j) {
    memcpy(j->mid, SHA256_IV, 32); sha256_compress(j->mid, j->w); sha256d_prep(&j->pre, j->mid, j->w + 16);
}
static inline uint32_t sw_h7(swjob_t *j, uint32_t nonce_word) { return sha256d_h7(&j->pre, nonce_word); }
// An engine for hashtask: scan nonces n.. (count of them) and stop at the first hit (*hit) or after the last; the job is
// the header words, its midstate and the software hasher's precomputed part
typedef uint32_t (*scan_fn)(swjob_t *j, uint32_t n, uint32_t count, uint32_t mask, bool *hit);
typedef struct { int odd; scan_fn scan; uint32_t chunk; } engine_t;
static uint32_t sw_scan(swjob_t *j, uint32_t n, uint32_t count, uint32_t mask, bool *hit) {
    for (uint32_t end = n + count; n != end; n++) if (!(sw_h7(j, n) & mask)) { *hit = true; return n; }
    *hit = false; return n;
}
#if HW_MID
static uint32_t hw_scan(swjob_t *j, uint32_t n, uint32_t count, uint32_t mask, bool *hit) { return hwsha_scan(j->mid, j->w + 16, n, count, mask, hit); }
// the engine against sha256.c: the genesis header's whole digest, its nonce found by a scan, and the speed. False = do not use it
static bool hw_selftest(void) {
    static swjob_t j; for (int i = 0; i < 19; i++) j.w[i] = ((uint32_t)genesis[4*i] << 24) | ((uint32_t)genesis[4*i+1] << 16) | ((uint32_t)genesis[4*i+2] << 8) | genesis[4*i+3];
    sw_prep(&j); const uint32_t tgt = 0x1dac2b7cu;
    uint32_t E[8], H[8]; hwsha_digest(j.mid, j.w + 16, tgt ^ 1, E); job_hash(j.w, tgt ^ 1, H);
    bool same = !memcmp(E, H, sizeof E);
    bool hit; uint32_t c0 = esp_cpu_get_cycle_count(); uint32_t r = hwsha_scan(j.mid, j.w + 16, tgt - 20000, 40000, 0xFFFFFFFFu, &hit); uint32_t cyc = esp_cpu_get_cycle_count() - c0;
    uint32_t done = r - (tgt - 20000) + 1; bool ok = same && hit && r == tgt;
    // every hit under an 8-bit mask over 64K nonces, each checked in software
    { uint32_t hits = 0, bad = 0; for (uint32_t x = 0x50000000u, e = x + 65536; x != e; ) { bool h; uint32_t q = hwsha_scan(j.mid, j.w + 16, x, e - x, 0x000000FFu, &h); if (!h) break; hits++; uint32_t D[8]; job_hash(j.w, q, D); if (D[7] & 0xFF) bad++; x = q + 1; }
      uint32_t sw = 0; for (uint32_t x = 0x50000000u; x != 0x50000000u + 65536; x++) if (!(sw_h7(&j, x) & 0xFF)) sw++;
      ESP_LOGI(TAG, "SHA engine 8-bit hits over 64K: %u (software %u), wrong %u", (unsigned)hits, (unsigned)sw, (unsigned)bad); if (bad || hits != sw) ok = false; }
    ESP_LOGI(TAG, "SHA engine SELFTEST%s %s: digest %s, hit %s at %08x, %.1f cycles/nonce = %.1f KH/s", hwsha_safe ? " (safe)" : "", ok ? "OK" : "WRONG", same ? "same" : "DIFFERENT",
             hit ? "yes" : "no", (unsigned)r, (double)cyc / done, CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ * 1000.0 * done / cyc);
    if (ok) g_miner.kernel_cycles = cyc / done;
    return ok;
}
#endif
// one hashing task: arg is its engine_t. odd 1 = the software side (odd extranonce2, sw counters, g_sw_enabled), 0 = the
// engine side (even extranonce2, the engine counters)
static void hashtask(void *arg) {
    const engine_t *const eng = arg; const int odd = eng->odd;
    // this task's own job copy (a job_t is ~3.9 KB: on the heap, not on the stack nor as a static the engine boards would not use)
    job_t *const job = malloc(sizeof *job); session_t *const sess = malloc(sizeof *sess); swjob_t *const sj = malloc(sizeof *sj);
    if (!job || !sess || !sj) { ESP_LOGE(TAG, "hasher %d: no memory", odd); vTaskDelete(NULL); }
    volatile double *const rate = odd ? &g_miner.sw_hashrate : &g_miner.hashrate;
    volatile uint64_t *const hashes = odd ? &g_miner.sw_hashes : &g_miner.total_hashes;
    const volatile uint32_t one = 1; const volatile uint32_t *const enabled = odd ? &g_sw_enabled : &one;
    uint32_t seq = 0, en2 = 0, nonce = 0; bool have = false; int64_t win_t = esp_timer_get_time(); uint64_t win_h = 0;
#if CONFIG_FREERTOS_UNICORE
    int64_t idle_t = win_t;
#endif
    for (;;) {
        if (stratum_get_job(job, sess, &seq)) {
            en2 = EN2_START(odd); nonce = 0;
            job_build_words(job, sess, en2, sj->w); sw_prep(sj); have = true;
        }
        // a firmware upload: the core goes to the network and the flash writes (one core on the C3); a restart follows
        if (g_ota_busy) { *rate = 0; win_t = esp_timer_get_time(); win_h = 0; vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        if (!have || !g_stratum.connected || !*enabled || !stratum_job_live(seq)) { have = have && g_stratum.connected && stratum_job_live(seq); if (!*enabled) *rate = 0; vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        const uint32_t mask = hit_mask_for(stratum_pool_diff());
        const uint32_t cnt = 0x100000000ull - nonce < eng->chunk ? (uint32_t)(0x100000000ull - nonce) : eng->chunk, end = nonce + cnt;   // end 0 = this extranonce2 done
        for (uint32_t n = nonce; n != end; ) {
            bool hit; uint32_t r = eng->scan(sj, n, end - n, mask, &hit);
            if (!hit) break;
            candidate_t c = { .job_seq = seq, .en2 = en2, .nonce_word = r }; memcpy(c.w, sj->w, sizeof sj->w); stratum_submit_candidate(&c); if (!odd) g_miner.candidates++;
            n = r + 1;
        }
        nonce = end; if (!nonce) { en2 += 2; job_build_words(job, sess, en2, sj->w); sw_prep(sj); }
        win_h += cnt; *hashes += cnt;
        int64_t now = esp_timer_get_time();
        if (now - win_t >= 5000000) { *rate = (double)win_h * 1e6 / (now - win_t); win_t = now; win_h = 0; }
#if CONFIG_FREERTOS_UNICORE
        if (now - idle_t >= 1000000) { idle_t = now; vTaskDelay(1); continue; }   // the idle task's tick (deleted tasks' memory, its hooks)
#endif
        taskYIELD();
    }
}
// cycles per software hash on the calling core (core 1 when called from httpd); *ok: the digest word matches job_hash
uint32_t sw_bench_cycles(int *ok) {
    static swjob_t j; for (int i = 0; i < 19; i++) j.w[i] = ((uint32_t)genesis[4*i] << 24) | ((uint32_t)genesis[4*i+1] << 16) | ((uint32_t)genesis[4*i+2] << 8) | genesis[4*i+3];
    sw_prep(&j); volatile uint32_t sink = 0;
    uint32_t c0 = esp_cpu_get_cycle_count();
    for (uint32_t n = 0; n < 4096; n++) sink ^= sw_h7(&j, n);
    uint32_t c = (esp_cpu_get_cycle_count() - c0) / 4096;
    uint32_t H[8]; job_hash(j.w, 0x1dac2b7cu, H); *ok = sw_h7(&j, 0x1dac2b7cu) == H[7] && H[7] == 0;   // the genesis nonce: word 7 is zero
    return c;
}
void miner_start(void) {
    static engine_t sw1 = { 1, sw_scan, 2048 };
#if HW_ENGINE
    if (xTaskCreatePinnedToCore(task, "miner", 8192, NULL, 10, NULL, 0) != pdPASS)
#else
    static engine_t e0 = { 0, sw_scan, 2048 };
#if HW_MID
    hwsha_init();   // core 1 here, but the engine is one block for both cores; only core 0's task drives it
    // a chunk is how long a new job can wait for the hasher. One core: 4096 nonces = 9 ms at 450 KH/s (16384 were 36 ms); a
    // share found on a job the pool has just dropped comes back "Job not found", and that window is ~0.2 s of round trip already
#if CONFIG_FREERTOS_UNICORE
    if (hw_selftest() || (hwsha_safe = 1, hw_selftest())) { e0.scan = hw_scan; e0.chunk = 4096; }
#else
    if (hw_selftest() || (hwsha_safe = 1, hw_selftest())) { e0.scan = hw_scan; e0.chunk = 16384; }
#endif
#endif
#if CONFIG_FREERTOS_UNICORE
    // one core (the C3): the hasher just above the idle task, so Wi-Fi, stratum and the page take the core whenever they
    // have work and it hashes in all the rest (at the idle priority itself it took turns with the idle task: half the
    // rate); hashtask lets the idle task run a tick a second. No software side task (it would only take turns with the engine)
    (void)sw1;
    if (xTaskCreatePinnedToCore(hashtask, "miner", 8192, &e0, tskIDLE_PRIORITY + 1, NULL, 0) != pdPASS)
#else
    if (xTaskCreatePinnedToCore(hashtask, "miner", 8192, &e0, 10, NULL, 0) != pdPASS)
#endif
#endif
        ESP_LOGE(TAG, "miner task not created (internal RAM %u free)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
#if !CONFIG_FREERTOS_UNICORE
    if (xTaskCreatePinnedToCore(hashtask, "swminer", 8192, &sw1, 1, NULL, 1) != pdPASS) ESP_LOGE(TAG, "software miner task not created");
#endif
    ESP_LOGI(TAG, "tasks started, internal RAM %u free", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}
