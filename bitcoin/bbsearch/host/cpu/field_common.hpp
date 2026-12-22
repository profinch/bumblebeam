// What the processor build's fields share: the inversions (an addition chain, the binary Euclid) and the byte order
// the hash reads.
#pragma once
#include <stdint.h>

namespace fcommon {

// r = a^(p-2) (a != 0 mod p): libsecp256k1's chain, 255 squarings and 15 multiplications. Fe's sqr and mul are found
// by argument-dependent lookup, so each field gets its own fully inlined copy
template <class Fe> static inline void inv_chain(Fe &r, const Fe &a) {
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

// r = a^-1 mod p for a below p (0 for 0) by the binary extended Euclid: shifts and subtractions on four 64-bit limbs,
// no multiplication (a Cortex-A76's 64-bit multiplier is slow: ~5 us against ~25 for a NEON field's inv_chain). Its
// time follows a: only for public values, as everything this search inverts is
static inline void inv_var(uint64_t r[4], const uint64_t a[4]) {
    typedef unsigned __int128 u128;
    static const uint64_t P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};
    uint64_t u[4] = {a[0], a[1], a[2], a[3]}, v[4] = {P[0], P[1], P[2], P[3]};
    uint64_t x1[4] = {1, 0, 0, 0}, x2[4] = {0, 0, 0, 0};
    // 0, and p itself (never passed: the loop below would not end on it), give 0
    const bool isP = u[0] == P[0] && u[1] == P[1] && u[2] == P[2] && u[3] == P[3];
    if (isP || !(u[0] | u[1] | u[2] | u[3])) { r[0] = r[1] = r[2] = r[3] = 0; return; }
    auto is1 = [](const uint64_t *w) { return w[0] == 1 && !(w[1] | w[2] | w[3]); };
    // w /= 2 and x = x / 2 mod p (x + p when x is odd, the 257th bit shifted in)
    auto half = [](uint64_t *w, uint64_t *x) {
        w[0] = w[0] >> 1 | w[1] << 63; w[1] = w[1] >> 1 | w[2] << 63; w[2] = w[2] >> 1 | w[3] << 63; w[3] >>= 1;
        const uint64_t m = 0 - (x[0] & 1);
        u128 c = (u128)x[0] + (P[0] & m);
        const uint64_t y0 = (uint64_t)c; c >>= 64;
        c += (u128)x[1] + (P[1] & m); const uint64_t y1 = (uint64_t)c; c >>= 64;
        c += (u128)x[2] + (P[2] & m); const uint64_t y2 = (uint64_t)c; c >>= 64;
        c += (u128)x[3] + (P[3] & m); const uint64_t y3 = (uint64_t)c; c >>= 64;
        x[0] = y0 >> 1 | y1 << 63; x[1] = y1 >> 1 | y2 << 63; x[2] = y2 >> 1 | y3 << 63; x[3] = y3 >> 1 | (uint64_t)c << 63;
    };
    // w -= z (w >= z), x = x - y mod p
    auto sub = [](uint64_t *w, const uint64_t *z, uint64_t *x, const uint64_t *y) {
        u128 b = 0;
        for (int i = 0; i < 4; i++) { const u128 d = (u128)w[i] - z[i] - b; w[i] = (uint64_t)d; b = (d >> 64) & 1; }
        b = 0;
        for (int i = 0; i < 4; i++) { const u128 d = (u128)x[i] - y[i] - b; x[i] = (uint64_t)d; b = (d >> 64) & 1; }
        if (b) {
            u128 c = 0;
            for (int i = 0; i < 4; i++) { c += (u128)x[i] + P[i]; x[i] = (uint64_t)c; c >>= 64; }
        }
    };
    auto ge = [](const uint64_t *w, const uint64_t *z) {
        for (int i = 3; i >= 0; i--) if (w[i] != z[i]) return w[i] > z[i];
        return true;
    };
    while (!is1(u) && !is1(v)) {
        while (!(u[0] & 1)) half(u, x1);
        while (!(v[0] & 1)) half(v, x2);
        if (ge(u, v)) sub(u, v, x1, x2);
        else sub(v, u, x2, x1);
    }
    const uint64_t *x = is1(u) ? x1 : x2;
    r[0] = x[0]; r[1] = x[1]; r[2] = x[2]; r[3] = x[3];
}

// four little-endian 64-bit limbs as 8 big-endian 32-bit words (word 0 the most significant), for the hash
static inline void words_be64(uint32_t w[8], const uint64_t d[4]) {
    w[0] = (uint32_t)(d[3] >> 32); w[1] = (uint32_t)d[3];
    w[2] = (uint32_t)(d[2] >> 32); w[3] = (uint32_t)d[2];
    w[4] = (uint32_t)(d[1] >> 32); w[5] = (uint32_t)d[1];
    w[6] = (uint32_t)(d[0] >> 32); w[7] = (uint32_t)d[0];
}

}  // namespace fcommon
