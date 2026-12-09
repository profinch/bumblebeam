#include "led.h"
#include "config.h"
#include "driver/gpio.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#ifdef CONFIG_BOARD_HAS_DISPLAY
#include "display.h"
#endif
#ifdef CONFIG_BOARD_LED_ACTIVE_LOW
#define ON 0
#else
#define ON 1
#endif
static TaskHandle_t s_task; static volatile int64_t s_find_until;
#ifdef CONFIG_BOARD_HAS_DISPLAY
static void set(int on) { display_find(on); }   // the screen's backlight, owned by display.c
#elif CONFIG_BOARD_LED_WS2812
// one WS2812 pixel: 24 bits GRB sent by the RMT (fits the channel's memory, no refill interrupts), its ISR on core 1
#include "driver/rmt_tx.h"
static rmt_channel_handle_t s_rmt; static rmt_encoder_handle_t s_enc;
static void ws_init(void) {
    rmt_tx_channel_config_t c = { .gpio_num = CONFIG_BOARD_LED_GPIO, .clk_src = RMT_CLK_SRC_DEFAULT, .resolution_hz = 10000000, .mem_block_symbols = 64, .trans_queue_depth = 2 };
    rmt_bytes_encoder_config_t e = { .bit0 = { .duration0 = 3, .level0 = 1, .duration1 = 9, .level1 = 0 },   // 0.3 us high, 0.9 low
                                     .bit1 = { .duration0 = 9, .level0 = 1, .duration1 = 3, .level1 = 0 }, .flags.msb_first = 1 };
    if (rmt_new_tx_channel(&c, &s_rmt) != ESP_OK || rmt_new_bytes_encoder(&e, &s_enc) != ESP_OK || rmt_enable(s_rmt) != ESP_OK) s_rmt = NULL;
}
static void set(int on) {
    static const uint8_t lit[3] = { 24, 40, 0 }, off[3];   // G, R, B: a dim amber
    rmt_transmit_config_t t = { 0 };
    if (s_rmt && rmt_transmit(s_rmt, s_enc, on ? lit : off, 3, &t) == ESP_OK) rmt_tx_wait_all_done(s_rmt, 10);
}
#else
static void set(int on) { gpio_set_level(CONFIG_BOARD_LED_GPIO, on ? ON : !ON); }
#endif
// one small task on core 1 (core 0 mines): woken for a share blink, ticking while find-me runs
static void task(void *a) {
    for (;;) {
        if (esp_timer_get_time() < s_find_until) { static int t; set(++t & 1); vTaskDelay(pdMS_TO_TICKS(125)); continue; }
        set(0);
        if (ulTaskNotifyTake(pdTRUE, portMAX_DELAY) && esp_timer_get_time() >= s_find_until) { set(1); vTaskDelay(pdMS_TO_TICKS(40)); set(0); }
    }
}
void led_start(void) {
#if CONFIG_BOARD_LED_WS2812
    ws_init(); set(0);
#elif !defined(CONFIG_BOARD_HAS_DISPLAY)
    gpio_reset_pin(CONFIG_BOARD_LED_GPIO); gpio_set_direction(CONFIG_BOARD_LED_GPIO, GPIO_MODE_OUTPUT); set(0);
#endif
    xTaskCreatePinnedToCore(task, "led", 2048, NULL, 2, &s_task, APP_CORE);
}
void led_share(void) {
#ifndef CONFIG_BOARD_HAS_DISPLAY
    if (s_task && !g_cfg.led) xTaskNotifyGive(s_task);
#endif
}
void led_find(uint32_t seconds) { s_find_until = seconds ? esp_timer_get_time() + (int64_t)seconds * 1000000 : 0; if (s_task) xTaskNotifyGive(s_task); }
uint32_t led_find_left(void) { int64_t l = s_find_until - esp_timer_get_time(); return l > 0 ? (uint32_t)(l / 1000000) : 0; }
