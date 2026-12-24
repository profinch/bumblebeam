#include "pz_bprx.h"
#include <string.h>
#include <stdio.h>
#include "sha256.h"

static size_t put_var(uint8_t *o, const uint32_t v[8]) {   // minimal LEB128 of a 256-bit number
    uint32_t t[8]; memcpy(t, v, 32);
    size_t k = 0;
    for (;;) {
        uint8_t b = t[0] & 0x7F;
        for (int i = 0; i < 8; i++) t[i] = (t[i] >> 7) | (i < 7 ? t[i + 1] << 25 : 0);   // t >>= 7
        int more = 0; for (int i = 0; i < 8; i++) if (t[i]) more = 1;
        o[k++] = b | (more ? 0x80 : 0);
        if (!more) return k;
    }
}

void pz_bprx_leaf(const uint8_t origin[32], int N, const uint32_t j[8], uint32_t n, const uint32_t x[5], uint8_t out[32]) {
    uint8_t m[9 + 32 + 3 + 38 + 4 + 20]; size_t k = 0;
    memcpy(m, "BPRX/leaf", 9); k = 9;
    memcpy(m + k, origin, 32); k += 32;
    const uint32_t nv[8] = { (uint32_t)N }; k += put_var(m + k, nv);
    k += put_var(m + k, j);
    m[k++] = n >> 24; m[k++] = n >> 16; m[k++] = n >> 8; m[k++] = n;
    for (int i = 0; i < 5; i++) { m[k++] = x[i]; m[k++] = x[i] >> 8; m[k++] = x[i] >> 16; m[k++] = x[i] >> 24; }   // the hash's bytes
    sha256_raw(m, k, out);
}

static void node(const uint8_t l[32], const uint8_t r[32], uint8_t out[32]) {
    uint8_t m[9 + 64]; memcpy(m, "BPRX/node", 9); memcpy(m + 9, l, 32); memcpy(m + 41, r, 32);
    sha256_raw(m, sizeof m, out);
}

size_t pz_bprx_json(const pz_bprx_t *bp, const uint8_t origin[32], int N, const uint32_t from[8], int node_bits, int nodes,
                    uint8_t *scratch, char *out, size_t cap) {
    const uint32_t per = 1u << (node_bits - 16);
    if ((uint64_t)per * nodes != bp->nchunks || cap < 24 + (size_t)nodes * 67) return 0;
    // j0: (from - 2^(N-1)) >> 16
    uint32_t j0[8]; memcpy(j0, from, 32);
    j0[(N - 1) >> 5] -= 1u << ((N - 1) & 31);
    for (int i = 0; i < 8; i++) j0[i] = (j0[i] >> 16) | (i < 7 ? j0[i + 1] << 16 : 0);
    size_t k = (size_t)snprintf(out, cap, ",\"bprx\":{\"nodes\":[");
    for (int b = 0; b < nodes; b++) {
        for (uint32_t r = 0; r < per; r++) {
            const uint32_t idx = b * per + r;
            uint32_t j[8]; memcpy(j, j0, 32);
            uint64_t c = idx; for (int i = 0; i < 8 && c; i++) { c += j[i]; j[i] = (uint32_t)c; c >>= 32; }
            pz_bprx_leaf(origin, N, j, bp->n[idx], bp->x[idx], scratch + 32 * r);
        }
        for (uint32_t w = per; w > 1; w >>= 1) for (uint32_t i = 0; i < w / 2; i++) node(scratch + 64 * i, scratch + 64 * i + 32, scratch + 32 * i);
        out[k++] = b ? ',' : '"'; if (b) out[k++] = '"';
        for (int i = 0; i < 32; i++) k += (size_t)snprintf(out + k, cap - k, "%02x", scratch[i]);
        out[k++] = '"';
    }
    k += (size_t)snprintf(out + k, cap - k, "]}");
    return k;
}
