#pragma once
// Bitcoin network data for the screen, from the mempool explorers (BumbleBeam's own first, mempool.space when it does not
// answer; the page's order, web/mempool.js): the price, its change over 24 h, a 24 h chart, the last blocks, fees.
#include <stdint.h>
#include <stdbool.h>
#define MP_CHART 48   // half-hour points, oldest first
typedef struct {
    bool price_ok; double usd, usd_24h;           // usd_24h 0 = not known yet
    int chart_n; float chart[MP_CHART];
    int blocks_n; int32_t height[3]; int64_t time[3];   // the newest first
    bool fees_ok; int fee_fast, fee_hour;
    int block_avg_s;                              // the average block time of this difficulty period, 0 = not known
} mpool_t;
void mpool_start(void);
void mpool_get(mpool_t *out);   // a consistent copy
