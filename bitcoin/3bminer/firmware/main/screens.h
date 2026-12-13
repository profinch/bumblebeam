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
    // puzzle mode (the last page, only then): the board's keys/s, the slice's share done, the puzzle, a find; the whole
    // pool's speed and searchers when read in the last 3 minutes (pz_pool_ok)
    bool pz, pz_found, pz_pool_ok; int pz_puzzle, pz_pool_active; double pz_rate, pz_pool_speed; float pz_slice;
    // and for page 1 in puzzle mode: the state (PZ_*), slices credited / refused and their keys since start, the time
    // since the last credit (-1 none yet)
    int pz_state, pz_ok_ago; uint32_t pz_slices, pz_failed; double pz_keys; char pz_server[48];   // pz_server: its host
} scr_t;
#define SCR_PAGES 4   // 0 the big number, 1 the board, 2 blocks, 3 price; in puzzle mode 4 the pool's speedometer too
#define SCR_PZ_PAGE SCR_PAGES
int scr_pages(bool puzzle);   // the pages there are now: the puzzle page only while the board searches keys
void scr_draw(int page, const scr_t *d);
