#pragma once
#include <stdint.h>
// the board's status LED (Kconfig BOARD_LED_GPIO): a short blink on an accepted share (unless the settings turn it off) and
// "find me", fast blinking for a while so one board among several can be told apart
void led_start(void);
void led_share(void);
void led_find(uint32_t seconds);   // 0 = stop
uint32_t led_find_left(void);       // seconds of find-me left
