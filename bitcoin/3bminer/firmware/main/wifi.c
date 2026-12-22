#include "wifi.h"
#include "config.h"
#if CONFIG_BOARD_NO_RADIO
// a board with no radio (Kconfig BOARD_NO_RADIO): the puzzle's pool only through a head on USB (link.c). No network
// stack at all: lwIP, esp_netif and the event loop are not started (and not linked: puzzle.c's requests go only over
// the link there), so no tcpip or event task runs beside the search. Its radio counts as off for good
#include "esp_mac.h"
#include <stdio.h>
volatile int64_t g_ntp_sync = 0;
const char *volatile g_ntp_server = "";
static char s_host[32];
void wifi_start(void) {
    uint8_t mac[6] = {0}; esp_read_mac(mac, ESP_MAC_BASE);
    if (cfg_name_ok(g_cfg.name)) snprintf(s_host, sizeof s_host, "%s", g_cfg.name);
    else snprintf(s_host, sizeof s_host, CONFIG_BOARD_HOST_PREFIX "-%02x%02x%02x", mac[3], mac[4], mac[5]);
}
bool wifi_connected(void) { return false; }
bool wifi_ap_active(void) { return false; }
void wifi_pause(bool off) { (void)off; }
bool wifi_paused(void) { return true; }
bool wifi_noise(uint8_t out[32], uint32_t *gen) { (void)out; (void)gen; return false; }
int wifi_rssi(void) { return 0; }
const char *wifi_ip(void) { return ""; }
const char *wifi_hostname(void) { return s_host; }
#else
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"
#include "esp_mac.h"
#include <string.h>
#include <stdio.h>
#include "sdkconfig.h"
#include "esp_netif_sntp.h"
#include <sys/time.h>
#include "esp_timer.h"
#include "esp_random.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
static const char *TAG = "wifi";
volatile int64_t g_ntp_sync = 0;   // Unix time of the last NTP sync, 0 = never
// two time servers: the second answers when the first does not; g_ntp_server is the one that set the clock last
static const char *const NTP[2] = { "pool.ntp.org", "time.google.com" };
const char *volatile g_ntp_server = "pool.ntp.org";
static void ntp_synced(struct timeval *tv) {
    g_ntp_sync = tv->tv_sec;
    for (int i = 0; i < 2; i++) { unsigned r = 0; if (esp_netif_sntp_reachability(i, &r) == ESP_OK && (r & 1)) { g_ntp_server = NTP[i]; break; } }   // bit 0: the last poll was answered
    ESP_LOGI(TAG, "clock set from %s", g_ntp_server);
}
static volatile bool s_conn = false; static char s_ip[16] = "0.0.0.0";
// Set-up access point: a board with no Wi-Fi saved, or one that has not reached its network for 2 minutes, also opens its own
// network (3BMiner-xxxxxx, open: it exists only while the board is being set up, within Wi-Fi reach) with the page at
// http://192.168.4.1/, while it keeps trying its own. Once it is back on its network and nobody is connected to the set-up
// one, that closes again
#define AP_AFTER_US (120LL * 1000000)
static volatile bool s_ap = false; static int64_t s_down_since; static char s_ap_name[32], s_host[32];   // set-up network 3BMiner-<MAC tail>; host name: the device name, else the same
static volatile bool s_paused;   // the radio off for the head link (wifi_pause)
// ap_check (esp_timer task) and wifi_pause (the link's radio task, the other core) change the mode one at a time
static SemaphoreHandle_t s_mode_lock;
static uint8_t s_noise[32]; static uint32_t s_noise_gen;   // wifi_noise: drawn under s_mode_lock just before each radio-off
static void ap_set(bool on) {
    if (on == s_ap || (on && s_paused)) return;
    if (on) { wifi_config_t ac = { .ap = { .max_connection = 2, .authmode = WIFI_AUTH_OPEN, .channel = 1 } };
        int l = snprintf((char *)ac.ap.ssid, sizeof ac.ap.ssid, "%s", s_ap_name); ac.ap.ssid_len = l;
        esp_wifi_set_mode(WIFI_MODE_APSTA); esp_wifi_set_config(WIFI_IF_AP, &ac); ESP_LOGW(TAG, "set-up network %s open: http://192.168.4.1/", s_ap_name); }
    else { esp_wifi_set_mode(WIFI_MODE_STA); ESP_LOGI(TAG, "set-up network closed"); }
    s_ap = on;
}
static void ap_check(void *arg) {
    if (!s_mode_lock || xSemaphoreTake(s_mode_lock, pdMS_TO_TICKS(2000)) != pdTRUE) return;
    if (!s_paused) {
        int64_t now = esp_timer_get_time();
        static int tick; tick++;
        if (!s_conn) { if (!s_ap && (!g_cfg.ssid[0] || now - s_down_since > AP_AFTER_US)) ap_set(true); else if (s_ap && g_cfg.ssid[0] && tick % 3 == 0) esp_wifi_connect(); }
        else if (s_ap) { wifi_sta_list_t l; if (esp_wifi_ap_get_sta_list(&l) != ESP_OK || l.num == 0) ap_set(false); }
    }
    xSemaphoreGive(s_mode_lock);
}
bool wifi_ap_active(void) { return s_ap; }
static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) { if (g_cfg.ssid[0]) esp_wifi_connect(); }
    else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) { if (s_conn) s_down_since = esp_timer_get_time(); s_conn = false; ESP_LOGW(TAG, "disconnected (reason %d), retry", data ? ((wifi_event_sta_disconnected_t *)data)->reason : 0); if (g_cfg.ssid[0] && !s_ap && !s_paused) esp_wifi_connect(); }   // with the set-up network open, ap_check retries (a scan takes the radio off its channel)
    else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP && !s_paused) { ip_event_got_ip_t *e = data; snprintf(s_ip, sizeof s_ip, IPSTR, IP2STR(&e->ip_info.ip)); s_conn = true; ESP_LOGI(TAG, "got ip %s", s_ip);
        static bool sntp = false; if (!sntp) { esp_sntp_config_t c = ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(2, ESP_SNTP_SERVER_LIST(NTP[0], NTP[1])); c.sync_cb = ntp_synced; esp_netif_sntp_init(&c); sntp = true; } }   // the board's clock (UTC)
}
// the XIAO ESP32-C6's antenna switch: powered from a GPIO (low = on), another selects the ceramic antenna on the board (low)
// or the U.FL socket (high). Left floating the radio hears and is heard badly or not at all (Seeed's wiki)
static void rf_switch(void) {
#if CONFIG_BOARD_RF_SWITCH_EN_GPIO >= 0
    gpio_reset_pin(CONFIG_BOARD_RF_SWITCH_EN_GPIO); gpio_set_direction(CONFIG_BOARD_RF_SWITCH_EN_GPIO, GPIO_MODE_OUTPUT); gpio_set_level(CONFIG_BOARD_RF_SWITCH_EN_GPIO, 0);
#endif
#if CONFIG_BOARD_RF_ANT_GPIO >= 0
    gpio_reset_pin(CONFIG_BOARD_RF_ANT_GPIO); gpio_set_direction(CONFIG_BOARD_RF_ANT_GPIO, GPIO_MODE_OUTPUT); gpio_set_level(CONFIG_BOARD_RF_ANT_GPIO, 0);
#endif
}
// after every esp_wifi_start (the driver must be started for it)
static void tx_power(void) {
#if CONFIG_BOARD_WIFI_MAX_TX_QDBM > 0
    // the C3 SuperMini at the chip's full 20 dBm: its AP never answers the authentication (reason 2, auth expired, for an
    // hour on end) while 8.5 dBm connects at once - the board's antenna and supply, a known trait of these boards
    esp_err_t pe = esp_wifi_set_max_tx_power(CONFIG_BOARD_WIFI_MAX_TX_QDBM); int8_t pw = 0; esp_wifi_get_max_tx_power(&pw);
    ESP_LOGI(TAG, "transmit power capped at %.2f dBm (%s)", pw / 4.0, esp_err_to_name(pe));
#else
    int8_t pw = 0; esp_wifi_get_max_tx_power(&pw); ESP_LOGI(TAG, "transmit power %.2f dBm", pw / 4.0);
#endif
}
void wifi_start(void) {
    rf_switch();
    esp_netif_init(); esp_event_loop_create_default();
    esp_netif_t *n = esp_netif_create_default_wifi_sta(); esp_netif_create_default_wifi_ap();
    wifi_init_config_t ic = WIFI_INIT_CONFIG_DEFAULT(); esp_wifi_init(&ic);
    // the radio's station MAC names the board; the ESP32-P4 has no radio of its own (no Wi-Fi MAC in its eFuses): its
    // radio is the co-processor's, asked once Wi-Fi is up (esp_wifi_init above)
    uint8_t mac[6] = {0}; if (esp_wifi_get_mac(WIFI_IF_STA, mac) != ESP_OK) esp_read_mac(mac, ESP_MAC_BASE);
    snprintf(s_ap_name, sizeof s_ap_name, CONFIG_BOARD_HOST_PREFIX "-%02x%02x%02x", mac[3], mac[4], mac[5]);
    snprintf(s_host, sizeof s_host, "%s", cfg_name_ok(g_cfg.name) ? g_cfg.name : s_ap_name); esp_netif_set_hostname(n, s_host);
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);
    wifi_config_t wc = {0}; memcpy(wc.sta.ssid, g_cfg.ssid, strnlen(g_cfg.ssid, 32)); memcpy(wc.sta.password, g_cfg.pass, strnlen(g_cfg.pass, 64));   // no NUL needed at full length
    unsigned b[6]; if (sscanf(g_cfg.bssid, "%x:%x:%x:%x:%x:%x", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) == 6) { for (int i = 0; i < 6; i++) wc.sta.bssid[i] = b[i]; wc.sta.bssid_set = 1; }
    wc.sta.pmf_cfg.capable = true;
    wc.sta.threshold.authmode = g_cfg.pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    s_mode_lock = xSemaphoreCreateMutex();
    esp_wifi_set_mode(WIFI_MODE_STA); esp_wifi_set_config(WIFI_IF_STA, &wc); esp_wifi_set_ps(WIFI_PS_NONE); esp_wifi_start(); tx_power();
    s_down_since = esp_timer_get_time(); ap_check(NULL);
    const esp_timer_create_args_t a = { .callback = ap_check, .name = "wifi-ap" }; esp_timer_handle_t t;
    if (esp_timer_create(&a, &t) == ESP_OK) esp_timer_start_periodic(t, 10ULL * 1000000);
}
bool wifi_connected(void) { return s_conn; }
bool wifi_paused(void) { return s_paused; }
void wifi_pause(bool off) {
    if (!s_mode_lock || off == s_paused) return;
    xSemaphoreTake(s_mode_lock, portMAX_DELAY);
    if (off == s_paused) { xSemaphoreGive(s_mode_lock); return; }
    if (off) {
        esp_fill_random(s_noise, sizeof s_noise); s_noise_gen++;   // the radio still on: true random numbers
        s_paused = true; ap_set(false);
        esp_wifi_disconnect(); esp_wifi_stop(); s_conn = false;
        ESP_LOGI(TAG, "radio off: the puzzle's pool through the head on USB");
    } else {
        s_paused = false; s_down_since = esp_timer_get_time();   // the set-up network only after 2 minutes without the own one, as at start
        esp_wifi_start(); tx_power();   // STA_START connects
        ESP_LOGI(TAG, "radio on");
    }
    xSemaphoreGive(s_mode_lock);
}
bool wifi_noise(uint8_t out[32], uint32_t *gen) {
    if (!s_mode_lock) return false;
    xSemaphoreTake(s_mode_lock, portMAX_DELAY);
    const bool ok = s_noise_gen != 0; if (ok) { memcpy(out, s_noise, sizeof s_noise); *gen = s_noise_gen; }
    xSemaphoreGive(s_mode_lock); return ok;
}
int wifi_rssi(void) { wifi_ap_record_t r; return esp_wifi_sta_get_ap_info(&r) == ESP_OK ? r.rssi : 0; }
const char *wifi_ip(void) { return s_ip; }
const char *wifi_hostname(void) { return s_host; }
#endif
