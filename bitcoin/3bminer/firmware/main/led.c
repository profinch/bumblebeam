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
#ifndef CONFIG_BOARD_HAS_DISPLAY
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
