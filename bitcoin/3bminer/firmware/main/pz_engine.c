#include "pz_engine.h"
#include <string.h>
#include "sha256.h"
#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ESP32S3 && !CONFIG_PZ_S3_IRAM
#define HOT   // the S3 runs the C from flash (its IRAM is internal RAM that TLS and the screen need); pz_xt.S's field is in IRAM
#elif PZ_B
#define HOT __attribute__((section(".pzb")))   // the second copy (pz_core1.c)
#else
#define HOT IRAM_ATTR
#endif
#else
#define HOT
#endif

#if !PZ_B
static const fe_t GX = { { 0x16F81798, 0x59F2815B, 0x2DCE28D9, 0x029BFCDB, 0xCE870B07, 0x55A06295, 0xF9DCBBAC, 0x79BE667E } };
static const fe_t GY = { { 0xFB10D4B8, 0x9C47D08F, 0xA6855419, 0xFD17B448, 0x0E1108A8, 0x5DA4FBFC, 0x26A3C465, 0x483ADA77 } };

// ---------------------------------------------------------------- affine points, slow path (tables, the centre)

typedef struct { fe_t x, y; bool inf; } gpt_t;

static void g_dbl(gpt_t *r, const gpt_t *p) {
    if (p->inf || fe_is_zero(&p->y)) { r->inf = true; return; }
    fe_t l, t, x3, y3;
    fe_sqr(&t, &p->x); fe_add(&l, &t, &t); fe_add(&l, &l, &t);           // 3x^2
    fe_add(&t, &p->y, &p->y); fe_inv(&t, &t); fe_mul(&l, &l, &t);         // / 2y
    fe_sqr(&x3, &l); fe_sub(&x3, &x3, &p->x); fe_sub(&x3, &x3, &p->x);
    fe_sub(&t, &p->x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &p->y);
    r->x = x3; r->y = y3; r->inf = false;
}
static void g_add(gpt_t *r, const gpt_t *p, const gpt_t *q) {
    if (p->inf) { *r = *q; return; }
    if (q->inf) { *r = *p; return; }
    if (fe_eq(&p->x, &q->x)) { if (fe_eq(&p->y, &q->y)) g_dbl(r, p); else r->inf = true; return; }
    fe_t l, t, x3, y3;
    fe_sub(&t, &q->x, &p->x); fe_inv(&t, &t);
    fe_sub(&l, &q->y, &p->y); fe_mul(&l, &l, &t);
    fe_sqr(&x3, &l); fe_sub(&x3, &x3, &p->x); fe_sub(&x3, &x3, &q->x);
    fe_sub(&t, &p->x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &p->y);
    r->x = x3; r->y = y3; r->inf = false;
}

// kG in Jacobian coordinates (one inversion at the end): the start of every block of a walk
typedef struct { fe_t x, y, z; bool inf; } jpt_t;
static void j_dbl(jpt_t *p) {
    if (p->inf) return;
    fe_t a, b, c, d, e, f, t;
    fe_sqr(&a, &p->x); fe_sqr(&b, &p->y); fe_sqr(&c, &b);
    fe_add(&t, &p->x, &b); fe_sqr(&t, &t); fe_sub(&t, &t, &a); fe_sub(&t, &t, &c); fe_add(&d, &t, &t);
    fe_add(&e, &a, &a); fe_add(&e, &e, &a); fe_sqr(&f, &e);
    fe_mul(&p->z, &p->y, &p->z); fe_add(&p->z, &p->z, &p->z);
    fe_sub(&p->x, &f, &d); fe_sub(&p->x, &p->x, &d);
    fe_sub(&t, &d, &p->x); fe_mul(&t, &e, &t);
    fe_add(&c, &c, &c); fe_add(&c, &c, &c); fe_add(&c, &c, &c);
    fe_sub(&p->y, &t, &c);
}
static void j_add_g(jpt_t *p, const fe_t *qx, const fe_t *qy) {   // p += (qx, qy) affine
    if (p->inf) { p->x = *qx; p->y = *qy; memset(&p->z, 0, sizeof p->z); p->z.v[0] = 1; p->inf = false; return; }
    fe_t zz, u2, s2, h, hh, i, j, r, v, t;
    fe_sqr(&zz, &p->z); fe_mul(&u2, qx, &zz); fe_mul(&s2, qy, &p->z); fe_mul(&s2, &s2, &zz);
    fe_sub(&h, &u2, &p->x); fe_sub(&r, &s2, &p->y);
    if (fe_is_zero(&h)) { if (fe_is_zero(&r)) j_dbl(p); else p->inf = true; return; }
    fe_add(&r, &r, &r);
    fe_sqr(&hh, &h); fe_add(&i, &hh, &hh); fe_add(&i, &i, &i); fe_mul(&j, &h, &i); fe_mul(&v, &p->x, &i);
    fe_add(&t, &p->z, &h); fe_sqr(&t, &t); fe_sub(&t, &t, &zz); fe_sub(&p->z, &t, &hh);
    fe_sqr(&p->x, &r); fe_sub(&p->x, &p->x, &j); fe_sub(&p->x, &p->x, &v); fe_sub(&p->x, &p->x, &v);
    fe_sub(&t, &v, &p->x); fe_mul(&t, &r, &t); fe_mul(&j, &p->y, &j); fe_add(&j, &j, &j); fe_sub(&p->y, &t, &j);
}
void pz_mul_g(ge_t *r, const uint32_t k[8]) {
    jpt_t acc = { .inf = true };
    for (int i = 255; i >= 0; i--) {
        j_dbl(&acc);
        if (k[i >> 5] >> (i & 31) & 1) j_add_g(&acc, &GX, &GY);
    }
    fe_t zi, z2; fe_inv(&zi, &acc.z); fe_sqr(&z2, &zi);
    fe_mul(&r->x, &acc.x, &z2); fe_mul(&z2, &z2, &zi); fe_mul(&r->y, &acc.y, &z2);
}

void pz_tables_init(pz_tables_t *t) {
    gpt_t g = { GX, GY, false }, p = g;
    for (int i = 0; i < PZ_K; i++) { t->tbl[i].x = p.x; t->tbl[i].y = p.y; g_add(&p, &p, &g); }
    // p = (K+1)G now; the jump is (2K+1)G = KG + (K+1)G
    gpt_t k = { t->tbl[PZ_K - 1].x, t->tbl[PZ_K - 1].y, false };
    g_add(&p, &p, &k);
    t->jump.x = p.x; t->jump.y = p.y;
    t->ntargets = 0;
    memset(t->bitmap, 0, sizeof t->bitmap);
}

void pz_targets_set(pz_tables_t *t, const uint8_t (*h160)[20], int n) {
    if (n > PZ_MAX_TARGETS) n = PZ_MAX_TARGETS;
    memset(t->bitmap, 0, sizeof t->bitmap);
    for (int i = 0; i < n; i++) {
        memcpy(t->targets[i], h160[i], 20);
        const unsigned b = h160[i][0] | h160[i][1] << 8;
        t->bitmap[b >> 3] |= 1 << (b & 7);
    }
    t->ntargets = n;
}

#endif

// ---------------------------------------------------------------- hash160 of a compressed public key

// SHA-256 of the 33-byte key: one block from the IV, its words 9..14 zero and word 15 the length (264), so the first
// schedule words fold; everything unrolled (constant indices, no tables)
static const uint32_t SK[64] = {
0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
#define BS0(x) (ROR(x, 2) ^ ROR(x, 13) ^ ROR(x, 22))
#define BS1(x) (ROR(x, 6) ^ ROR(x, 11) ^ ROR(x, 25))
#define SS0(x) (ROR(x, 7) ^ ROR(x, 18) ^ ((x) >> 3))
#define SS1(x) (ROR(x, 17) ^ ROR(x, 19) ^ ((x) >> 10))
#define SR(a, b, c, d, e, f, g, h, i) { uint32_t t1 = h + BS1(e) + (g ^ (e & (f ^ g))) + SK[i] + W[(i) & 15]; d += t1; h = t1 + BS0(a) + ((a & b) | (c & (a | b))); }
#define SW(i) W[(i) & 15] += SS1(W[((i) - 2) & 15]) + W[((i) - 7) & 15] + SS0(W[((i) - 15) & 15]);
#define SR8(i) SR(a,b,c,d,e,f,g,h,i) SR(h,a,b,c,d,e,f,g,i+1) SR(g,h,a,b,c,d,e,f,i+2) SR(f,g,h,a,b,c,d,e,i+3) \
               SR(e,f,g,h,a,b,c,d,i+4) SR(d,e,f,g,h,a,b,c,i+5) SR(c,d,e,f,g,h,a,b,i+6) SR(b,c,d,e,f,g,h,a,i+7)
#define SW8(i) SW(i) SW(i+1) SW(i+2) SW(i+3) SW(i+4) SW(i+5) SW(i+6) SW(i+7)
static inline __attribute__((always_inline)) void sha256_33(uint32_t W[16], uint32_t st[8]) {
    uint32_t a = 0x6a09e667, b = 0xbb67ae85, c = 0x3c6ef372, d = 0xa54ff53a, e = 0x510e527f, f = 0x9b05688c, g = 0x1f83d9ab, h = 0x5be0cd19;
    SR8(0) SR8(8)
    SW8(16) SR8(16) SW8(24) SR8(24) SW8(32) SR8(32) SW8(40) SR8(40) SW8(48) SR8(48) SW8(56) SR8(56)
    st[0] = 0x6a09e667 + a; st[1] = 0xbb67ae85 + b; st[2] = 0x3c6ef372 + c; st[3] = 0xa54ff53a + d;
    st[4] = 0x510e527f + e; st[5] = 0x9b05688c + f; st[6] = 0x1f83d9ab + g; st[7] = 0x5be0cd19 + h;
}

// RIPEMD-160 of one 32-byte message (one block: words 8..15 the padding), unrolled
#define ROL(x, n) (((x) << (n)) | ((x) >> (32 - (n))))
static const uint8_t RL[80] = { 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15, 7,4,13,1,10,6,15,3,12,0,9,5,2,14,11,8,
    3,10,14,4,9,15,8,1,2,7,0,6,13,11,5,12, 1,9,11,10,0,8,12,4,13,3,7,15,14,5,6,2, 4,0,5,9,7,12,2,10,14,1,3,8,11,6,15,13 };
static const uint8_t RR[80] = { 5,14,7,0,9,2,11,4,13,6,15,8,1,10,3,12, 6,11,3,7,0,13,5,10,14,15,8,12,4,9,1,2,
    15,5,1,3,7,14,6,9,11,8,12,2,10,0,4,13, 8,6,4,1,3,11,15,0,5,12,2,13,9,7,10,14, 12,15,10,4,1,5,8,7,6,2,13,14,0,3,9,11 };
static const uint8_t SL[80] = { 11,14,15,12,5,8,7,9,11,13,14,15,6,7,9,8, 7,6,8,13,11,9,7,15,7,12,15,9,11,7,13,12,
    11,13,6,7,14,9,13,15,14,8,13,6,5,12,7,5, 11,12,14,15,14,15,9,8,9,14,5,6,8,6,5,12, 9,15,5,11,6,8,13,12,5,12,13,14,11,8,5,6 };
static const uint8_t SR_[80] = { 8,9,9,11,13,15,15,5,7,7,8,11,14,14,12,6, 9,13,15,7,12,8,9,11,7,7,12,7,6,15,13,11,
    9,7,15,11,8,6,6,14,12,13,5,14,13,13,7,5, 15,5,8,11,14,14,6,14,6,9,12,9,12,5,15,8, 8,5,12,9,12,5,14,6,8,13,6,5,15,13,11,11 };
#define F1(x, y, z) ((x) ^ (y) ^ (z))
#define F2(x, y, z) ((z) ^ ((x) & ((y) ^ (z))))
#define F3(x, y, z) (((x) | ~(y)) ^ (z))
#define F4(x, y, z) ((y) ^ ((z) & ((x) ^ (y))))
#define F5(x, y, z) ((x) ^ ((y) | ~(z)))
// one step of each line, no renaming moves: the caller rotates the arguments; n the step (all constant once unrolled)
#define FL(n, x, y, z) ((n) < 16 ? F1(x, y, z) : (n) < 32 ? F2(x, y, z) : (n) < 48 ? F3(x, y, z) : (n) < 64 ? F4(x, y, z) : F5(x, y, z))
#define FR(n, x, y, z) ((n) < 16 ? F5(x, y, z) : (n) < 32 ? F4(x, y, z) : (n) < 48 ? F3(x, y, z) : (n) < 64 ? F2(x, y, z) : F1(x, y, z))
#define KL(n) ((n) < 16 ? 0u : (n) < 32 ? 0x5A827999u : (n) < 48 ? 0x6ED9EBA1u : (n) < 64 ? 0x8F1BBCDCu : 0xA953FD4Eu)
#define KR(n) ((n) < 16 ? 0x50A28BE6u : (n) < 32 ? 0x5C4DD124u : (n) < 48 ? 0x6D703EF3u : (n) < 64 ? 0x7A6D76E9u : 0u)
#define SL_(a, b, c, d, e, n) a = ROL(a + FL(n, b, c, d) + m[RL[n]] + KL(n), SL[n]) + e; c = ROL(c, 10);
#define SR_S(a, b, c, d, e, n) a = ROL(a + FR(n, b, c, d) + m[RR[n]] + KR(n), SR_[n]) + e; c = ROL(c, 10);
#define L5(n) SL_(al, bl, cl, dl, el, n) SL_(el, al, bl, cl, dl, n + 1) SL_(dl, el, al, bl, cl, n + 2) SL_(cl, dl, el, al, bl, n + 3) SL_(bl, cl, dl, el, al, n + 4)
#define R5(n) SR_S(ar, br, cr, dr, er, n) SR_S(er, ar, br, cr, dr, n + 1) SR_S(dr, er, ar, br, cr, n + 2) SR_S(cr, dr, er, ar, br, n + 3) SR_S(br, cr, dr, er, ar, n + 4)
static inline __attribute__((always_inline)) void rmd160_32(const uint32_t m8[8], uint32_t h[5]) {
    const uint32_t m[16] = { m8[0], m8[1], m8[2], m8[3], m8[4], m8[5], m8[6], m8[7], 0x80, 0, 0, 0, 0, 0, 256, 0 };
    uint32_t al = 0x67452301, bl = 0xEFCDAB89, cl = 0x98BADCFE, dl = 0x10325476, el = 0xC3D2E1F0;
    uint32_t ar = al, br = bl, cr = cl, dr = dl, er = el;
    // 80 steps a line in groups of 5 (the argument rotation repeats every 5 steps)
    L5(0) L5(5) L5(10) L5(15) L5(20) L5(25) L5(30) L5(35) L5(40) L5(45) L5(50) L5(55) L5(60) L5(65) L5(70) L5(75)
    R5(0) R5(5) R5(10) R5(15) R5(20) R5(25) R5(30) R5(35) R5(40) R5(45) R5(50) R5(55) R5(60) R5(65) R5(70) R5(75)
    const uint32_t t = 0xEFCDAB89 + cl + dr; h[1] = 0x98BADCFE + dl + er; h[2] = 0x10325476 + el + ar; h[3] = 0xC3D2E1F0 + al + br; h[4] = 0x67452301 + bl + cr; h[0] = t;
}

#if defined(__XTENSA__) && defined(ESP_PLATFORM)
#define PZ_XT 1
void pz_sha33(const uint32_t w[9], uint32_t out[8]);   // pz_xt.S (tools/gen_pz_xt.py)
#else
#define PZ_XT 0
#endif
// one copy of the unrolled block (~7 KB of code), called from both hash paths: the walk's code must fit the instruction cache
#if PZ_XT && (CONFIG_PZ_CORE1_COPY || CONFIG_PZ_S3_IRAM)
void pz_rmd32(const uint32_t m[8], uint32_t h[5]);     // pz_xt.S: ~1,750 cycles against this C's ~2,270
#define RMD(m, h) pz_rmd32(m, h)
#else
static HOT __attribute__((noinline)) void rmd_block(const uint32_t m[8], uint32_t h[5]) { rmd160_32(m, h); }
#define RMD(m, h) rmd_block(m, h)
#endif
static inline uint32_t bswap(uint32_t x) { return __builtin_bswap32(x); }

// ---------------------------------------------------------------- the SHA engine for the SHA-256 block
// One block from the IV on the chip's SHA engine, ~300 cycles against ~2,800 in software. The two cores take turns: a
// spin lock, held with interrupts off for one block only, so the other core waits at most that long (cheaper than its
// software fallback). Used once pz_hw_init has checked it against the software
#if defined(ESP_PLATFORM)
#define PZ_HW 1
#include "sdkconfig.h"
#include "esp_cpu.h"
#include "freertos/FreeRTOS.h"
#include "soc/hwcrypto_reg.h"
#if CONFIG_IDF_TARGET_ESP32
#include "soc/dport_access.h"
#include "esp_private/periph_ctrl.h"
#include "soc/periph_defs.h"
#else
#include "hwsha.h"
#if !defined(SHA_H_BASE) && defined(SHA_2_SM_3_H_MEM)   // the S31 (IDF 6.1)
#define SHA_H_BASE SHA_2_SM_3_H_MEM
#define SHA_TEXT_BASE SHA_2_SM_3_M_MEM
#endif
#ifndef SHA_H_BASE   // the C6: IDF 5.3 names them SHA_H_MEM / SHA_M_MEM
#define SHA_H_BASE SHA_H_MEM
#define SHA_TEXT_BASE SHA_M_MEM
#endif
#endif
#if PZ_B
extern volatile uint32_t pz_hw_lock;
extern volatile int pz_hw_on;
#else
volatile uint32_t pz_hw_lock;             // both copies of the walk
volatile int pz_hw_on;
#endif
#if CONFIG_IDF_TARGET_ESP32
#include "xt_utils.h"
#define PZ_SHA_WAIT 68                // cycles from START to the first BUSY poll (its read lands ~20 later)
// A DPORT register read with interrupts off. Where the chip needs IDF's workaround (two cores, revision below 2) an APB
// register is read right before it, as esp_dport_access_sequence_reg_read does, without the call
static inline __attribute__((always_inline)) uint32_t dport_rd(uint32_t reg) {
#if defined(CONFIG_ESP_SYSTEM_SINGLE_CORE_MODE) || !SOC_DPORT_WORKAROUND
    return _DPORT_REG_READ(reg);
#else
    uint32_t apb;
    __asm__ __volatile__("l32i %[APB], %[A], 0\n\tl32i %[REG], %[REG], 0" : [APB]"=&a"(apb), [REG]"+a"(reg) : [A]"a"(0x3ff40078) : "memory");
    return reg;
#endif
}
// TEXT words 9..15 of every key's block (zeros and the length): the engine reads TEXT and writes back only the digest
// (words 0..7, at LOAD), so they are written once, and again at the start of every walk
static void hw_prime(void) {
    const UBaseType_t irq = portSET_INTERRUPT_MASK_FROM_ISR();   // DPORT_INTERRUPT_DISABLE is empty on revision 3 builds
    DPORT_INTERRUPT_DISABLE();
    while (!xt_utils_compare_and_set(&pz_hw_lock, 0, 1)) { }
    volatile uint32_t *t = (volatile uint32_t *)SHA_TEXT_BASE;
    for (int i = 9; i < 15; i++) t[i] = 0;
    t[15] = 264;
    pz_hw_lock = 0;
    DPORT_INTERRUPT_RESTORE();
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}
// the block of the compressed key (x's limbs X, the parity) on the classic ESP32: TEXT holds the words as values, the
// digest comes back there after LOAD. m = the digest's words byte-swapped (RIPEMD-160's message)
static inline __attribute__((always_inline)) void hw_sha33x(const uint32_t *X, bool odd, uint32_t m[8]) {
    const uint32_t w0 = (odd ? 0x03000000u : 0x02000000u) | X[7] >> 8, w1 = X[7] << 24 | X[6] >> 8, w2 = X[6] << 24 | X[5] >> 8,
        w3 = X[5] << 24 | X[4] >> 8, w4 = X[4] << 24 | X[3] >> 8, w5 = X[3] << 24 | X[2] >> 8, w6 = X[2] << 24 | X[1] >> 8,
        w7 = X[1] << 24 | X[0] >> 8, w8 = X[0] << 24 | 0x00800000u;
    volatile uint32_t *t = (volatile uint32_t *)SHA_TEXT_BASE;
    // interrupts masked while the engine is held: no wait cut short by one, no core left spinning on a preempted holder
    const UBaseType_t irq = portSET_INTERRUPT_MASK_FROM_ISR();
    DPORT_INTERRUPT_DISABLE();
    while (!xt_utils_compare_and_set(&pz_hw_lock, 0, 1)) { }
    t[0] = w0; t[1] = w1; t[2] = w2; t[3] = w3; t[4] = w4; t[5] = w5; t[6] = w6; t[7] = w7; t[8] = w8;
    // The block takes the engine ~80 cycles, and BUSY reads 1 only from some cycles after START on: the first poll comes
    // when the block is about done (earlier polls are register reads for nothing, a poll right after START reads 0)
    DPORT_REG_WRITE(SHA_256_START_REG, 1);
    const uint32_t s = esp_cpu_get_cycle_count();   // counted from START: a longer wait is safe, a shorter one is not
    while (esp_cpu_get_cycle_count() - s < PZ_SHA_WAIT) { }
    while (dport_rd(SHA_256_BUSY_REG)) { }
    DPORT_REG_WRITE(SHA_256_LOAD_REG, 1);
    while (dport_rd(SHA_256_BUSY_REG)) { }       // never read as 1 after LOAD: the digest's settling time
    for (int i = 0; i < 8; i++) m[i] = __builtin_bswap32(dport_rd(SHA_TEXT_BASE + 4 * i));
    pz_hw_lock = 0;
    DPORT_INTERRUPT_RESTORE();
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}
#else
// m = the digest's words as RIPEMD-160's message (H as read)
static inline __attribute__((always_inline)) void hw_sha33(const uint32_t w[9], uint32_t m[8]) {
    // the S3, C3, C6, P4: TEXT and H as the message's bytes (little-endian loads), words 9..15 written once (pz_hw_init)
    const UBaseType_t irq = portSET_INTERRUPT_MASK_FROM_ISR();
    while (!esp_cpu_compare_and_set(&pz_hw_lock, 0, 1)) { }
    volatile uint32_t *t = (volatile uint32_t *)SHA_TEXT_BASE, *hr = (volatile uint32_t *)SHA_H_BASE;
    for (int i = 0; i < 9; i++) t[i] = __builtin_bswap32(w[i]);
    *(volatile uint32_t *)SHA_START_REG = 1;
    while (*(volatile uint32_t *)SHA_BUSY_REG) { }
    for (int i = 0; i < 8; i++) m[i] = hr[i];
    __sync_synchronize();   // the digest's register reads (I/O: not ordered by the release store alone) done first
    __atomic_store_n(&pz_hw_lock, 0, __ATOMIC_RELEASE);
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}
#endif
#else
#define PZ_HW 0
#endif

// the SHA-256 block in software (no engine, or it failed its check): out of the hot path, from flash
static __attribute__((noinline)) void sw_sha33(uint32_t w[16], uint32_t st[8]) {
    w[9] = w[10] = w[11] = w[12] = w[13] = w[14] = 0; w[15] = 33 * 8;
#if PZ_XT
    pz_sha33(w, st);
#else
    sha256_33(w, st);
#endif
    for (int i = 0; i < 8; i++) st[i] = bswap(st[i]);
}

// hash160 as five little-endian words (byte i of the hash160 = byte i of this array); hw: the engine may be used
static HOT void h160_words(const fe_t *x, bool odd, uint32_t h[5], bool hw) {
    uint32_t w[16], st[8];
    const uint32_t *X = x->v;                     // big-endian word j of x is X[7 - j]
#if PZ_HW && CONFIG_IDF_TARGET_ESP32
    if (hw && pz_hw_on) { hw_sha33x(X, odd, st); RMD(st, h); return; }
#endif
    w[0] = (odd ? 0x03000000u : 0x02000000u) | X[7] >> 8;
    for (int i = 1; i < 8; i++) w[i] = X[8 - i] << 24 | X[7 - i] >> 8;
    w[8] = X[0] << 24 | 0x00800000u;
#if PZ_HW && !CONFIG_IDF_TARGET_ESP32
    if (hw && pz_hw_on) hw_sha33(w, st); else
#else
    (void)hw;
#endif
    sw_sha33(w, st);
    RMD(st, h);
}

#if PZ_HW && !CONFIG_IDF_TARGET_ESP32
#define PZ_PAIR 1
// The message's TEXT words (its bytes as little-endian loads) straight from x's limbs X: TEXT[0] = prefix | b(X7),
// TEXT[i] = X[8-i] & 0xFF | b(X[7-i]) (i = 1..7), TEXT[8] = X0 & 0xFF | 0x80 << 8, where b(v) = bytes 3, 2, 1 of v into
// bytes 1, 2, 3 = (v rotated by 16) & 0xFF00FF00 | v & 0x00FF0000 (RV32 without Zbb has no byte swap: 6 instructions)
#define PZ_TB(v) ((((v) >> 16 | (v) << 16) & 0xFF00FF00u) | ((v) & 0x00FF0000u))
// Two keys' blocks for one hold of the engine. On the P4 a register access is ~24 cycles and stalls nothing until a load or
// store to RAM (a store is posted): each word is worked out from the limbs held in registers while the store before it
// drains, so the byte order costs nothing. The engine takes TEXT in when a block starts, so the second key's words go in
// while the first block runs (as the miner's loop does, hwsha.c). One lock (~110 cycles) for both. ma, mb: the digests
// as RIPEMD-160's message (H as read)
static inline __attribute__((always_inline)) void hw_sha33_pair(const fe_t *xa, bool oa, const fe_t *xb, bool ob, uint32_t ma[8], uint32_t mb[8]) {
    const uint32_t *A = xa->v, *B = xb->v;
    const uint32_t a0 = A[0], a1 = A[1], a2 = A[2], a3 = A[3], a4 = A[4], a5 = A[5], a6 = A[6], a7 = A[7];
    const uint32_t b0 = B[0], b1 = B[1], b2 = B[2], b3 = B[3], b4 = B[4], b5 = B[5], b6 = B[6], b7 = B[7];
    const uint32_t pa = oa ? 3u : 2u, pb = ob ? 3u : 2u;
    volatile uint32_t *t = (volatile uint32_t *)SHA_TEXT_BASE, *hr = (volatile uint32_t *)SHA_H_BASE;
    const UBaseType_t irq = portSET_INTERRUPT_MASK_FROM_ISR();
    while (!esp_cpu_compare_and_set(&pz_hw_lock, 0, 1)) { }
    t[0] = pa | PZ_TB(a7); t[1] = (a7 & 0xFF) | PZ_TB(a6); t[2] = (a6 & 0xFF) | PZ_TB(a5); t[3] = (a5 & 0xFF) | PZ_TB(a4);
    t[4] = (a4 & 0xFF) | PZ_TB(a3); t[5] = (a3 & 0xFF) | PZ_TB(a2); t[6] = (a2 & 0xFF) | PZ_TB(a1); t[7] = (a1 & 0xFF) | PZ_TB(a0);
    t[8] = (a0 & 0xFF) | 0x8000u;
    *(volatile uint32_t *)SHA_START_REG = 1;
    t[0] = pb | PZ_TB(b7); t[1] = (b7 & 0xFF) | PZ_TB(b6); t[2] = (b6 & 0xFF) | PZ_TB(b5); t[3] = (b5 & 0xFF) | PZ_TB(b4);
    t[4] = (b4 & 0xFF) | PZ_TB(b3); t[5] = (b3 & 0xFF) | PZ_TB(b2); t[6] = (b2 & 0xFF) | PZ_TB(b1); t[7] = (b1 & 0xFF) | PZ_TB(b0);
    t[8] = (b0 & 0xFF) | 0x8000u;
    while (*(volatile uint32_t *)SHA_BUSY_REG) { }
    for (int i = 0; i < 8; i++) ma[i] = hr[i];
    *(volatile uint32_t *)SHA_START_REG = 1;
    while (*(volatile uint32_t *)SHA_BUSY_REG) { }
    for (int i = 0; i < 8; i++) mb[i] = hr[i];
    __sync_synchronize();   // as in hw_sha33: the register reads before the lock's release
    __atomic_store_n(&pz_hw_lock, 0, __ATOMIC_RELEASE);
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}
#else
#define PZ_PAIR 0
#endif
// two keys' hash160s (the walk's P - Q and P + Q); hw: the engine may be used
static HOT void h160_pair(const fe_t *xa, bool oa, const fe_t *xb, bool ob, uint32_t ha[5], uint32_t hb[5], bool hw) {
#if PZ_PAIR
    if (hw && pz_hw_on) {
        uint32_t ma[8], mb[8];
        hw_sha33_pair(xa, oa, xb, ob, ma, mb);
        RMD(ma, ha); RMD(mb, hb);
        return;
    }
#endif
    h160_words(xa, oa, ha, hw); h160_words(xb, ob, hb, hw);
}

#if !PZ_B
void pz_hw_off(void) {
#if PZ_HW
    pz_hw_on = 0;
#endif
}

bool pz_hw_init(void) {
#if PZ_HW
#if CONFIG_IDF_TARGET_ESP32
    periph_module_enable(PERIPH_SHA_MODULE);
    hw_prime();
#else
    hwsha_init();
    volatile uint32_t *t = (volatile uint32_t *)SHA_TEXT_BASE;
    for (int i = 9; i < 15; i++) t[i] = 0;
    t[15] = __builtin_bswap32(264);
#endif
    // the engine against the software on keys of every shape; off for good at the first difference
    uint32_t x = 0x9E3779B9;
    pz_hw_on = 1;
    for (int n = 0; n < 64 && pz_hw_on; n++) {
        fe_t k; for (int i = 0; i < 8; i++) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; k.v[i] = n < 8 ? (n & 1 ? 0xFFFFFFFFu : 0) ^ x * (n >> 1) : x; }
        uint32_t a[5], b[5], c[5], d[5];
        h160_words(&k, n & 1, a, true); h160_words(&k, n & 1, b, false);
        if (memcmp(a, b, 20)) pz_hw_on = 0;
        // the pair path: this key and its neighbour with the other parity, against the software one by one
        fe_t k2 = k; k2.v[0] ^= 0x5A5A5A5Au;
        h160_pair(&k, n & 1, &k2, !(n & 1), a, c, true); h160_words(&k2, !(n & 1), d, false);
        if (memcmp(a, b, 20) || memcmp(c, d, 20)) pz_hw_on = 0;
    }
    return pz_hw_on;
#else
    return false;
#endif
}

void pz_hash160(const fe_t *x, bool odd, uint8_t out[20]) {
    uint32_t h[5]; h160_words(x, odd, h, false);
    memcpy(out, h, 20);                           // little-endian core: the words' bytes in order
}

// ---------------------------------------------------------------- the walk

#endif

static void sc_add(uint32_t r[8], const uint32_t a[8], uint32_t v) { uint64_t c = v; for (int i = 0; i < 8; i++) { c += a[i]; r[i] = (uint32_t)c; c >>= 32; } }
static void sc_sub(uint32_t r[8], const uint32_t a[8], uint32_t v) { int64_t c = -(int64_t)v; for (int i = 0; i < 8; i++) { c += a[i]; r[i] = (uint32_t)c; c >>= 32; } }

static inline HOT void hits(const pz_walk_t *w, const uint32_t h[5], const uint32_t c[8], int off) {
    pz_bprx_t *bp = w->bp;
    // BPRX: the hash's first 12 bits (its bytes are h's in memory order: byte 0 is h[0]'s low byte)
    if (bp && (((h[0] & 0xFF) << 4) | ((h[0] >> 12) & 0xF)) == bp->prefix) {
        const uint32_t idx = (c[0] + (uint32_t)off - bp->base_lo) >> 16;   // a slice is under 2^32 keys: the low words do
        if (idx < bp->nchunks) { bp->n[idx]++; for (int i = 0; i < 5; i++) bp->x[idx][i] ^= h[i]; }
    }
    const unsigned b = h[0] & 0xFFFF;
    if (!(w->t->bitmap[b >> 3] >> (b & 7) & 1)) return;
    for (int i = 0; i < w->t->ntargets; i++)
        if (!memcmp(w->t->targets[i], h, 20)) {
            uint32_t k[8];
            if (off >= 0) sc_add(k, c, off); else sc_sub(k, c, -off);
            w->hit(w->arg, k, i);
        }
}
static inline HOT void check(const pz_walk_t *w, const fe_t *x, bool odd, const uint32_t c[8], int off) {
    uint32_t h[5];
    h160_words(x, odd, h, true);
    hits(w, h, c, off);
}
static inline HOT void check2(const pz_walk_t *w, const fe_t *xa, bool oa, int offa, const fe_t *xb, bool ob, int offb, const uint32_t c[8]) {
    uint32_t ha[5], hb[5];
    h160_pair(xa, oa, xb, ob, ha, hb, true);
    hits(w, ha, c, offa); hits(w, hb, c, offb);
}

// the parity of (m - y) mod p for m, y < p: p is odd, so a borrow flips it (the walk needs no more of a point's y)
static inline __attribute__((always_inline)) bool odd_diff(const fe_t *m, const fe_t *y) {
    int i = 7; while (i > 0 && m->v[i] == y->v[i]) i--;
    return ((m->v[0] ^ y->v[0]) & 1) ^ (m->v[i] < y->v[i]);
}

#if defined(ESP_PLATFORM) && CONFIG_PZ_CORE1_COPY
// The classic ESP32's two cores stall each other when both run code from the same 16 KB block of IRAM (~15% a key):
// core 1 walks in a second copy of the hot code (pz_core1.c: this file again; pz_xt.S: the field and RIPEMD-160 twice)
uint32_t pz_walk_b(const pz_walk_t *w, const uint32_t from[8], uint32_t count);
#if PZ_B
#define pz_walk pz_walk_b
#else
static uint32_t pz_walk_a(const pz_walk_t *w, const uint32_t from[8], uint32_t count);
uint32_t pz_walk(const pz_walk_t *w, const uint32_t from[8], uint32_t count) { return (esp_cpu_get_core_id() ? pz_walk_b : pz_walk_a)(w, from, count); }
#define pz_walk pz_walk_a
#endif
#endif
HOT uint32_t pz_walk(const pz_walk_t *w, const uint32_t from[8], uint32_t count) {
    const pz_tables_t *T = w->t;
    const ge_t *TB = w->tbl ? w->tbl : T->tbl, *JP = w->tbl ? &w->tbl[PZ_K] : &T->jump;
    fe_t *inv = w->scratch;                       // K + 1: the products, then the inverses
#if PZ_KEEP_DD
    fe_t *dd = inv + PZ_K + 1;                    // K + 1: the x differences, kept for the way back
#endif
    uint32_t c[8];
#if PZ_HW && CONFIG_IDF_TARGET_ESP32
    if (pz_hw_on) hw_prime();
#endif
    sc_add(c, from, PZ_K);                        // the first centre: keys from .. from + 2K
    ge_t P;
    pz_mul_g(&P, c);
    uint32_t done = 0;
    while (done < count) {
        if (*w->stop) break;
        // the x differences of the batch, multiplied up: inv[i] = d0 * .. * di
        fe_t acc;
#if PZ_KEEP_DD
        fe_sub(&dd[0], &TB[0].x, &P.x); inv[0] = dd[0];
        for (int i = 1; i < PZ_K; i++) { fe_sub(&dd[i], &TB[i].x, &P.x); fe_mul(&inv[i], &inv[i - 1], &dd[i]); }
        fe_sub(&dd[PZ_K], &JP->x, &P.x); fe_mul(&inv[PZ_K], &inv[PZ_K - 1], &dd[PZ_K]);
        // one inversion, then walked back: inv[i] = 1/di
        fe_inv(&acc, &inv[PZ_K]);
        for (int i = PZ_K; i > 0; i--) {
            fe_mul(&inv[i], &acc, &inv[i - 1]);
            fe_mul(&acc, &acc, &dd[i]);
        }
#else
        fe_t d;
        fe_sub(&acc, &TB[0].x, &P.x); inv[0] = acc;
        for (int i = 1; i < PZ_K; i++) { fe_sub(&d, &TB[i].x, &P.x); fe_mul(&acc, &acc, &d); inv[i] = acc; }
        fe_sub(&d, &JP->x, &P.x); fe_mul(&acc, &acc, &d); inv[PZ_K] = acc;
        // one inversion, then walked back: inv[i] = 1/di (the differences computed again)
        fe_inv(&acc, &acc);
        for (int i = PZ_K; i > 0; i--) {
            if (i == PZ_K) fe_sub(&d, &JP->x, &P.x); else fe_sub(&d, &TB[i].x, &P.x);
            fe_mul(&inv[i], &acc, &inv[i - 1]);
            fe_mul(&acc, &acc, &d);
        }
#endif
        inv[0] = acc;
        // the keys c - K .. c + K that are inside [from, from + count)
        const uint32_t left = count - done;       // keys from c - K on
        const int hi = left >= PZ_GROUP ? PZ_K : (int)left - PZ_K - 1;   // c + i for i <= hi (may be < 0)
        if (left > PZ_K) check(w, &P.x, P.y.v[0] & 1, c, 0);
        fe_t l, x3, y3, t, xs, xa, ya;
        for (int i = 0; i < PZ_K; i++) {
            const ge_t *Q = &TB[i];
            fe_add(&xs, &P.x, &Q->x);             // x3 = l^2 - (P.x + Q.x) for both
            // P - Q: the key c - (i+1), always inside (the range starts at c - K). Its slope is -(Q.y + P.y) / (Q.x - P.x):
            // with l = (Q.y + P.y) / (Q.x - P.x) instead, x3 = l^2 - xs and y3 = l (x3 - P.x) - P.y (only its parity is used)
            fe_add(&l, &Q->y, &P.y); fe_mul(&l, &l, &inv[i]);
            fe_sqr(&xa, &l); fe_sub(&xa, &xa, &xs);
            fe_sub(&t, &xa, &P.x); fe_mul(&ya, &l, &t); const bool oa = odd_diff(&ya, &P.y);
            const bool in_a = (uint32_t)(PZ_K - i - 1) < left;
            if (i < hi) {
                // P + Q: the key c + (i+1)
                fe_sub(&l, &Q->y, &P.y); fe_mul(&l, &l, &inv[i]);
                fe_sqr(&x3, &l); fe_sub(&x3, &x3, &xs);
                fe_sub(&t, &P.x, &x3); fe_mul(&y3, &l, &t); const bool ob = odd_diff(&y3, &P.y);
                if (in_a) check2(w, &xa, oa, -(i + 1), &x3, ob, i + 1, c);
                else check(w, &x3, ob, c, i + 1);
            } else if (in_a) check(w, &xa, oa, c, -(i + 1));
        }
        done += left >= PZ_GROUP ? PZ_GROUP : left;
        *w->done = done;
        if (done >= count) break;
        // the next centre: P + (2K+1)G
        fe_sub(&l, &JP->y, &P.y); fe_mul(&l, &l, &inv[PZ_K]);
        fe_sqr(&x3, &l); fe_sub(&x3, &x3, &P.x); fe_sub(&x3, &x3, &JP->x);
        fe_sub(&t, &P.x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &P.y);
        P.x = x3; P.y = y3;
        sc_add(c, c, PZ_GROUP);
    }
    return done;
}

#if !PZ_B
#undef pz_walk
// one copy of the walk by number (0: core 0's, 1: core 1's where there are two): the self-test checks each
uint32_t pz_walk_copy(const pz_walk_t *w, const uint32_t from[8], uint32_t count, int copy) {
#if defined(ESP_PLATFORM) && CONFIG_PZ_CORE1_COPY
    return (copy ? pz_walk_b : pz_walk_a)(w, from, count);
#else
    (void)copy; return pz_walk(w, from, count);
#endif
}
#endif

#if PZ_BENCH && !PZ_B
// mean cycles of the walk's pieces, interrupts off: mul, sqr, add, sub, inv, hash160 (engine), RIPEMD-160, SHA engine block
void pz_bench_micro(uint32_t out[8]) {
    fe_t a = GX, b = GY, r; uint32_t h[5], m[8] = { 1, 2, 3, 4, 5, 6, 7, 8 }, w[16] = { 0x02000000, 1, 2, 3, 4, 5, 6, 7, 0x00800000 };
#define TM(idx, n, stmt) { uint64_t sum = 0; for (int i_ = 0; i_ < (n); i_++) { const UBaseType_t q = portSET_INTERRUPT_MASK_FROM_ISR(); const uint32_t t0 = esp_cpu_get_cycle_count(); stmt; \
        const uint32_t t = esp_cpu_get_cycle_count() - t0; portCLEAR_INTERRUPT_MASK_FROM_ISR(q); sum += t; } out[idx] = (uint32_t)(sum / (n)); }
    TM(0, 400, fe_mul(&a, &a, &b)) TM(1, 400, fe_sqr(&a, &a)) TM(2, 400, fe_add(&a, &a, &b)) TM(3, 400, fe_sub(&a, &a, &b))
    TM(4, 20, fe_inv(&r, &a)) TM(5, 400, h160_words(&a, true, h, true); a.v[0] ^= h[0]) TM(6, 400, RMD(m, h); m[0] = h[1])

#if CONFIG_IDF_TARGET_ESP32
    (void)w; TM(7, 400, hw_sha33x(a.v, true, m); a.v[1] ^= m[0])
#else
    TM(7, 400, hw_sha33(w, m); w[1] = m[0])
#endif
}
#endif
