#pragma once
// Bitcoin network data for the screen, from the mempool explorers (BumbleBeam's own first, mempool.space when it does not
// answer; the page's order, web/mempool.js): the price, its change over 24 h, a 24 h chart, the last blocks, fees.
#include <stdint.h>
#include <stdbool.h>
#define MP_CHART 48   // half-hour points, oldest first
// the coins the price page can show: bitcoin from the explorers, the others from CoinGecko's free API (no key)
typedef struct { const char *sym, *id; } mp_coin_t;
#define MP_NCOINS 10
extern const mp_coin_t MP_COINS[MP_NCOINS];   // [0] is bitcoin
typedef struct {
    int coin;                                     // MP_COINS[coin] is what the price fields are for
    bool price_ok; double usd, usd_24h;           // usd_24h 0 = not known yet
    double sats, mcap;                            // other coins: the price in sats and the market cap in USD, 0 = not known
    int chart_n; float chart[MP_CHART];
    int blocks_n; int32_t height[3]; int64_t time[3]; float fee[3];   // the newest first; fee: the median, sat/vB
    float next_fee;                               // the next block's median fee as the mempool stands, 0 = not known
    bool fees_ok; int fee_fast, fee_hour;
    int block_avg_s;                              // the average block time of this difficulty period, 0 = not known
} mpool_t;
void mpool_start(void);
void mpool_get(mpool_t *out);   // a consistent copy
void mpool_set_coin(int i);     // the price page's coin (MP_COINS index); fetched anew within seconds
