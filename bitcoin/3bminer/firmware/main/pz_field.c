#include "pz_field.h"
#include <string.h>
// p = 2^256 - 2^32 - 977: 2^256 = 0x1000003D1 (mod p), so the high half of a product folds in as H*977 + H<<32
#define P0 0xFFFFFC2Fu
#define P1 0xFFFFFFFEu
#define FOLD 977u
#if defined(__GNUC__) && !defined(__clang__)
#define UNROLL _Pragma("GCC unroll 16")
#else
#define UNROLL
#endif
#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ESP32S3
#define HOT   // the S3 runs the C from flash (its IRAM is internal RAM that TLS and the screen need); pz_xt.S's field is in IRAM
#else
#define HOT IRAM_ATTR
#endif
#else
#define HOT
#endif

static inline bool ge_p(const uint32_t r[8]) {
    if ((r[7] & r[6] & r[5] & r[4] & r[3] & r[2]) != 0xFFFFFFFFu) return false;
    return r[1] > P1 || (r[1] == P1 && r[0] >= P0);
}
// r - p = r + 0x1000003D1 mod 2^256 (r >= p, so the carry out is dropped)
static inline void sub_p(uint32_t r[8]) {
    uint64_t c = (uint64_t)r[0] + FOLD; r[0] = (uint32_t)c; c >>= 32;
    c += (uint64_t)r[1] + 1; r[1] = (uint32_t)c; c >>= 32;
    for (int i = 2; i < 8 && c; i++) { c += r[i]; r[i] = (uint32_t)c; c >>= 32; }
}

#if !PZ_FE_ASM
// a 512-bit product t to r < p
static HOT void reduce(uint32_t r[8], const uint32_t t[16]) {
    uint64_t c = 0;
    uint32_t s[8];
    // s = L + H*977 + (H << 32), what passes 2^256 kept in c
    c = (uint64_t)t[8] * FOLD + t[0]; s[0] = (uint32_t)c; c >>= 32;
    UNROLL
    for (int i = 1; i < 8; i++) { c += (uint64_t)t[8 + i] * FOLD + t[i] + t[7 + i]; s[i] = (uint32_t)c; c >>= 32; }
    c += t[15];                                   // c < 2^34
    uint64_t d = (uint64_t)s[0] + c * FOLD; r[0] = (uint32_t)d; d >>= 32;
    d += (uint64_t)s[1] + c; r[1] = (uint32_t)d; d >>= 32;
    UNROLL
    for (int i = 2; i < 8; i++) { d += s[i]; r[i] = (uint32_t)d; d >>= 32; }
    if (d) {                                      // past 2^256 once more: r is small now, one more fold ends it
        d = (uint64_t)r[0] + FOLD; r[0] = (uint32_t)d; d >>= 32;
        d += (uint64_t)r[1] + 1; r[1] = (uint32_t)d; d >>= 32;
        for (int i = 2; i < 8 && d; i++) { d += r[i]; r[i] = (uint32_t)d; d >>= 32; }
    }
    if (ge_p(r)) sub_p(r);
}

// one product into a column's three-word accumulator (c0, c1, c2): eight plain 32-bit operations with SLTU for the carries
// (RISC-V's MUL, MULHU, ADD, SLTU), where a 64-bit accumulate costs ~13
#define MAC(x, y, c0, c1, c2) do { const uint64_t p_ = (uint64_t)(x) * (y); const uint32_t l_ = (uint32_t)p_; uint32_t h_ = (uint32_t)(p_ >> 32); \
    c0 += l_; h_ += c0 < l_; c1 += h_; c2 += c1 < h_; } while (0)

HOT void fe_mul(fe_t *r, const fe_t *a, const fe_t *b) {
    const uint32_t *A = a->v, *B = b->v;
    uint32_t t[16], c0 = 0, c1 = 0, c2 = 0;
    UNROLL
    for (int k = 0; k < 15; k++) {
        const int i0 = k < 8 ? 0 : k - 7, i1 = k < 8 ? k : 7;
        UNROLL
        for (int i = i0; i <= i1; i++) MAC(A[i], B[k - i], c0, c1, c2);
        t[k] = c0; c0 = c1; c1 = c2; c2 = 0;
    }
    t[15] = c0;
    reduce(r->v, t);
}

HOT void fe_sqr(fe_t *r, const fe_t *a) {
    const uint32_t *A = a->v;
    uint32_t t[16], c0 = 0, c1 = 0;              // the carry into the column
    UNROLL
    for (int k = 0; k < 15; k++) {
        const int i0 = k < 8 ? 0 : k - 7;
        uint32_t x0 = 0, x1 = 0, x2 = 0;
        UNROLL
        for (int i = i0; i < k - i; i++) MAC(A[i], A[k - i], x0, x1, x2);   // the cross products once, doubled below
        x2 = x2 << 1 | x1 >> 31; x1 = x1 << 1 | x0 >> 31; x0 <<= 1;
        if (!(k & 1)) MAC(A[k >> 1], A[k >> 1], x0, x1, x2);
        x0 += c0; c0 = x0 < c0; x1 += c0; x2 += x1 < c0; x1 += c1; x2 += x1 < c1;
        t[k] = x0; c0 = x1; c1 = x2;
    }
    t[15] = c0;
    reduce(r->v, t);
}

#endif

HOT void fe_add(fe_t *r, const fe_t *a, const fe_t *b) {
    uint64_t c = 0;
    UNROLL
    for (int i = 0; i < 8; i++) { c += (uint64_t)a->v[i] + b->v[i]; r->v[i] = (uint32_t)c; c >>= 32; }
    if (c || ge_p(r->v)) sub_p(r->v);            // a + b < 2p: one subtraction of p (with a carry out, r + 2^256 - p fits)
}

HOT void fe_sub(fe_t *r, const fe_t *a, const fe_t *b) {
    int64_t c = 0;
    UNROLL
    for (int i = 0; i < 8; i++) { c += (int64_t)a->v[i] - b->v[i]; r->v[i] = (uint32_t)c; c >>= 32; }
    if (c) {                                      // borrowed: + p = - 0x1000003D1 mod 2^256
        c = (int64_t)r->v[0] - FOLD; r->v[0] = (uint32_t)c; c >>= 32;
        c += (int64_t)r->v[1] - 1; r->v[1] = (uint32_t)c; c >>= 32;
        for (int i = 2; i < 8 && c; i++) { c += r->v[i]; r->v[i] = (uint32_t)c; c >>= 32; }
    }
}

void fe_neg(fe_t *r, const fe_t *a) { fe_t z = { { 0 } }; fe_sub(r, &z, a); }

bool fe_is_zero(const fe_t *a) { uint32_t o = 0; for (int i = 0; i < 8; i++) o |= a->v[i]; return !o; }
bool fe_eq(const fe_t *a, const fe_t *b) { return !memcmp(a->v, b->v, 32); }

static void sqrn(fe_t *r, const fe_t *a, int n) { *r = *a; while (n--) fe_sqr(r, r); }

// a^(p-2) by libsecp256k1's addition chain (the blocks of ones in p-2: 223, 22, then 1, 2, 1)
void fe_inv(fe_t *r, const fe_t *a) {
    fe_t x2, x3, x6, x9, x11, x22, x44, x88, x176, x220, x223, t;
    fe_sqr(&x2, a); fe_mul(&x2, &x2, a);
    fe_sqr(&x3, &x2); fe_mul(&x3, &x3, a);
    sqrn(&x6, &x3, 3); fe_mul(&x6, &x6, &x3);
    sqrn(&x9, &x6, 3); fe_mul(&x9, &x9, &x3);
    sqrn(&x11, &x9, 2); fe_mul(&x11, &x11, &x2);
    sqrn(&x22, &x11, 11); fe_mul(&x22, &x22, &x11);
    sqrn(&x44, &x22, 22); fe_mul(&x44, &x44, &x22);
    sqrn(&x88, &x44, 44); fe_mul(&x88, &x88, &x44);
    sqrn(&x176, &x88, 88); fe_mul(&x176, &x176, &x88);
    sqrn(&x220, &x176, 44); fe_mul(&x220, &x220, &x44);
    sqrn(&x223, &x220, 3); fe_mul(&x223, &x223, &x3);
    sqrn(&t, &x223, 23); fe_mul(&t, &t, &x22);
    sqrn(&t, &t, 5); fe_mul(&t, &t, a);
    sqrn(&t, &t, 3); fe_mul(&t, &t, &x2);
    sqrn(&t, &t, 2); fe_mul(r, &t, a);
}

void fe_set_be(fe_t *r, const uint8_t b[32]) {
    for (int i = 0; i < 8; i++) r->v[i] = (uint32_t)b[31 - 4 * i] | (uint32_t)b[30 - 4 * i] << 8 | (uint32_t)b[29 - 4 * i] << 16 | (uint32_t)b[28 - 4 * i] << 24;
    if (ge_p(r->v)) sub_p(r->v);
}
void fe_get_be(uint8_t b[32], const fe_t *a) {
    for (int i = 0; i < 8; i++) { uint32_t w = a->v[i]; b[31 - 4 * i] = w; b[30 - 4 * i] = w >> 8; b[29 - 4 * i] = w >> 16; b[28 - 4 * i] = w >> 24; }
}
