#pragma once
// The screen of a display board (CONFIG_BOARD_HAS_DISPLAY): its pages (screens.c), switched by the KEY button; BOOT steps
// the backlight (full, dim, off), held 2 s it turns the screen by 180 degrees. Drawn on core 1 once a second; the page,
// the backlight and the turn kept across restarts.
#include <stdbool.h>
#include "esp_http_server.h"
void display_start(void);
void display_find(bool on);     // find-me: the backlight blinks (led.c drives it on boards whose "LED" is the screen)
float display_temp(void);       // the chip's temperature in C, NAN where there is no sensor
int display_bat_mv(void);       // the battery in mV (0 not read, > 4400 on USB)
esp_err_t display_bmp(httpd_req_t *r);    // GET /api/screen.bmp: what the screen shows, as a 24-bit BMP (as drawn, not turned)
esp_err_t display_page(httpd_req_t *r);   // GET /api/screen: {page, pages, rot, bl, coin, coins}; POST /api/screen?page=N&rot=0|1&coin=N:
                                          // show page N (0..3, as the KEY button does), turn the screen, the price page's coin
