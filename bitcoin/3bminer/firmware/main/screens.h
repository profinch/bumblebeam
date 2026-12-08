#pragma once
// The screen's pages (the mockups 1, 2, 5 and 6 of 2026-12-02), drawn from one snapshot of the board's state
#include <stdint.h>
#include <stdbool.h>
#include <time.h>
#include "mpool.h"
typedef struct {
    double hps, avg1h_hps, best, best_ever, pool_diff, net_diff;
    uint32_t acc, rej, up; int share_ago, height, rssi; float temp;   // share_ago -1 = none yet, temp NAN = no sensor
    bool connected, tls, fallback, wifi; char pool[96]; time_t now; mpool_t mp;
} scr_t;
#define SCR_PAGES 4
void scr_draw(int page, const scr_t *d);
