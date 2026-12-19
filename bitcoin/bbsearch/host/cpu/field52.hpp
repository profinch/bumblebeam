// The CPU search's fast field: secp256k1's p on five 52-bit limbs in 64-bit words (the last 48 bits), reduced only
// when needed. Each value has a magnitude m: every limb at most m times p's (2m(2^52 - 1) for limbs 0..3 at most):
// additions add magnitudes, a product or square takes inputs of magnitude 8 at most and gives magnitude 1, and
// normalize() gives the one value below p. The scheme of libsecp256k1's 5x52 field (MIT), written here for this
// search; tests/cpu_test.cpp checks it against a bitwise reference and the 4x64 field (field.hpp).
#pragma once
#include <stdint.h>

namespace f52 {

typedef unsigned __int128 u128;

struct Fe { uint64_t n[5]; };

static const uint64_t M52 = 0xFFFFFFFFFFFFFULL, M48 = 0xFFFFFFFFFFFFULL;
static const uint64_t R = 0x1000003D10ULL;              // 2^260 mod p (= 2^256 mod p << 4)
static const uint64_t P0 = 0xFFFFEFFFFFC2FULL, P1 = M52, P4 = M48;

static inline Fe from64(const uint64_t d[4]) {
    Fe r;
    r.n[0] = d[0] & M52;
    r.n[1] = (d[0] >> 52 | d[1] << 12) & M52;
    r.n[2] = (d[1] >> 40 | d[2] << 24) & M52;
    r.n[3] = (d[2] >> 28 | d[3] << 36) & M52;
    r.n[4] = d[3] >> 16;
    return r;
}

// a normalized value's 4 64-bit limbs
static inline void to64(uint64_t d[4], const Fe &a) {
    d[0] = a.n[0] | a.n[1] << 52;
    d[1] = a.n[1] >> 12 | a.n[2] << 40;
    d[2] = a.n[2] >> 24 | a.n[3] << 28;
    d[3] = a.n[3] >> 36 | a.n[4] << 16;
}

static inline void add(Fe &r, const Fe &a, const Fe &b) {
    for (int i = 0; i < 5; i++) r.n[i] = a.n[i] + b.n[i];
}

// r = -a, a of magnitude m at most: (m+1)p - a ... as 2(m+1) times p's limbs minus a's; magnitude m + 1
static inline void neg(Fe &r, const Fe &a, int m) {
    const uint64_t k = 2 * (uint64_t)(m + 1);
    r.n[0] = k * P0 - a.n[0];
    r.n[1] = k * P1 - a.n[1];
    r.n[2] = k * P1 - a.n[2];
    r.n[3] = k * P1 - a.n[3];
    r.n[4] = k * P4 - a.n[4];
}

// the one value below p
static inline void normalize(Fe &r) {
    uint64_t t0 = r.n[0], t1 = r.n[1], t2 = r.n[2], t3 = r.n[3], t4 = r.n[4];
    uint64_t x = t4 >> 48;
    t4 &= M48;
    t0 += x * 0x1000003D1ULL;
    t1 += t0 >> 52; t0 &= M52;
    t2 += t1 >> 52; t1 &= M52; uint64_t m = t1;
    t3 += t2 >> 52; t2 &= M52; m &= t2;
    t4 += t3 >> 52; t3 &= M52; m &= t3;
    x = (t4 >> 48) | ((t4 == M48) & (m == M52) & (t0 >= P0));
    t0 += x * 0x1000003D1ULL;
    t1 += t0 >> 52; t0 &= M52;
    t2 += t1 >> 52; t1 &= M52;
    t3 += t2 >> 52; t2 &= M52;
    t4 += t3 >> 52; t3 &= M52;
    t4 &= M48;
    r.n[0] = t0; r.n[1] = t1; r.n[2] = t2; r.n[3] = t3; r.n[4] = t4;
}

// magnitude 1 (not necessarily below p): the carries moved up, the top folded once
static inline void normalize_weak(Fe &r) {
    uint64_t t0 = r.n[0], t1 = r.n[1], t2 = r.n[2], t3 = r.n[3], t4 = r.n[4];
    const uint64_t x = t4 >> 48;
    t4 &= M48;
    t0 += x * 0x1000003D1ULL;
    t1 += t0 >> 52; t0 &= M52;
    t2 += t1 >> 52; t1 &= M52;
    t3 += t2 >> 52; t2 &= M52;
    t4 += t3 >> 52; t3 &= M52;
    r.n[0] = t0; r.n[1] = t1; r.n[2] = t2; r.n[3] = t3; r.n[4] = t4;
}

static inline void mul(Fe &r, const Fe &A, const Fe &B) {
    const uint64_t a0 = A.n[0], a1 = A.n[1], a2 = A.n[2], a3 = A.n[3], a4 = A.n[4];
    const uint64_t b0 = B.n[0], b1 = B.n[1], b2 = B.n[2], b3 = B.n[3], b4 = B.n[4];
    u128 c, d;
    uint64_t t3, t4, tx, u0;
    d = (u128)a0 * b3 + (u128)a1 * b2 + (u128)a2 * b1 + (u128)a3 * b0;
    c = (u128)a4 * b4;
    d += (u128)R * (uint64_t)c; c >>= 64;
    t3 = (uint64_t)d & M52; d >>= 52;
    d += (u128)a0 * b4 + (u128)a1 * b3 + (u128)a2 * b2 + (u128)a3 * b1 + (u128)a4 * b0;
    d += (u128)(R << 12) * (uint64_t)c;
    t4 = (uint64_t)d & M52; d >>= 52;
    tx = t4 >> 48; t4 &= (M52 >> 4);
    c = (u128)a0 * b0;
    d += (u128)a1 * b4 + (u128)a2 * b3 + (u128)a3 * b2 + (u128)a4 * b1;
    u0 = (uint64_t)d & M52; d >>= 52;
    u0 = (u0 << 4) | tx;
    c += (u128)u0 * (R >> 4);
    r.n[0] = (uint64_t)c & M52; c >>= 52;
    c += (u128)a0 * b1 + (u128)a1 * b0;
    d += (u128)a2 * b4 + (u128)a3 * b3 + (u128)a4 * b2;
    c += (u128)((uint64_t)d & M52) * R; d >>= 52;
    r.n[1] = (uint64_t)c & M52; c >>= 52;
    c += (u128)a0 * b2 + (u128)a1 * b1 + (u128)a2 * b0;
    d += (u128)a3 * b4 + (u128)a4 * b3;
    c += (u128)R * (uint64_t)d; d >>= 64;
    r.n[2] = (uint64_t)c & M52; c >>= 52;
    c += (u128)(R << 12) * (uint64_t)d + t3;
    r.n[3] = (uint64_t)c & M52; c >>= 52;
    c += t4;
    r.n[4] = (uint64_t)c;
}

static inline void sqr(Fe &r, const Fe &A) {
    uint64_t a0 = A.n[0], a1 = A.n[1], a2 = A.n[2], a3 = A.n[3], a4 = A.n[4];
    u128 c, d;
    uint64_t t3, t4, tx, u0;
    d = (u128)(a0 * 2) * a3 + (u128)(a1 * 2) * a2;
    c = (u128)a4 * a4;
    d += (u128)R * (uint64_t)c; c >>= 64;
    t3 = (uint64_t)d & M52; d >>= 52;
    a4 *= 2;
    d += (u128)a0 * a4 + (u128)(a1 * 2) * a3 + (u128)a2 * a2;
    d += (u128)(R << 12) * (uint64_t)c;
    t4 = (uint64_t)d & M52; d >>= 52;
    tx = t4 >> 48; t4 &= (M52 >> 4);
    c = (u128)a0 * a0;
    d += (u128)a1 * a4 + (u128)(a2 * 2) * a3;
    u0 = (uint64_t)d & M52; d >>= 52;
    u0 = (u0 << 4) | tx;
    c += (u128)u0 * (R >> 4);
    r.n[0] = (uint64_t)c & M52; c >>= 52;
    a0 *= 2;
    c += (u128)a0 * a1;
    d += (u128)a2 * a4 + (u128)a3 * a3;
    c += (u128)((uint64_t)d & M52) * R; d >>= 52;
    r.n[1] = (uint64_t)c & M52; c >>= 52;
    c += (u128)a0 * a2 + (u128)a1 * a1;
    d += (u128)a3 * a4;
    c += (u128)R * (uint64_t)d; d >>= 64;
    r.n[2] = (uint64_t)c & M52; c >>= 52;
    c += (u128)(R << 12) * (uint64_t)d + t3;
    r.n[3] = (uint64_t)c & M52; c >>= 52;
    c += t4;
    r.n[4] = (uint64_t)c;
}

// r = a^(p-2) (a != 0, magnitude 8 at most); magnitude 1
static inline void inv(Fe &r, const Fe &a) {
    Fe x2, x3, x6, x9, x11, x22, x44, x88, x176, x220, x223, t1;
    sqr(x2, a); mul(x2, x2, a);
    sqr(x3, x2); mul(x3, x3, a);
    x6 = x3; for (int j = 0; j < 3; j++) { sqr(x6, x6); } mul(x6, x6, x3);
    x9 = x6; for (int j = 0; j < 3; j++) { sqr(x9, x9); } mul(x9, x9, x3);
    x11 = x9; for (int j = 0; j < 2; j++) { sqr(x11, x11); } mul(x11, x11, x2);
    x22 = x11; for (int j = 0; j < 11; j++) { sqr(x22, x22); } mul(x22, x22, x11);
    x44 = x22; for (int j = 0; j < 22; j++) { sqr(x44, x44); } mul(x44, x44, x22);
    x88 = x44; for (int j = 0; j < 44; j++) { sqr(x88, x88); } mul(x88, x88, x44);
    x176 = x88; for (int j = 0; j < 88; j++) { sqr(x176, x176); } mul(x176, x176, x88);
    x220 = x176; for (int j = 0; j < 44; j++) { sqr(x220, x220); } mul(x220, x220, x44);
    x223 = x220; for (int j = 0; j < 3; j++) { sqr(x223, x223); } mul(x223, x223, x3);
    t1 = x223; for (int j = 0; j < 23; j++) { sqr(t1, t1); } mul(t1, t1, x22);
    for (int j = 0; j < 5; j++) { sqr(t1, t1); } mul(t1, t1, a);
    for (int j = 0; j < 3; j++) { sqr(t1, t1); } mul(t1, t1, x2);
    for (int j = 0; j < 2; j++) { sqr(t1, t1); } mul(r, t1, a);
}

// a normalized value as 8 big-endian 32-bit words (word 0 the most significant), for the hash
static inline void words_be(uint32_t w[8], const Fe &a) {
    uint64_t d[4];
    to64(d, a);
    w[0] = (uint32_t)(d[3] >> 32); w[1] = (uint32_t)d[3];
    w[2] = (uint32_t)(d[2] >> 32); w[3] = (uint32_t)d[2];
    w[4] = (uint32_t)(d[1] >> 32); w[5] = (uint32_t)d[1];
    w[6] = (uint32_t)(d[0] >> 32); w[7] = (uint32_t)d[0];
}

}  // namespace f52
