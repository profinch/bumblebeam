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
#elif PZ_B
#define HOT __attribute__((section(".pzb")))   // the second copy (pz_core1.c)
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
static inline __attribute__((always_inline)) void reduce(uint32_t r[8], const uint32_t t[16]) {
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

#if !PZ_ADD_ASM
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
#endif

#if !PZ_B
void fe_neg(fe_t *r, const fe_t *a) { fe_t z = { { 0 } }; fe_sub(r, &z, a); }

bool fe_is_zero(const fe_t *a) { uint32_t o = 0; for (int i = 0; i < 8; i++) o |= a->v[i]; return !o; }
bool fe_eq(const fe_t *a, const fe_t *b) { return !memcmp(a->v, b->v, 32); }

static void sqrn(fe_t *r, const fe_t *a, int n) { *r = *a; while (n--) fe_sqr(r, r); }

// a^(p-2) by libsecp256k1's addition chain: the check on the safegcd below (the blocks of ones in p-2: 223, 22, then 1, 2, 1)
static void fe_inv_fermat(fe_t *r, const fe_t *a) {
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

// The inverse by safegcd (Bernstein-Yang divsteps, variable time: nothing secret here), libsecp256k1's modinv32_var
// (src/modinv32_impl.h, MIT licence, Peter Dettman, Pieter Wuille et al.) as it is: signed 30-bit limbs, 30 divsteps at
// a time on the bottom words, then the 2x2 matrix applied to d, e and to f, g (shortened as they shrink). ~5 times fewer
// cycles than the addition chain (255 squares) with its check: the classic ESP32 241,000 -> 48,600, the P4 151,000 ->
// 29,000. At K = 128 the batch's one inversion was ~10% of a key. tests/pz/check.py checks it alone against Python
typedef struct { int32_t v[9]; } s30_t;
typedef struct { int32_t u, v, q, r; } t2x2_t;
#define M30 ((int32_t)(UINT32_MAX >> 2))
static const s30_t MOD_P = { { -0x3D1, -4, 0, 0, 0, 0, 0, 0, 65536 } };
#define MOD_P_INV30 0x2DDACACFu                       // p^-1 mod 2^30
static int32_t divsteps_30_var(int32_t eta, uint32_t f0, uint32_t g0, t2x2_t *t) {
    static const uint8_t inv256[128] = {           // -(2i + 1)^-1 mod 256
        0xFF,0x55,0x33,0x49,0xC7,0x5D,0x3B,0x11,0x0F,0xE5,0xC3,0x59,0xD7,0xED,0xCB,0x21,0x1F,0x75,0x53,0x69,0xE7,0x7D,0x5B,0x31,
        0x2F,0x05,0xE3,0x79,0xF7,0x0D,0xEB,0x41,0x3F,0x95,0x73,0x89,0x07,0x9D,0x7B,0x51,0x4F,0x25,0x03,0x99,0x17,0x2D,0x0B,0x61,
        0x5F,0xB5,0x93,0xA9,0x27,0xBD,0x9B,0x71,0x6F,0x45,0x23,0xB9,0x37,0x4D,0x2B,0x81,0x7F,0xD5,0xB3,0xC9,0x47,0xDD,0xBB,0x91,
        0x8F,0x65,0x43,0xD9,0x57,0x6D,0x4B,0xA1,0x9F,0xF5,0xD3,0xE9,0x67,0xFD,0xDB,0xB1,0xAF,0x85,0x63,0xF9,0x77,0x8D,0x6B,0xC1,
        0xBF,0x15,0xF3,0x09,0x87,0x1D,0xFB,0xD1,0xCF,0xA5,0x83,0x19,0x97,0xAD,0x8B,0xE1,0xDF,0x35,0x13,0x29,0xA7,0x3D,0x1B,0xF1,
        0xEF,0xC5,0xA3,0x39,0xB7,0xCD,0xAB,0x01 };
    uint32_t u = 1, v = 0, q = 0, r = 1, f = f0, g = g0, m, w;
    int i = 30, limit, zeros;
    for (;;) {
        zeros = __builtin_ctz(g | (UINT32_MAX << i));  // a sentinel bit: at most i zeros
        g >>= zeros; u <<= zeros; v <<= zeros; eta -= zeros; i -= zeros;
        if (i == 0) break;
        if (eta < 0) {                                // f, g = g, -f
            uint32_t tmp;
            eta = -eta;
            tmp = f; f = g; g = -tmp;
            tmp = u; u = q; q = -tmp;
            tmp = v; v = r; r = -tmp;
        }
        // cancel the bottom min(eta + 1, i, 8) bits of g with a multiple of f
        limit = ((int)eta + 1) > i ? i : ((int)eta + 1);
        m = (UINT32_MAX >> (32 - limit)) & 255U;
        w = (g * inv256[(f >> 1) & 127]) & m;
        g += f * w; q += u * w; r += v * w;
    }
    t->u = (int32_t)u; t->v = (int32_t)v; t->q = (int32_t)q; t->r = (int32_t)r;
    return eta;
}
static void update_de_30(s30_t *d, s30_t *e, const t2x2_t *t) {
    const int32_t u = t->u, v = t->v, q = t->q, r = t->r;
    int32_t di, ei, md, me, sd, se;
    int64_t cd, ce;
    sd = d->v[8] >> 31; se = e->v[8] >> 31;          // [md, me]: [u, q] if d < 0, plus [v, r] if e < 0
    md = (u & sd) + (v & se); me = (q & sd) + (r & se);
    di = d->v[0]; ei = e->v[0];
    cd = (int64_t)u * di + (int64_t)v * ei;
    ce = (int64_t)q * di + (int64_t)r * ei;
    md -= (MOD_P_INV30 * (uint32_t)cd + md) & M30;   // t [d, e] + p [md, me] has 30 zero bottom bits
    me -= (MOD_P_INV30 * (uint32_t)ce + me) & M30;
    cd += (int64_t)MOD_P.v[0] * md; ce += (int64_t)MOD_P.v[0] * me;
    cd >>= 30; ce >>= 30;
    for (int i = 1; i < 9; i++) {
        di = d->v[i]; ei = e->v[i];
        cd += (int64_t)u * di + (int64_t)v * ei;
        ce += (int64_t)q * di + (int64_t)r * ei;
        cd += (int64_t)MOD_P.v[i] * md; ce += (int64_t)MOD_P.v[i] * me;
        d->v[i - 1] = (int32_t)cd & M30; cd >>= 30;
        e->v[i - 1] = (int32_t)ce & M30; ce >>= 30;
    }
    d->v[8] = (int32_t)cd; e->v[8] = (int32_t)ce;
}
static void update_fg_30_var(int len, s30_t *f, s30_t *g, const t2x2_t *t) {
    const int32_t u = t->u, v = t->v, q = t->q, r = t->r;
    int32_t fi = f->v[0], gi = g->v[0];
    int64_t cf = (int64_t)u * fi + (int64_t)v * gi, cg = (int64_t)q * fi + (int64_t)r * gi;
    cf >>= 30; cg >>= 30;
    for (int i = 1; i < len; i++) {
        fi = f->v[i]; gi = g->v[i];
        cf += (int64_t)u * fi + (int64_t)v * gi;
        cg += (int64_t)q * fi + (int64_t)r * gi;
        f->v[i - 1] = (int32_t)cf & M30; cf >>= 30;
        g->v[i - 1] = (int32_t)cg & M30; cg >>= 30;
    }
    f->v[len - 1] = (int32_t)cf; g->v[len - 1] = (int32_t)cg;
}
// r in (-2p, p) to [0, p), negated first if sign < 0
static void normalize_30(s30_t *r, int32_t sign) {
    int32_t x[9];
    for (int i = 0; i < 9; i++) x[i] = r->v[i];
    int32_t cond_add = x[8] >> 31, cond_neg = sign >> 31;
    for (int i = 0; i < 9; i++) { x[i] += MOD_P.v[i] & cond_add; x[i] = (x[i] ^ cond_neg) - cond_neg; }
    for (int i = 0; i < 8; i++) { x[i + 1] += x[i] >> 30; x[i] &= M30; }
    cond_add = x[8] >> 31;
    for (int i = 0; i < 9; i++) x[i] += MOD_P.v[i] & cond_add;
    for (int i = 0; i < 8; i++) { x[i + 1] += x[i] >> 30; x[i] &= M30; }
    for (int i = 0; i < 9; i++) r->v[i] = x[i];
}
static void fe_inv_var(fe_t *r, const fe_t *a) {
    s30_t d = { { 0 } }, e = { { 1 } }, f = MOD_P, g;
    const uint32_t *A = a->v;
    // 8 x 32 bits to 9 x 30
    g.v[0] = A[0] & M30;
    g.v[1] = (A[0] >> 30 | A[1] << 2) & M30;
    g.v[2] = (A[1] >> 28 | A[2] << 4) & M30;
    g.v[3] = (A[2] >> 26 | A[3] << 6) & M30;
    g.v[4] = (A[3] >> 24 | A[4] << 8) & M30;
    g.v[5] = (A[4] >> 22 | A[5] << 10) & M30;
    g.v[6] = (A[5] >> 20 | A[6] << 12) & M30;
    g.v[7] = (A[6] >> 18 | A[7] << 14) & M30;
    g.v[8] = A[7] >> 16;
    int len = 9;
    int32_t eta = -1, cond, fn, gn;                   // eta = -delta, delta = 1 at the start
    for (;;) {
        t2x2_t t;
        eta = divsteps_30_var(eta, f.v[0], g.v[0], &t);
        update_de_30(&d, &e, &t);
        update_fg_30_var(len, &f, &g, &t);
        if (g.v[0] == 0) {                            // maybe g = 0: done
            cond = 0;
            for (int j = 1; j < len; j++) cond |= g.v[j];
            if (cond == 0) break;
        }
        // len > 1 and the top limbs of f and g both 0 or -1: one limb shorter, the sign into the limb below
        fn = f.v[len - 1]; gn = g.v[len - 1];
        cond = ((int32_t)len - 2) >> 31;
        cond |= fn ^ (fn >> 31);
        cond |= gn ^ (gn >> 31);
        if (cond == 0) {
            f.v[len - 2] |= (uint32_t)fn << 30;
            g.v[len - 2] |= (uint32_t)gn << 30;
            len--;
        }
    }
    normalize_30(&d, f.v[len - 1]);                   // f = +-1: d = +-1/a
    // 9 x 30 bits back to 8 x 32
    const uint32_t *D = (const uint32_t *)d.v;
    r->v[0] = D[0] | D[1] << 30;
    r->v[1] = D[1] >> 2 | D[2] << 28;
    r->v[2] = D[2] >> 4 | D[3] << 26;
    r->v[3] = D[3] >> 6 | D[4] << 24;
    r->v[4] = D[4] >> 8 | D[5] << 22;
    r->v[5] = D[5] >> 10 | D[6] << 20;
    r->v[6] = D[6] >> 12 | D[7] << 18;
    r->v[7] = D[7] >> 14 | D[8] << 16;
}

// a^-1 (a != 0; 0 for 0): the safegcd, checked by one product (a port's rare path gone wrong would cost keys), the
// addition chain if the check fails
void fe_inv(fe_t *r, const fe_t *a) {
    fe_t x, c;
    fe_inv_var(&x, a);
    fe_mul(&c, &x, a);
    bool one = c.v[0] == 1;
    for (int i = 1; i < 8; i++) one &= c.v[i] == 0;
    if (one) *r = x; else fe_inv_fermat(r, a);
}

void fe_set_be(fe_t *r, const uint8_t b[32]) {
    for (int i = 0; i < 8; i++) r->v[i] = (uint32_t)b[31 - 4 * i] | (uint32_t)b[30 - 4 * i] << 8 | (uint32_t)b[29 - 4 * i] << 16 | (uint32_t)b[28 - 4 * i] << 24;
    if (ge_p(r->v)) sub_p(r->v);
}
void fe_get_be(uint8_t b[32], const fe_t *a) {
    for (int i = 0; i < 8; i++) { uint32_t w = a->v[i]; b[31 - 4 * i] = w; b[30 - 4 * i] = w >> 8; b[29 - 4 * i] = w >> 16; b[28 - 4 * i] = w >> 24; }
}
#endif
