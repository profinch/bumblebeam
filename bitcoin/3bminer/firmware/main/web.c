#include "esp_wifi.h"
#include "web.h"
#include "config.h"
#include "wifi.h"
#include "miner.h"
#include "stratum.h"
#include "esp_http_server.h"
#include "esp_ota_ops.h"
#include "esp_app_format.h"   // ESP_IMAGE_HEADER_MAGIC
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_app_desc.h"
#include "esp_mac.h"
#include "cJSON.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <string.h>
#include <ctype.h>
#include <stdio.h>
static const char *TAG = "web";
#include "version.h"
#include <time.h>
#include "camera.h"
#include "history.h"
#include "puzzle.h"
#include "head.h"
#if CONFIG_PUZZLE
#define PUZZLE_ON 1
#else
#define PUZZLE_ON 0
#endif
#include "swarm.h"
#include "addr.h"
#include "netcheck.h"
#include "led.h"
#include "logbuf.h"
#include "chiptemp.h"
#include <math.h>
#ifdef CONFIG_BOARD_HAS_DISPLAY
#include "display.h"
#endif
void fmt_diff(double d, char *out, int n) {
    static const struct { double v; char u; } U[] = { { 1e12, 'T' }, { 1e9, 'G' }, { 1e6, 'M' }, { 1e3, 'K' } };
    for (size_t i = 0; i < sizeof U / sizeof *U; i++) if (d >= U[i].v) { snprintf(out, n, "%.2f%c", d / U[i].v, U[i].u); return; }
    snprintf(out, n, "%.4g", d);
}
// Who may use the board from a browser: its own page, another miner's page on the LAN (the Swarm) and a preview served from
// localhost. A page on the internet open in the same browser may neither read the answers (the wallet and Wi-Fi name are in
// them) nor change anything; "null" (a sandboxed frame, a file) counts as outside. Programs (curl, VLC, Home Assistant) send
// no Origin and no Sec-Fetch-Site and are not affected.
// a request header: 1 = in buf, 0 = not sent, -1 = longer than buf. A cut value must never pass for a missing one
// (a long Origin or Host would slip through every check below), so callers treat -1 as a refusal
static int hdr(httpd_req_t *r, const char *k, char *buf, size_t cap) {
    esp_err_t e = httpd_req_get_hdr_value_str(r, k, buf, cap); return e == ESP_OK ? 1 : e == ESP_ERR_NOT_FOUND ? 0 : -1;
}
// DNS rebinding: a site points its own name at the board, and its page then counts as the board's own page. The browser
// sends that name as Host, so the board answers only to an address or a LAN name; no Host (an old program) passes
static bool host_ok(httpd_req_t *r) {
    char h[72]; int k = hdr(r, "Host", h, sizeof h); if (k == 0) return true; if (k < 0 || !net_host_part(h)) return false;
    unsigned a, b; return net_ipv4(h, &a, &b) || net_local_name(h);
}
// a refusal a person may see in a browser: a short page in the board's colours saying why and what works instead
static esp_err_t deny(httpd_req_t *r, const char *status, const char *why) {
    char b[1100]; snprintf(b, sizeof b, "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>3BMiner</title>"
        "<body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#042548;color:#d6e4f0;font:15px/1.6 system-ui,sans-serif\">"
        "<div style=\"max-width:480px;padding:24px\"><h1 style=\"font-size:20px;color:#f7931a\">This 3BMiner answers on its own network only</h1><p>%s</p>"
        "<p>Open it from a device on the same network: <b>http://%s/</b>. From elsewhere, join that network first (a VPN, or a Tailscale subnet router on an always-on machine there).</p></div>",
        why, wifi_ip());
    httpd_resp_set_status(r, status); httpd_resp_set_type(r, "text/html"); return httpd_resp_send(r, b, -1);
}
static esp_err_t guard(httpd_req_t *r) {
    if (!host_ok(r)) { ESP_LOGW(TAG, "%s for another name refused", r->uri); return deny(r, "421 Misdirected Request", "It was asked for under a name that is not its address (a port forward, a tunnel or another site's name), and it does not answer to those, so no site can pass itself off as the board."); }
    return ((esp_err_t (*)(httpd_req_t *))r->user_ctx)(r);
}
// every handler goes through guard(): the board's own and the camera's, on both servers
esp_err_t web_register(httpd_handle_t s, const httpd_uri_t *u) { httpd_uri_t g = *u; g.user_ctx = (void *)u->handler; g.handler = guard; return httpd_register_uri_handler(s, &g); }
static bool from_ok(httpd_req_t *r, const char *v) {
    char host[72]; if (!net_url_host(v, host, sizeof host)) return false;
    char self[72]; if (hdr(r, "Host", self, sizeof self) == 1 && net_host_part(self) && !strcmp(self, host)) return true;
    return net_lan_host(host);
}
static esp_err_t refuse(httpd_req_t *r, const char *from) {
    ESP_LOGW(TAG, "%s from %s refused", r->uri, from); return deny(r, "403 Forbidden", "A page from another site tried to use it. It takes requests from its own page and from other miners' pages on the local network only.");
}
// CORS for a JSON answer: only a LAN page may read it (the header names that page's origin)
void web_cors(httpd_req_t *r) {
    static __thread char o[96];   // the header value must outlive this call (httpd sends it later)
    if (hdr(r, "Origin", o, sizeof o) == 1 && from_ok(r, o)) { httpd_resp_set_hdr(r, "Access-Control-Allow-Origin", o); httpd_resp_set_hdr(r, "Vary", "Origin"); }
}
esp_err_t web_json(httpd_req_t *r, const char *b) { httpd_resp_set_type(r, "application/json"); web_cors(r); return httpd_resp_send(r, b, -1); }
static esp_err_t bad(httpd_req_t *r, const char *status, const char *msg);   // defined below, used by the head update handler
// a POST that changes the board: browsers always send Origin with it; none = a program
bool web_post_allowed(httpd_req_t *r) {
    char o[96]; int k = hdr(r, "Origin", o, sizeof o); if (k == 0 || (k > 0 && from_ok(r, o))) return true;
    refuse(r, k < 0 ? "a long Origin" : o); return false;
}
// a GET that changes something (camera controls, the engine check, a Wi-Fi scan): an <img> or a link on another site would
// do it. A browser marks those "cross-site" (Sec-Fetch-Site) and names the page in Origin or Referer; they pass only when
// that page is on the LAN. A browser too old for Sec-Fetch-Site still sends Referer, so a foreign Referer is refused too
bool web_get_allowed(httpd_req_t *r) {
    char v[256]; int k = hdr(r, "Sec-Fetch-Site", v, sizeof v); bool cross = k < 0 || (k > 0 && !strcmp(v, "cross-site"));
    if ((k = hdr(r, "Origin", v, sizeof v)) != 0) { if (k > 0 && from_ok(r, v)) return true; refuse(r, "another site"); return false; }
    if ((k = hdr(r, "Referer", v, sizeof v)) != 0) { if (k > 0 && from_ok(r, v)) return true; refuse(r, "another site"); return false; }
    if (!cross) return true;
    refuse(r, "another site"); return false;
}
// a request body of len bytes into buf (NUL-terminated); false after 10 s without all of it (a client that announces a
// body and never sends it must not hold the board's only server task)
static bool recv_body(httpd_req_t *r, char *buf, int len) {
    int got = 0; int64_t end = esp_timer_get_time() + 10000000;
    while (got < len) { int n = httpd_req_recv(r, buf + got, len - got); if (n == HTTPD_SOCK_ERR_TIMEOUT && esp_timer_get_time() < end) continue; if (n <= 0) return false; got += n; }
    buf[got] = 0; return true;
}
// esp_reset_reason() in words, as the page shows it
static const char *reset_text(esp_reset_reason_t r) {
    static const char *const T[] = { "unknown", "power on", "reset pin", "software", "crash", "interrupt watchdog", "task watchdog", "watchdog", "deep sleep", "brownout", "sdio" };
    return (unsigned)r < sizeof T / sizeof *T ? T[r] : "unknown";
}
static uint32_t uptime_s(void) { return (uint32_t)(esp_timer_get_time() / 1000000); }
static int ago(int64_t us) { return us ? (int)((esp_timer_get_time() - us) / 1000000) : -1; }   // seconds since an esp_timer time, -1 = never

static esp_err_t h_probe(httpd_req_t *r) {
    char ks[32] = "";   // a searcher (puzzle mode) says its keys/s
#if CONFIG_PUZZLE
    if (puzzle_running()) snprintf(ks, sizeof ks, ",\"ks\":%.0f", g_pz.rate);
#endif
    char b[320]; snprintf(b, sizeof b, "{\"model\":\"NMMiner\",\"hostname\":\"%s\",\"ver\":\"%s\",\"sw\":0,\"sh\":0,\"hr\":%.0f,\"sbd\":%.0f,\"ebd\":%.0f,\"ut\":%u%s}", wifi_hostname(), "v" FW_VERSION, g_miner.hashrate + g_miner.sw_hashrate, g_stratum.best_session, stratum_best_ever(), (unsigned)uptime_s(), ks);
    return web_json(r, b);
}
// NMMiner's /alive: this board and the miners its background search found (swarm.c), with the time since the last pass
static esp_err_t h_alive(httpd_req_t *r) { static char b[700]; swarm_alive_json(b, sizeof b, wifi_ip()); return web_json(r, b); }
// POST /api/swarm/add or /api/swarm/forget {"ip":"a.b.c.d"}: a miner the board keeps checking (e.g. on another subnet), or drops
// only private and link-local addresses: the board is no port scanner for the internet
static uint32_t body_ip(httpd_req_t *r) {
    char buf[96]; int len = r->content_len; if (len <= 0 || len >= (int)sizeof buf || !recv_body(r, buf, len)) return 0;
    unsigned a, b, c, d; char *p = strstr(buf, "\"ip\""), ip[20];
    if (!p || !(p = strchr(p + 4, '"')) || sscanf(p + 1, "%19[0-9.]", ip) != 1 || !net_ipv4(ip, &a, &b) || !net_lan_host(ip) || a == 127) return 0;
    sscanf(ip, "%u.%u.%u.%u", &a, &b, &c, &d); return a | b << 8 | c << 16 | d << 24;
}
static esp_err_t h_swarm_ip(httpd_req_t *r) {
    if (!web_post_allowed(r)) return ESP_OK;
    uint32_t ip = body_ip(r); httpd_resp_set_type(r, "application/json"); web_cors(r);
    if (!ip) { httpd_resp_set_status(r, "400 Bad Request"); return httpd_resp_send(r, "{\"status\":\"a LAN address like 192.168.0.50\"}", -1); }
    bool ok = strstr(r->uri, "forget") ? swarm_forget(ip) : strstr(r->uri, "scan") ? swarm_scan(ip) : swarm_add(ip);
    return httpd_resp_send(r, ok ? "{\"status\":\"ok\"}" : "{\"status\":\"not ready\"}", -1);
}
static esp_err_t h_info(httpd_req_t *r) {
    char chip[12] = "null";   // the die's temperature where the board reads it
    { float t = chip_temp(); if (!isnan(t)) snprintf(chip, sizeof chip, "%.1f", t); }
    char nd[24], pd[24], ld[24], bs[24], be[24]; if (g_stratum.net_diff > 0) fmt_diff(g_stratum.net_diff, nd, sizeof nd); else strcpy(nd, "-"); fmt_diff(stratum_pool_diff(), pd, sizeof pd); fmt_diff(g_stratum.last_share_diff, ld, sizeof ld); fmt_diff(g_stratum.best_session, bs, sizeof bs); fmt_diff(stratum_best_ever(), be, sizeof be);
    char lr[96]; net_plain(lr, sizeof lr, g_stratum.last_reject);
    uint32_t shn, shs; double shk = stratum_share_hps(&shn, &shs);
    char ht[12]; if (g_stratum.height > 0) snprintf(ht, sizeof ht, "%d", (int)g_stratum.height); else strcpy(ht, "null");
    char rc[12]; if (g_stratum.last_reject_code == STRATUM_NO_CODE) strcpy(rc, "null"); else snprintf(rc, sizeof rc, "%d", g_stratum.last_reject_code);
    char srch[400] = "";   // a board in puzzle mode is a searcher: its block next to the miner's (NMMiner's fields stay, at 0)
#if CONFIG_PUZZLE
    if (puzzle_running()) { int k = snprintf(srch, sizeof srch, "\"searcher\":"); k += puzzle_searcher_json(srch + k, sizeof srch - k - 2); strcpy(srch + k, ","); }
#endif
    char b[3200];
    snprintf(b, sizeof b,
        "{\"identity\":{\"hwModel\":\"NMMiner\",\"hostName\":\"%s\",\"fwVersion\":\"%s\",\"rssi\":%d,\"displayName\":\"3BMiner\",\"time\":%lld,\"tz\":\"%s\",\"ntp\":\"%s\",\"ntpSync\":%lld,\"build\":\"%s %s\",\"idf\":\"%s\",\"slot\":\"%s\",\"board\":\"" CONFIG_BOARD_NAME "\",\"boardName\":\"" CONFIG_BOARD_TITLE "\",\"boardId\":\"" CONFIG_BOARD_ID "\",\"camera\":%s,\"mining\":%s,\"work\":\"%s\",\"setupAp\":%s,\"findLeft\":%u},"
        "\"miner\":{\"hashRate\":%.6f,\"sAccepted\":%u,\"sRejected\":%u,\"uptimeSeconds\":%u,\"uptimeEver\":%u,\"networkDiff\":\"%s\",\"poolDiff\":\"%s\",\"lastDiff\":\"%s\",\"bestDiffSession\":\"%s\",\"bestDiffEver\":\"%s\",\"blkhits\":%u,\"resetReason\":%d,\"resetReasonText\":\"%s\",\"restartWhy\":\"%s\",\"freeHeap\":%u,\"minFreeHeap\":%u,\"freeInternal\":%u,\"kernelCycles\":%u,\"kernel\":%u,\"timing\":\"%u/%u/%u/%u/%u\",\"hashRateEngine\":%.6f,\"hashRateSw\":%.6f,\"candidates\":%u,\"totalHashes\":%llu,\"swHashes\":%llu,\"avg1hKhs\":%.1f,\"avg24hKhs\":%.1f,\"avgAllKhs\":%.1f,\"allSeconds\":%u,\"historyMinutes\":%u,\"shareKhs1h\":%.1f,\"shares1h\":%u,\"sharesWindow\":%u},"
        "\"stratum\":{\"url\":\"%s\",\"solo\":%s,\"authorized\":%s,\"user\":\"%s\",\"connected\":%s,\"jobs\":%u,\"submitted\":%u,\"candDropped\":%u,\"staleDropped\":%u,\"oldJobSubmits\":%u,\"rejStale\":%u,\"rejDup\":%u,\"rejLowDiff\":%u,\"rejOther\":%u,\"submitLost\":%u,\"lastReject\":\"%s\",\"lastRejectCode\":%s,\"lastRejectMsg\":\"%s\",\"connectedAgo\":%d,\"shareAgo\":%d,\"fallback\":%s,\"height\":%s,\"tls\":%s},%s\"temps\":{\"vcore\":null,\"asic\":null,\"chip\":%s},\"storage\":{\"fsTotal\":0,\"fsUsed\":0}}",
        wifi_hostname(), "v" FW_VERSION, wifi_rssi(), (long long)(time(NULL) > 1700000000 ? time(NULL) : 0), g_cfg.tz, g_ntp_server, (long long)g_ntp_sync, esp_app_get_description()->date, esp_app_get_description()->time, esp_app_get_description()->idf_ver, esp_ota_get_running_partition() ? esp_ota_get_running_partition()->label : "?", CONFIG_BOARD_HAS_CAMERA_STR, g_cfg.mining ? "true" : "false", PUZZLE_ON && g_cfg.work == 1 ? "puzzle" : "mining", wifi_ap_active() ? "true" : "false", (unsigned)led_find_left(), (g_miner.hashrate + g_miner.sw_hashrate) / 1e9, (unsigned)g_stratum.accepted, (unsigned)g_stratum.rejected, (unsigned)uptime_s(), (unsigned)(history_mining_seconds() + puzzle_seconds_ever() > uptime_s() ? history_mining_seconds() + puzzle_seconds_ever() : uptime_s()),   // uptimeEver: all running time across restarts, like NMMiner's
        nd, pd, ld, bs, be, (unsigned)g_stratum.blocks, (int)esp_reset_reason(), reset_text(esp_reset_reason()), main_restart_why(),
        (unsigned)esp_get_free_heap_size(), (unsigned)esp_get_minimum_free_heap_size(), (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)g_miner.kernel_cycles, (unsigned)g_kernel, (unsigned)g_timing[0], (unsigned)g_timing[1], (unsigned)g_timing[2], (unsigned)g_timing[3], (unsigned)g_timing[4], g_miner.hashrate / 1e9, g_miner.sw_hashrate / 1e9, (unsigned)g_miner.candidates, (unsigned long long)miner_read64(&g_miner.total_hashes), (unsigned long long)miner_read64(&g_miner.sw_hashes), history_avg_khs(60), history_avg_khs(HISTORY_MINUTES), history_avg_all_khs(), (unsigned)history_all_seconds(), (unsigned)history_count(), shk / 1e3, (unsigned)shn, (unsigned)shs,
        g_stratum.pool_desc, g_stratum.solo < 0 ? "null" : g_stratum.solo ? "true" : "false", g_stratum.authorized < 0 ? "null" : g_stratum.authorized ? "true" : "false", g_stratum.user, g_stratum.connected ? "true" : "false", (unsigned)g_stratum.jobs, (unsigned)g_stratum.submitted,
        (unsigned)g_stratum.cand_dropped, (unsigned)g_stratum.stale_dropped, (unsigned)g_stratum.old_job_submits, (unsigned)g_stratum.rej_stale, (unsigned)g_stratum.rej_dup, (unsigned)g_stratum.rej_lowdiff, (unsigned)g_stratum.rej_other, (unsigned)g_stratum.submit_lost, lr, rc, (const char *)g_stratum.last_reject_msg,
        ago(g_stratum.connected ? g_stratum.connect_us : 0), ago(g_stratum.share_us), g_stratum.fallback ? "true" : "false", ht, g_stratum.tls ? "true" : "false", srch, chip);
    return web_json(r, b);
}
static esp_err_t h_swbench(httpd_req_t *r) {   // GET /api/swbench: software sha256d cost on core 1
    if (!web_get_allowed(r)) return ESP_OK;
    int ok = 0; uint32_t c = sw_bench_cycles(&ok); char b[128]; snprintf(b, sizeof b, "{\"cyclesPerHash\":%u,\"khsOneCore\":%.1f,\"correct\":%s}", (unsigned)c, CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ * 1000.0 / c, ok ? "true" : "false");
    return web_json(r, b);
}
static esp_err_t h_bench(httpd_req_t *r) {   // GET /api/bench?t=W1,W2,W3,L1,L2&n=NONCES[&apply=1]
    if (!web_get_allowed(r)) return ESP_OK;
    httpd_resp_set_type(r, "application/json"); web_cors(r);
    if (!g_cfg.mining) { httpd_resp_set_status(r, "409 Conflict"); return httpd_resp_send(r, "{\"error\":\"mining is off\"}", -1); }
#if !CONFIG_IDF_TARGET_ESP32
    // the timing sweep is for the classic ESP32's kernels (mine*.S); the S3 and C3 mine with the SHA engine from a midstate
    // (hwsha.c), whose rate and self-test are in /api/system/info (hashRateEngine, kernelCycles) and the boot log
    httpd_resp_set_status(r, "501 Not Implemented"); return httpd_resp_send(r, "{\"error\":\"the timing bench is for the classic ESP32's engine kernels; this chip mines with its SHA engine from a midstate (hwsha.c): see hashRateEngine and kernelCycles in /api/system/info\"}", -1);
#endif
    char q[128] = "", v[48]; httpd_req_get_url_query_str(r, q, sizeof q);
    uint32_t t[5]; for (int i = 0; i < 5; i++) t[i] = g_timing[i];
    if (httpd_query_key_value(q, "t", v, sizeof v) == ESP_OK) sscanf(v, "%u,%u,%u,%u,%u", (unsigned *)&t[0], (unsigned *)&t[1], (unsigned *)&t[2], (unsigned *)&t[3], (unsigned *)&t[4]);
    uint32_t k = g_kernel; if (httpd_query_key_value(q, "k", v, sizeof v) == ESP_OK) k = strtoul(v, NULL, 10);
    if (!miner_kernel_ok(k)) { httpd_resp_set_status(r, "400 Bad Request"); return httpd_resp_send(r, "{\"error\":\"kernel 0 or 3\"}", -1); }
    if (httpd_query_key_value(q, "sw", v, sizeof v) == ESP_OK) g_sw_enabled = strtoul(v, NULL, 10) != 0;
    uint32_t n = 262144; if (httpd_query_key_value(q, "n", v, sizeof v) == ESP_OK) n = strtoul(v, NULL, 10); if (n < 16384) n = 16384; if (n > 16777216) n = 16777216;
    for (int i = 0; i < 5; i++) if (t[i] > 200) t[i] = 200;
    memcpy(g_bench.t, t, sizeof t); g_bench.n = n; g_bench.k = k; g_bench.apply = httpd_query_key_value(q, "apply", v, sizeof v) == ESP_OK; g_bench.done = 0; g_bench.req = 1;
    g_web_long++; for (int i = 0; i < 600 && !g_bench.done; i++) vTaskDelay(pdMS_TO_TICKS(100)); g_web_long--;
    char b[256]; snprintf(b, sizeof b, "{\"k\":%u,\"t\":[%u,%u,%u,%u,%u],\"n\":%u,\"done\":%s,\"cycPerNonce\":%.3f,\"hits\":%u,\"bad\":%u,\"sum\":\"%08x\",\"live\":[%u,%u,%u,%u,%u],\"liveKernel\":%u}",
        (unsigned)k, (unsigned)t[0], (unsigned)t[1], (unsigned)t[2], (unsigned)t[3], (unsigned)t[4], (unsigned)n, g_bench.done ? "true" : "false", g_bench.cyc_per_kn / 1000.0, (unsigned)g_bench.hits, (unsigned)g_bench.bad, (unsigned)g_bench.sum,
        (unsigned)g_timing[0], (unsigned)g_timing[1], (unsigned)g_timing[2], (unsigned)g_timing[3], (unsigned)g_timing[4], (unsigned)g_kernel);
    return httpd_resp_send(r, b, -1);
}
static esp_err_t h_history(httpd_req_t *r) {   // GET /api/history: {"step":60,"khs":[oldest .. newest]}, one value a minute, up to 24 h
    httpd_resp_set_type(r, "application/json"); web_cors(r);
    char b[600]; int n = snprintf(b, sizeof b, "{\"step\":60,\"khs\":["); uint32_t c = history_count();
    for (uint32_t i = 0; i < c; i++) { n += snprintf(b + n, sizeof b - n, i ? ",%u" : "%u", history_get(i)); if (n > 500) { httpd_resp_send_chunk(r, b, n); n = 0; } }
    n += snprintf(b + n, sizeof b - n, "]}"); httpd_resp_send_chunk(r, b, n); return httpd_resp_send_chunk(r, NULL, 0);
}
static esp_err_t h_wifiscan(httpd_req_t *r) {   // GET /api/wifi/scan: access points in reach, strongest first, for the settings' AP lock list
    if (!web_get_allowed(r)) return ESP_OK;
    httpd_resp_set_type(r, "application/json"); web_cors(r);
#if CONFIG_BOARD_NO_RADIO
    return httpd_resp_send(r, "{\"aps\":[],\"error\":\"no radio\"}", -1);
#else
    wifi_scan_config_t sc = { .show_hidden = false };
    if (esp_wifi_scan_start(&sc, true) != ESP_OK) return httpd_resp_send(r, "{\"aps\":[],\"error\":\"scan failed\"}", -1);
    uint16_t n = 20; wifi_ap_record_t *ap = calloc(n, sizeof *ap); if (!ap) return httpd_resp_send_500(r);
    esp_wifi_scan_get_ap_records(&n, ap);
    char b[160]; httpd_resp_send_chunk(r, "{\"aps\":[", -1);
    for (int i = 0; i < n; i++) {
        char ss[66]; net_plain(ss, sizeof ss, (const char *)ap[i].ssid);
        int l = snprintf(b, sizeof b, "%s{\"ssid\":\"%s\",\"bssid\":\"%02x:%02x:%02x:%02x:%02x:%02x\",\"rssi\":%d,\"ch\":%u}", i ? "," : "", ss,
            ap[i].bssid[0], ap[i].bssid[1], ap[i].bssid[2], ap[i].bssid[3], ap[i].bssid[4], ap[i].bssid[5], ap[i].rssi, ap[i].primary);
        httpd_resp_send_chunk(r, b, l);
    }
    free(ap); httpd_resp_send_chunk(r, "]}", -1); return httpd_resp_send_chunk(r, NULL, 0);
#endif
}
// POST /api/swarm/find (NMMiner's "find" in its swarm list): the LED blinks for a minute; again stops it
static esp_err_t h_find(httpd_req_t *r) { if (!web_post_allowed(r)) return ESP_OK; led_find(led_find_left() ? 0 : 60); httpd_resp_set_type(r, "application/json"); web_cors(r);
    char b[48]; snprintf(b, sizeof b, "{\"status\":\"ok\",\"findLeft\":%u}", (unsigned)led_find_left()); return httpd_resp_send(r, b, -1); }
// GET /api/logs: the board's recent log lines as text, oldest first (logbuf.c)
static esp_err_t h_logs(httpd_req_t *r) { char *b = malloc(LOGBUF_CAP); if (!b) return httpd_resp_send_500(r); size_t n = logbuf_read(b, LOGBUF_CAP); httpd_resp_set_type(r, "text/plain; charset=utf-8"); httpd_resp_set_hdr(r, "Cache-Control", "no-store"); web_cors(r); esp_err_t e = httpd_resp_send(r, b, n); free(b); return e; }
#if CONFIG_PUZZLE
#if CONFIG_PZ_HEAD
// POST /api/head/wifi?port=N[&s=600]: the board on hub port N turns its Wi-Fi on for s seconds (default 10 min), to be
// reached for its page or an update while it is on the head with its radio off
static esp_err_t h_head_wifi(httpd_req_t *r) {
    if (!web_post_allowed(r)) return ESP_OK;
    char q[48] = "", v[8]; int port = -1, s = 600;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK) {
        if (httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
        if (httpd_query_key_value(q, "s", v, sizeof v) == ESP_OK) s = atoi(v);
    }
    if (s < 0 || s > 3600) s = 600;
    if (httpd_query_key_value(q, "x", v, sizeof v) == ESP_OK && !strcmp(v, "1")) s = -1;   // x=1: the board reattaches to USB ("@3B X")
    if (port < 1 || !head_board_wifi(port, s)) { httpd_resp_set_status(r, "404 Not Found"); return web_json(r, "{\"error\":\"no board open on that port\"}"); }
    return web_json(r, "{\"status\":\"ok\"}");
}
// GET /api/head/log?port=N: the log ring of the board on hub port N (its lines from before its last restart included),
// fetched over the link: a board with no radio has no other way out, one with a radio has it off while on the hub
static esp_err_t h_head_log(httpd_req_t *r) {
    if (!web_get_allowed(r)) return ESP_OK;   // it makes the board dump its log and holds the head's server: LAN pages only
    char q[32] = "", v[8]; int port = -1;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK && httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
    const size_t cap = 48 * 1024;
    char *b = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); if (!b) return httpd_resp_send_500(r);
    char msg[64] = ""; g_web_long++; int n = port >= 1 ? head_board_log(port, b, cap, msg, sizeof msg) : -1; g_web_long--;
    if (port < 1) snprintf(msg, sizeof msg, "port missing");
    httpd_resp_set_type(r, "text/plain; charset=utf-8"); httpd_resp_set_hdr(r, "Cache-Control", "no-store"); web_cors(r);
    esp_err_t e;
    if (n <= 0) { httpd_resp_set_status(r, n < 0 && strncmp(msg, "no board", 8) ? "503 Service Unavailable" : n < 0 ? "404 Not Found" : "504 Gateway Timeout"); e = httpd_resp_sendstr(r, msg); }
    else { if (msg[0]) { int k = snprintf(b + n, cap - n, "---- %s ----\n", msg); if (k > 0 && (size_t)(n + k) < cap) n += k; } e = httpd_resp_send(r, b, n); }
    free(b); return e;
}
// GET /api/head/camera?port=N[&size=full|half|quarter][&q=80]: a JPEG snapshot from the camera of the board on hub port N
// (a wt0132-p4 with a CSI camera, camcsi.c), fetched over the link. Errors as JSON: 404 no board / no camera, 503 busy,
// 504 no answer, 502 a frame that came in damaged
static esp_err_t h_head_camera(httpd_req_t *r) {
    if (!web_get_allowed(r)) return ESP_OK;   // it holds the head's server for up to 20 s: LAN pages only
    char q[64] = "", v[12]; int port = -1, div = 1, qual = 80;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK) {
        if (httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
        if (httpd_query_key_value(q, "size", v, sizeof v) == ESP_OK) div = !strcmp(v, "half") ? 2 : !strcmp(v, "quarter") ? 4 : 1;
        if (httpd_query_key_value(q, "q", v, sizeof v) == ESP_OK) { qual = atoi(v); if (qual < 1 || qual > 100) qual = 80; }
    }
    if (port < 1) return bad(r, "400 Bad Request", "{\"error\":\"port?\"}");
    const size_t cap = 2 * 1024 * 1024;
    uint8_t *b = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); if (!b) return bad(r, "500 Internal Server Error", "{\"error\":\"no memory\"}");
    char msg[48] = ""; int w = 0, h = 0; const int64_t t0 = esp_timer_get_time();
    g_web_long++; const int n = head_board_camera(port, div, qual, b, cap, &w, &h, msg, sizeof msg); g_web_long--;
    esp_err_t e;
    if (n > 0) {
        char hv[48];
        httpd_resp_set_type(r, "image/jpeg"); httpd_resp_set_hdr(r, "Cache-Control", "no-store"); web_cors(r);
        snprintf(hv, sizeof hv, "%dx%d, %lld ms", w, h, (long long)(esp_timer_get_time() - t0) / 1000); httpd_resp_set_hdr(r, "X-Snapshot", hv);
        e = httpd_resp_send(r, (const char *)b, n);
    } else {
        char safe[48], j[112]; net_plain(safe, sizeof safe, msg);
        const char *st = !strncmp(msg, "no board", 8) || !strcmp(msg, "nocam") ? "404 Not Found" : !strcmp(msg, "busy") ? "503 Service Unavailable"
                       : !strncmp(msg, "timeout", 7) ? "504 Gateway Timeout" : "502 Bad Gateway";
        snprintf(j, sizeof j, "{\"error\":\"%s\"}", !strcmp(msg, "nocam") ? "no camera on that board" : safe);
        e = bad(r, st, j);
    }
    free(b); return e;
}
// GET :81/api/head/stream?port=N[&size=full|half|quarter][&q=70][&fps=5]: an MJPEG stream (multipart/x-mixed-replace)
// from the camera of the board on hub port N. Its own server on port 81, and each stream in a task of its own (an async
// request), so a stream holds neither the page's server nor the next viewer's answer: one viewer a port, a second one
// gets 503. The stream ends when the viewer goes (a send fails), and the board stops 5 s after that (head.c)
#define ST_BOUNDARY "3bminer-frame"
typedef struct { httpd_req_t *r; int slot; } st_job_t;
static void stream_task(void *arg) {
    st_job_t *j = arg; httpd_req_t *r = j->r; const int slot = j->slot; free(j);
    uint8_t *b = heap_caps_malloc(1024 * 1024, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t seq = 0; int w = 0, h = 0, n = 0; char msg[48] = ""; unsigned frames = 0; uint64_t bytes = 0; const int64_t t0 = esp_timer_get_time();
    if (!b) snprintf(msg, sizeof msg, "no memory");
    else {
        // the first frame before the headers, so a board that cannot stream gets an error status, not an empty stream
        n = head_stream_frame(slot, &seq, b, 1024 * 1024, &w, &h, 8000, msg, sizeof msg);
        if (n <= 0 && !msg[0]) snprintf(msg, sizeof msg, "timeout (no frame)");
    }
    if (n <= 0) {
        char j2[96], safe[48]; net_plain(safe, sizeof safe, msg);
        snprintf(j2, sizeof j2, "{\"error\":\"%s\"}", !strcmp(msg, "nocam") ? "no camera on that board" : safe);
        httpd_resp_set_status(r, !strcmp(msg, "nocam") ? "404 Not Found" : !strncmp(msg, "timeout", 7) ? "504 Gateway Timeout" : "502 Bad Gateway");
        httpd_resp_set_type(r, "application/json"); httpd_resp_send(r, j2, -1);
    } else {
        httpd_resp_set_type(r, "multipart/x-mixed-replace;boundary=" ST_BOUNDARY); httpd_resp_set_hdr(r, "Cache-Control", "no-store");
        while (n > 0) {
            char part[112]; const int pl = snprintf(part, sizeof part, "\r\n--" ST_BOUNDARY "\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\nX-Frame: %lu %dx%d\r\n\r\n", n, (unsigned long)seq, w, h);
            if (httpd_resp_send_chunk(r, part, pl) != ESP_OK || httpd_resp_send_chunk(r, (const char *)b, n) != ESP_OK) { snprintf(msg, sizeof msg, "viewer gone"); break; }
            frames++; bytes += n;
            do n = head_stream_frame(slot, &seq, b, 1024 * 1024, &w, &h, 1000, msg, sizeof msg); while (n == 0);
        }
        httpd_resp_send_chunk(r, NULL, 0);
    }
    head_stream_end(slot);
    const double s = (esp_timer_get_time() - t0) / 1e6;
    ESP_LOGI(TAG, "camera stream ended: %u frames in %.0f s (%.1f fps, %.0f kbit/s), %u damaged: %s", frames, s, s > 0 ? frames / s : 0, s > 0 ? bytes * 8 / 1000.0 / s : 0, head_stream_bad(slot), msg[0] ? msg : "-");
    free(b);
    httpd_req_async_handler_complete(r);
    vTaskDelete(NULL);
}
static esp_err_t h_head_stream(httpd_req_t *r) {
    if (!web_get_allowed(r)) return ESP_OK;
    char q[80] = "", v[12]; int port = -1, div = 0, qual = 0, fps = -1;   // not given: the board's saved settings (size, quality, fps)
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK) {
        if (httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
        if (httpd_query_key_value(q, "size", v, sizeof v) == ESP_OK) div = !strcmp(v, "full") ? 1 : !strcmp(v, "quarter") ? 4 : !strcmp(v, "half") ? 2 : 0;
        if (httpd_query_key_value(q, "q", v, sizeof v) == ESP_OK) { qual = atoi(v); if (qual < 1 || qual > 100) qual = 0; }
        if (httpd_query_key_value(q, "fps", v, sizeof v) == ESP_OK) { fps = atoi(v); if (fps < 1 || fps > 30) fps = -1; }
    }
    if (port < 1) return bad(r, "400 Bad Request", "{\"error\":\"port?\"}");
    char msg[48] = "";
    const int slot = head_stream_begin(port, div, qual, fps, msg, sizeof msg);
    if (slot < 0) {
        char j[112], safe[48]; net_plain(safe, sizeof safe, msg);
        snprintf(j, sizeof j, "{\"error\":\"%s\"}", !strcmp(msg, "busy") ? "busy: one viewer a port, and that port has one" : safe);
        return bad(r, !strcmp(msg, "busy") ? "503 Service Unavailable" : "404 Not Found", j);
    }
    httpd_req_t *a = NULL; st_job_t *j = malloc(sizeof *j);
    if (!j || httpd_req_async_handler_begin(r, &a) != ESP_OK) { free(j); head_stream_end(slot); return bad(r, "500 Internal Server Error", "{\"error\":\"no memory\"}"); }
    j->r = a; j->slot = slot;
    if (xTaskCreatePinnedToCore(stream_task, "hstream", 4096, j, 4, NULL, APP_CORE) != pdPASS) {
        free(j); head_stream_end(slot); httpd_resp_set_status(a, "500 Internal Server Error"); httpd_resp_send(a, "{\"error\":\"no memory\"}", -1); httpd_req_async_handler_complete(a);
    }
    return ESP_OK;
}
// GET /api/head/camera/control?port=N[&var=<name>&val=<n>]: the camera settings of the board on hub port N, as JSON
// (its controls as the board's devices report them, with ranges, defaults and values; the stream's size, fps and
// quality). var=save keeps them on the board, var=reset goes back to the defaults; no var reads them
static esp_err_t h_head_cam_control(httpd_req_t *r) {
    if (!web_get_allowed(r)) return ESP_OK;
    char q[96] = "", v[8], var[24] = "", val[12] = "", cmd[48]; int port = -1;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK) {
        if (httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
        httpd_query_key_value(q, "var", var, sizeof var); httpd_query_key_value(q, "val", val, sizeof val);
    }
    if (port < 1) return bad(r, "400 Bad Request", "{\"error\":\"port?\"}");
    for (char *c = var; *c; c++) if (!(isalnum((unsigned char)*c) || *c == '_')) return bad(r, "400 Bad Request", "{\"error\":\"var?\"}");
    if (!var[0]) snprintf(cmd, sizeof cmd, "get");
    else if (!strcmp(var, "save") || !strcmp(var, "reset")) snprintf(cmd, sizeof cmd, "%s", var);
    else { char *e; const long n = strtol(val, &e, 10); if (!val[0] || *e) return bad(r, "400 Bad Request", "{\"error\":\"val: a whole number\"}"); snprintf(cmd, sizeof cmd, "%s %ld", var, n); }
    char *out = malloc(2560), msg[64] = ""; if (!out) return httpd_resp_send_500(r);
    g_web_long++; const bool ok = head_board_control(port, cmd, out, 2560, msg, sizeof msg); g_web_long--;
    esp_err_t e;
    if (ok) { if (strstr(out, "\"error\":\"nocam\"")) httpd_resp_set_status(r, "404 Not Found"); else if (!strncmp(out, "{\"error\"", 9)) httpd_resp_set_status(r, "400 Bad Request"); e = web_json(r, out); }
    else { char j[112], safe[64]; net_plain(safe, sizeof safe, msg); snprintf(j, sizeof j, "{\"error\":\"%s\"}", safe); e = bad(r, !strncmp(msg, "no board", 8) ? "404 Not Found" : !strcmp(msg, "busy") ? "503 Service Unavailable" : "504 Gateway Timeout", j); }
    free(out); return e;
}
// GET /api/head/stream on the page's server: to the stream server on port 81
static esp_err_t h_head_stream_moved(httpd_req_t *r) {
    char host[72] = "", q[80] = "", loc[200];
    if (httpd_req_get_hdr_value_str(r, "Host", host, sizeof host) != ESP_OK) snprintf(host, sizeof host, "%s", "localhost");
    char *c = strchr(host, ':'); if (c) *c = 0;
    httpd_req_get_url_query_str(r, q, sizeof q);
    snprintf(loc, sizeof loc, "http://%s:81/api/head/stream%s%s", host, q[0] ? "?" : "", q);
    httpd_resp_set_status(r, "302 Found"); httpd_resp_set_hdr(r, "Location", loc); return httpd_resp_send(r, NULL, 0);
}
static void head_stream_server(void) {
    httpd_config_t c = HTTPD_DEFAULT_CONFIG(); c.server_port = 81; c.ctrl_port = 32769; c.core_id = APP_CORE; c.max_open_sockets = 4; c.stack_size = 4096; c.lru_purge_enable = true; c.max_uri_handlers = 2;
    c.send_wait_timeout = 10;   // a viewer that stops reading for 10 s is taken for gone
    httpd_handle_t s; if (httpd_start(&s, &c) != ESP_OK) { ESP_LOGE(TAG, "camera stream server failed"); return; }
    const httpd_uri_t u = { .uri = "/api/head/stream", .method = HTTP_GET, .handler = h_head_stream }; httpd_register_uri_handler(s, &u);
}
// POST /api/head/update?port=N: the raw firmware image in the body is pushed to the board on hub port N over the link
// (head_board_update: "@3B U/B/E"), so a board with no network of its own is updated through the head
static esp_err_t h_head_update(httpd_req_t *r) {
    if (!web_post_allowed(r)) return ESP_OK;
    char q[48] = "", v[8]; int port = -1;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK && httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
    int len = r->content_len;
    if (port < 1) return bad(r, "400 Bad Request", "{\"error\":\"port?\"}");
    if (len < 65536 || len > 2 * 1024 * 1024) return bad(r, "400 Bad Request", "{\"error\":\"no image or too large\"}");
    uint8_t *img = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!img) return bad(r, "500 Internal Server Error", "{\"error\":\"no memory\"}");
    int got = 0, waits = 0;
    while (got < len) {
        int n = httpd_req_recv(r, (char *)img + got, len - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT && ++waits < 5) continue;   // a slow upload, not a dead one
        if (n <= 0) { free(img); return bad(r, "408 Request Timeout", "{\"error\":\"upload stopped\"}"); }
        got += n; waits = 0;
    }
    if (img[0] != ESP_IMAGE_HEADER_MAGIC) { free(img); return bad(r, "400 Bad Request", "{\"error\":\"not a firmware image\"}"); }
    char msg[64]; g_web_long++; bool ok = head_board_update(port, img, len, msg, sizeof msg); g_web_long--; free(img);
    char b[128]; char safe[64]; net_plain(safe, sizeof safe, msg);
    snprintf(b, sizeof b, "{\"status\":\"%s\",\"note\":\"%s\"}", ok ? "ok" : "error", safe);
    if (!ok) httpd_resp_set_status(r, "409 Conflict");
    return web_json(r, b);
}
// POST /api/head/reset?port=N: the board on hub port N reset into its app (the modem lines, as esptool's hard reset)
static esp_err_t h_head_reset(httpd_req_t *r) {
    if (!web_post_allowed(r)) return ESP_OK;
    char q[32] = "", v[8]; int port = -1;
    if (httpd_req_get_url_query_str(r, q, sizeof q) == ESP_OK && httpd_query_key_value(q, "port", v, sizeof v) == ESP_OK) port = atoi(v);
    if (port < 1) return bad(r, "400 Bad Request", "{\"error\":\"port?\"}");
    char msg[64] = "", safe[64], j[112];
    const bool ok = head_board_reset(port, msg, sizeof msg); net_plain(safe, sizeof safe, msg);
    snprintf(j, sizeof j, "{\"%s\":\"%s\"}", ok ? "status" : "error", ok ? "ok" : safe);
    return ok ? web_json(r, j) : bad(r, !strncmp(msg, "no board", 8) ? "404 Not Found" : "409 Conflict", j);
}
static esp_err_t h_head_cycle(httpd_req_t *r) { if (!web_post_allowed(r)) return ESP_OK; head_hub_cycle(); return web_json(r, "{\"status\":\"ok\"}"); }
static esp_err_t h_head(httpd_req_t *r) { if (!web_get_allowed(r)) return ESP_OK; const size_t n = 6144; char *b = malloc(n); if (!b) return httpd_resp_send_500(r); head_json(b, n); esp_err_t e = web_json(r, b); free(b); return e; }
#endif
static esp_err_t h_puzzle(httpd_req_t *r) { if (!web_get_allowed(r)) return ESP_OK; const size_t n = 1536; char *b = malloc(n); if (!b) return httpd_resp_send_500(r); puzzle_json(b, n); esp_err_t e = web_json(r, b); free(b); return e; }
// GET /api/puzzle/find: the sealed find as a .bbfind file (only the pool's server opens it: puzzle.bumblebeam.org/send)
static esp_err_t h_puzzle_find(httpd_req_t *r) {
    if (!web_get_allowed(r)) return ESP_OK;
    char *f = puzzle_find_file(); if (!f) { httpd_resp_set_status(r, "404 Not Found"); return web_json(r, "{\"error\":\"no find on this board\"}"); }
    httpd_resp_set_type(r, "application/json"); web_cors(r);
    httpd_resp_set_hdr(r, "Content-Disposition", "attachment; filename=\"3bminer-puzzle-find.bbfind\"");
    esp_err_t e = httpd_resp_send(r, f, HTTPD_RESP_USE_STRLEN); free(f); return e;
}
static esp_err_t h_puzzle_hist(httpd_req_t *r) { if (!web_get_allowed(r)) return ESP_OK; const size_t n = 1440 * 7 + 64; char *b = malloc(n); if (!b) return httpd_resp_send_500(r); puzzle_history_json(b, n); esp_err_t e = web_json(r, b); free(b); return e; }
#endif
static esp_err_t h_ok(httpd_req_t *r) { return web_json(r, "{\"status\":\"ok\"}"); }
volatile bool web_restart_asked;
static void restart_later(void *a) { vTaskDelay(pdMS_TO_TICKS(600)); puzzle_before_restart(5000); esp_restart(); }
// a restart from the page right after an update: this image has just answered a request, so it works - kept before the
// restart (else the bootloader, seeing it still on trial, would go back to the previous one)
void web_restart_soon(void) {
    esp_ota_img_states_t st; const esp_partition_t *run = esp_ota_get_running_partition();
    if (run && esp_ota_get_state_partition(run, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY) { esp_ota_mark_app_valid_cancel_rollback(); ESP_LOGI(TAG, "this image marked valid (restart asked for)"); }
    // after the answer has gone out; with no internal RAM left for the task's stack, the main loop does it (web_restart_asked)
    if (xTaskCreate(restart_later, "rst", 4096, NULL, 5, NULL) != pdPASS) { ESP_LOGW(TAG, "no memory for the restart task: the main loop restarts"); web_restart_asked = true; }
}
static esp_err_t h_restart(httpd_req_t *r) { if (!web_post_allowed(r)) return ESP_OK; h_ok(r); web_restart_soon(); return ESP_OK; }
static esp_err_t h_config_get(httpd_req_t *r) {
    char pz[240] = "";   // the puzzle's settings: only a build with puzzle mode has them (the page shows its tab by them)
#if CONFIG_PUZZLE
    snprintf(pz, sizeof pz, ",\"work\":%u,\"pzaddr\":\"%s\",\"pzurl\":\"%s\",\"pzlink\":%u", g_cfg.work, g_cfg.pzaddr, g_cfg.pzurl, g_cfg.pzlink);
#endif
    char b[1400]; snprintf(b, sizeof b, "{\"ssid\":\"%s\",\"bssid\":\"%s\",\"pool\":\"%s\",\"port\":%u,\"ppass\":\"%s\",\"wallet\":\"%s\",\"worker\":\"%s\",\"suggest\":%g,\"mining\":%s,\"tz\":\"%s\","
        "\"pool2\":\"%s\",\"port2\":%u,\"ppass2\":\"%s\",\"suggest2\":%g,\"wallet2\":\"%s\",\"name\":\"%s\",\"led\":%u,\"tls\":%s,\"tls2\":%s%s}",
        g_cfg.ssid, g_cfg.bssid, g_cfg.pool, g_cfg.port, g_cfg.ppass, g_cfg.wallet, g_cfg.worker, g_cfg.suggest, g_cfg.mining ? "true" : "false", g_cfg.tz,
        g_cfg.pool2, g_cfg.port2, g_cfg.ppass2, g_cfg.suggest2, g_cfg.wallet2, g_cfg.name, g_cfg.led, g_cfg.tls ? "true" : "false", g_cfg.tls2 ? "true" : "false", pz);
    return web_json(r, b);
}
static esp_err_t bad(httpd_req_t *r, const char *status, const char *msg) { httpd_resp_set_status(r, status); web_cors(r); return httpd_resp_send(r, msg, -1); }
static esp_err_t h_config_post(httpd_req_t *r) {   // every value checked before any is taken: a refused request changes nothing
    if (!web_post_allowed(r)) return ESP_OK;
    httpd_resp_set_type(r, "application/json");
    char buf[1536]; int len = r->content_len; if (len <= 0 || len >= (int)sizeof buf) return bad(r, "400 Bad Request", "{\"status\":\"body empty or over 1.5 KB\"}");
    if (!recv_body(r, buf, len)) return bad(r, "408 Request Timeout", "{\"status\":\"body incomplete\"}");
    cJSON *j = net_json_depth_ok(buf, 4) ? cJSON_Parse(buf) : NULL; if (!cJSON_IsObject(j)) { cJSON_Delete(j); return bad(r, "400 Bad Request", "{\"status\":\"bad json\"}"); }
    miner_cfg_t c = g_cfg; const char *err = NULL; cJSON *x;
    // strings land in JSON answers and stratum lines as they are: no quotes, backslashes or control characters (the password only goes to Wi-Fi)
    #define S(k, f, plain) if (!err && (x = cJSON_GetObjectItem(j, k))) { if (!cJSON_IsString(x) || strlen(x->valuestring) >= sizeof c.f) err = k " too long or not a string"; \
        else { if (plain) for (const char *q = x->valuestring; *q; q++) if (*q == '"' || *q == '\\' || (unsigned char)*q < 32) err = k " has quotes, backslashes or control characters"; \
               if (!err) strcpy(c.f, x->valuestring); } }
    S("ssid", ssid, true) S("pass", pass, false) S("bssid", bssid, true) S("pool", pool, true) S("wallet", wallet, true) S("worker", worker, true) S("tz", tz, true)
    S("ppass", ppass, true) S("pool2", pool2, true) S("ppass2", ppass2, true) S("wallet2", wallet2, true) S("name", name, true) S("pzaddr", pzaddr, true) S("pzurl", pzurl, true)
    #undef S
    #define PORT(k, f) if (!err && (x = cJSON_GetObjectItem(j, k))) { if (!cJSON_IsNumber(x) || x->valueint < 1 || x->valueint > 65535) err = k " 1..65535"; else c.f = x->valueint; }
    #define DIFF(k, f) if (!err && (x = cJSON_GetObjectItem(j, k))) { if (!cJSON_IsNumber(x) || !(x->valuedouble >= 0 && x->valuedouble <= 1e12)) err = k ": a difficulty, 0 or more"; else c.f = x->valuedouble; }
    PORT("port", port) PORT("port2", port2) DIFF("suggest", suggest) DIFF("suggest2", suggest2)
    #undef PORT
    #undef DIFF
    bool asked_puzzle = false;
    if (!err && (x = cJSON_GetObjectItem(j, "work"))) { if (!cJSON_IsNumber(x) || x->valueint < 0 || x->valueint > 1) err = "work: 0 (mine) or 1 (puzzle)"; else { c.work = x->valueint; asked_puzzle = c.work == 1; } }
    if (!err && (x = cJSON_GetObjectItem(j, "pzlink"))) { if (!cJSON_IsNumber(x) || x->valueint < 0 || x->valueint > 2) err = "pzlink: 0 (Wi-Fi, a USB head only without it), 1 (the USB head whenever there is one) or 2 (as 1, Wi-Fi off meanwhile)"; else c.pzlink = x->valueint; }
    if (!err && (x = cJSON_GetObjectItem(j, "led"))) { if (!cJSON_IsNumber(x) || x->valueint < 0 || x->valueint > 1) err = "led: 0 (blink on share) or 1 (off)"; else c.led = x->valueint; }
    #define FLAG(k, f) if (!err && (x = cJSON_GetObjectItem(j, k))) { if (!cJSON_IsBool(x)) err = k ": true or false"; else c.f = cJSON_IsTrue(x); }
    FLAG("mining", mining) FLAG("tls", tls) FLAG("tls2", tls2)
    #undef FLAG
    char pzpub[132] = ""; bool set_pub = false;   // not a setting: NVS puzzle/pub, used only while pzurl names a test server
    if (!err && (x = cJSON_GetObjectItem(j, "pzpub"))) { if (!cJSON_IsString(x) || strlen(x->valuestring) >= sizeof pzpub) err = "pzpub: 130 hex or empty"; else { strcpy(pzpub, x->valuestring); set_pub = true; } }
    cJSON_Delete(j);
#if CONFIG_PUZZLE
    (void)asked_puzzle;
    if (!err && set_pub && !puzzle_pub_ok(pzpub)) err = "pzpub: 04 and 128 lowercase hex, or empty";
#else
    (void)set_pub;
    // a board that was in puzzle mode under a build with it mines now: its saved work goes back to mining, only a
    // request that asks for the puzzle is refused
    if (!err && c.work == 1 && asked_puzzle) err = "work: this firmware has no puzzle mode";
    c.work = 0;
#endif
    // values that would cut the board off or mine for nobody: refused here, not found out after the restart
    unsigned m[6]; char tail;
    if (!err && !c.ssid[0]) err = "ssid: the Wi-Fi name is empty";
    if (!err && c.bssid[0] && sscanf(c.bssid, "%2x:%2x:%2x:%2x:%2x:%2x%c", &m[0], &m[1], &m[2], &m[3], &m[4], &m[5], &tail) != 6) err = "bssid: aa:bb:cc:dd:ee:ff or empty";
    if (!err && c.pass[0] && (strlen(c.pass) < 8 || strlen(c.pass) > 63)) err = "pass: 8 to 63 characters (WPA2), or empty for an open network";
    if (!err && !c.pool[0]) err = "pool: empty";
    uint8_t spk[ADDR_SCRIPT_MAX]; if (!err && c.wallet[0] && !addr_script(c.wallet, spk)) err = "wallet: not a Bitcoin address (wrong checksum or length?)";
    if (!err && c.wallet2[0] && !addr_script(c.wallet2, spk)) err = "wallet2: not a Bitcoin address (wrong checksum or length?)";
    if (!err && c.pzaddr[0] && !addr_script(c.pzaddr, spk)) err = "pzaddr: not a Bitcoin address (wrong checksum or length?)";
    if (!err && c.work == 1 && !c.pzaddr[0] && !c.wallet[0]) err = "pzaddr: puzzle mode needs a payout address (or the mining wallet)";
    { size_t l = strlen(c.pzurl); while (l && c.pzurl[l - 1] == '/') c.pzurl[--l] = 0; }   // "https://host/" is the same server: paths are added with their own /
    if (!err && c.pzurl[0] && strncmp(c.pzurl, "https://", 8) && strncmp(c.pzurl, "http://", 7)) err = "pzurl: http(s)://host[:port], or empty for puzzle.bumblebeam.org";
    if (!err && c.name[0] && !cfg_name_ok(c.name)) err = "name: 1 to 31 of a-z, 0-9 and -, not starting or ending with -";
    if (err) { char m[128]; snprintf(m, sizeof m, "{\"status\":\"%s\"}", err); httpd_resp_set_type(r, "application/json"); return bad(r, "400 Bad Request", m); }
    g_cfg = c; bool ok = config_save();
#if CONFIG_PUZZLE
    if (ok && set_pub) ok = puzzle_set_test_pub(pzpub);   // kept only once every check passed and the settings are saved
#endif
    httpd_resp_set_type(r, "application/json"); web_cors(r); httpd_resp_send(r, ok ? "{\"status\":\"ok\",\"note\":\"restarting\"}" : "{\"status\":\"nvs error\"}", -1);
    if (ok) web_restart_soon();
    return ESP_OK;
}
// an image names its board as "3BMINER_BOARD=<id>;" (version.h); an upload naming another board is refused
static const char s_marker[] = FW_BOARD_MARKER;
// the marker window: the 96 bytes kept from the last chunk and the new chunk (heap, while an upload runs)
static int marker_scan(char *w, const char *buf, int n, char *tail, int *tl) {   // 1 = ours, -1 = other board, 0 = not seen yet
    static const char key[] = "3BMINER_BOARD=";
    int wl = *tl; memcpy(w, tail, wl); memcpy(w + wl, buf, n); wl += n;
    int res = 0;
    // only "key<id>;" with id = [a-z0-9_-]+ counts: the key itself also sits in this code as a bare string
    for (int i = 0; i + (int)sizeof key - 1 <= wl; i++) if (!memcmp(w + i, key, sizeof key - 1)) {
        int j = i + sizeof key - 1; while (j < wl && ((w[j] >= 'a' && w[j] <= 'z') || (w[j] >= '0' && w[j] <= '9') || w[j] == '_' || w[j] == '-')) j++;
        if (j == i + (int)sizeof key - 1 || j >= wl || w[j] != ';') continue;
        res = (j - i + 1 == (int)sizeof s_marker - 1 && !memcmp(w + i, s_marker, sizeof s_marker - 1)) ? 1 : -1; if (res < 0) break; }
    int keep = wl < 96 ? wl : 96; memcpy(tail, w + wl - keep, keep); *tl = keep; return res;
}
// a failed upload: the slot's writing is dropped, the camera comes back by a restart (restarting the driver in place did not
// always work), and the reason goes back to the page
static esp_err_t ota_fail(httpd_req_t *r, esp_ota_handle_t *h, char *buf, const char *status, const char *msg) {
    if (h) esp_ota_abort(*h);
    free(buf);
#ifdef CONFIG_BOARD_HAS_CAMERA
    web_restart_soon();   // g_ota_busy stays: no upload starts in the restart's shadow
#else
    g_ota_busy = false;
#endif
    httpd_resp_set_status(r, status); web_cors(r); return httpd_resp_send(r, msg, -1);
}
#define CHUNK 4096
static esp_err_t h_update(httpd_req_t *r) {   // POST raw firmware image
    if (!web_post_allowed(r)) return ESP_OK;
    const esp_partition_t *part = esp_ota_get_next_update_partition(NULL); if (!part) return httpd_resp_send_500(r);
    if (r->content_len < 65536 || r->content_len > part->size) return bad(r, "400 Bad Request", "no image or larger than the slot");
    // the server takes one request at a time: a second upload sent with the first one waits and comes here after it. Once an
    // image is in (or a camera board restarts after a failed one) the restart is 0.6 s away, and this upload would be
    // erasing the slot just written, the one the board is about to boot
    if (!ota_claim()) return bad(r, "503 Service Unavailable", "another upload is under way, or the board is restarting after one: try again in a minute");
    // a new image runs unconfirmed for its first ~10 s (main.c marks it valid once its page answers): the slot it came from
    // is its way back, and esp_ota_begin refuses to write over it until then
    esp_ota_img_states_t st; const esp_partition_t *run = esp_ota_get_running_partition();
    if (run && esp_ota_get_state_partition(run, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY) { g_ota_busy = false; return bad(r, "503 Service Unavailable", "this firmware has just started and is not confirmed yet: try again in 15 s"); }
    // on a camera board the image is written with the sensor off (a restart follows anyway); a viewer that does not let go of
    // the stream keeps the camera, and the upload is refused rather than freeing frame buffers under it
    if (!camera_stop()) { g_ota_busy = false; httpd_resp_set_status(r, "409 Conflict"); web_cors(r); return httpd_resp_send(r, "the camera stream is still open: close it and try again", -1); }
    // after the camera has given back its internal RAM
    char *buf = malloc(CHUNK + 96 + CHUNK); if (!buf) return ota_fail(r, NULL, NULL, "500 Internal Server Error", "no memory for the upload");   // a chunk, then the marker window
    // the image's length erased up front, in 64 KB blocks (yielding between them): sector by sector as it arrived, the 4 KB
    // erases took most of an upload on the classic ESP32 (devkit 22 s, camera 40 s for 1 MB; the C3 8 s)
    int64_t te = esp_timer_get_time();
    esp_ota_handle_t h; if (esp_ota_begin(part, r->content_len, &h) != ESP_OK) return ota_fail(r, NULL, buf, "500 Internal Server Error", "ota begin failed");
    ESP_LOGI(TAG, "OTA slot %s erased in %.1f s", part->label, (esp_timer_get_time() - te) / 1e6);
    int remaining = r->content_len, total = 0; char tail[96]; int tl = 0, mk = 0;
    // an image takes ~9 s over Wi-Fi. The server has one task: an upload whose sender went away (Wi-Fi dropped, client
    // gone) held it, and every page with it, for the whole 180 s; now 15 s without a byte end it, 180 s in all still do
    int64_t now = esp_timer_get_time(), end = now + 180000000, last = now, t0 = now;
    ESP_LOGI(TAG, "OTA start, %d bytes -> %s", remaining, part->label);
    while (remaining > 0) { int n = httpd_req_recv(r, buf, remaining > CHUNK ? CHUNK : remaining); now = esp_timer_get_time();
        if (n == HTTPD_SOCK_ERR_TIMEOUT && now < end && now - last < 15000000) continue;
        if (n <= 0 || now > end) { ESP_LOGW(TAG, "OTA stopped at %d of %d bytes (%s)", total, r->content_len, n == HTTPD_SOCK_ERR_TIMEOUT ? "nothing for 15 s" : n <= 0 ? "connection closed" : "180 s"); return ota_fail(r, &h, buf, "408 Request Timeout", "the upload stopped"); }
        last = now;
        if (!total && (uint8_t)buf[0] != ESP_IMAGE_HEADER_MAGIC) return ota_fail(r, &h, buf, "400 Bad Request", "not a firmware image (no ESP image header)");
        if (mk == 0 || mk == 1) { int m = marker_scan(buf + CHUNK, buf, n, tail, &tl); if (m) mk = m; }
        if (mk < 0) return ota_fail(r, &h, buf, "409 Conflict", "image is for another board (this is " CONFIG_BOARD_ID ")");
        if (esp_ota_write(h, buf, n) != ESP_OK) return ota_fail(r, &h, buf, "500 Internal Server Error", "ota write failed");
        remaining -= n; total += n; }
    // only 3BMiner images for this board: any other ESP32 app would come up without this page and could only be undone over USB
    if (mk != 1) return ota_fail(r, &h, buf, "409 Conflict", "not a 3BMiner image for " CONFIG_BOARD_ID " (no board marker)");
    free(buf);
    if (esp_ota_end(h) != ESP_OK || esp_ota_set_boot_partition(part) != ESP_OK) return ota_fail(r, NULL, NULL, "500 Internal Server Error", "ota end/validate failed");
    ESP_LOGI(TAG, "OTA done, %d bytes in %.1f s -> %s, restarting", total, (esp_timer_get_time() - t0) / 1e6, part->label);
    char b[96]; snprintf(b, sizeof b, "{\"status\":\"ok\",\"bytes\":%d,\"partition\":\"%s\",\"note\":\"restarting\"}", total, part->label);
    web_json(r, b); web_restart_soon(); return ESP_OK;
}
extern const uint8_t www_gz_start[] asm("_binary_index_html_gz_start"), www_gz_end[] asm("_binary_index_html_gz_end"),
    fav_gz_start[] asm("_binary_favicon_svg_gz_start"), fav_gz_end[] asm("_binary_favicon_svg_gz_end");   // main/www (web/build.py), gzipped by the build
// the page is part of the image: its ETag is the image's SHA-256 (the build time stays the same in incremental builds),
// and the browser asks every time (no-cache) - an unchanged page
// costs a 304, an updated firmware shows its own page at once instead of the cached one for 5 minutes
static esp_err_t h_root(httpd_req_t *r) {
    static char etag[24]; if (!etag[0]) { char h[17]; esp_app_get_elf_sha256(h, sizeof h); snprintf(etag, sizeof etag, "\"%s\"", h); }
    char inm[48]; httpd_resp_set_hdr(r, "ETag", etag); httpd_resp_set_hdr(r, "Cache-Control", "no-cache");
    if (httpd_req_get_hdr_value_str(r, "If-None-Match", inm, sizeof inm) == ESP_OK && !strcmp(inm, etag)) { httpd_resp_set_status(r, "304 Not Modified"); return httpd_resp_send(r, NULL, 0); }
    httpd_resp_set_type(r, "text/html"); httpd_resp_set_hdr(r, "Content-Encoding", "gzip"); return httpd_resp_send(r, (const char *)www_gz_start, www_gz_end - www_gz_start); }
static esp_err_t h_favicon(httpd_req_t *r) { httpd_resp_set_type(r, "image/svg+xml"); httpd_resp_set_hdr(r, "Content-Encoding", "gzip"); httpd_resp_set_hdr(r, "Cache-Control", "max-age=86400"); return httpd_resp_send(r, (const char *)fav_gz_start, fav_gz_end - fav_gz_start); }
void web_start(void) {
    httpd_config_t c = HTTPD_DEFAULT_CONFIG(); c.core_id = APP_CORE; c.max_uri_handlers = 44 + camera_http_handler_count(); c.stack_size = 8192; c.lru_purge_enable = true; c.max_open_sockets = 5;   // 29: the board's routes and the screen's three; 5 + 3 httpd internal + stratum stays well under LWIP_MAX_SOCKETS=16
    httpd_handle_t s; if (httpd_start(&s, &c) != ESP_OK) { ESP_LOGE(TAG, "httpd start failed"); return; }
    httpd_uri_t u[] = {
        { .uri = "/", .method = HTTP_GET, .handler = h_root }, { .uri = "/swarm", .method = HTTP_GET, .handler = h_root }, { .uri = "/settings", .method = HTTP_GET, .handler = h_root }, { .uri = "/firmware", .method = HTTP_GET, .handler = h_root }, { .uri = "/favicon.svg", .method = HTTP_GET, .handler = h_favicon }, { .uri = "/favicon.ico", .method = HTTP_GET, .handler = h_favicon }, { .uri = "/probe", .method = HTTP_GET, .handler = h_probe }, { .uri = "/alive", .method = HTTP_GET, .handler = h_alive },
        { .uri = "/api/system/info", .method = HTTP_GET, .handler = h_info }, { .uri = "/api/system/restart", .method = HTTP_POST, .handler = h_restart },
        { .uri = "/api/swarm/find", .method = HTTP_POST, .handler = h_find }, { .uri = "/api/logs", .method = HTTP_GET, .handler = h_logs }, { .uri = "/api/config", .method = HTTP_GET, .handler = h_config_get }, { .uri = "/api/config", .method = HTTP_POST, .handler = h_config_post },
        { .uri = "/api/bench", .method = HTTP_GET, .handler = h_bench }, { .uri = "/api/history", .method = HTTP_GET, .handler = h_history }, { .uri = "/api/wifi/scan", .method = HTTP_GET, .handler = h_wifiscan }, { .uri = "/api/swbench", .method = HTTP_GET, .handler = h_swbench }, { .uri = "/api/swarm/add", .method = HTTP_POST, .handler = h_swarm_ip }, { .uri = "/api/swarm/forget", .method = HTTP_POST, .handler = h_swarm_ip }, { .uri = "/api/swarm/scan", .method = HTTP_POST, .handler = h_swarm_ip }, { .uri = "/update", .method = HTTP_POST, .handler = h_update } };
    for (unsigned i = 0; i < sizeof u / sizeof u[0]; i++) web_register(s, &u[i]);
#if CONFIG_PUZZLE
    const httpd_uri_t pzu[] = { { .uri = "/api/puzzle", .method = HTTP_GET, .handler = h_puzzle }, { .uri = "/api/puzzle/history", .method = HTTP_GET, .handler = h_puzzle_hist }, { .uri = "/api/puzzle/find", .method = HTTP_GET, .handler = h_puzzle_find } };
    for (unsigned i = 0; i < sizeof pzu / sizeof pzu[0]; i++) web_register(s, &pzu[i]);
#endif
#if CONFIG_PZ_HEAD
    { const httpd_uri_t hu = { .uri = "/api/head", .method = HTTP_GET, .handler = h_head }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/cycle", .method = HTTP_POST, .handler = h_head_cycle }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/reset", .method = HTTP_POST, .handler = h_head_reset }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/wifi", .method = HTTP_POST, .handler = h_head_wifi }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/update", .method = HTTP_POST, .handler = h_head_update }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/log", .method = HTTP_GET, .handler = h_head_log }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/camera", .method = HTTP_GET, .handler = h_head_camera }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/stream", .method = HTTP_GET, .handler = h_head_stream_moved }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/api/head/camera/control", .method = HTTP_GET, .handler = h_head_cam_control }; web_register(s, &hu); }
    { const httpd_uri_t hu = { .uri = "/cameras", .method = HTTP_GET, .handler = h_root }; web_register(s, &hu); }   // the page's Cameras tab
    head_stream_server();
#endif
    camera_register_http(s);
#ifdef CONFIG_BOARD_HAS_CAMERA
    const httpd_uri_t cp = { .uri = "/camera", .method = HTTP_GET, .handler = h_root }; web_register(s, &cp);   // the page's Camera tab
#endif
#ifdef CONFIG_BOARD_HAS_DISPLAY
    const httpd_uri_t sc[] = { { .uri = "/api/screen.bmp", .method = HTTP_GET, .handler = display_bmp }, { .uri = "/api/screen", .method = HTTP_POST, .handler = display_page }, { .uri = "/api/screen", .method = HTTP_GET, .handler = display_page } };
    for (unsigned i = 0; i < sizeof sc / sizeof sc[0]; i++) if (web_register(s, &sc[i]) != ESP_OK) ESP_LOGE(TAG, "%s not registered", sc[i].uri);
#endif
}
