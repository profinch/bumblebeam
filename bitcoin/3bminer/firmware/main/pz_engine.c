#include "pz_engine.h"
#include <string.h>
#include "sha256.h"
#ifdef ESP_PLATFORM
#include "esp_attr.h"
#define HOT IRAM_ATTR
#else
#define HOT
#endif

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

// ---------------------------------------------------------------- RIPEMD-160 of one 32-byte message (one block)

#define ROL(x, n) (((x) << (n)) | ((x) >> (32 - (n))))
static const uint8_t RL[80] = { 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15, 7,4,13,1,10,6,15,3,12,0,9,5,2,14,11,8,
    3,10,14,4,9,15,8,1,2,7,0,6,13,11,5,12, 1,9,11,10,0,8,12,4,13,3,7,15,14,5,6,2, 4,0,5,9,7,12,2,10,14,1,3,8,11,6,15,13 };
static const uint8_t RR[80] = { 5,14,7,0,9,2,11,4,13,6,15,8,1,10,3,12, 6,11,3,7,0,13,5,10,14,15,8,12,4,9,1,2,
    15,5,1,3,7,14,6,9,11,8,12,2,10,0,4,13, 8,6,4,1,3,11,15,0,5,12,2,13,9,7,10,14, 12,15,10,4,1,5,8,7,6,2,13,14,0,3,9,11 };
static const uint8_t SL[80] = { 11,14,15,12,5,8,7,9,11,13,14,15,6,7,9,8, 7,6,8,13,11,9,7,15,7,12,15,9,11,7,13,12,
    11,13,6,7,14,9,13,15,14,8,13,6,5,12,7,5, 11,12,14,15,14,15,9,8,9,14,5,6,8,6,5,12, 9,15,5,11,6,8,13,12,5,12,13,14,11,8,5,6 };
static const uint8_t SR[80] = { 8,9,9,11,13,15,15,5,7,7,8,11,14,14,12,6, 9,13,15,7,12,8,9,11,7,7,12,7,6,15,13,11,
    9,7,15,11,8,6,6,14,12,13,5,14,13,13,7,5, 15,5,8,11,14,14,6,14,6,9,12,9,12,5,15,8, 8,5,12,9,12,5,14,6,8,13,6,5,15,13,11,11 };
#define F1(x, y, z) ((x) ^ (y) ^ (z))
#define F2(x, y, z) (((x) & (y)) | (~(x) & (z)))
#define F3(x, y, z) (((x) | ~(y)) ^ (z))
#define F4(x, y, z) (((x) & (z)) | ((y) & ~(z)))
#define F5(x, y, z) ((x) ^ ((y) | ~(z)))
static HOT void rmd160_32(const uint32_t m[16], uint32_t h[5]) {
    uint32_t al = 0x67452301, bl = 0xEFCDAB89, cl = 0x98BADCFE, dl = 0x10325476, el = 0xC3D2E1F0;
    uint32_t ar = al, br = bl, cr = cl, dr = dl, er = el, t;
#define RND(j, fl, kl, fr, kr) \
    t = ROL(al + fl(bl, cl, dl) + m[RL[j]] + kl, SL[j]) + el; al = el; el = dl; dl = ROL(cl, 10); cl = bl; bl = t; \
    t = ROL(ar + fr(br, cr, dr) + m[RR[j]] + kr, SR[j]) + er; ar = er; er = dr; dr = ROL(cr, 10); cr = br; br = t;
    for (int j = 0; j < 16; j++) { RND(j, F1, 0, F5, 0x50A28BE6) }
    for (int j = 16; j < 32; j++) { RND(j, F2, 0x5A827999, F4, 0x5C4DD124) }
    for (int j = 32; j < 48; j++) { RND(j, F3, 0x6ED9EBA1, F3, 0x6D703EF3) }
    for (int j = 48; j < 64; j++) { RND(j, F4, 0x8F1BBCDC, F2, 0x7A6D76E9) }
    for (int j = 64; j < 80; j++) { RND(j, F5, 0xA953FD4E, F1, 0) }
#undef RND
    t = 0xEFCDAB89 + cl + dr; h[1] = 0x98BADCFE + dl + er; h[2] = 0x10325476 + el + ar; h[3] = 0xC3D2E1F0 + al + br; h[4] = 0x67452301 + bl + cr; h[0] = t;
}

static inline uint32_t bswap(uint32_t x) { return __builtin_bswap32(x); }

// hash160 as five little-endian words (byte i of the hash160 = byte i of this array)
static HOT void h160_words(const fe_t *x, bool odd, uint32_t h[5]) {
    uint32_t w[16], st[8];
    const uint32_t *X = x->v;                     // big-endian word j of x is X[7 - j]
    w[0] = (odd ? 0x03000000u : 0x02000000u) | X[7] >> 8;
    for (int i = 1; i < 8; i++) w[i] = X[8 - i] << 24 | X[7 - i] >> 8;
    w[8] = X[0] << 24 | 0x00800000u;
    w[9] = w[10] = w[11] = w[12] = w[13] = w[14] = 0; w[15] = 33 * 8;
    memcpy(st, SHA256_IV, 32);
    sha256_compress(st, w);
    uint32_t m[16];
    for (int i = 0; i < 8; i++) m[i] = bswap(st[i]);
    m[8] = 0x80; m[9] = m[10] = m[11] = m[12] = m[13] = 0; m[14] = 256; m[15] = 0;
    rmd160_32(m, h);
}

void pz_hash160(const fe_t *x, bool odd, uint8_t out[20]) {
    uint32_t h[5]; h160_words(x, odd, h);
    memcpy(out, h, 20);                           // little-endian core: the words' bytes in order
}

// ---------------------------------------------------------------- the walk

static void sc_add(uint32_t r[8], const uint32_t a[8], uint32_t v) { uint64_t c = v; for (int i = 0; i < 8; i++) { c += a[i]; r[i] = (uint32_t)c; c >>= 32; } }
static void sc_sub(uint32_t r[8], const uint32_t a[8], uint32_t v) { int64_t c = -(int64_t)v; for (int i = 0; i < 8; i++) { c += a[i]; r[i] = (uint32_t)c; c >>= 32; } }

static inline HOT void check(const pz_walk_t *w, const fe_t *x, bool odd, const uint32_t c[8], int off) {
    uint32_t h[5];
    h160_words(x, odd, h);
    const unsigned b = h[0] & 0xFFFF;
    if (!(w->t->bitmap[b >> 3] >> (b & 7) & 1)) return;
    for (int i = 0; i < w->t->ntargets; i++)
        if (!memcmp(w->t->targets[i], h, 20)) {
            uint32_t k[8];
            if (off >= 0) sc_add(k, c, off); else sc_sub(k, c, -off);
            w->hit(w->arg, k, i);
        }
}

HOT uint32_t pz_walk(const pz_walk_t *w, const uint32_t from[8], uint32_t count) {
    const pz_tables_t *T = w->t;
    fe_t *inv = w->scratch;                       // K + 1: the products, then the inverses
    uint32_t c[8];
    sc_add(c, from, PZ_K);                        // the first centre: keys from .. from + 2K
    ge_t P;
    pz_mul_g(&P, c);
    uint32_t done = 0;
    while (done < count) {
        if (*w->stop) break;
        // the x differences of the batch, multiplied up: inv[i] = d0 * .. * di
        fe_t d, acc;
        fe_sub(&acc, &T->tbl[0].x, &P.x); inv[0] = acc;
        for (int i = 1; i < PZ_K; i++) { fe_sub(&d, &T->tbl[i].x, &P.x); fe_mul(&acc, &acc, &d); inv[i] = acc; }
        fe_sub(&d, &T->jump.x, &P.x); fe_mul(&acc, &acc, &d); inv[PZ_K] = acc;
        // one inversion, then walked back: inv[i] = 1/di
        fe_inv(&acc, &acc);
        for (int i = PZ_K; i > 0; i--) {
            fe_t di;
            if (i == PZ_K) fe_sub(&di, &T->jump.x, &P.x); else fe_sub(&di, &T->tbl[i].x, &P.x);
            fe_mul(&inv[i], &acc, &inv[i - 1]);
            fe_mul(&acc, &acc, &di);
        }
        inv[0] = acc;
        // the keys c - K .. c + K that are inside [from, from + count)
        const uint32_t left = count - done;       // keys from c - K on
        const int hi = left >= PZ_GROUP ? PZ_K : (int)left - PZ_K - 1;   // c + i for i <= hi (may be < 0)
        if (left > PZ_K) check(w, &P.x, P.y.v[0] & 1, c, 0);
        fe_t l, x3, y3, t;
        for (int i = 0; i < PZ_K; i++) {
            const ge_t *Q = &T->tbl[i];
            // P - Q: the key c - (i+1), always inside (the range starts at c - K)
            fe_add(&l, &Q->y, &P.y); fe_neg(&l, &l); fe_mul(&l, &l, &inv[i]);
            fe_sqr(&x3, &l); fe_sub(&x3, &x3, &P.x); fe_sub(&x3, &x3, &Q->x);
            fe_sub(&t, &P.x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &P.y);
            if ((uint32_t)(PZ_K - i - 1) < left) check(w, &x3, y3.v[0] & 1, c, -(i + 1));
            if (i < hi) {
                // P + Q: the key c + (i+1)
                fe_sub(&l, &Q->y, &P.y); fe_mul(&l, &l, &inv[i]);
                fe_sqr(&x3, &l); fe_sub(&x3, &x3, &P.x); fe_sub(&x3, &x3, &Q->x);
                fe_sub(&t, &P.x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &P.y);
                check(w, &x3, y3.v[0] & 1, c, i + 1);
            }
        }
        done += left >= PZ_GROUP ? PZ_GROUP : left;
        *w->done = done;
        if (done >= count) break;
        // the next centre: P + (2K+1)G
        fe_sub(&l, &T->jump.y, &P.y); fe_mul(&l, &l, &inv[PZ_K]);
        fe_sqr(&x3, &l); fe_sub(&x3, &x3, &P.x); fe_sub(&x3, &x3, &T->jump.x);
        fe_sub(&t, &P.x, &x3); fe_mul(&y3, &l, &t); fe_sub(&y3, &y3, &P.y);
        P.x = x3; P.y = y3;
        sc_add(c, c, PZ_GROUP);
    }
    return done;
}
