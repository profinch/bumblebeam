#include "display.h"
#include "gfx.h"
#include "screens.h"
#include "stratum.h"
#include "miner.h"
#include "history.h"
#include "wifi.h"
#include "mpool.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "driver/temperature_sensor.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "nvs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include <math.h>
#include <string.h>
#include <stdlib.h>
#include "web.h"
static const char *TAG = "display";
// LILYGO T-Display-S3: ST7789 170x320 on an 8-bit i80 bus, the panel's power switched by GPIO15
#define PIN_POWER 15
#define PIN_BL 38
#define PIN_RST 5
#define PIN_CS 6
#define PIN_DC 7
#define PIN_WR 8
#define PIN_RD 9
#define PIN_BOOT 0
#define PIN_KEY 14
#define LINES 10   // rows per DMA chunk (6.4 KB of internal RAM each, two of them)
static esp_lcd_panel_handle_t s_panel; static SemaphoreHandle_t s_free; static uint16_t *s_chunk[2];
static volatile int s_page, s_bl; static volatile bool s_redraw; static volatile bool s_find; static temperature_sensor_handle_t s_ts; static volatile float s_temp = NAN;
static const uint8_t BL[3] = { 255, 60, 0 };   // backlight steps
static bool IRAM_ATTR on_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *e, void *ctx) { BaseType_t w = pdFALSE; xSemaphoreGiveFromISR(s_free, &w); return w == pdTRUE; }
static void backlight(void) { ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, s_find ? 0 : BL[s_bl]); ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0); }
void display_find(bool on) { s_find = on; if (s_panel) backlight(); }
float display_temp(void) { return s_temp; }
// the frame to the panel in chunks: byte-swapped (the panel takes the high byte first) into a free DMA buffer, then sent
static void flush(void) {
    for (int y = 0, k = 0; y < GFX_H; y += LINES, k ^= 1) {
        int n = GFX_H - y < LINES ? GFX_H - y : LINES; xSemaphoreTake(s_free, portMAX_DELAY);
        const uint16_t *src = gfx_fb + y * GFX_W; uint16_t *dst = s_chunk[k]; for (int i = 0; i < n * GFX_W; i++) dst[i] = __builtin_bswap16(src[i]);
        esp_lcd_panel_draw_bitmap(s_panel, 0, y, GFX_W, y + n, dst);
    }
    xSemaphoreTake(s_free, portMAX_DELAY); xSemaphoreTake(s_free, portMAX_DELAY); xSemaphoreGive(s_free); xSemaphoreGive(s_free);   // both sent
}
static void save(void) { nvs_handle_t h; if (nvs_open("disp", NVS_READWRITE, &h) == ESP_OK) { nvs_set_u8(h, "page", s_page); nvs_set_u8(h, "bl", s_bl); nvs_commit(h); nvs_close(h); } }
static void snapshot(scr_t *d) {
    memset(d, 0, sizeof *d);
    d->hps = g_miner.hashrate + g_miner.sw_hashrate; double a = history_avg_khs(60); d->avg1h_hps = a > 0 ? a * 1e3 : 0;
    d->best = g_stratum.best_session; d->best_ever = stratum_best_ever(); d->pool_diff = stratum_pool_diff(); d->net_diff = g_stratum.net_diff;
    d->acc = g_stratum.accepted; d->rej = g_stratum.rejected; d->up = (uint32_t)(esp_timer_get_time() / 1000000);
    int64_t s = g_stratum.share_us; d->share_ago = s ? (int)((esp_timer_get_time() - s) / 1000000) : -1;
    d->height = g_stratum.height; d->wifi = wifi_connected(); d->rssi = wifi_rssi(); d->temp = s_temp;
    d->connected = g_stratum.connected; d->tls = g_stratum.tls; d->fallback = g_stratum.fallback;
    strncpy(d->pool, g_stratum.pool_desc, sizeof d->pool - 1); d->now = time(NULL); mpool_get(&d->mp);
}
static void task(void *a) {
    static scr_t d; int64_t next = 0; int last_boot = 1, last_key = 1;
    for (;;) {
        int b = gpio_get_level(PIN_BOOT), k = gpio_get_level(PIN_KEY); bool now = false;
        if (!k && last_key) { s_page = (s_page + 1) % SCR_PAGES; save(); now = true; }
        if (!b && last_boot) { s_bl = (s_bl + 1) % 3; save(); backlight(); }
        last_boot = b; last_key = k;
        if (s_redraw) { s_redraw = false; now = true; }
        if (now || esp_timer_get_time() >= next) {
            float t; if (s_ts && temperature_sensor_get_celsius(s_ts, &t) == ESP_OK) s_temp = t;
            int64_t t0 = esp_timer_get_time(); snapshot(&d); scr_draw(s_page, &d); int64_t t1 = esp_timer_get_time(); flush();
            static int logged; if (logged < 3 || now) { logged++; ESP_LOGI(TAG, "page %d: drawn in %d ms, sent in %d ms", s_page, (int)((t1 - t0) / 1000), (int)((esp_timer_get_time() - t1) / 1000)); }
            next = esp_timer_get_time() + 1000000;
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}
void display_start(void) {
    nvs_handle_t h; if (nvs_open("disp", NVS_READONLY, &h) == ESP_OK) { uint8_t v; if (nvs_get_u8(h, "page", &v) == ESP_OK && v < SCR_PAGES) s_page = v; if (nvs_get_u8(h, "bl", &v) == ESP_OK && v < 3) s_bl = v; nvs_close(h); }
    gpio_config_t o = { .pin_bit_mask = 1ULL << PIN_POWER | 1ULL << PIN_RD, .mode = GPIO_MODE_OUTPUT }; gpio_config(&o); gpio_set_level(PIN_POWER, 1); gpio_set_level(PIN_RD, 1);
    gpio_config_t in = { .pin_bit_mask = 1ULL << PIN_BOOT | 1ULL << PIN_KEY, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE }; gpio_config(&in);
    ledc_timer_config_t lt = { .speed_mode = LEDC_LOW_SPEED_MODE, .timer_num = LEDC_TIMER_0, .duty_resolution = LEDC_TIMER_8_BIT, .freq_hz = 5000, .clk_cfg = LEDC_AUTO_CLK }; ledc_timer_config(&lt);
    ledc_channel_config_t lc = { .gpio_num = PIN_BL, .speed_mode = LEDC_LOW_SPEED_MODE, .channel = LEDC_CHANNEL_0, .timer_sel = LEDC_TIMER_0, .duty = 0 }; ledc_channel_config(&lc);
    s_free = xSemaphoreCreateCounting(2, 2);
    for (int i = 0; i < 2; i++) s_chunk[i] = heap_caps_malloc(GFX_W * LINES * 2, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    if (!gfx_init() || !s_chunk[0] || !s_chunk[1]) { ESP_LOGE(TAG, "no memory for the frame"); return; }
    esp_lcd_i80_bus_handle_t bus = NULL;
    esp_lcd_i80_bus_config_t bc = { .dc_gpio_num = PIN_DC, .wr_gpio_num = PIN_WR, .clk_src = LCD_CLK_SRC_DEFAULT, .data_gpio_nums = { 39, 40, 41, 42, 45, 46, 47, 48 },
                                    .bus_width = 8, .max_transfer_bytes = GFX_W * LINES * 2, .psram_trans_align = 64, .sram_trans_align = 4 };
    esp_lcd_panel_io_handle_t io = NULL;
    esp_lcd_panel_io_i80_config_t ic = { .cs_gpio_num = PIN_CS, .pclk_hz = 10 * 1000 * 1000, .trans_queue_depth = 4, .on_color_trans_done = on_done,
                                         .dc_levels = { .dc_idle_level = 0, .dc_cmd_level = 0, .dc_dummy_level = 0, .dc_data_level = 1 }, .lcd_cmd_bits = 8, .lcd_param_bits = 8 };
    esp_lcd_panel_dev_config_t pc = { .reset_gpio_num = PIN_RST, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB, .bits_per_pixel = 16 };
    if (esp_lcd_new_i80_bus(&bc, &bus) != ESP_OK || esp_lcd_new_panel_io_i80(bus, &ic, &io) != ESP_OK || esp_lcd_new_panel_st7789(io, &pc, &s_panel) != ESP_OK) { ESP_LOGE(TAG, "panel not set up"); s_panel = NULL; return; }
    esp_lcd_panel_reset(s_panel); esp_lcd_panel_init(s_panel); esp_lcd_panel_invert_color(s_panel, true);
    esp_lcd_panel_swap_xy(s_panel, true); esp_lcd_panel_mirror(s_panel, false, true); esp_lcd_panel_set_gap(s_panel, 0, 35);   // landscape, the buttons on the right
    gfx_fill(0); flush(); esp_lcd_panel_disp_on_off(s_panel, true); backlight();
    temperature_sensor_config_t tc = TEMPERATURE_SENSOR_CONFIG_DEFAULT(10, 80);
    if (temperature_sensor_install(&tc, &s_ts) != ESP_OK || temperature_sensor_enable(s_ts) != ESP_OK) s_ts = NULL;
    mpool_start();
    xTaskCreatePinnedToCore(task, "display", 6144, NULL, 2, NULL, 1);
    ESP_LOGI(TAG, "screen on, page %d", s_page);
}
// the frame as a BMP (rows bottom-up, 24-bit), sent a row at a time: the page's mirror of the screen, and a screenshot
esp_err_t display_bmp(httpd_req_t *r) {
    if (!gfx_fb) return httpd_resp_send_404(r);
    uint8_t h[54] = { 'B', 'M' }; uint32_t row = GFX_W * 3, size = 54 + row * GFX_H;
    #define P32(o, v) do { uint32_t x_ = (v); h[o] = x_; h[o + 1] = x_ >> 8; h[o + 2] = x_ >> 16; h[o + 3] = x_ >> 24; } while (0)
    P32(2, size); P32(10, 54); P32(14, 40); P32(18, GFX_W); P32(22, GFX_H); h[26] = 1; h[28] = 24; P32(34, row * GFX_H);
    httpd_resp_set_type(r, "image/bmp"); httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    if (httpd_resp_send_chunk(r, (const char *)h, sizeof h) != ESP_OK) return ESP_FAIL;
    static uint8_t line[GFX_W * 3];
    for (int y = GFX_H - 1; y >= 0; y--) {
        for (int x = 0; x < GFX_W; x++) { uint16_t c = gfx_fb[y * GFX_W + x]; line[3 * x] = (c & 31) * 255 / 31; line[3 * x + 1] = ((c >> 5) & 63) * 255 / 63; line[3 * x + 2] = (c >> 11) * 255 / 31; }
        if (httpd_resp_send_chunk(r, (const char *)line, sizeof line) != ESP_OK) return ESP_FAIL;
    }
    return httpd_resp_send_chunk(r, NULL, 0);
}
esp_err_t display_page(httpd_req_t *r) {
    if (!web_post_allowed(r)) return ESP_OK;
    char q[32] = "", v[8]; httpd_req_get_url_query_str(r, q, sizeof q);
    if (httpd_query_key_value(q, "page", v, sizeof v) != ESP_OK || atoi(v) < 0 || atoi(v) >= SCR_PAGES) { httpd_resp_set_status(r, "400 Bad Request"); return web_json(r, "{\"error\":\"page 0..3\"}"); }
    s_page = atoi(v); save(); s_redraw = true;
    for (int i = 0; i < 50 && s_redraw; i++) vTaskDelay(pdMS_TO_TICKS(20));   // drawn when this answers
    vTaskDelay(pdMS_TO_TICKS(100));
    return web_json(r, "{\"status\":\"ok\"}");
}
