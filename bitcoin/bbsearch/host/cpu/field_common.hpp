// What the processor build's fields share: the inversion's addition chain and the byte order the hash reads.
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

// four little-endian 64-bit limbs as 8 big-endian 32-bit words (word 0 the most significant), for the hash
static inline void words_be64(uint32_t w[8], const uint64_t d[4]) {
    w[0] = (uint32_t)(d[3] >> 32); w[1] = (uint32_t)d[3];
    w[2] = (uint32_t)(d[2] >> 32); w[3] = (uint32_t)d[2];
    w[4] = (uint32_t)(d[1] >> 32); w[5] = (uint32_t)d[1];
    w[6] = (uint32_t)(d[0] >> 32); w[7] = (uint32_t)d[0];
}

}  // namespace fcommon
