// The hashes with the ARMv8 SHA-2 instructions (AArch64: a Raspberry Pi 5, a Graviton, Apple silicon; not a Pi 4):
// SHA-256 of four keys at once in the SHA-2 unit (four, so each round's latency is hidden behind the others'), the
// digests turned into NEON lanes, RIPEMD-160 of eight in NEON (hash_neon.hpp). A Cortex-A76: ~28 ns a key for the
// SHA-256 against ~126 in NEON lanes. Built for every AArch64 processor; best() takes it only where the kernel says
// the instructions are there.
#include "hash.hpp"
#if defined(__aarch64__)
#include <arm_neon.h>
#include <string.h>
#include "hash_neon.hpp"

// the SHA-2 instructions: in a build for every AArch64 processor (GCC's default) only in these functions; a target that
// has them always (Apple silicon) needs no attribute ("+crypto": GCC 12, the release's compiler, knows no "+sha2")
#if defined(__ARM_FEATURE_SHA2)
#define BB_SHA2
#else
#define BB_SHA2 __attribute__((target("+crypto")))
#endif

namespace cpuh {
namespace {

alignas(16) const uint32_t K256[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

// a 4x4 transpose: r[i] lane j = m[j] lane i
static inline void transpose(uint32x4_t r[4], const uint32x4_t m[4]) {
    const uint32x4_t t0 = vtrn1q_u32(m[0], m[1]), t1 = vtrn2q_u32(m[0], m[1]), t2 = vtrn1q_u32(m[2], m[3]), t3 = vtrn2q_u32(m[2], m[3]);
    r[0] = vreinterpretq_u32_u64(vtrn1q_u64(vreinterpretq_u64_u32(t0), vreinterpretq_u64_u32(t2)));
    r[1] = vreinterpretq_u32_u64(vtrn1q_u64(vreinterpretq_u64_u32(t1), vreinterpretq_u64_u32(t3)));
    r[2] = vreinterpretq_u32_u64(vtrn2q_u64(vreinterpretq_u64_u32(t0), vreinterpretq_u64_u32(t2)));
    r[3] = vreinterpretq_u32_u64(vtrn2q_u64(vreinterpretq_u64_u32(t1), vreinterpretq_u64_u32(t3)));
}

// SHA-256 of keys k0..k0+N-1, N = 4 or 5 (one block each: 02/03 || x, padded), their rounds interleaved; a, e: each
// digest's two halves, its words big-endian
template <int N> BB_SHA2 static inline __attribute__((always_inline)) void sha_n(const uint32_t x[][8], const uint8_t odd[], int k0,
                                                                              uint32x4_t a[N], uint32x4_t e[N]) {
    const uint32x4_t IV0 = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a}, IV1 = {0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    uint32x4_t m[N][4];
#pragma GCC unroll 5
    for (int j = 0; j < N; j++) {
        const uint32_t *X = x[k0 + j];
        const uint32x4_t lo = vld1q_u32(X), hi = vld1q_u32(X + 4);
        const uint32x4_t p = vsetq_lane_u32(odd[k0 + j] ? 3u : 2u, vdupq_n_u32(0), 3);
        // the block's big-endian words: (prefix || x) shifted a byte: word i = previous word << 24 | this >> 8
        m[j][0] = vorrq_u32(vshlq_n_u32(vextq_u32(p, lo, 3), 24), vshrq_n_u32(lo, 8));
        m[j][1] = vorrq_u32(vshlq_n_u32(vextq_u32(lo, hi, 3), 24), vshrq_n_u32(hi, 8));
        m[j][2] = vsetq_lane_u32((X[7] << 24) | 0x800000, vdupq_n_u32(0), 0);
        m[j][3] = vsetq_lane_u32(33 * 8, vdupq_n_u32(0), 3);
        a[j] = IV0;
        e[j] = IV1;
    }
#pragma GCC unroll 16
    for (int k = 0; k < 16; k++) {
        const uint32x4_t kk = vld1q_u32(K256 + 4 * k);
#pragma GCC unroll 5
        for (int j = 0; j < N; j++) {
            const uint32x4_t t = vaddq_u32(m[j][k & 3], kk), a0 = a[j];
            if (k < 12) m[j][k & 3] = vsha256su1q_u32(vsha256su0q_u32(m[j][k & 3], m[j][(k + 1) & 3]), m[j][(k + 2) & 3], m[j][(k + 3) & 3]);
            a[j] = vsha256hq_u32(a[j], e[j], t);
            e[j] = vsha256h2q_u32(e[j], a0, t);
        }
    }
    for (int j = 0; j < N; j++) {
        a[j] = vaddq_u32(a[j], IV0);
        e[j] = vaddq_u32(e[j], IV1);
    }
}
// four digests as RIPEMD reads them (little-endian), word i of the four in one register
static inline void lanes(uint32x4_t w[8], const uint32x4_t a[4], const uint32x4_t e[4]) {
    transpose(w, a);
    transpose(w + 4, e);
    for (int i = 0; i < 8; i++) w[i] = vreinterpretq_u32_u8(vrev32q_u8(vreinterpretq_u8_u32(w[i])));
}
static inline void store(uint32_t out[][5], const uint32x4_t h[2][5]) {
    for (int g = 0; g < 2; g++) {
        uint32_t t[5][4];
        for (int i = 0; i < 5; i++) vst1q_u32(t[i], h[g][i]);
        for (int k = 0; k < 4; k++)
            for (int i = 0; i < 5; i++) out[4 * g + k][i] = t[i][k];
    }
}

}  // namespace

BB_SHA2 void hash8_sha2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) {
    uint32x4_t a[4], e[4], w[2][8], h[2][5];
    sha_n<4>(x, odd, 0, a, e);
    lanes(w[0], a, e);
    sha_n<4>(x, odd, 4, a, e);
    lanes(w[1], a, e);
    neon::ripemd4x2(w, h);
    store(out, h);
}

// nine keys: the ninth's SHA-256 rides with four others', its RIPEMD-160 runs in the general registers beside the
// eight in NEON. A Cortex-A76: ~12% more keys in the same time (a tenth key there already loses)
static_assert(WIDE == 9, "one key in the general registers");
BB_SHA2 void hash_wide_sha2(const uint32_t x[WIDE][8], const uint8_t odd[WIDE], uint32_t out[WIDE][5]) {
    uint32x4_t a[5], e[5], w[2][8], h[2][5];
    sha_n<4>(x, odd, 0, a, e);
    lanes(w[0], a, e);
    sha_n<5>(x, odd, 4, a, e);
    lanes(w[1], a, e);
    uint32_t xs[1][8];
    vst1q_u32(xs[0], vreinterpretq_u32_u8(vrev32q_u8(vreinterpretq_u8_u32(a[4]))));
    vst1q_u32(xs[0] + 4, vreinterpretq_u32_u8(vrev32q_u8(vreinterpretq_u8_u32(e[4]))));
    neon::ripemd4x2s(w, h, xs, out + LANES);
    store(out, h);
}

// a function of its own (not an alias): its address must differ from hash8_sha2's
BB_SHA2 __attribute__((noinline)) void hash8_sha2_wide(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) {
    hash8_sha2(x, odd, out);
    __asm__ volatile("");
}

}  // namespace cpuh
#endif
