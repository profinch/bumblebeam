// Puzzle mode (puzzle.h): the pool protocol of puzzle.bumblebeam.org as bbsearch speaks it (bitcoin/bbsearch/host/
// pool.cpp), for slices: lease { size: 'slice' } -> walk on both cores -> report the check keys found. One slice
// searched at a time (the next one asked for ahead, the last one's report on its way); a ping every 20 s keeps it and
// counts it in the pool's speed (it takes a lease back after 5 silent minutes)
#include "puzzle.h"
#include "esp_task_wdt.h"
#include "pz_engine.h"
#include "pz_bprx.h"
#include "pz_puzzles.h"
#include "config.h"
#include "wifi.h"
#include "link.h"
#include "led.h"
#include "sha256.h"
#include "version.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "esp_heap_caps.h"
#include "esp_attr.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "nvs.h"
#include "cJSON.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "mbedtls/build_info.h"
#if MBEDTLS_VERSION_MAJOR >= 4
#include "psa/crypto.h"   // ESP-IDF 6 (Mbed TLS 4): ECDH, HMAC and AES-GCM through PSA, the old modules are private
#else
#include "mbedtls/ecdh.h"
#include "mbedtls/gcm.h"
#include "mbedtls/md.h"
#endif
#include "mbedtls/base64.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
static const char *TAG = "puzzle";
// the pool reachable: Wi-Fi, or a head on the console port (link.h)
static bool net_up(void) { return wifi_connected() || link_up(); }
pz_stats_t g_pz;

#define PZ_URL_DEFAULT "https://puzzle.bumblebeam.org"
// the public half of the pool server's transport key (web/engine/seal.js TRANSPORT_PUB)
static const char TRANSPORT_PUB[] = "042ecd9a89e7c560fe99cb8115556137f1269e7b9f2749f2a17bbd7785614cb9dd26903eea456bea0c4c76b3166ac3bb16299f78511049fe4acbe875294a1c176e";
#define GPU_NAME "3BMiner " CONFIG_BOARD_TITLE
#define BLOCK_BITS 18                 // a worker takes 2^18 keys at a time (~13 s on a classic ESP32 core, ~5 s on the P4)
#define TAIL_BITS 16                  // the slice's last 2^20 keys in 2^16 blocks: the cores finish it nearly together
#define PING_S 20                     // the pool counts a lease as searching (active, speed) only if pinged within 30 s (ALIVE)
#if CONFIG_FREERTOS_UNICORE
#define CORES 1
#else
#define CORES 2
#endif

static pz_tables_t *T;
// the slice both workers walk
static struct {
    uint32_t from[8], count;
    volatile uint32_t next, done;     // the first key not handed out yet; keys of whole blocks walked (offsets in the slice)
    volatile int stop;
    volatile int busy;                // blocks taken and not yet accounted: the workers are idle at 0
    volatile uint32_t in_block[2];    // keys walked in the block each core has now
    volatile uint64_t walked[2];      // keys walked by each core, all slices
} J;
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static EXT_RAM_BSS_ATTR uint32_t s_checks[PZ_MAX_TARGETS][8]; static volatile int s_nchecks;   // touched on a hit only: PSRAM where the board allows it
static uint32_t s_hit[8]; static volatile bool s_hit_set;
// BPRX: the fingerprints of the slice being searched (bprx_start below)
static pz_bprx_t s_bp; static uint32_t s_bp_cap; static volatile bool s_bp_on;
static char s_url[64], s_who[33], s_addr[96], s_pub[131];
static volatile int s_quit, s_quit_done;   // a restart coming: the slice in progress goes back to the pool first

const char *puzzle_state_name(int s) {
    static const char *N[] = { "off", "selftest", "waiting for wifi", "asking for a slice", "searching", "reporting", "waiting", "found", "stopped" };
    return s >= 0 && s <= PZ_STOPPED ? N[s] : "?";
}
// text that goes into /api/puzzle's JSON as is (the pool's own words among it): no quote, backslash or control character
static void json_safe(char *s) { for (; *s; s++) if (*s == '"') *s = '\''; else if (*s == '\\' || (unsigned char)*s < 0x20) *s = ' '; }
// formatted and cleaned in a local buffer, then copied: /api/puzzle reads these from another task at any moment
static void say(int state, const char *fmt, ...) {
    char t[sizeof g_pz.msg]; va_list ap; va_start(ap, fmt); vsnprintf(t, sizeof t, fmt, ap); va_end(ap); json_safe(t); memcpy(g_pz.msg, t, sizeof t);
    g_pz.state = state; ESP_LOGI(TAG, "%s", g_pz.msg);
}
static void error(const char *fmt, ...) {
    char t[sizeof g_pz.last_error]; va_list ap; va_start(ap, fmt); vsnprintf(t, sizeof t, fmt, ap); va_end(ap); json_safe(t); memcpy(g_pz.last_error, t, sizeof t);
    g_pz.last_error_t = time(NULL); ESP_LOGW(TAG, "%s", g_pz.last_error);
}

// ---------------------------------------------------------------- scalars as hex

static bool hex_to_sc(const char *s, uint32_t k[8]) {
    memset(k, 0, 32);
    if (s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) s += 2;
    size_t n = strlen(s); if (!n || n > 64) return false;
    for (size_t i = 0; i < n; i++) {
        char c = s[n - 1 - i]; unsigned v;
        if (c >= '0' && c <= '9') v = c - '0'; else if ((c | 32) >= 'a' && (c | 32) <= 'f') v = (c | 32) - 'a' + 10; else return false;
        k[i / 8] |= v << (4 * (i % 8));
    }
    return true;
}
static void sc_to_hex(const uint32_t k[8], char *out) {   // "0x" and no leading zeros, as the pool writes them
    int i = 7; while (i > 0 && !k[i]) i--;
    int n = sprintf(out, "0x%x", (unsigned)k[i]); while (i-- > 0) n += sprintf(out + n, "%08x", (unsigned)k[i]);
}
static int sc_bits(const uint32_t k[8]) { for (int i = 7; i >= 0; i--) if (k[i]) return 32 * i + 32 - __builtin_clz(k[i]); return 0; }
static void hexs(const uint8_t *b, size_t n, char *out) { for (size_t i = 0; i < n; i++) sprintf(out + 2 * i, "%02x", b[i]); }

// ---------------------------------------------------------------- the workers

static void on_hit(void *arg, const uint32_t key[8], int target) {
    (void)arg;
    portENTER_CRITICAL(&s_mux);
    if (target == 0) { memcpy(s_hit, key, 32); s_hit_set = true; J.stop = 1; }
    else {
        bool seen = false;
        for (int i = 0; i < s_nchecks; i++) if (!memcmp(s_checks[i], key, 32)) seen = true;
        if (!seen && s_nchecks < PZ_MAX_TARGETS) memcpy(s_checks[s_nchecks++], key, 32);
    }
    portEXIT_CRITICAL(&s_mux);
}

static fe_t *s_scratch[2];
static int s_checks_missed;   // slices the pool refused for missing check keys (422), this boot
static bool s_hwsha;   // the walk's SHA-256 block on the SHA engine (pz_hw_init)
static const char *s_sha_off = "";   // why it is off: "unavailable" (pz_hw_init failed at the start) or "missed keys"
static ge_t *s_tbl[2];
static void worker(void *arg) {
    const int core = (int)(intptr_t)arg;
    fe_t *scratch = s_scratch[core];   // allocated by net_task before the workers start
    pz_walk_t w = { T, on_hit, NULL, &J.stop, &J.in_block[core], scratch, s_tbl[core], NULL };   // bp: set per block
    for (;;) {
        uint32_t from[8], cnt = 0;
        portENTER_CRITICAL(&s_mux);
        if (!J.stop && J.next < J.count) {
            w.bp = s_bp_on ? &s_bp : NULL;
            const uint32_t off = J.next, left = J.count - off;
            cnt = left > (4u << BLOCK_BITS) ? 1u << BLOCK_BITS : left > (1u << TAIL_BITS) ? 1u << TAIL_BITS : left;
            J.next = off + cnt; J.busy++;
            uint64_t c = off; for (int i = 0; i < 8; i++) { c += J.from[i]; from[i] = (uint32_t)c; c >>= 32; }
        }
        portEXIT_CRITICAL(&s_mux);
        if (!cnt) { vTaskDelay(pdMS_TO_TICKS(10)); continue; }
        const uint32_t got = pz_walk(&w, from, cnt);
        portENTER_CRITICAL(&s_mux);
        J.walked[core] += got; J.in_block[core] = 0;
        if (got == cnt) J.done += cnt;
        J.busy--;
        portEXIT_CRITICAL(&s_mux);
        vTaskDelay(1);   // the core's other tasks a tick between blocks
    }
}

// The workers idle: every block taken is walked (or stopped) and accounted, its hits in s_hit/s_checks. Before the
// shared state changes (targets, J, the SHA engine, the self-test): a stopped block ends within its group (<= 2K + 1 keys)
static void workers_idle(void) { while (J.busy) vTaskDelay(pdMS_TO_TICKS(5)); }
// the slice given up (taken back, refused, a restart): no block handed out from it any more, the ones running stopped
// after their group, and waited for. A key hit in those groups is still the find (s_hit_set after this)
static void slice_abandon(void) {
    portENTER_CRITICAL(&s_mux); J.next = J.count; J.stop = 1; portEXIT_CRITICAL(&s_mux);
    workers_idle();
}

static uint64_t walked_now(int core) {
    portENTER_CRITICAL(&s_mux); uint64_t v = J.walked[core] + J.in_block[core]; portEXIT_CRITICAL(&s_mux); return v;
}

// ---------------------------------------------------------------- HTTP

typedef struct { int status; char *body; int len; } resp_t;
#if CONFIG_BOARD_NO_RADIO
// no radio: every request through the head (USB); no HTTP client or TLS linked in. No head: no answer (status 0)
static void post(const char *path, const char *body, resp_t *r, int cap) {
    r->status = link_post(path, body, &r->body, cap); r->len = r->body ? strlen(r->body) : 0;
}
#else
static esp_err_t on_event(esp_http_client_event_t *e) { (void)e; return ESP_OK; }
// POST JSON; the answer's body in r->body (malloc'd, NUL-ended; the caller frees). status 0 = no answer
static void post(const char *path, const char *body, resp_t *r, int cap) {
    r->status = 0; r->body = NULL; r->len = 0;
    if (link_use()) { r->status = link_post(path, body, &r->body, cap); r->len = r->body ? strlen(r->body) : 0; return; }   // through the head (USB)
    char url[128]; snprintf(url, sizeof url, "%s%s", s_url, path);
    esp_http_client_config_t c = { .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 20000, .crt_bundle_attach = esp_crt_bundle_attach,
                                   .event_handler = on_event, .buffer_size = 2048, .buffer_size_tx = 1024, .user_agent = "3BMiner/" FW_VERSION };
    esp_http_client_handle_t h = esp_http_client_init(&c); if (!h) return;
    esp_http_client_set_header(h, "Content-Type", "application/json");
    const int n = strlen(body);
    if (esp_http_client_open(h, n) == ESP_OK && esp_http_client_write(h, body, n) == n && esp_http_client_fetch_headers(h) >= 0) {
        r->body = malloc(cap + 1);
        if (r->body) {
            int got = 0, k;
            while (got < cap && (k = esp_http_client_read(h, r->body + got, cap - got)) > 0) got += k;
            r->body[got] = 0; r->len = got;
            r->status = esp_http_client_get_status_code(h);
        }
    }
    esp_http_client_close(h); esp_http_client_cleanup(h);
}
#endif
#ifdef CONFIG_BOARD_HAS_DISPLAY
// the whole pool's speed and searchers for the screen's puzzle page: GET /api/pool, every 30 s while searching
static void pool_poll(void) {
    char url[128]; snprintf(url, sizeof url, "%s/api/pool", s_url);
    esp_http_client_config_t c = { .url = url, .timeout_ms = 5000, .crt_bundle_attach = esp_crt_bundle_attach, .buffer_size = 2048, .user_agent = "3BMiner/" FW_VERSION };
    esp_http_client_handle_t h = esp_http_client_init(&c); if (!h) return;
    if (esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200) {
        const int cap = 4096; char *b = malloc(cap + 1);
        if (b) {
            int got = 0, k; while (got < cap && (k = esp_http_client_read(h, b + got, cap - got)) > 0) got += k; b[got] = 0;
            cJSON *j = cJSON_Parse(b), *sp = cJSON_GetObjectItem(j, "speed"), *ac = cJSON_GetObjectItem(j, "active");
            if (cJSON_IsNumber(sp)) { g_pz.pool_speed = sp->valuedouble; g_pz.pool_active = cJSON_IsNumber(ac) ? ac->valueint : 0; g_pz.pool_us = esp_timer_get_time(); }
            cJSON_Delete(j); free(b);
        }
    }
    esp_http_client_close(h); esp_http_client_cleanup(h);
}
#endif
// the API's own words from an error answer ({ error }), or why there were none
static void why(const resp_t *r, char *out, size_t n) {
    if (!r->status) { snprintf(out, n, "no answer from the pool"); return; }
    cJSON *j = r->body ? cJSON_Parse(r->body) : NULL; cJSON *e = cJSON_GetObjectItem(j, "error");
    if (cJSON_IsString(e)) snprintf(out, n, "%s", e->valuestring); else snprintf(out, n, "HTTP %d (not the pool's answer)", r->status);
    cJSON_Delete(j);
}
// the API's own refusal: asking again cannot change it (4xx other than 403 (a CDN's), 408, 429)
static bool refused(const resp_t *r) { return r->status >= 400 && r->status < 500 && r->status != 403 && r->status != 408 && r->status != 429; }

// ---------------------------------------------------------------- NVS: who, totals, a find

static void nvs_str(const char *k, char *out, size_t n) { nvs_handle_t h; out[0] = 0; if (nvs_open("puzzle", NVS_READONLY, &h) == ESP_OK) { size_t l = n; if (nvs_get_str(h, k, out, &l) != ESP_OK) out[0] = 0; nvs_close(h); } }
// a key is there (any length: nvs_get_str into a short buffer fails as if it were not)
static bool nvs_has(const char *k) { nvs_handle_t h; size_t l = 0; bool r = false; if (nvs_open("puzzle", NVS_READONLY, &h) == ESP_OK) { r = nvs_get_str(h, k, NULL, &l) == ESP_OK && l > 1; nvs_close(h); } return r; }
static bool nvs_put(const char *k, const char *v) { nvs_handle_t h; if (nvs_open("puzzle", NVS_READWRITE, &h) != ESP_OK) return false; esp_err_t e = nvs_set_str(h, k, v); if (!e) e = nvs_commit(h); nvs_close(h); return !e; }
// slices, keys and running seconds of puzzle mode across restarts ("totals": "slices keys seconds")
static uint32_t s_secs_saved; static int s_totals_read;
static void totals_load(void) { if (s_totals_read) return; s_totals_read = 1; char b[64]; nvs_str("totals", b, sizeof b); unsigned s = 0, sec = 0; unsigned long long k = 0; if (sscanf(b, "%u %llu %u", &s, &k, &sec) >= 2) { g_pz.slices_ever = s; g_pz.keys_ever = k; s_secs_saved = sec; } }
static uint32_t secs_ever(void) { return s_secs_saved + (g_pz.started_us ? (uint32_t)((esp_timer_get_time() - g_pz.started_us) / 1000000) : 0); }
static void totals_save(void) { char b[64]; snprintf(b, sizeof b, "%u %llu %u", (unsigned)g_pz.slices_ever, (unsigned long long)g_pz.keys_ever, (unsigned)secs_ever()); nvs_put("totals", b); }
uint32_t puzzle_seconds_ever(void) { totals_load(); return secs_ever(); }
bool puzzle_running(void) { return g_pz.started_us != 0; }
const char *puzzle_server(void) { return s_url; }
size_t puzzle_searcher_json(char *b, size_t n) {
    const char *host = strstr(s_url, "://"); host = host ? host + 3 : s_url;
    return snprintf(b, n, "{\"pool\":\"%s\",\"puzzle\":%d,\"state\":\"%s\",\"keysRate\":%.0f,\"slices\":%u,\"slicesEver\":%u,\"keys\":%llu,\"keysEver\":%llu,\"found\":%s}",
        host, g_pz.puzzle, puzzle_state_name(g_pz.state), g_pz.rate, (unsigned)g_pz.slices, (unsigned)g_pz.slices_ever, (unsigned long long)g_pz.keys, (unsigned long long)g_pz.keys_ever, g_pz.found ? "true" : "false");
}

// ---------------------------------------------------------------- the seal (bbsearch/host/seal.cpp, web/engine/seal.js)

// The seal's ephemeral key, its IV and a find's salt need true random numbers. ESP-IDF guarantees them only while an RF
// subsystem runs or the SAR ADC noise source is on (docs: api-reference/system/random). The ESP32-P4 has no radio of its
// own (a P4 Mini's Wi-Fi is on its C6), so there the noise source is turned on around each draw; nothing else on a P4
// build uses the SAR ADC. A chip with a radio has its radio off behind a head (pzlink 2), and there the noise source is
// not ours to switch: the docs forbid it beside the ADC driver (the T-Display S3's battery) and, on the ESP32, I2S (the
// ESP32-CAM's camera). So there the draws come from HMAC-SHA256 (below, after hmac) keyed by a state that takes in 32
// bytes the RNG gave while the radio was still on (wifi.c, at every radio-off) and the RNG's own bytes at each draw (true
// random while the radio is on), and that moves on after every draw.
#include "soc/soc_caps.h"
#if !SOC_WIFI_SUPPORTED
#include "bootloader_random.h"
// one draw at a time: the sender and pznet tasks both seal, and one's disable would cut the other's draw short
static void true_random(void *b, size_t n) {
    static StaticSemaphore_t mb; static SemaphoreHandle_t m; static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
    portENTER_CRITICAL(&mux); if (!m) m = xSemaphoreCreateMutexStatic(&mb); portEXIT_CRITICAL(&mux);
    xSemaphoreTake(m, portMAX_DELAY); bootloader_random_enable(); esp_fill_random(b, n); bootloader_random_disable(); xSemaphoreGive(m);
}
#else
static void true_random(void *b, size_t n);
#endif
#if MBEDTLS_VERSION_MAJOR >= 4
static psa_key_id_t sym_key(psa_key_type_t t, psa_algorithm_t alg, psa_key_usage_t u, const uint8_t *k, size_t kn) {
    psa_key_attributes_t a = PSA_KEY_ATTRIBUTES_INIT; psa_key_id_t id = 0;
    psa_set_key_type(&a, t); psa_set_key_algorithm(&a, alg); psa_set_key_usage_flags(&a, u);
    return psa_import_key(&a, k, kn, &id) == PSA_SUCCESS ? id : 0;
}
static bool hmac(const uint8_t *k, size_t kn, const uint8_t *m, size_t mn, uint8_t out[32]) {
    size_t l = 0; psa_crypto_init(); psa_key_id_t id = sym_key(PSA_KEY_TYPE_HMAC, PSA_ALG_HMAC(PSA_ALG_SHA_256), PSA_KEY_USAGE_SIGN_MESSAGE, k, kn);
    bool ok = id && psa_mac_compute(id, PSA_ALG_HMAC(PSA_ALG_SHA_256), m, mn, out, 32, &l) == PSA_SUCCESS && l == 32;
    psa_destroy_key(id); return ok;   // a failure never yields a key: the seal is refused
}
// an ephemeral P-256 key: its public half (65 bytes, uncompressed) and the shared x with the peer's
static bool ecdh(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32]) {
    psa_crypto_init();
    psa_key_attributes_t a = PSA_KEY_ATTRIBUTES_INIT; psa_key_id_t id = 0; size_t l1 = 0, l2 = 0;
    psa_set_key_type(&a, PSA_KEY_TYPE_ECC_KEY_PAIR(PSA_ECC_FAMILY_SECP_R1)); psa_set_key_bits(&a, 256);
    psa_set_key_algorithm(&a, PSA_ALG_ECDH); psa_set_key_usage_flags(&a, PSA_KEY_USAGE_DERIVE);
    // the private scalar from true_random, imported (psa_generate_key would take the RNG's bytes as they come); the import
    // refuses 0 and the group order or above (a chance of about 2^-32 a draw): drawn again
    uint8_t d[32]; psa_status_t st = PSA_ERROR_INVALID_ARGUMENT;
    for (int t = 0; t < 4 && st != PSA_SUCCESS; t++) { true_random(d, 32); st = psa_import_key(&a, d, 32, &id); }
    memset(d, 0, sizeof d);
    bool ok = st == PSA_SUCCESS && psa_export_public_key(id, mine, 65, &l1) == PSA_SUCCESS && l1 == 65 &&
              psa_raw_key_agreement(PSA_ALG_ECDH, id, peer, 65, shared, 32, &l2) == PSA_SUCCESS && l2 == 32;   // checks the peer's point
    psa_destroy_key(id); return ok;
}
// AES-256-GCM, the tag after the text (the same layout both ways as Mbed TLS 3's)
static bool gcm(bool enc, const uint8_t key[32], const uint8_t iv[12], const char *ad, const uint8_t *in, size_t n, uint8_t *out) {
    if (!enc && n < 16) return false;
    psa_crypto_init(); size_t l = 0;
    psa_key_id_t id = sym_key(PSA_KEY_TYPE_AES, PSA_ALG_GCM, enc ? PSA_KEY_USAGE_ENCRYPT : PSA_KEY_USAGE_DECRYPT, key, 32);
    bool ok = id && (enc ? psa_aead_encrypt(id, PSA_ALG_GCM, iv, 12, (const uint8_t *)ad, strlen(ad), in, n, out, n + 16, &l) == PSA_SUCCESS && l == n + 16
                         : psa_aead_decrypt(id, PSA_ALG_GCM, iv, 12, (const uint8_t *)ad, strlen(ad), in, n, out, n - 16, &l) == PSA_SUCCESS && l == n - 16);
    psa_destroy_key(id); return ok;
}
#else
static int rng(void *p, unsigned char *b, size_t n) { (void)p; true_random(b, n); return 0; }
static bool hmac(const uint8_t *k, size_t kn, const uint8_t *m, size_t mn, uint8_t out[32]) { return !mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), k, kn, m, mn, out); }
static bool ecdh(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32]) {
    size_t ol; mbedtls_ecp_group g; mbedtls_mpi d, z; mbedtls_ecp_point Q, P;
    mbedtls_ecp_group_init(&g); mbedtls_mpi_init(&d); mbedtls_mpi_init(&z); mbedtls_ecp_point_init(&Q); mbedtls_ecp_point_init(&P);
    bool ok = !mbedtls_ecp_group_load(&g, MBEDTLS_ECP_DP_SECP256R1) && !mbedtls_ecdh_gen_public(&g, &d, &Q, rng, NULL) &&
              !mbedtls_ecp_point_write_binary(&g, &Q, MBEDTLS_ECP_PF_UNCOMPRESSED, &ol, mine, 65) && ol == 65 &&
              !mbedtls_ecp_point_read_binary(&g, &P, peer, 65) && !mbedtls_ecp_check_pubkey(&g, &P) &&
              !mbedtls_ecdh_compute_shared(&g, &z, &P, &d, rng, NULL) && !mbedtls_mpi_write_binary(&z, shared, 32);
    mbedtls_ecp_group_free(&g); mbedtls_mpi_free(&d); mbedtls_mpi_free(&z); mbedtls_ecp_point_free(&Q); mbedtls_ecp_point_free(&P);
    return ok;
}
// in: n bytes (decrypting: the text and its 16-byte tag), out: the text and the tag after it (encrypting) or the text
static bool gcm(bool enc, const uint8_t key[32], const uint8_t iv[12], const char *ad, const uint8_t *in, size_t n, uint8_t *out) {
    if (!enc && n < 16) return false;
    mbedtls_gcm_context gc; mbedtls_gcm_init(&gc);
    bool ok = !mbedtls_gcm_setkey(&gc, MBEDTLS_CIPHER_ID_AES, key, 256) &&
              (enc ? !mbedtls_gcm_crypt_and_tag(&gc, MBEDTLS_GCM_ENCRYPT, n, iv, 12, (const uint8_t *)ad, strlen(ad), in, out, 16, out + n)
                   : !mbedtls_gcm_auth_decrypt(&gc, n - 16, iv, 12, (const uint8_t *)ad, strlen(ad), in + n - 16, 16, in, out));
    mbedtls_gcm_free(&gc); return ok;
}
#endif
#if SOC_WIFI_SUPPORTED
// K takes in the radio-on bytes of every radio-off it has not seen yet and the RNG's bytes now; each 32-byte block out is
// HMAC(K, 1 | block number), and K moves on (HMAC(K, 3)) before the next draw, so a later K tells nothing of earlier output.
// One draw at a time (the sender and pznet tasks both seal). A failed HMAC (none expected) leaves the RNG's bytes as they are
static void true_random(void *b, size_t n) {
    static StaticSemaphore_t mb; static SemaphoreHandle_t m; static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
    static uint8_t K[32]; static uint32_t seen;
    portENTER_CRITICAL(&mux); if (!m) m = xSemaphoreCreateMutexStatic(&mb); portEXIT_CRITICAL(&mux);
    xSemaphoreTake(m, portMAX_DELAY);
    uint8_t in[33], blk[32]; uint32_t gen = 0; bool ok = true;
    if (wifi_noise(in + 1, &gen) && gen != seen) { in[0] = 2; ok = hmac(K, 32, in, 33, blk); if (ok) { memcpy(K, blk, 32); seen = gen; } }
    in[0] = 0; esp_fill_random(in + 1, 32); ok = ok && hmac(K, 32, in, 33, blk); if (ok) memcpy(K, blk, 32);
    uint8_t *o = b;
    for (uint32_t i = 0; ok && n; i++) {
        uint8_t c[5] = { 1, (uint8_t)(i >> 24), (uint8_t)(i >> 16), (uint8_t)(i >> 8), (uint8_t)i };
        ok = hmac(K, 32, c, 5, blk); const size_t k = n < 32 ? n : 32;
        if (ok) { memcpy(o, blk, k); o += k; n -= k; }
    }
    if (!ok) { ESP_LOGE(TAG, "seal random: HMAC failed, the RNG's bytes as they are"); esp_fill_random(o, n); }
    in[0] = 3; if (hmac(K, 32, in, 1, blk)) memcpy(K, blk, 32);   // moved on (a failure here leaves the output as it is: the next draw takes in fresh bytes first)
    memset(in, 0, sizeof in); memset(blk, 0, sizeof blk);
    xSemaphoreGive(m);
}
#endif
static bool key_for(const uint8_t shared[32], const char *way, const char *path, uint8_t out[32]) {
    uint8_t salt[32] = { 0 }, prk[32]; char info[96];
    int n = snprintf(info, sizeof info, "bumblebeam-puzzle seal 1|%s|%s", way, path);
    if (n < 0 || n >= (int)sizeof info - 1) return false;
    info[n++] = 1;
    bool ok = hmac(salt, 32, shared, 32, prk) && hmac(prk, 32, (const uint8_t *)info, n, out);
    memset(prk, 0, sizeof prk); return ok;
}
typedef struct { char *body; uint8_t answer_key[32]; } sealed_t;
static bool seal(const char *path, const char *plain, sealed_t *s) {
    uint8_t peer[65], mine[65], shared[32], kreq[32], iv[12];
    for (int i = 0; i < 65; i++) sscanf(s_pub + 2 * i, "%2hhx", &peer[i]);
    if (!ecdh(peer, mine, shared)) return false;
    bool keys = key_for(shared, "request", path, kreq) && key_for(shared, "answer", path, s->answer_key);
    memset(shared, 0, sizeof shared);
    if (!keys) { memset(kreq, 0, sizeof kreq); return false; }
    true_random(iv, 12);
    const size_t n = strlen(plain);
    uint8_t *ct = malloc(n + 16); if (!ct) return false;
    bool ok = gcm(true, kreq, iv, path, (const uint8_t *)plain, n, ct);
    memset(kreq, 0, sizeof kreq);
    const size_t cap = 4 * (n + 16) / 3 + 260;
    s->body = ok ? malloc(cap) : NULL;
    if (s->body) {
        char b_iv[24], b_epk[96]; size_t l;
        mbedtls_base64_encode((uint8_t *)b_iv, sizeof b_iv, &l, iv, 12); b_iv[l] = 0;
        mbedtls_base64_encode((uint8_t *)b_epk, sizeof b_epk, &l, mine, 65); b_epk[l] = 0;
        int k = snprintf(s->body, cap, "{\"seal\":1,\"iv\":\"%s\",\"data\":\"", b_iv);
        mbedtls_base64_encode((uint8_t *)s->body + k, cap - k, &l, ct, n + 16); k += l;
        snprintf(s->body + k, cap - k, "\",\"epk\":\"%s\"}", b_epk);
    }
    free(ct);
    return s->body != NULL;
}
// a sealed answer opened with the request's answer key; NULL when it does not open (not the pool's)
static char *unseal(const sealed_t *s, const char *path, const char *answer) {
    cJSON *j = cJSON_Parse(answer); cJSON *iv = cJSON_GetObjectItem(j, "iv"), *data = cJSON_GetObjectItem(j, "data"), *v = cJSON_GetObjectItem(j, "seal");
    char *out = NULL;
    if (cJSON_IsNumber(v) && v->valueint == 1 && cJSON_IsString(iv) && cJSON_IsString(data)) {
        uint8_t ivb[16]; size_t il = 0, dl = 0; const size_t dn = strlen(data->valuestring);
        uint8_t *db = malloc(dn); out = malloc(dn + 1);
        if (db && out && !mbedtls_base64_decode(ivb, sizeof ivb, &il, (const uint8_t *)iv->valuestring, strlen(iv->valuestring)) && il == 12 &&
            !mbedtls_base64_decode(db, dn, &dl, (const uint8_t *)data->valuestring, dn) && dl >= 16) {
            bool ok = gcm(false, s->answer_key, ivb, path, db, dl, (uint8_t *)out);
            if (ok) out[dl - 16] = 0; else { free(out); out = NULL; }
        } else { free(out); out = NULL; }
        free(db);
    }
    cJSON_Delete(j);
    return out;
}

// ---------------------------------------------------------------- a find

// A find is kept in NVS only sealed, as the site's browser keeps one: "find" holds the .bbfind file (keep.js's format,
// v 2) whose `sealed` is the body for /api/pool/found sealed to the pool's transport key, and whose `check` is
// { commitment, salt } sealed for /api/pool/found/check (what /send asks the state with). The key itself is only in RAM
// for the moment of sealing: a flash read over USB gives nothing that opens it. The board posts `sealed` until the pool
// takes it ("find_ok": its status); the file is also served at GET /api/puzzle/find, to send from
// puzzle.bumblebeam.org/send or by mail to support (only the pool's server opens it). Never given up by itself.
static uint8_t s_find_ak[32]; static bool s_find_ak_set; static volatile bool s_find_kept;   // the answer key of this boot's seal (not kept: lost on restart)
static char *nvs_str_alloc(const char *k) {
    nvs_handle_t h; size_t l = 0; char *o = NULL;
    if (nvs_open("puzzle", NVS_READONLY, &h) != ESP_OK) return NULL;
    if (nvs_get_str(h, k, NULL, &l) == ESP_OK && l > 1 && (o = malloc(l)) && nvs_get_str(h, k, o, &l) != ESP_OK) { free(o); o = NULL; }
    nvs_close(h); return o;
}
// the plain find (lease, key, salt, payout, commitment, puzzle) into the sealed .bbfind, written to NVS; the plain text is wiped
static bool find_pack(char *plain) {
    cJSON *j = cJSON_Parse(plain); bool ok = false;
    cJSON *cm = cJSON_GetObjectItem(j, "commitment"), *sa = cJSON_GetObjectItem(j, "salt"), *pz = cJSON_GetObjectItem(j, "puzzle"), *le = cJSON_GetObjectItem(j, "lease"), *pa = cJSON_GetObjectItem(j, "payout");
    if (cJSON_IsString(cm) && cJSON_IsString(sa) && cJSON_IsNumber(pz) && cJSON_IsString(le) && cJSON_IsString(pa)) {
        const int puzzle = pz->valueint; char commit[65], lease[40], chk_plain[160];
        snprintf(commit, sizeof commit, "%s", cm->valuestring); snprintf(lease, sizeof lease, "%s", le->valuestring);
        snprintf(chk_plain, sizeof chk_plain, "{\"commitment\":\"%s\",\"salt\":\"%s\"}", cm->valuestring, sa->valuestring);
        cJSON_DeleteItemFromObject(j, "puzzle");   // the pool takes the body without it (bbsearch sends lease, key, salt, payout, commitment)
        char *body = cJSON_PrintUnformatted(j);
        sealed_t f = { 0 }, c = { 0 };
        if (body && seal("/api/pool/found", body, &f) && seal("/api/pool/found/check", chk_plain, &c)) {
            memcpy(s_find_ak, f.answer_key, 32); s_find_ak_set = true;
            char when[32] = ""; time_t t = time(NULL); if (t > 1700000000) strftime(when, sizeof when, "%Y-%m-%dT%H:%M:%SZ", gmtime(&t));
            const size_t n = strlen(f.body) + strlen(c.body) + 900; char *file = malloc(n);
            if (file) {
                snprintf(file, n, "{\"v\":2,\"what\":\"A find sealed for the BumbleBeam puzzle pool: only its server can open it. Send it from any device at "
                    "https://puzzle.bumblebeam.org/send, or mail it to support@bumblebeam.org.\",\"path\":\"/api/pool/found\",\"sealed\":%s,\"puzzle\":%d,"
                    "\"address\":null,\"payout\":\"%s\",\"commitment\":\"%s\",\"source\":\"pool\",\"created\":%s%s%s,\"lease\":\"%s\",\"by\":\"3BMiner " FW_VERSION "\","
                    "\"check\":{\"path\":\"/api/pool/found/check\",\"sealed\":%s}}",
                    f.body, puzzle, pa->valuestring, commit, when[0] ? "\"" : "", when[0] ? when : "null", when[0] ? "\"" : "", lease, c.body);
                ok = nvs_put("find_srv", s_url) && nvs_put("find", file);
                free(file);
            }
        }
        if (body) { memset(body, 0, strlen(body)); free(body); }
        free(f.body); free(c.body); memset(chk_plain, 0, sizeof chk_plain);
    }
    { cJSON *ky = cJSON_GetObjectItem(j, "key"); if (cJSON_IsString(ky)) memset(ky->valuestring, 0, strlen(ky->valuestring)); }   // the parsed copy too
    cJSON_Delete(j); memset(plain, 0, strlen(plain));
    return ok;
}
static void make_find(const char *lease, int puzzle, const uint32_t key[8]) {
    uint8_t salt[32], kb[32], c[32]; char ks[70], ss[65], cs[65];
    true_random(salt, 32);
    for (int i = 0; i < 32; i++) kb[31 - i] = key[i / 4] >> (8 * (i % 4));
    const size_t pl = strlen(s_addr);
    uint8_t *pre; while (!(pre = malloc(64 + pl))) vTaskDelay(pdMS_TO_TICKS(100));   // the key waits in RAM rather than be dropped
    memcpy(pre, kb, 32); memcpy(pre + 32, s_addr, pl); memcpy(pre + 32 + pl, salt, 32);
    sha256_raw(pre, 64 + pl, c); memset(pre, 0, 64 + pl); free(pre);
    sc_to_hex(key, ks); hexs(salt, 32, ss); hexs(c, 32, cs);
    char body[420];
    snprintf(body, sizeof body, "{\"lease\":\"%s\",\"key\":\"%s\",\"salt\":\"%s\",\"payout\":\"%s\",\"commitment\":\"%s\",\"puzzle\":%d}", lease, ks, ss, s_addr, cs, puzzle);
    memset(ks, 0, sizeof ks); memset(kb, 0, sizeof kb);
    // sealed until it is written: a seal that fails (no memory) is tried again a few times; the board waits on the key
    // in RAM rather than drop it
    while (!find_pack(body)) {   // find_pack wiped the text: rebuilt for the next try
        error("the find could not be sealed or written to NVS: trying again in 5 s");
        sc_to_hex(key, ks);
        snprintf(body, sizeof body, "{\"lease\":\"%s\",\"key\":\"%s\",\"salt\":\"%s\",\"payout\":\"%s\",\"commitment\":\"%s\",\"puzzle\":%d}", lease, ks, ss, s_addr, cs, puzzle);
        memset(ks, 0, sizeof ks);
        vTaskDelay(pdMS_TO_TICKS(5000));
    }
    memset(body, 0, sizeof body); memset(ss, 0, sizeof ss); memset(salt, 0, sizeof salt);
    portENTER_CRITICAL(&s_mux); memset(s_hit, 0, sizeof s_hit); portEXIT_CRITICAL(&s_mux);
    s_find_kept = true;
    ESP_LOGW(TAG, "puzzle #%d: a key found, sealed for the pool and kept (never logged)", puzzle);
}
// the kept .bbfind, or NULL (the caller frees): GET /api/puzzle/find
char *puzzle_find_file(void) { return nvs_str_alloc("find"); }
static void send_find(void) {
    char *file = nvs_str_alloc("find"); if (!file) return;
    // a find kept in the clear by a test build before this one: sealed now, and the clear text gone from NVS
    if (strstr(file, "\"key\"") && !strstr(file, "\"sealed\"")) { if (!find_pack(file)) { free(file); return; } free(file); file = nvs_str_alloc("find"); if (!file) return; }
    cJSON *fj = cJSON_Parse(file); free(file);
    cJSON *sj = cJSON_GetObjectItem(fj, "sealed");
    char *sealed = sj ? cJSON_PrintUnformatted(sj) : NULL; cJSON_Delete(fj);
    if (!sealed) { error("the kept find does not read"); return; }
    g_pz.found = true; led_find(3600);
    for (int tries = 0; ; tries++) {
        say(PZ_FOUND, "a key of the puzzle! sending it to the pool (try %d)", tries + 1);
        if (net_up()) {
            resp_t r; post("/api/pool/found", sealed, &r, 4096);
            cJSON *aj = r.status == 200 && r.body ? cJSON_Parse(r.body) : NULL;
            const bool taken = aj && cJSON_IsNumber(cJSON_GetObjectItem(aj, "seal")) && cJSON_IsString(cJSON_GetObjectItem(aj, "data"));   // the pool's sealed answer (keep.js isTaken)
            cJSON_Delete(aj);
            if (taken) {
                // the answer opens with this boot's seal only; after a restart the sealed answer itself says the pool has it
                char st_txt[48] = "";
                if (s_find_ak_set) {
                    sealed_t k = { 0 }; memcpy(k.answer_key, s_find_ak, 32);
                    char *o = unseal(&k, "/api/pool/found", r.body);
                    cJSON *oj = o ? cJSON_Parse(o) : NULL, *st = cJSON_GetObjectItem(cJSON_GetObjectItem(oj, "find"), "status");
                    if (cJSON_IsString(st)) snprintf(st_txt, sizeof st_txt, "%s", st->valuestring);
                    cJSON_Delete(oj); free(o);
                }
                snprintf(g_pz.find_status, sizeof g_pz.find_status, "the pool has it%s%s", st_txt[0] ? ": " : "", st_txt); json_safe(g_pz.find_status);
                nvs_put("find_ok", g_pz.find_status);
                say(PZ_FOUND, "%s (puzzle.bumblebeam.org/proof)", g_pz.find_status);
                free(r.body); break;
            } else if (r.status == 200) error("the answer to the find was not the pool's (a portal or a proxy in between?)");
            else if (refused(&r)) {
                char w[96]; why(&r, w, sizeof w);
                snprintf(g_pz.find_status, sizeof g_pz.find_status, "refused: %.50s", w); json_safe(g_pz.find_status); nvs_put("find_ok", g_pz.find_status);
                say(PZ_FOUND, "the pool refused the find: %s. Save the sealed find on the page and mail it to support@bumblebeam.org", w);
                free(r.body); break;
            } else { char w[96]; why(&r, w, sizeof w); error("find: %s, sending again in 15 s", w); }
            free(r.body);
        }
        vTaskDelay(pdMS_TO_TICKS(15000));
    }
    free(sealed);
}

// ---------------------------------------------------------------- self-test

// a walk across puzzle #20's key and one across #66's must hit exactly them (the engine, the tables, the hashes). Its
// hits go to its own record, not the workers' (s_hit, s_checks: a slice's check keys may still wait for its report);
// the caller has the workers idle (it sets the shared targets, and the walk uses the shared tables)
typedef struct { uint32_t key[8]; bool hit; } st_hit_t;
static void st_on_hit(void *arg, const uint32_t key[8], int target) { st_hit_t *h = arg; if (target == 0) { memcpy(h->key, key, 32); h->hit = true; } }
static bool selftest(void) {
    static const struct { int n; uint32_t key[8]; } V[] = { { 20, { 863317 } }, { 66, { 0x2B5E35EEu, 0x832ED74Fu, 0x00000002u } } };
    say(PZ_SELFTEST, "checking the engine");
    fe_t *scratch = malloc(PZ_SCRATCH_FE * sizeof(fe_t)); if (!scratch) return false;
    volatile int stop = 0; volatile uint32_t done = 0; st_hit_t h;
    pz_walk_t w = { T, st_on_hit, &h, &stop, &done, scratch, NULL, NULL };
    bool ok = true; const int64_t t0 = esp_timer_get_time();
    // two groups from before the key, the key in the second, so the walk crosses a group's end (the jump) before it:
    // #20 K/2 below that group's centre (the P - Q side), #66 K/2 above it (the P + Q side)
    const uint32_t count = 2 * PZ_GROUP;
    for (int cp = 0; cp < PZ_COPIES; cp++)   // each copy of the walk's code (two on the classic ESP32: one a core)
    for (size_t v = 0; v < sizeof V / sizeof V[0]; v++) {
        const uint32_t back = PZ_GROUP + (v ? 3 * PZ_K / 2 : PZ_K / 2);
        uint32_t k[8]; memcpy(k, V[v].key, 32);
        pz_targets_set(T, &PZ_PUZZLE_H160[V[v].n - 1], 1);
        uint32_t from[8]; memcpy(from, k, 32); from[0] -= back;   // no borrow: both keys' low words are larger
        memset(&h, 0, sizeof h);
        uint32_t got = pz_walk_copy(&w, from, count, cp);
        if (got != count || !h.hit || memcmp(h.key, k, 32)) { ok = false; ESP_LOGE(TAG, "selftest: puzzle #%d not found (walk copy %d)", V[v].n, cp); }
    }
    g_pz.selftest_ms = (esp_timer_get_time() - t0) / 1000;
    free(scratch);
    return ok;
}

// ---------------------------------------------------------------- the pool loop

// heard_us: the pool's last answer about it (the lease, a ping): it takes a lease back after SILENT_S without a ping
// bp: the lease asks for BPRX fingerprints (its `bprx`: BPRX-CLIENTS.md): origin, prefix, `nodes` blocks of 2^node_bits keys
typedef struct { char id[40]; int puzzle; uint32_t from[8], count; int64_t expires, heard_us; bool bp; uint8_t origin[32]; uint16_t prefix; uint8_t node_bits, nodes; } lease_t;
#define SILENT_S 300                  // the pool's SILENT (api/pool.js): a lease silent this long goes back at its next sweep

// tries: 3 (5 s apart) as a rule, 1 on the way to a restart (each try may wait up to 20 s for an answer)
static void release(const char *id, int tries) {
    char b[80]; snprintf(b, sizeof b, "{\"lease\":\"%s\"}", id);
    for (int i = 0; i < tries; i++) { resp_t r; post("/api/pool/release", b, &r, 512); free(r.body); if (r.status) break; if (i + 1 < tries) vTaskDelay(pdMS_TO_TICKS(5000)); }
}
// room for a lease's answer (up to 16 KB read whole, then parsed: ~256 targets as cJSON nodes). Checked before the
// quiet ask: a lease the pool gave whose answer could not be read or parsed is one the board cannot give back (no id)
static bool lease_room(void) { return heap_caps_get_largest_free_block(MALLOC_CAP_8BIT) > 16384 + 1024 && heap_caps_get_free_size(MALLOC_CAP_8BIT) > 64 * 1024; }

// the board's name for the searcher's page of the pool (its devices grouped under it), as `,"worker":"<name>"`, read
// at each ask (a name saved meanwhile counts from the next slice): the device name the owner set, else the mining
// worker name (the board profile's, e.g. "devkit", or the owner's). Never the host name a board takes without a device
// name (3BMiner-<MAC tail>): MAC bytes never go to a public page. The pool takes letters, digits, . _ - and spaces, at
// most 32; anything else becomes '-'
static void pz_worker(char *out, size_t n) {
    char nm[sizeof g_cfg.name > sizeof g_cfg.worker ? sizeof g_cfg.name : sizeof g_cfg.worker];
    const char *src = g_cfg.name[0] ? g_cfg.name : g_cfg.worker;
    size_t cap = g_cfg.name[0] ? sizeof g_cfg.name : sizeof g_cfg.worker;
    memcpy(nm, src, cap); nm[cap - 1] = 0;
    out[0] = 0;
    if (!nm[0] || n < 16) return;
    size_t k = (size_t)snprintf(out, n, ",\"worker\":\"");
    for (const char *p = nm; *p && k + 3 < n; p++) {
        char c = *p;
        out[k++] = ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-') ? c : '-';
    }
    out[k++] = '"'; out[k] = 0;
}

// one lease, its targets into h (*nt of them; the caller sets them for the walk); >0: seconds to wait before asking
// again; 0: got one; <0: stop for good. quiet: the next slice asked for while this one is searched (as the site's page
// asks for its next piece ahead): the board's state and messages stay as they are, and any failure only means the
// usual ask after the slice (which meets it again and handles it)
static int ask_lease(lease_t *L, uint8_t (*h)[20], int *nt, bool quiet) {
    char b[340], wk[48];
    pz_worker(wk, sizeof wk);
    snprintf(b, sizeof b, "{\"addr\":\"%s\",\"slots\":%d,\"who\":\"%s\",\"size\":\"slice\"%s}", s_addr, PZ_MAX_TARGETS, s_who, wk);
    if (!quiet) say(PZ_LEASE, "asking the pool for a slice");
    *nt = 0;
    resp_t r; post("/api/pool/lease", b, &r, 16384);
    int wait = 0;
    if (r.status != 200) {
        char w[96]; why(&r, w, sizeof w);
        if (quiet) wait = 1;
        else if (r.status == 426) { say(PZ_STOPPED, "the pool needs a newer firmware: %s", w); wait = -1; }
        else if (r.status == 400 && refused(&r)) { say(PZ_STOPPED, "the pool refused: %s", w); wait = -1; }
        else if (r.status == 429) wait = strstr(w, "given back") ? 900 : strstr(w, "pieces open") ? 30 : 10 + esp_random() % 6;
        else wait = 30;
        if (wait > 0 && !quiet) error("lease: %s", w);
        free(r.body); return wait;
    }
    cJSON *j = cJSON_Parse(r.body); free(r.body);
    cJSON *id = cJSON_GetObjectItem(j, "lease"), *pz = cJSON_GetObjectItem(j, "puzzle"), *fr = cJSON_GetObjectItem(j, "from"), *to = cJSON_GetObjectItem(j, "to"),
          *tg = cJSON_GetObjectItem(j, "targets"), *ex = cJSON_GetObjectItem(j, "expires"), *sz = cJSON_GetObjectItem(j, "size");
    const char *bad = NULL; uint32_t f[8], t[8];
    if (!cJSON_IsString(id) || !id->valuestring[0] || strlen(id->valuestring) >= sizeof L->id || strspn(id->valuestring, "0123456789abcdefABCDEF") != strlen(id->valuestring)) { cJSON_Delete(j); if (!quiet) error("an answer that is not a lease (a proxy in the way?)"); return 30; }
    snprintf(L->id, sizeof L->id, "%s", id->valuestring);
    if (!cJSON_IsNumber(pz) || pz->valueint < 12 || pz->valueint > 160) bad = "a puzzle this board does not search";
    else if (!cJSON_IsString(fr) || !cJSON_IsString(to) || !hex_to_sc(fr->valuestring, f) || !hex_to_sc(to->valuestring, t)) bad = "a bad range";
    else if (sc_bits(f) != pz->valueint || sc_bits(t) != pz->valueint) bad = "a range outside the puzzle's";
    else if (!cJSON_IsArray(tg) || cJSON_GetArraySize(tg) < 1 || cJSON_GetArraySize(tg) > PZ_MAX_TARGETS) bad = "bad targets";
    if (!bad) {
        uint64_t c = 0; int64_t d = 0;   // to - from + 1 must fit in 32 bits
        for (int i = 0; i < 8; i++) { d += (int64_t)t[i] - f[i]; uint32_t w = (uint32_t)d; d >>= 32; if (i == 0) c = w; else if (w) c = UINT64_MAX; }
        if (d < 0 || c == UINT64_MAX || c + 1 > (1u << 26)) bad = !cJSON_IsString(sz) || strcmp(sz->valuestring, "slice") ? "no slices on the pool now" : "a slice too large";
        else { L->count = c + 1; memcpy(L->from, f, 32); }
    }
    if (!bad) {
        int n = 0; cJSON *x;
        cJSON_ArrayForEach(x, tg) {
            if (!cJSON_IsString(x) || strlen(x->valuestring) != 40 || strspn(x->valuestring, "0123456789abcdefABCDEF") != 40) { bad = "bad target"; break; }
            for (int i = 0; i < 20; i++) sscanf(x->valuestring + 2 * i, "%2hhx", &h[n][i]);
            n++;
        }
        if (!bad && memcmp(h[0], PZ_PUZZLE_H160[pz->valueint - 1], 20)) bad = "the first target is not the puzzle's address";
        if (!bad) *nt = n;
    }
    L->puzzle = cJSON_IsNumber(pz) ? pz->valueint : 0;
    // BPRX: asked for only when the lease's `bprx` is one this board knows, for this puzzle, and its blocks are the
    // lease's keys exactly, on chunk boundaries; anything else: searched as always, no nodes sent
    L->bp = false;
    { cJSON *bx = cJSON_GetObjectItem(j, "bprx");
      cJSON *v = cJSON_GetObjectItem(bx, "v"), *bn = cJSON_GetObjectItem(bx, "N"), *og = cJSON_GetObjectItem(bx, "origin"), *pf = cJSON_GetObjectItem(bx, "prefix"),
            *nb = cJSON_GetObjectItem(bx, "node_bits"), *nn = cJSON_GetObjectItem(bx, "nodes");
      if (!bad && cJSON_IsObject(bx) && cJSON_IsNumber(v) && v->valueint == 1 && cJSON_IsNumber(bn) && bn->valueint == L->puzzle
          && cJSON_IsString(og) && strlen(og->valuestring) == 64 && strspn(og->valuestring, "0123456789abcdefABCDEF") == 64
          && cJSON_IsString(pf) && strlen(pf->valuestring) == 3 && strspn(pf->valuestring, "0123456789abcdefABCDEF") == 3
          && cJSON_IsNumber(nb) && nb->valueint >= 16 && nb->valueint <= 26 && cJSON_IsNumber(nn) && nn->valueint >= 1 && nn->valueint <= 64
          && ((uint64_t)nn->valueint << nb->valueint) == L->count && (L->from[0] & 0xFFFF) == 0) {
          for (int i = 0; i < 32; i++) sscanf(og->valuestring + 2 * i, "%2hhx", &L->origin[i]);
          L->prefix = (uint16_t)strtoul(pf->valuestring, NULL, 16);
          L->node_bits = (uint8_t)nb->valueint; L->nodes = (uint8_t)nn->valueint; L->bp = true;
      } }
    L->expires = cJSON_IsNumber(ex) ? (int64_t)ex->valuedouble : 0;
    L->heard_us = esp_timer_get_time();
    cJSON_Delete(j);
    if (bad) {
        release(L->id, 3);
        if (quiet) return 1;
        if (strstr(bad, "no slices")) { say(PZ_WAIT, "%s, trying again in 10 minutes", bad); return 600; }
        say(PZ_STOPPED, "the pool sent %s: stopped (tell support@bumblebeam.org)", bad); return -1;
    }
    return 0;
}

static void ping(lease_t *L, bool *gone) {
    char b[120]; snprintf(b, sizeof b, "{\"lease\":\"%s\",\"rate\":%.0f}", L->id, g_pz.rate);
    resp_t r; post("/api/pool/ping", b, &r, 1024);
    if (r.status == 200) L->heard_us = esp_timer_get_time();
    if (r.status == 200 && r.body) { cJSON *j = cJSON_Parse(r.body), *ex = cJSON_GetObjectItem(j, "expires"); if (cJSON_IsNumber(ex) && ex->valuedouble > L->expires) L->expires = (int64_t)ex->valuedouble; cJSON_Delete(j); }
    if (r.status != 200 && refused(&r) && (r.status == 404 || r.status == 409 || r.status == 410)) {
        char w[96]; why(&r, w, sizeof w); error("the slice is no longer ours: %s", w); *gone = true;
    }
    free(r.body);
}

// A finished slice's report: its body built the moment the slice ends (its check keys, before anything can touch them),
// sent while the next slice is searched. One try at a time; a failed try is tried again from the search loop (5 s,
// 10 s, .. 80 s apart) until the slice's deadline
static struct { bool on; lease_t L; char *body; int tries; int64_t next_us; } R;

// BPRX: the fingerprints of the slice being searched (one slice at a time; the report is built before the next starts).
// The counts in PSRAM where there is some (6 KB a slice of 2^24 keys); none to be had: the slice is searched without
static bool bprx_start(const lease_t *L) {
    s_bp_on = false;
    if (!L->bp) return false;
    const uint32_t nc = L->count >> 16;
    if (nc > s_bp_cap) {
        heap_caps_free(s_bp.n); heap_caps_free(s_bp.x); s_bp.n = NULL; s_bp.x = NULL; s_bp_cap = 0;
        const size_t need = nc * (sizeof *s_bp.n + sizeof *s_bp.x);
        s_bp.n = heap_caps_malloc(nc * sizeof *s_bp.n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); s_bp.x = heap_caps_malloc(nc * sizeof *s_bp.x, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if ((!s_bp.n || !s_bp.x) && heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) > need + 48 * 1024) {
            if (!s_bp.n) s_bp.n = malloc(nc * sizeof *s_bp.n);
            if (!s_bp.x) s_bp.x = malloc(nc * sizeof *s_bp.x);
        }
        if (!s_bp.n || !s_bp.x) { heap_caps_free(s_bp.n); heap_caps_free(s_bp.x); s_bp.n = NULL; s_bp.x = NULL; ESP_LOGW(TAG, "no memory for the BPRX counts: this slice without them"); return false; }
        s_bp_cap = nc;
    }
    memset(s_bp.n, 0, nc * sizeof *s_bp.n); memset(s_bp.x, 0, nc * sizeof *s_bp.x);
    s_bp.prefix = L->prefix; s_bp.base_lo = L->from[0]; s_bp.nchunks = nc;
    s_bp_on = true;
    return true;
}
static char *report_build(const lease_t *L, double secs) {
    portENTER_CRITICAL(&s_mux); const int n = s_nchecks; portEXIT_CRITICAL(&s_mux);
    const bool bp = L->bp && s_bp_on;
    const size_t bpn = bp ? 24 + (size_t)L->nodes * 67 : 0;
    char *b = malloc(160 + 70 * n + sizeof GPU_NAME + bpn);
    if (!b) return NULL;
    int k = sprintf(b, "{\"lease\":\"%s\",\"keys\":[", L->id);
    for (int i = 0; i < n; i++) { if (i) b[k++] = ','; b[k++] = '"'; sc_to_hex(s_checks[i], b + k); k += strlen(b + k); b[k++] = '"'; }
    k += sprintf(b + k, "],\"rate\":%.0f,\"gpu\":\"%s\"", L->count / (secs > 0.001 ? secs : 0.001), GPU_NAME);
    // BPRX: a node per block, from the slice's counts (the leaves of one block at a time in scratch: 8 KB for 2^24 keys)
    if (bp) {
        const size_t scn = 32u << (L->node_bits - 16);
        uint8_t *sc = heap_caps_malloc(scn, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!sc && heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) > scn + 48 * 1024) sc = malloc(scn);
        if (sc) { k += (int)pz_bprx_json(&s_bp, L->origin, L->puzzle, L->from, L->node_bits, L->nodes, sc, b + k, bpn); heap_caps_free(sc); }
        else ESP_LOGW(TAG, "no memory for the BPRX leaves: the report goes without its nodes");
    }
    b[k++] = '}'; b[k] = 0;
    return b;
}
static void report_set(const lease_t *L, char *body) { R.L = *L; R.body = body; R.tries = 0; R.next_us = 0; R.on = true; }
static void slice_lost(uint32_t *why) { (*why)++; g_pz.slices_failed++; }   // a slice not credited, counted by why
static void report_drop(uint32_t *why) { free(R.body); R.body = NULL; R.on = false; slice_lost(why); }
// one try of the pending report: 1 credited; 0 refused for check keys missing (422: the engine is checked again, dropped);
// -1 refused otherwise (the lease expired, given back, unknown) or not answered before its deadline (dropped); 2 to be
// tried again later (or none pending)
static int report_try(void) {
    if (!R.on || esp_timer_get_time() < R.next_us) return 2;
    resp_t r; post("/api/pool/report", R.body, &r, 2048);
    char w[96]; if (r.status != 200) why(&r, w, sizeof w);
    free(r.body);
    int res = 2;
    if (r.status == 200 || (r.status == 409 && strstr(w, " is done"))) res = 1;
    else if (r.status == 422) { error("report refused: %s", w); s_checks_missed++; res = 0; ESP_LOGW(TAG, "the pool's checks found keys missing in a slice: the engine is checked again"); }
    else if (refused(&r)) { error("report refused: %s", w); res = -1; }
    else if (R.L.expires && time(NULL) > 1700000000 && time(NULL) > R.L.expires + 600) { error("report: %s, gave up after the slice's deadline", w); res = -1; }
    else { error("report: %s, sending again shortly", w); R.next_us = esp_timer_get_time() + (5000000LL << (R.tries < 4 ? R.tries : 4)); R.tries++; }
    if (res == 1) { g_pz.slices++; g_pz.slice_ok_us = esp_timer_get_time(); g_pz.keys += R.L.count; g_pz.slices_ever++; g_pz.keys_ever += R.L.count; totals_save(); led_share(); free(R.body); R.body = NULL; R.on = false; }
    if (res == 0) report_drop(&g_pz.slices_missed);
    if (res == -1) report_drop(&g_pz.slices_late);
    return res;
}

static void rate_tick(void) {
    // keys/s over the last minute, both cores: a sample about every 2 s, each with its own time (a ping to the pool
    // holds the loop up to a few seconds, so the samples are not evenly spaced)
    static uint64_t hist[31][2]; static int64_t at[31]; static int head, filled;
    uint64_t now[2] = { walked_now(0), CORES > 1 ? walked_now(1) : 0 }; const int64_t t = esp_timer_get_time();
    memcpy(hist[head], now, sizeof now); at[head] = t; head = (head + 1) % 31; if (filled < 31) filled++;
    if (filled < 3) return;
    const int old = (head + 31 - filled) % 31; const double dt = (t - at[old]) / 1e6;
    if (dt <= 0) return;
    for (int c = 0; c < 2; c++) g_pz.rate_core[c] = (now[c] - hist[old][c]) / dt;
    g_pz.rate = g_pz.rate_core[0] + g_pz.rate_core[1];
}

// keys/s, one sample a minute for the last 24 h (the page's chart, as /api/history is for mining)
#define PH_N 1440
static uint32_t *s_ph; static volatile uint32_t s_phn, s_php; static uint64_t s_ph_last;
static void ph_sample(void *arg) {
    static bool started;   // the first minute runs from the timer's start, not from the search's: not a sample
    const uint64_t t = walked_now(0) + (CORES > 1 ? walked_now(1) : 0), d = t - s_ph_last; s_ph_last = t;
    if (!started) { started = d > 0; return; }
    s_ph[s_php] = (uint32_t)(d / 60); s_php = (s_php + 1) % PH_N; if (s_phn < PH_N) s_phn++;
}
size_t puzzle_history_json(char *b, size_t n) {
    size_t k = snprintf(b, n, "{\"step\":60,\"ks\":[");
    const uint32_t c = s_ph ? s_phn : 0;
    for (uint32_t i = 0; i < c && k + 12 < n; i++) k += snprintf(b + k, n - k, i ? ",%u" : "%u", (unsigned)s_ph[(s_php + PH_N - c + i) % PH_N]);
    k += snprintf(b + k, n - k, "]}");
    return k;
}

// the search stops for good (a find, a failed self-test, a restart coming): the cores are idle, so keys/s is 0
static void halt(void) { g_pz.rate = g_pz.rate_core[0] = g_pz.rate_core[1] = 0; for (;;) vTaskDelay(portMAX_DELAY); }
// a slice refused for keys really missed (422, not a late or unknown lease): the SHA engine is checked again, and after a
// second such slice this boot it is off until the next start (a fault its check does not catch must not go on missing
// keys); then the self-test. Never while a slice is searched: the callers have none running (done, or given up), and the
// workers are waited for here (the engine's reset and the self-test's targets and tables are shared with them). a, b:
// leases still held, given back if the self-test fails. The board's state and message are kept when it passes
static void refused_check(const lease_t *a, const lease_t *b) {
    slice_abandon();
    const int st = g_pz.state; char m[sizeof g_pz.msg]; memcpy(m, g_pz.msg, sizeof m);
    if (s_hwsha && s_checks_missed && (s_checks_missed > 1 || !pz_hw_init())) { pz_hw_off(); s_hwsha = false; s_sha_off = "missed keys"; ESP_LOGW(TAG, "missed check keys: the SHA engine is off until the next start"); }
    if (!selftest()) {
        if (a) release(a->id, 3);
        if (b) release(b->id, 3);
        say(PZ_STOPPED, "the engine failed its self-test after a refused slice: not searching"); halt();
    }
    g_pz.rechecks++;
    memcpy(g_pz.msg, m, sizeof m); g_pz.state = st;
}
// a restart coming (s_quit), the workers idle: the leases held go back first, one try each; the pending report (a
// finished slice's credit) only if that left time (the restart waits ~5 s in all, and a request may hang for 20 s)
static void quit_now(const lease_t *a, const lease_t *b) {
    const int64_t t = esp_timer_get_time();
    if (a) release(a->id, 1);
    if (b) release(b->id, 1);
    if (R.on && esp_timer_get_time() - t < 2500000) { R.next_us = 0; report_try(); }
    say(PZ_STOPPED, "restarting: the slice went back to the pool"); s_quit_done = 1; halt();
}
static void net_task(void *arg) {
    (void)arg;
    if (!selftest()) { say(PZ_STOPPED, "the engine failed its self-test: not searching"); halt(); }
    g_pz.selftest_ok = true;
#if !CONFIG_BOARD_NO_RADIO   // the chart is the page's: no page, no sampling timer
    s_ph = heap_caps_calloc(PH_N, sizeof *s_ph, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); if (!s_ph) s_ph = calloc(PH_N, sizeof *s_ph);
#endif
    if (s_ph) { const esp_timer_create_args_t a = { .callback = ph_sample, .name = "pzhist" }; esp_timer_handle_t t; if (esp_timer_create(&a, &t) == ESP_OK) esp_timer_start_periodic(t, 60ULL * 1000000); }
    for (int c = 0; c < CORES; c++) {
        s_scratch[c] = heap_caps_malloc(PZ_SCRATCH_FE * sizeof(fe_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (!s_scratch[c]) s_scratch[c] = malloc(PZ_SCRATCH_FE * sizeof(fe_t));
        if (!s_scratch[c]) { say(PZ_STOPPED, "not enough memory for the search"); halt(); }
    }
    // core 1 reads its own copy of the iG table: the two cores reading the same words stall each other (on the classic
    // ESP32 ~20% more keys/s with it). Only while 48 KB of internal RAM stay free besides (TLS, the screen)
    for (int c = 1; c < CORES; c++) {
        const size_t n = (PZ_K + 1) * sizeof(ge_t);
        if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) < n + 48 * 1024) break;
        s_tbl[c] = heap_caps_malloc(n, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (s_tbl[c]) { memcpy(s_tbl[c], T->tbl, PZ_K * sizeof(ge_t)); s_tbl[c][PZ_K] = T->jump; }
    }
    for (int c = 0; c < CORES; c++) xTaskCreatePinnedToCore(worker, c ? "pz1" : "pz0", 4096, (void *)(intptr_t)c, 1, NULL, c);
    // a find belongs to the server it was found for (sealed to its transport key). One still being sent goes on to that
    // server whatever the settings say now; one a test server has answered is cleared once the board searches elsewhere
    // (it would stop the board for good); a find of the real pool is never cleared by the board
    { char fs[64]; nvs_str("find_srv", fs, sizeof fs);
      if (fs[0] && strcmp(fs, s_url)) {
          if (nvs_has("find") && !nvs_has("find_ok")) { snprintf(s_url, sizeof s_url, "%s", fs); ESP_LOGW(TAG, "a find for %s not sent yet: sending it there first", fs); }
          else if (nvs_has("find_ok") && strcmp(fs, PZ_URL_DEFAULT)) { nvs_handle_t h; if (nvs_open("puzzle", NVS_READWRITE, &h) == ESP_OK) { nvs_erase_key(h, "find"); nvs_erase_key(h, "find_ok"); nvs_erase_key(h, "find_srv"); nvs_commit(h); nvs_close(h); } ESP_LOGW(TAG, "the answered find of the test server %s cleared (searching on %s now)", fs, s_url); }
      } }
    char fo[64]; nvs_str("find_ok", fo, sizeof fo);
    if (fo[0]) { g_pz.found = true; snprintf(g_pz.find_status, sizeof g_pz.find_status, "%s", fo); say(PZ_FOUND, "this board found a key: %s", fo); halt(); }
    if (nvs_has("find")) { g_pz.found = true; while (!net_up()) vTaskDelay(pdMS_TO_TICKS(1000)); send_find(); halt(); }
    // The slice searched (L) and the next one, asked for ahead once the last 2^20 keys are being handed out (N, its
    // targets in tgn: in PSRAM where there is some): the workers go on to it as soon as the slice is done, and the slice
    // is reported while the next is searched. Without the room for tgn, or when the early ask fails, the next slice is
    // asked for after the slice as before
    static lease_t L, N;
    static EXT_RAM_BSS_ATTR uint8_t tg[PZ_MAX_TARGETS][20];   // copied into the tables once a slice: PSRAM where the board allows it
    uint8_t (*tgn)[20] = heap_caps_malloc(sizeof tg, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!tgn && heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) > sizeof tg + 48 * 1024) tgn = malloc(sizeof tg);
    int nt = 0, ntn = 0; bool have_next = false;
    for (;;) {
        if (s_quit) quit_now(NULL, have_next ? &N : NULL);   // asked for between slices: the next one back, the report tried
        if (!have_next) {
            if (!net_up()) { say(PZ_WAIT_NET, "waiting for Wi-Fi or a head on USB"); while (!net_up()) { vTaskDelay(pdMS_TO_TICKS(1000)); rate_tick(); } }
            int wait = ask_lease(&L, tg, &nt, false);
            if (wait < 0) { for (;;) { vTaskDelay(pdMS_TO_TICKS(2000)); rate_tick(); if (report_try() == 0) refused_check(NULL, NULL); } }
            if (wait > 0) {
                if (g_pz.state != PZ_WAIT) say(PZ_WAIT, "waiting %d s before asking again", wait);
                for (int i = 0; i < wait; i += 2) { vTaskDelay(pdMS_TO_TICKS(2000)); rate_tick(); if (report_try() == 0) refused_check(NULL, NULL); }
                continue;
            }
        } else { L = N; memcpy(tg, tgn, ntn * sizeof tg[0]); nt = ntn; have_next = false; }
        // the slice to the workers, idle now (the last slice is done, or given up and waited for). s_hit_set is false
        // here: a hit always ends in halt()
        workers_idle();
        pz_targets_set(T, (const uint8_t (*)[20])tg, nt);
        // the BPRX counts ready before the slice is published: a worker polls J and takes its first block the moment
        // J.next is reset (the critical section below publishes s_bp to it too)
        bprx_start(&L);
        portENTER_CRITICAL(&s_mux);
        memcpy(J.from, L.from, 32); J.count = L.count; J.next = 0; J.done = 0;
        s_nchecks = 0; J.stop = 0;
        portEXIT_CRITICAL(&s_mux);
        g_pz.puzzle = L.puzzle; g_pz.slice_no++; g_pz.count = L.count; g_pz.done = 0; g_pz.checks = 0;
        g_pz.lease_us = esp_timer_get_time();
        say(PZ_SEARCH, "searching a slice of puzzle #%d", L.puzzle);
        const int64_t t0 = esp_timer_get_time(); int64_t last_ping = t0; bool gone = false, refused_rep = false, asked = false;
        if (net_up() && report_try() == 0) refused_rep = true;   // the last slice's report
        while (!gone && !s_hit_set && !refused_rep && J.done < J.count) {
            for (int i = 0; i < 8 && !s_quit && J.done < J.count; i++) vTaskDelay(pdMS_TO_TICKS(250));
            if (s_quit && !s_hit_set) {
                slice_abandon();   // the groups the workers are in finished first: a key hit there is still the find
                if (!s_hit_set) quit_now(&L, have_next ? &N : NULL);
            }
            rate_tick();
            g_pz.done = J.done + J.in_block[0] + J.in_block[1];
            if (g_pz.done > L.count) g_pz.done = L.count;
            g_pz.checks = s_nchecks;
            if (J.done >= J.count || s_hit_set) break;
            if (net_up() && report_try() == 0) { refused_rep = true; break; }
            // the next slice asked for ahead once ~30 s of this one are left at the present speed (2^20 keys before
            // there is a speed); only with the room to read its answer
            if (!asked && tgn && net_up() && L.count - g_pz.done <= (g_pz.rate > 0 ? g_pz.rate * 30 : (double)(1u << 20)) && lease_room()) {
                asked = true; have_next = ask_lease(&N, tgn, &ntn, true) == 0;
            }
            if (esp_timer_get_time() - last_ping > PING_S * 1000000LL && net_up()) { last_ping = esp_timer_get_time(); ping(&L, &gone); }
#ifdef CONFIG_BOARD_HAS_DISPLAY
            { static int64_t last_pool; if ((!last_pool || esp_timer_get_time() - last_pool > 30000000LL) && wifi_connected() && !link_use()) { last_pool = esp_timer_get_time(); pool_poll(); } }
#endif
        }
        // given up or hit: the workers finish the group they are in and are waited for; a key hit meanwhile is the find
        if (gone || refused_rep || s_hit_set) slice_abandon();
        if (s_hit_set) {
            g_pz.rate = g_pz.rate_core[0] = g_pz.rate_core[1] = 0;   // the cores are idle while the find is sent (maybe for long)
            make_find(L.id, L.puzzle, s_hit);   // the key kept first
            if (have_next) { release(N.id, 1); have_next = false; }   // one try: the find is not held up
            send_find(); halt();
        }
        if (refused_rep) {
            // the last slice's report refused for missing check keys: this slice and the next go back, the engine is checked
            release(L.id, 3); if (have_next) { release(N.id, 3); have_next = false; }
            refused_check(NULL, NULL);
            continue;
        }
        if (gone) {
            if (have_next) continue;
            say(PZ_WAIT, "the slice was taken back: the next one in 30 s");
            for (int i = 0; i < 30; i += 2) { vTaskDelay(pdMS_TO_TICKS(2000)); rate_tick(); if (report_try() == 0) refused_check(NULL, NULL); }
            continue;
        }
        g_pz.done = L.count; g_pz.checks = s_nchecks;
        // the slice is done: its report built now, from its check keys as they are
        char *body = report_build(&L, (esp_timer_get_time() - t0) / 1e6);
        if (!body) { error("no memory for the slice's report: the slice goes back to the pool"); release(L.id, 3); slice_lost(&g_pz.slices_back); }
        // one report on its way at a time: one still pending from the last slice (its tries failing for a whole slice) is
        // sent now with the workers idle, as before 1.3.2; dropped once the pool has surely taken that slice back (no
        // answer about it for SILENT_S: a ping or a lease)
        int64_t wait_ping = esp_timer_get_time();
        while (R.on) {
            if (s_quit) { if (have_next) release(N.id, 1); if (body) release(L.id, 1); say(PZ_STOPPED, "restarting"); s_quit_done = 1; halt(); }
            if (esp_timer_get_time() - R.L.heard_us > (SILENT_S + 60) * 1000000LL) { error("report: no answer for the slice in %d s, the pool has taken it back: dropped", SILENT_S + 60); report_drop(&g_pz.slices_late); break; }
            int r = report_try();
            if (r == 0) {
                // missing check keys: the slice just done was searched by the same engine, so it goes back too
                if (body) { free(body); body = NULL; release(L.id, 3); slice_lost(&g_pz.slices_back); }
                refused_check(NULL, have_next ? &N : NULL);
            }
            if (r == 2) { vTaskDelay(pdMS_TO_TICKS(1000)); rate_tick(); }
            // the slice done and the next one kept alive meanwhile (the pool takes back a lease silent for SILENT_S)
            if (esp_timer_get_time() - wait_ping > PING_S * 1000000LL && net_up()) {
                wait_ping = esp_timer_get_time(); bool g = false;
                if (body) { ping(&L, &g); if (g) { free(body); body = NULL; slice_lost(&g_pz.slices_late); } }
                if (have_next) { g = false; ping(&N, &g); if (g) have_next = false; }
            }
        }
        if (body) report_set(&L, body);
    }
}

// a key found and not yet sealed into NVS lives only in RAM: no restart of any kind until it is kept (sealing takes well
// under a second; with no memory it is retried until it works). The caller may be under the task watchdog
static void wdt_feed(void) { if (esp_task_wdt_status(NULL) == ESP_OK) esp_task_wdt_reset(); }   // only a task under the watchdog
void puzzle_keep_find(void) { while (s_hit_set && !s_find_kept) { wdt_feed(); vTaskDelay(pdMS_TO_TICKS(50)); } }

void puzzle_before_restart(int ms) {
    if (g_pz.started_us) totals_save();   // the running time up to now
    if (s_hit_set) { puzzle_keep_find(); return; }
    if (g_pz.state != PZ_SEARCH) return;
    s_quit = 1;
    for (int t = 0; t < ms && !s_quit_done && !s_hit_set; t += 50) { wdt_feed(); vTaskDelay(pdMS_TO_TICKS(50)); }
    puzzle_keep_find();   // a key hit while the slice was going back
}

bool puzzle_pub_ok(const char *hex) { return !hex[0] || (strlen(hex) == 130 && !strncmp(hex, "04", 2) && strspn(hex, "0123456789abcdef") == 130); }
bool puzzle_set_test_pub(const char *hex) { return puzzle_pub_ok(hex) && nvs_put("pub", hex); }

size_t puzzle_json(char *b, size_t n) {
    char lk[224]; link_json(lk, sizeof lk);
    const int64_t up = (esp_timer_get_time() - g_pz.started_us) / 1000000;
    return snprintf(b, n,
        "{\"state\":\"%s\",\"msg\":\"%s\",\"puzzle\":%d,\"slice\":%u,\"count\":%u,\"done\":%u,\"checks\":%u,"
        "\"rate\":%.0f,\"rateCore\":[%.0f,%.0f],\"slices\":%u,\"slicesFailed\":%u,\"slicesMissed\":%u,\"slicesLate\":%u,\"slicesBack\":%u,\"rechecks\":%u,\"keys\":%llu,\"slicesEver\":%u,\"keysEver\":%llu,"
        "\"selftest\":%s,\"selftestMs\":%u,\"found\":%s,\"findStatus\":\"%s\",\"lastError\":\"%s\",\"lastErrorAt\":%lld,\"uptime\":%lld,"
        "\"addr\":\"%s\",\"server\":\"%s\",\"testKey\":%s,\"k\":%d,\"cores\":%d,\"mhz\":%d,\"shaEngine\":%s,\"shaOff\":\"%s\",\"link\":%s}",
        puzzle_state_name(g_pz.state), g_pz.msg, g_pz.puzzle, (unsigned)g_pz.slice_no, (unsigned)g_pz.count, (unsigned)g_pz.done, (unsigned)g_pz.checks,
        g_pz.rate, g_pz.rate_core[0], g_pz.rate_core[1], (unsigned)g_pz.slices, (unsigned)g_pz.slices_failed, (unsigned)g_pz.slices_missed, (unsigned)g_pz.slices_late, (unsigned)g_pz.slices_back, (unsigned)g_pz.rechecks, (unsigned long long)g_pz.keys,
        (unsigned)g_pz.slices_ever, (unsigned long long)g_pz.keys_ever, g_pz.selftest_ok ? "true" : "false", (unsigned)g_pz.selftest_ms,
        g_pz.found ? "true" : "false", g_pz.find_status, g_pz.last_error, (long long)g_pz.last_error_t, (long long)up, s_addr, s_url, strcmp(s_pub, TRANSPORT_PUB) ? "true" : "false", PZ_K, CORES, CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ, s_hwsha ? "true" : "false", s_hwsha ? "" : s_sha_off, lk);
}

// a find not yet taken by its pool: sent by itself whatever the board does now (mining, off, no payout set), to the
// server it was found for; the board shows it on /api/puzzle. True when there is one
static void sender(void *arg) {
    (void)arg; while (!net_up()) vTaskDelay(pdMS_TO_TICKS(1000));
    send_find(); vTaskDelete(NULL);
}
bool puzzle_send_pending(void) {
    if (!nvs_has("find") || nvs_has("find_ok")) return false;
    char fs[64]; nvs_str("find_srv", fs, sizeof fs);
    snprintf(s_url, sizeof s_url, "%s", fs[0] ? fs : PZ_URL_DEFAULT);
    if (!g_pz.started_us) g_pz.started_us = esp_timer_get_time();
    g_pz.found = true; say(PZ_FOUND, "a key of the puzzle, not yet with the pool: sending it");
    xTaskCreatePinnedToCore(sender, "pzsend", 8192, NULL, 5, NULL, APP_CORE);
    return true;
}
#if PZ_BENCH
void pz_bench_start(void);
// the seal's pieces against published vectors (RFC 4231 case 2, the GCM spec's cases 13 and 14) and, with Mbed TLS 4,
// a whole seal opened by a key pair made here: the bench build checks them on the board (ESP-IDF 6 runs them through PSA)
static bool hexeq(const uint8_t *b, const char *h) { for (; *h; h += 2, b++) { unsigned v; sscanf(h, "%2x", &v); if (*b != v) return false; } return true; }
static void seal_check(void) {
    uint8_t o[48], z[32] = { 0 }; bool ok;
    hmac((const uint8_t *)"Jefe", 4, (const uint8_t *)"what do ya want for nothing?", 28, o);
    ok = hexeq(o, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    ESP_LOGI(TAG, "SEAL hmac rfc4231: %s", ok ? "OK" : "BAD");
    ok = gcm(true, z, z, "", z, 0, o) && hexeq(o, "530f8afbc74536b9a963b4f1c4cb738b");
    ok = ok && gcm(true, z, z, "", z, 16, o) && hexeq(o, "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919");
    uint8_t back[16]; ok = ok && gcm(false, z, z, "", o, 32, back) && !memcmp(back, z, 16);
    o[3] ^= 1; ok = ok && !gcm(false, z, z, "", o, 32, back);   // a changed byte must not open
    ESP_LOGI(TAG, "SEAL aes-gcm spec 13/14 + tamper: %s", ok ? "OK" : "BAD");
#if MBEDTLS_VERSION_MAJOR >= 4
    psa_key_attributes_t a = PSA_KEY_ATTRIBUTES_INIT; psa_key_id_t srv = 0; uint8_t pub[65], sh[32], kreq[32]; size_t l;
    psa_set_key_type(&a, PSA_KEY_TYPE_ECC_KEY_PAIR(PSA_ECC_FAMILY_SECP_R1)); psa_set_key_bits(&a, 256);
    psa_set_key_algorithm(&a, PSA_ALG_ECDH); psa_set_key_usage_flags(&a, PSA_KEY_USAGE_DERIVE);
    ok = psa_generate_key(&a, &srv) == PSA_SUCCESS && psa_export_public_key(srv, pub, 65, &l) == PSA_SUCCESS;
    char keep[131]; memcpy(keep, s_pub, sizeof keep);
    for (int i = 0; i < 65; i++) sprintf(s_pub + 2 * i, "%02x", pub[i]);
    sealed_t sd = { 0 }; const char *msg = "{\"key\":\"seal check\"}";
    ok = ok && seal("/api/pool/found", msg, &sd);
    memcpy(s_pub, keep, sizeof keep);
    if (ok) {   // the pool's side: its ECDH with the epk, the request key, open the data
        cJSON *j = cJSON_Parse(sd.body); const char *epk = cJSON_GetStringValue(cJSON_GetObjectItem(j, "epk")), *iv = cJSON_GetStringValue(cJSON_GetObjectItem(j, "iv")), *d = cJSON_GetStringValue(cJSON_GetObjectItem(j, "data"));
        uint8_t e[65], ivb[12], db[96], pt[96]; size_t el = 0, il = 0, dl = 0;
        ok = epk && iv && d && !mbedtls_base64_decode(e, 65, &el, (const uint8_t *)epk, strlen(epk)) && el == 65 &&
             !mbedtls_base64_decode(ivb, 12, &il, (const uint8_t *)iv, strlen(iv)) && il == 12 &&
             !mbedtls_base64_decode(db, sizeof db, &dl, (const uint8_t *)d, strlen(d)) &&
             psa_raw_key_agreement(PSA_ALG_ECDH, srv, e, 65, sh, 32, &l) == PSA_SUCCESS;
        if (ok) { ok = key_for(sh, "request", "/api/pool/found", kreq) && gcm(false, kreq, ivb, "/api/pool/found", db, dl, pt) && dl - 16 == strlen(msg) && !memcmp(pt, msg, dl - 16); }
        cJSON_Delete(j); free(sd.body);
    }
    psa_destroy_key(srv);
    ESP_LOGI(TAG, "SEAL round trip (ECDH P-256, HKDF, AES-GCM): %s", ok ? "OK" : "BAD");
#endif
}
#endif
void puzzle_start(void) {
#if PZ_BENCH
    seal_check(); pz_bench_start(); return;
#endif
    g_pz.started_us = esp_timer_get_time();
    snprintf(s_url, sizeof s_url, "%s", g_cfg.pzurl[0] ? g_cfg.pzurl : PZ_URL_DEFAULT);
    // the payout address: the puzzle's own setting, else the mining wallet (without a worker suffix)
    snprintf(s_addr, sizeof s_addr, "%s", g_cfg.pzaddr[0] ? g_cfg.pzaddr : g_cfg.wallet);
    char *dot = strchr(s_addr, '.'); if (dot) *dot = 0;
    // a test server's transport key (POST /api/config pzpub) counts only while a test server is set
    snprintf(s_pub, sizeof s_pub, "%s", TRANSPORT_PUB);
    if (g_cfg.pzurl[0]) { char p[131]; nvs_str("pub", p, sizeof p); if (strlen(p) == 130) memcpy(s_pub, p, sizeof s_pub); }
    nvs_str("who", s_who, sizeof s_who);
    if (strlen(s_who) != 32) { uint8_t r[16]; esp_fill_random(r, 16); hexs(r, 16, s_who); nvs_put("who", s_who); }
    totals_load();
    if (puzzle_send_pending()) return;   // a find first: nothing else until the pool has it
    if (!s_addr[0]) { say(PZ_STOPPED, "no payout address: set one in the settings"); return; }
    T = heap_caps_malloc(sizeof *T, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!T) { say(PZ_STOPPED, "not enough memory for the tables"); return; }
    pz_tables_init(T);
    s_hwsha = pz_hw_init(); if (!s_hwsha) s_sha_off = "unavailable";
    ESP_LOGI(TAG, "SHA engine for the SHA-256 block: %s", s_hwsha ? "on" : "off");
    xTaskCreatePinnedToCore(net_task, "pznet", 8192, NULL, 5, NULL, APP_CORE);
}
