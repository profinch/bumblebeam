// SHA-256 of one compressed key with the x86 SHA extensions (this file only: -msha -msse4.1), one key at a time (the
// SHA rounds are a single instruction stream); then RIPEMD-160 eight lanes at a time, with AVX2 or plain.
#include <immintrin.h>
#include <string.h>
#include "hash_impl.hpp"

namespace cpuh {

void ripemd8_avx2(const uint32_t sha[LANES][8], uint32_t out[LANES][5]);

// SHA-256 of N one-block messages at once (16 big-endian words each, as integers), from the initial state; out the 8
// state words of each. N independent streams interleaved: one SHA256RNDS2 waits for the last, so N of them hide that
#ifndef SHANI_WAYS
#define SHANI_WAYS 4
#endif
template <int N>
static inline void sha256_n(const uint32_t w[][16], uint32_t out[][8]) {
    __m128i M[N][4], abef[N], cdgh[N];
    const __m128i abef0 = _mm_setr_epi32((int)0x9b05688c, (int)0x510e527f, (int)0xbb67ae85, (int)0x6a09e667);
    const __m128i cdgh0 = _mm_setr_epi32((int)0x5be0cd19, (int)0x1f83d9ab, (int)0xa54ff53a, (int)0x3c6ef372);
    for (int s = 0; s < N; s++) {
        for (int q = 0; q < 4; q++) M[s][q] = _mm_loadu_si128((const __m128i *)&w[s][4 * q]);
        abef[s] = abef0;
        cdgh[s] = cdgh0;
    }
#pragma GCC unroll 16
    for (int i = 0; i < 16; i++) {
        const __m128i k = _mm_loadu_si128((const __m128i *)&impl::K256[4 * i]);
#pragma GCC unroll 8
        for (int s = 0; s < N; s++) {
            if (i >= 4) {
                // W of this group from the four before (a ring of four): msg1, + W[t-7] (alignr), msg2
                __m128i &a = M[s][i & 3];
                const __m128i c = M[s][(i + 2) & 3], d = M[s][(i + 3) & 3];
                a = _mm_sha256msg1_epu32(a, M[s][(i + 1) & 3]);
                a = _mm_add_epi32(a, _mm_alignr_epi8(d, c, 4));
                a = _mm_sha256msg2_epu32(a, d);
            }
            __m128i msg = _mm_add_epi32(M[s][i & 3], k);
            cdgh[s] = _mm_sha256rnds2_epu32(cdgh[s], abef[s], msg);
            msg = _mm_shuffle_epi32(msg, 0x0E);
            abef[s] = _mm_sha256rnds2_epu32(abef[s], cdgh[s], msg);
        }
    }
    for (int s = 0; s < N; s++) {
        uint32_t a4[4], c4[4];
        _mm_storeu_si128((__m128i *)a4, _mm_add_epi32(abef[s], abef0));
        _mm_storeu_si128((__m128i *)c4, _mm_add_epi32(cdgh[s], cdgh0));
        // ABEF = (F, E, B, A) in lanes 0..3; CDGH = (H, G, D, C)
        out[s][0] = a4[3]; out[s][1] = a4[2]; out[s][4] = a4[1]; out[s][5] = a4[0];
        out[s][2] = c4[3]; out[s][3] = c4[2]; out[s][6] = c4[1]; out[s][7] = c4[0];
    }
}

static void sha8(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t sha[LANES][8]) {
    uint32_t w[LANES][16];
    for (int k = 0; k < LANES; k++) {
        const uint32_t *X = x[k];
        w[k][0] = ((odd[k] ? 3u : 2u) << 24) | (X[0] >> 8);
        for (int i = 1; i < 8; i++) w[k][i] = (X[i - 1] << 24) | (X[i] >> 8);
        w[k][8] = (X[7] << 24) | 0x800000;
        for (int i = 9; i < 15; i++) w[k][i] = 0;
        w[k][15] = 33 * 8;
    }
    for (int k = 0; k < LANES; k += SHANI_WAYS) sha256_n<SHANI_WAYS>(&w[k], &sha[k]);
}

void hash8_shani_avx2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) {
    uint32_t sha[LANES][8];
    sha8(x, odd, sha);
    ripemd8_avx2(sha, out);
}

void hash8_shani(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) {
    uint32_t sha[LANES][8];
    sha8(x, odd, sha);
    impl::ripemd8(sha, out);      // built here without AVX2: SSE2
}

}  // namespace cpuh
