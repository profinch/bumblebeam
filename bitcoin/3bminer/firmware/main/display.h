#pragma once
// The screen of a display board (CONFIG_BOARD_HAS_DISPLAY): its pages (screens.c), switched by the KEY button; BOOT steps
// the backlight (full, dim, off). Drawn on core 1 once a second, the page kept across restarts.
#include <stdbool.h>
void display_start(void);
void display_find(bool on);     // find-me: the backlight blinks (led.c drives it on boards whose "LED" is the screen)
float display_temp(void);
#include "esp_http_server.h"
esp_err_t display_bmp(httpd_req_t *r);
esp_err_t display_page(httpd_req_t *r);  // POST /api/screen?page=N: show page N (0..3), as the KEY button does   // GET /api/screen.bmp: what the screen shows, as a 24-bit BMP       // the chip's temperature in C, NAN where there is no sensor
