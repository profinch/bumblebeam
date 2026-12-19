// The generic eight-lane hash160 of compressed public keys (see hash.hpp), included by each build of it with its own
// compiler flags. V is a GCC/clang vector of eight uint32 (the compiler splits it into what the target has).
#pragma once
#include <stdint.h>
#include <string.h>
#include "hash.hpp"

namespace cpuh {
namespace impl {

typedef uint32_t V __attribute__((vector_size(32)));

static inline V rotr(V x, int n) { return (x >> n) | (x << (32 - n)); }
static inline V rotl(V x, int n) { return (x << n) | (x >> (32 - n)); }
static inline V splat(uint32_t a) { return V{a, a, a, a, a, a, a, a}; }

static const uint32_t K256[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

// SHA-256 of the 33-byte compressed key (one block): w[16] the padded block's big-endian words; st the state
static inline void sha256_block(V w[16], V st[8]) {
    V a = splat(0x6a09e667), b = splat(0xbb67ae85), c = splat(0x3c6ef372), d = splat(0xa54ff53a);
    V e = splat(0x510e527f), f = splat(0x9b05688c), g = splat(0x1f83d9ab), h = splat(0x5be0cd19);
#pragma GCC unroll 64
    for (int i = 0; i < 64; i++) {
        V wi;
        if (i < 16) wi = w[i];
        else {
            const V w15 = w[(i - 15) & 15], w2 = w[(i - 2) & 15];
            const V s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >> 3);
            const V s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >> 10);
            wi = w[i & 15] = w[i & 15] + s0 + w[(i - 7) & 15] + s1;
        }
        const V S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const V ch = (e & f) ^ (~e & g);
        const V t1 = h + S1 + ch + splat(K256[i]) + wi;
        const V S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const V mj = (a & b) | (c & (a | b));
        const V t2 = S0 + mj;
        h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    st[0] = a + splat(0x6a09e667); st[1] = b + splat(0xbb67ae85); st[2] = c + splat(0x3c6ef372); st[3] = d + splat(0xa54ff53a);
    st[4] = e + splat(0x510e527f); st[5] = f + splat(0x9b05688c); st[6] = g + splat(0x1f83d9ab); st[7] = h + splat(0x5be0cd19);
}

static inline V bswap(V x) { return (x >> 24) | ((x >> 8) & splat(0xff00)) | ((x << 8) & splat(0xff0000)) | (x << 24); }

// RIPEMD-160 of a 32-byte message (one block): x[0..7] its little-endian words; out the five state words
static inline void ripemd160_32(const V x8[8], V out[5]) {
    V X[16];
    for (int i = 0; i < 8; i++) X[i] = x8[i];
    X[8] = splat(0x80);
    for (int i = 9; i < 16; i++) X[i] = splat(0);
    X[14] = splat(256);
    static const int RL[80] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
                               3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12, 1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
                               4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13};
    static const int RR[80] = {5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12, 6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
                               15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13, 8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
                               12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11};
    static const int SL[80] = {11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8, 7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
                               11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5, 11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
                               9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6};
    static const int SR[80] = {8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6, 9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
                               9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5, 15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
                               8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11};
    static const uint32_t KL[5] = {0x00000000, 0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xA953FD4E};
    static const uint32_t KR[5] = {0x50A28BE6, 0x5C4DD124, 0x6D703EF3, 0x7A6D76E9, 0x00000000};
    const V h0 = splat(0x67452301), h1 = splat(0xEFCDAB89), h2 = splat(0x98BADCFE), h3 = splat(0x10325476), h4 = splat(0xC3D2E1F0);
    V al = h0, bl = h1, cl = h2, dl = h3, el = h4;
    V ar = h0, br = h1, cr = h2, dr = h3, er = h4;
#pragma GCC unroll 80
    for (int j = 0; j < 80; j++) {
        const int r = j >> 4;
        V fl, fr;
        switch (r) {
            case 0: fl = bl ^ cl ^ dl; fr = br ^ (cr | ~dr); break;
            case 1: fl = (bl & cl) | (~bl & dl); fr = (br & dr) | (cr & ~dr); break;
            case 2: fl = (bl | ~cl) ^ dl; fr = (br | ~cr) ^ dr; break;
            case 3: fl = (bl & dl) | (cl & ~dl); fr = (br & cr) | (~br & dr); break;
            default: fl = bl ^ (cl | ~dl); fr = br ^ cr ^ dr; break;
        }
        V t = rotl(al + fl + X[RL[j]] + splat(KL[r]), SL[j]) + el;
        al = el; el = dl; dl = rotl(cl, 10); cl = bl; bl = t;
        t = rotl(ar + fr + X[RR[j]] + splat(KR[r]), SR[j]) + er;
        ar = er; er = dr; dr = rotl(cr, 10); cr = br; br = t;
    }
    const V t = h1 + cl + dr;
    out[1] = h2 + dl + er;
    out[2] = h3 + el + ar;
    out[3] = h4 + al + br;
    out[4] = h0 + bl + cr;
    out[0] = t;
}

// the SHA-256 block of a compressed key: 02/03 || x (big-endian), padded, as big-endian words
static inline void key_block(const uint32_t x[LANES][8], const uint8_t odd[LANES], V w[16]) {
    uint32_t t[16][LANES];
    for (int k = 0; k < LANES; k++) {
        const uint32_t *X = x[k];
        const uint32_t pfx = odd[k] ? 3 : 2;
        t[0][k] = (pfx << 24) | (X[0] >> 8);
        for (int i = 1; i < 8; i++) t[i][k] = (X[i - 1] << 24) | (X[i] >> 8);
        t[8][k] = (X[7] << 24) | 0x800000;
    }
    for (int i = 0; i < 9; i++) memcpy(&w[i], t[i], sizeof(V));
    for (int i = 9; i < 15; i++) w[i] = splat(0);
    w[15] = splat(33 * 8);
}

static inline void store(const V h[5], uint32_t out[LANES][5]) {
    uint32_t t[5][LANES];
    for (int i = 0; i < 5; i++) memcpy(t[i], &h[i], sizeof(V));
    for (int k = 0; k < LANES; k++)
        for (int i = 0; i < 5; i++) out[k][i] = t[i][k];
}

// the whole: SHA-256 then RIPEMD-160, eight lanes
static inline void hash8(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) {
    V w[16], st[8], h[5];
    key_block(x, odd, w);
    sha256_block(w, st);
    // RIPEMD reads the digest's bytes as little-endian words: the big-endian state words byte-swapped
    for (int i = 0; i < 8; i++) st[i] = bswap(st[i]);
    ripemd160_32(st, h);
    store(h, out);
}

// RIPEMD-160 only, from eight SHA-256 digests (state words, big-endian as SHA leaves them)
static inline void ripemd8(const uint32_t sha[LANES][8], uint32_t out[LANES][5]) {
    uint32_t t[8][LANES];
    for (int k = 0; k < LANES; k++)
        for (int i = 0; i < 8; i++) t[i][k] = sha[k][i];
    V st[8], h[5];
    for (int i = 0; i < 8; i++) { memcpy(&st[i], t[i], sizeof(V)); st[i] = bswap(st[i]); }
    ripemd160_32(st, h);
    store(h, out);
}

}  // namespace impl
}  // namespace cpuh
