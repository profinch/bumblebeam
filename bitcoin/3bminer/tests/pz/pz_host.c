// host driver for the puzzle engine (tests/pz/check.py runs it): reads commands on stdin, answers on stdout
//   h <key hex>                      -> hash160 of kG (compressed)
//   w <from hex> <count> <n> <h160>*n -> every hit "k <key hex> <target index>", then "done <walked>"
//   b <count>                        -> keys/s of a walk (no targets)
//   f <from hex> <count> <prefix hex> <origin hex> <N> <node bits> -> BPRX: "c <chunk> <n> <xor hex>" per chunk, then
//                                       the report's bprx JSON, then "done <walked>"
//   g <same>                         -> the same, walked in the board's blocks (2^18, the last 2^20 keys in 2^16)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "pz_engine.h"
#include "pz_bprx.h"
static pz_tables_t T;
static fe_t scratch[PZ_SCRATCH_FE];
static void hexkey(const char *s, uint32_t k[8]) {
    memset(k, 0, 32); size_t n = strlen(s);
    for (size_t i = 0; i < n; i++) { char ch = s[n - 1 - i]; unsigned v = ch <= '9' ? ch - '0' : (ch | 32) - 'a' + 10; k[i / 8] |= v << (4 * (i % 8)); }
}
static void prkey(const uint32_t k[8]) { int i = 7; while (i > 0 && !k[i]) i--; printf("%x", k[i]); while (i-- > 0) printf("%08x", k[i]); }
static void on_hit(void *a, const uint32_t key[8], int t) { (void)a; printf("k "); prkey(key); printf(" %d\n", t); }
int main(void) {
    pz_tables_init(&T);
    char cmd[8], a[80];
    volatile int stop = 0; volatile uint32_t done = 0;
    pz_walk_t w = { &T, on_hit, NULL, &stop, &done, scratch, NULL };
    while (scanf("%7s", cmd) == 1) {
        if (cmd[0] == 'h') {
            uint32_t k[8]; scanf("%79s", a); hexkey(a, k);
            ge_t p; pz_mul_g(&p, k); uint8_t h[20]; pz_hash160(&p.x, p.y.v[0] & 1, h);
            for (int i = 0; i < 20; i++) printf("%02x", h[i]); printf("\n");
        } else if (cmd[0] == 'w') {
            uint32_t f[8], cnt; int n; scanf("%79s %u %d", a, &cnt, &n); hexkey(a, f);
            static uint8_t tg[PZ_MAX_TARGETS][20];
            for (int i = 0; i < n; i++) { char hx[48]; scanf("%47s", hx); for (int j = 0; j < 20; j++) sscanf(hx + 2 * j, "%2hhx", &tg[i][j]); }
            pz_targets_set(&T, (const uint8_t (*)[20])tg, n);
            uint32_t r = pz_walk(&w, f, cnt); printf("done %u\n", r);
        } else if (cmd[0] == 'f' || cmd[0] == 'g') {
            uint32_t f[8], cnt; unsigned pre; int N, nb; char og[80];
            scanf("%79s %u %x %79s %d %d", a, &cnt, &pre, og, &N, &nb); hexkey(a, f);
            uint8_t origin[32]; for (int i = 0; i < 32; i++) sscanf(og + 2 * i, "%2hhx", &origin[i]);
            static uint16_t cn[1024]; static uint32_t cx[1024][5]; static uint8_t scratch_l[32 * 1024]; static char js[1024 * 70 + 64];
            memset(cn, 0, sizeof cn); memset(cx, 0, sizeof cx);
            pz_bprx_t bp = { (uint16_t)pre, f[0], cnt >> 16, cn, cx };
            pz_targets_set(&T, NULL, 0);
            // 'g': walked as the board's workers cut a slice (2^18 blocks, the last 2^20 keys in 2^16), one counter
            uint32_t r = 0; w.bp = &bp;
            if (cmd[1] != 'g' && cmd[0] != 'g') r = pz_walk(&w, f, cnt);
            else for (uint32_t off = 0; off < cnt; ) {
                const uint32_t left = cnt - off, n = left > (4u << 18) ? 1u << 18 : left > (1u << 16) ? 1u << 16 : left;
                uint32_t g[8]; uint64_t c = off; for (int i = 0; i < 8; i++) { c += f[i]; g[i] = (uint32_t)c; c >>= 32; }
                r += pz_walk(&w, g, n); off += n;
            }
            w.bp = NULL;
            for (uint32_t i = 0; i < bp.nchunks; i++) { printf("c %u %u ", i, cn[i]); for (int k = 0; k < 5; k++) for (int y = 0; y < 4; y++) printf("%02x", (cx[i][k] >> (8 * y)) & 0xFF); printf("\n"); }
            size_t n = pz_bprx_json(&bp, origin, N, f, nb, (int)(cnt >> nb), scratch_l, js, sizeof js);
            printf("j %s\ndone %u\n", n ? js : "(none)", r);
        } else if (cmd[0] == 'b') {
            uint32_t cnt; scanf("%u", &cnt); uint32_t f[8] = { 0x12345678, 0x9abcdef0, 0x40 };
            pz_targets_set(&T, NULL, 0);
            struct timespec t0, t1; clock_gettime(CLOCK_MONOTONIC, &t0);
            uint32_t r = pz_walk(&w, f, cnt); clock_gettime(CLOCK_MONOTONIC, &t1);
            double s = (t1.tv_sec - t0.tv_sec) + (t1.tv_nsec - t0.tv_nsec) / 1e9; printf("bench %u keys %.3f s %.0f keys/s\n", r, s, r / s);
        }
        fflush(stdout);
    }
    return 0;
}
