// The CPU search's field: secp256k1's p = 2^256 - 2^32 - 977 on four 64-bit limbs (little-endian), products by
// unsigned __int128 (g++, clang, mingw; x86-64 and arm64). Every value is kept fully reduced (< p). Apart from the
// host's reference (secp.cpp), which re-derives every hit, and from the GPU kernels.
#pragma once
#include <stdint.h>

namespace cpuf {

typedef unsigned __int128 u128;

struct Fe { uint64_t d[4]; };

static const uint64_t P0 = 0xFFFFFFFEFFFFFC2FULL, P1 = ~0ULL, P2 = ~0ULL, P3 = ~0ULL;
static const uint64_t RC = 0x1000003D1ULL;          // 2^256 mod p

static inline bool ge_p(const uint64_t r[4]) {
    return r[3] == P3 && r[2] == P2 && r[1] == P1 && r[0] >= P0;
}

// r = a + b mod p
static inline void add(Fe &r, const Fe &a, const Fe &b) {
    u128 c = (u128)a.d[0] + b.d[0];
    uint64_t t0 = (uint64_t)c; c = (c >> 64) + a.d[1] + b.d[1];
    uint64_t t1 = (uint64_t)c; c = (c >> 64) + a.d[2] + b.d[2];
    uint64_t t2 = (uint64_t)c; c = (c >> 64) + a.d[3] + b.d[3];
    uint64_t t3 = (uint64_t)c; uint64_t carry = (uint64_t)(c >> 64);
    // a carry out: the sum is t + 2^256 = t + RC (mod p); t < 2^256 - ... so adding RC cannot carry again past p twice
    uint64_t t[4] = {t0, t1, t2, t3};
    if (carry || ge_p(t)) {
        // subtract p = add RC mod 2^256 (when there was a carry, the 2^256 cancels)
        u128 s = (u128)t[0] + RC;
        t[0] = (uint64_t)s; s = (s >> 64) + t[1];
        t[1] = (uint64_t)s; s = (s >> 64) + t[2];
        t[2] = (uint64_t)s; s = (s >> 64) + t[3];
        t[3] = (uint64_t)s;
    }
    r.d[0] = t[0]; r.d[1] = t[1]; r.d[2] = t[2]; r.d[3] = t[3];
}

// r = a - b mod p
static inline void sub(Fe &r, const Fe &a, const Fe &b) {
    uint64_t t[4];
    uint64_t borrow = 0;
    for (int i = 0; i < 4; i++) {
        u128 x = (u128)a.d[i] - b.d[i] - borrow;
        t[i] = (uint64_t)x;
        borrow = (uint64_t)(x >> 64) & 1;
    }
    if (borrow) {
        // add p back = subtract RC mod 2^256
        u128 x = (u128)t[0] - RC;
        t[0] = (uint64_t)x; uint64_t b2 = (uint64_t)(x >> 64) & 1;
        for (int i = 1; i < 4; i++) { x = (u128)t[i] - b2; t[i] = (uint64_t)x; b2 = (uint64_t)(x >> 64) & 1; }
    }
    r.d[0] = t[0]; r.d[1] = t[1]; r.d[2] = t[2]; r.d[3] = t[3];
}

// r = -a mod p
static inline void neg(Fe &r, const Fe &a) {
    static const Fe Z = {{0, 0, 0, 0}};
    sub(r, Z, a);
}

// the 512-bit t reduced mod p
static inline void reduce512(Fe &r, const uint64_t t[8]) {
    // t = lo + hi * 2^256 = lo + hi * RC (mod p): hi * RC is at most 256 + 33 bits
    u128 c = 0;
    uint64_t m[5];
    for (int i = 0; i < 4; i++) {
        c += (u128)t[4 + i] * RC + t[i];
        m[i] = (uint64_t)c;
        c >>= 64;
    }
    m[4] = (uint64_t)c;                      // < 2^34
    // again: m[4] * 2^256 = m[4] * RC (< 2^67)
    c = (u128)m[4] * RC + m[0];
    uint64_t r0 = (uint64_t)c; c >>= 64;
    c += m[1]; uint64_t r1 = (uint64_t)c; c >>= 64;
    c += m[2]; uint64_t r2 = (uint64_t)c; c >>= 64;
    c += m[3]; uint64_t r3 = (uint64_t)c; c >>= 64;
    uint64_t u[4] = {r0, r1, r2, r3};
    if ((uint64_t)c || ge_p(u)) {
        // a carry: + RC once more (the value is then far below p); or one subtraction of p
        u128 s = (u128)u[0] + RC;
        u[0] = (uint64_t)s; s = (s >> 64) + u[1];
        u[1] = (uint64_t)s; s = (s >> 64) + u[2];
        u[2] = (uint64_t)s; s = (s >> 64) + u[3];
        u[3] = (uint64_t)s;
    }
    r.d[0] = u[0]; r.d[1] = u[1]; r.d[2] = u[2]; r.d[3] = u[3];
}

static inline void mul(Fe &r, const Fe &a, const Fe &b) {
    uint64_t t[8];
    u128 c;
    uint64_t hi;
    // row by row, schoolbook
    c = (u128)a.d[0] * b.d[0]; t[0] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[0] * b.d[1] + hi; t[1] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[0] * b.d[2] + hi; t[2] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[0] * b.d[3] + hi; t[3] = (uint64_t)c; t[4] = (uint64_t)(c >> 64);
    for (int i = 1; i < 4; i++) {
        hi = 0;
        for (int j = 0; j < 4; j++) {
            c = (u128)a.d[i] * b.d[j] + t[i + j] + hi;
            t[i + j] = (uint64_t)c;
            hi = (uint64_t)(c >> 64);
        }
        t[i + 4] = hi;
    }
    reduce512(r, t);
}

static inline void sqr(Fe &r, const Fe &a) {
    // off-diagonal products once, doubled, plus the squares
    uint64_t t[8] = {0, 0, 0, 0, 0, 0, 0, 0};
    u128 c;
    uint64_t hi;
    c = (u128)a.d[0] * a.d[1]; t[1] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[0] * a.d[2] + hi; t[2] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[0] * a.d[3] + hi; t[3] = (uint64_t)c; t[4] = (uint64_t)(c >> 64);
    c = (u128)a.d[1] * a.d[2] + t[3]; t[3] = (uint64_t)c; hi = (uint64_t)(c >> 64);
    c = (u128)a.d[1] * a.d[3] + t[4] + hi; t[4] = (uint64_t)c; t[5] = (uint64_t)(c >> 64);
    c = (u128)a.d[2] * a.d[3] + t[5]; t[5] = (uint64_t)c; t[6] = (uint64_t)(c >> 64);
    // double
    t[7] = t[6] >> 63;
    for (int i = 6; i > 0; i--) t[i] = (t[i] << 1) | (t[i - 1] >> 63);
    t[0] = 0;
    // + squares
    c = 0;
    for (int i = 0; i < 4; i++) {
        u128 s = (u128)a.d[i] * a.d[i];
        c += (u128)t[2 * i] + (uint64_t)s;
        t[2 * i] = (uint64_t)c; c >>= 64;
        c += (u128)t[2 * i + 1] + (uint64_t)(s >> 64);
        t[2 * i + 1] = (uint64_t)c; c >>= 64;
    }
    reduce512(r, t);
}

// r = a^(p-2): Fermat (a != 0); the addition chain of libsecp256k1's field inverse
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

// big-endian 32 bytes of a
static inline void to_be(uint8_t out[32], const Fe &a) {
    for (int i = 0; i < 4; i++) {
        const uint64_t w = a.d[3 - i];
        for (int k = 0; k < 8; k++) out[8 * i + k] = (uint8_t)(w >> (56 - 8 * k));
    }
}

}  // namespace cpuf
