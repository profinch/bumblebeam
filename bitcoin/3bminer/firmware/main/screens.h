#pragma once
// The screen's pages (the mockups 1, 2, 5 and 6 of 2026-12-02), drawn from one snapshot of the board's state
#include <stdint.h>
#include <stdbool.h>
#include <time.h>
#include "mpool.h"
typedef struct {
    double hps, avg1h_hps, share_hps, best, best_ever, pool_diff, net_diff;
    uint32_t acc, rej, up; int share_ago, height, rssi; float temp; int bat_mv;   // share_ago -1 = none yet, temp NAN = no sensor, bat_mv 0 = not read
    uint32_t up_ever; int mem_free_kb, mem_total_kb, solo; char ip[16];   // up_ever: all running time across restarts; solo -1 = not known
    bool connected, tls, fallback, wifi; char pool[96]; time_t now; mpool_t mp;
} scr_t;
#define SCR_PAGES 4   // 0 the big number, 1 the board, 2 blocks, 3 price
void scr_draw(int page, const scr_t *d);
