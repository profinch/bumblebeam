#pragma once
// The puzzle search (puzzle.bumblebeam.org): every key of a range to its compressed P2PKH hash160, matched against the
// lease's targets (the puzzle's hash160 first, then the pool's hidden check keys and decoys). The site's walk on a CPU:
// a centre point P = cG and the keys c, c ± i (i = 1..PZ_K) from one batch inversion of the x differences against a
// table of iG, then P moves on by (2K+1)G (the batch's last element). Per key ~4.5 field products, one SHA-256 block
// and one RIPEMD-160 block
#include <stdint.h>
#include <stdbool.h>
#include "pz_field.h"
#ifndef PZ_K
#if defined(ESP_PLATFORM)
#include "sdkconfig.h"
#endif
#if CONFIG_IDF_TARGET_ESP32P4
#define PZ_K 512                      // the P4 has the RAM: one inversion for 1025 keys (~130 KB of tables and scratch)
#else
#define PZ_K 128
#endif
#endif
#define PZ_GROUP (2 * PZ_K + 1)
#ifndef PZ_KEEP_DD
#if defined(ESP_PLATFORM)
#include "sdkconfig.h"
#endif
#if CONFIG_IDF_TARGET_ESP32S3 && !CONFIG_PZ_S3_IRAM
#define PZ_KEEP_DD 0                  // the S3 (T-Display) is short of internal RAM, and keeping the x differences gains it ~1%
#else
#define PZ_KEEP_DD 1                  // the batch's x differences kept for the way back instead of computed twice
#endif
#endif
#define PZ_SCRATCH_FE ((PZ_KEEP_DD ? 2 : 1) * (PZ_K + 1))   // field elements of scratch a walk needs
#define PZ_MAX_TARGETS 256
typedef struct { fe_t x, y; } ge_t;
typedef struct {
    ge_t tbl[PZ_K];                   // iG, i = 1..K at [i-1]
    ge_t jump;                        // (2K+1)G
    uint8_t bitmap[8192];             // the targets' first 16 bits
    uint8_t targets[PZ_MAX_TARGETS][20];
    int ntargets;
} pz_tables_t;
// scalars: eight 32-bit words, least significant first
typedef void (*pz_hit_fn)(void *arg, const uint32_t key[8], int target);
// BPRX fingerprints (bitcoin/puzzle/BPRX-CLIENTS.md): for each chunk of 2^16 keys from the slice's first key, the
// count and XOR of the hash160s whose first 12 bits are `prefix`. Chunks never straddle two walks (blocks are 2^16
// aligned), so the two cores never touch one chunk
typedef struct {
    uint16_t prefix;                  // 12 bits
    uint32_t base_lo;                 // the low word of the slice's first key
    uint32_t nchunks;
    uint16_t *n;                      // per chunk: candidates (a chunk holds 16 on average)
    uint32_t (*x)[5];                 // per chunk: their hash160s XORed, as the hash's bytes
} pz_bprx_t;
typedef struct {
    const pz_tables_t *t;
    pz_hit_fn hit; void *arg;
    volatile int *stop;               // set: the walk ends after its group
    volatile uint32_t *done;          // keys walked so far (written after each group)
    fe_t *scratch;                    // PZ_SCRATCH_FE field elements
    const ge_t *tbl;                  // NULL, or a copy of t->tbl and t->jump (PZ_K + 1 points) for this walk alone
    pz_bprx_t *bp;                    // NULL, or the slice's BPRX fingerprints to count into
} pz_walk_t;
void pz_tables_init(pz_tables_t *t);                                      // iG and the jump (~0.1 s on a board)
void pz_targets_set(pz_tables_t *t, const uint8_t (*h160)[20], int n);
void pz_mul_g(ge_t *r, const uint32_t k[8]);                              // kG, 0 < k < n (slow: affine, one inversion a step)
bool pz_hw_init(void);                                                     // the SHA engine for the walk's SHA-256 if it matches the software
void pz_hw_off(void);                                                      // software SHA-256 from now on (a refused slice)
void pz_hash160(const fe_t *x, bool odd, uint8_t out[20]);                // compressed pubkey -> hash160
// keys [from, from + count): count >= 1, from > 2K + 1; returns the keys walked (count unless stopped)
uint32_t pz_walk(const pz_walk_t *w, const uint32_t from[8], uint32_t count);
#if defined(ESP_PLATFORM) && CONFIG_PZ_CORE1_COPY
#define PZ_COPIES 2                       // the walk's hot code twice (Kconfig PZ_CORE1_COPY): pz_walk runs the calling core's
#else
#define PZ_COPIES 1
#endif
uint32_t pz_walk_copy(const pz_walk_t *w, const uint32_t from[8], uint32_t count, int copy);   // copy < PZ_COPIES, whatever the core
