// bbsearch Metal kernels (Apple GPUs): the same search as search.cu. Every key of a contiguous range [from, from + limit)
// to its compressed P2PKH hash160, matched against a set of targets.
//
// Thread t at iteration j owns the window of 2B+1 keys centred on index c = (j*T + t)*(2B+1) + B. One Montgomery batch
// inversion of x(iG) - x(Q), i = 1..B, plus x(J) - x(Q) for the step to its next centre (J = T*(2B+1)*G), gives both
// Q + iG and Q - iG. Then SHA-256 and RIPEMD-160 per key.
//
// The program compiles this source at run time (host/gpu_metal.mm: field.metal.h, hash.metal.h and this file, linked
// in as text), so neither the build nor the user needs Apple's offline Metal compiler. BATCH and G2K come in as
// preprocessor macros.

#include <metal_stdlib>
using namespace metal;

typedef uint uint32_t;
typedef int int32_t;
typedef ulong uint64_t;
typedef long int64_t;

#include "field.metal.h"
#include "hash.metal.h"

#ifndef BATCH
#define BATCH 512
#endif
#ifndef G2K
#define G2K 48
#endif
#ifndef BB_EXP
#define BB_EXP 0                     // experiments: 1 no hashes (the curve's own speed), 2 SHA-256 only
#endif

struct Hit {
    uint32_t iter, tid;
    int32_t delta;                   // key index = (iter*T + tid)*(2B+1) + B + delta
    uint32_t target;                 // index into the target list as sent by the host
};

// the tables (one buffer, words): x(i*G), y(i*G) for i = 1..B; J = T*(2B+1)*G; 2^k*G for k < G2K
#define TB_GX 0
#define TB_GY (TB_GX + 8 * BATCH)
#define TB_JX (TB_GY + 8 * BATCH)
#define TB_JY (TB_JX + 8)
#define TB_G2X (TB_JY + 8)
#define TB_G2Y (TB_G2X + 8 * G2K)
#define TB_WORDS (TB_G2Y + 8 * G2K)

struct WalkParams {
    uint64_t limit;                  // keys in the range
    uint32_t iter0, iters;
    uint32_t ntargets, maxHits;
    uint32_t T;                      // threads in the grid
    uint32_t bprxOn, bprxPrefix;     // BPRX: count the candidates of the 12-bit prefix per chunk of 2^16 keys
    uint32_t pad;
};

static inline void ld(thread fe &r, constant uint32_t *p) {
#pragma unroll
    for (int i = 0; i < 8; i++) r.w[i] = p[i];
}
static inline void ldd(thread fe &r, device const uint32_t *p) {
#pragma unroll
    for (int i = 0; i < 8; i++) r.w[i] = p[i];
}

// ---------------------------------------------------------------- init: each thread's first centre

// Jacobian (X, Y, Z) += affine (x2, y2); never called with equal or opposite points
static void madd(thread fe &X, thread fe &Y, thread fe &Z, const thread fe &x2, const thread fe &y2) {
    fe zz, u2, s2, h, r, hh, hhh, v, t;
    fe_sqr(zz, Z);
    fe_mul(u2, x2, zz);
    fe_mul(t, Z, zz);
    fe_mul(s2, y2, t);
    fe_sub(h, u2, X);
    fe_sub(r, s2, Y);
    fe_sqr(hh, h);
    fe_mul(hhh, h, hh);
    fe_mul(v, X, hh);
    fe_sqr(t, r);
    fe_sub(t, t, hhh);
    fe_sub(t, t, v);
    fe_sub(t, t, v);
    fe_mul(Z, Z, h);
    fe_sub(v, v, t);
    fe_mul(v, r, v);
    fe_mul(hhh, Y, hhh);
    fe_sub(Y, v, hhh);
    X = t;
}

// base + m*G (base = from*G, affine, x then y), m < 2^G2K: the affine point
static void point_at(thread fe &X, thread fe &Y, uint64_t m, constant uint32_t *base, constant uint32_t *tb) {
    fe Z, x2, y2;
    ld(X, base);
    ld(Y, base + 8);
    Z = fe{{1, 0, 0, 0, 0, 0, 0, 0}};
    for (int k = 0; k < G2K; k++) {
        if (!((m >> k) & 1)) continue;
        ld(x2, tb + TB_G2X + 8 * k);
        ld(y2, tb + TB_G2Y + 8 * k);
        madd(X, Y, Z, x2, y2);
    }
    fe zi, zi2, zi3;
    fe_inv(zi, Z);
    fe_sqr(zi2, zi);
    fe_mul(zi3, zi2, zi);
    fe_mul(X, X, zi2);
    fe_mul(Y, Y, zi3);
}

// centre of thread t: from*G + m*G, m = B + t*(2B+1)
kernel void init(device uint32_t *centres [[buffer(0)]], constant uint32_t *tb [[buffer(1)]],
                 constant uint32_t *base [[buffer(2)]], constant uint32_t &T [[buffer(3)]],
                 uint tid [[thread_position_in_grid]]) {
    if (tid >= T) return;
    fe X, Y;
    point_at(X, Y, (uint64_t)BATCH + (uint64_t)tid * (2 * BATCH + 1), base, tb);
    fe_norm(X);
    fe_norm(Y);
    // centres: word-major (word i of thread t at i*T + t), as the walk reads them
#pragma unroll
    for (int i = 0; i < 8; i++) {
        centres[(uint)i * T + tid] = X.w[i];
        centres[(uint)(8 + i) * T + tid] = Y.w[i];
    }
}

// The chain check, after a search: each thread's centre against the point it must have reached, computed afresh. A
// thread walks iterations 0 .. iters-1 and stops at the first whose window lies past the range, so it ends at the
// centre of iteration min(iters, that one). A centre that differs counts in *bad (its keys since were not searched).
struct VerifyParams { uint64_t limit; uint32_t iters, T; };
kernel void verify(device const uint32_t *centres [[buffer(0)]], constant uint32_t *tb [[buffer(1)]],
                   constant uint32_t *base [[buffer(2)]], constant VerifyParams &P [[buffer(3)]],
                   device atomic_uint *bad [[buffer(4)]], uint tid [[thread_position_in_grid]]) {
    if (tid >= P.T) return;
    const uint64_t W = 2 * BATCH + 1;
    uint64_t it = 0;
    if ((uint64_t)tid * W < P.limit) it = min((uint64_t)P.iters, (P.limit - (uint64_t)tid * W + (uint64_t)P.T * W - 1) / ((uint64_t)P.T * W));
    fe X, Y;
    point_at(X, Y, (it * P.T + tid) * W + BATCH, base, tb);
    fe_norm(X);
    fe_norm(Y);
    uint32_t diff = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) {
        diff |= centres[(uint)i * P.T + tid] ^ X.w[i];
        diff |= centres[(uint)(8 + i) * P.T + tid] ^ Y.w[i];
    }
    if (diff) atomic_fetch_add_explicit(bad, 1u, memory_order_relaxed);
}

// ---------------------------------------------------------------- walk

// BPRX: a candidate (one key in 4096) into its chunk's count and XOR of the hash160s, 6 words a chunk of 2^16 keys from
// the range's first key. Atomics, so lanes, iterations and the +-iG pairs may meet in any order; out of line, so the
// walk's hot code stays as it was
__attribute__((noinline)) static void bprx_add(device atomic_uint *bp, uint64_t idx, uint32_t h0, uint32_t h1, uint32_t h2,
                                                uint32_t h3, uint32_t h4) {
    device atomic_uint *a = bp + 6 * (size_t)(idx >> 16);
    atomic_fetch_add_explicit(a, 1u, memory_order_relaxed);
    atomic_fetch_xor_explicit(a + 1, h0, memory_order_relaxed);
    atomic_fetch_xor_explicit(a + 2, h1, memory_order_relaxed);
    atomic_fetch_xor_explicit(a + 3, h2, memory_order_relaxed);
    atomic_fetch_xor_explicit(a + 4, h3, memory_order_relaxed);
    atomic_fetch_xor_explicit(a + 5, h4, memory_order_relaxed);
}

// P = Q + (gx, gy) given inv = 1 / (gx - Qx)
static inline void add_pt(thread fe &rx, thread fe &ry, const thread fe &qx, const thread fe &qy, const thread fe &gx,
                          const thread fe &gy, const thread fe &inv) {
    fe l, t;
    fe_sub(t, gy, qy);
    fe_mul(l, t, inv);
    fe_sqr(rx, l);
    fe_sub(rx, rx, qx);
    fe_sub(rx, rx, gx);
    fe_sub(t, qx, rx);
    fe_mul(ry, l, t);
    fe_sub(ry, ry, qy);
}

// prefix products, per thread in a device buffer: element i of thread t, word w at (i*8 + w)*T + t (neighbouring
// threads at neighbouring words)
static inline void pre_put(device uint32_t *pre, uint32_t T, uint32_t tid, int i, const thread fe &v) {
    device uint32_t *p = pre + (size_t)i * 8 * T + tid;
#pragma unroll
    for (int w = 0; w < 8; w++) p[(size_t)w * T] = v.w[w];
}
static inline void pre_get(thread fe &v, device const uint32_t *pre, uint32_t T, uint32_t tid, int i) {
    device const uint32_t *p = pre + (size_t)i * 8 * T + tid;
#pragma unroll
    for (int w = 0; w < 8; w++) v.w[w] = p[(size_t)w * T];
}

kernel void walk(device uint32_t *centres [[buffer(0)]], constant uint32_t *tb [[buffer(1)]],
                 constant WalkParams &P [[buffer(2)]], device const uint32_t *bitmap [[buffer(3)]],
                 device const uint32_t *w0 [[buffer(4)]], device const uint32_t *rest [[buffer(5)]],
                 device const uint32_t *index [[buffer(6)]], device Hit *hits [[buffer(7)]],
                 device atomic_uint *nhits [[buffer(8)]], device uint32_t *pre [[buffer(9)]],
                 device atomic_uint *bp [[buffer(10)]],
                 uint tid [[thread_position_in_grid]], uint lid [[thread_position_in_threadgroup]],
                 uint tpg [[threads_per_threadgroup]]) {
    threadgroup uint32_t bm[2048];
    for (uint i = lid; i < 2048; i += tpg) bm[i] = bitmap[i];
    threadgroup_barrier(mem_flags::mem_threadgroup);

    const uint32_t T = P.T;
    if (tid >= T) return;
    const uint64_t limit = P.limit;
    fe qx, qy;
#pragma unroll
    for (int i = 0; i < 8; i++) { qx.w[i] = centres[(uint)i * T + tid]; qy.w[i] = centres[(uint)(8 + i) * T + tid]; }

    for (uint32_t it = 0; it < P.iters; it++) {
        const uint32_t iter = P.iter0 + it;
        const uint64_t c = ((uint64_t)iter * T + tid) * (2 * BATCH + 1) + BATCH;   // the centre's key index
        if (c - BATCH >= limit) break;                   // the whole window is past the range
        fe acc, d, g;
        ld(g, tb + TB_GX);
        fe_sub(acc, g, qx);
        pre_put(pre, T, tid, 0, acc);
        for (int i = 1; i < BATCH; i++) {
            ld(g, tb + TB_GX + 8 * i);
            fe_sub(d, g, qx);
            fe_mul(acc, acc, d);
            pre_put(pre, T, tid, i, acc);
        }
        ld(g, tb + TB_JX);
        fe_sub(d, g, qx);
        fe_mul(acc, acc, d);
        fe inv;
        fe_inv(inv, acc);                                // 1 / (d_1 * ... * d_B * d_J)

        fe invj, nqx, nqy, gyj, pb;
        pre_get(pb, pre, T, tid, BATCH - 1);
        fe_mul(invj, inv, pb);                           // 1 / d_J
        fe_mul(inv, inv, d);                             // 1 / (d_1 * ... * d_B)
        ld(gyj, tb + TB_JY);
        add_pt(nqx, nqy, qx, qy, g, gyj, invj);

        // i = B .. 1: Q + iG and Q - iG; i = 0: Q itself. One call site of the hashes
        for (int i = BATCH; i >= 0; i--) {
            fe di, gx, gy;
            if (i > 0) {
                if (i > 1) { fe pp; pre_get(pp, pre, T, tid, i - 2); fe_mul(di, inv, pp); } else di = inv;   // 1 / d_i
                ld(gx, tb + TB_GX + 8 * (i - 1));
                fe_sub(d, gx, qx);
                fe_mul(inv, inv, d);                     // drop d_i from the running inverse
                ld(gy, tb + TB_GY + 8 * (i - 1));
            }
            for (int s = 0; s < 2; s++) {
                fe px, py;
                if (i == 0) {
                    if (s) break;
                    px = qx; py = qy;
                } else {
                    fe gys = gy;
                    if (s) { fe zero = {{0, 0, 0, 0, 0, 0, 0, 0}}; fe_sub(gys, zero, gy); }
                    add_pt(px, py, qx, qy, gx, gys, di);
                }
                const int32_t delta = s ? -i : i;
                const uint64_t idx = c + (int64_t)delta;
                if (idx >= limit) continue;
                fe_norm(px);
                fe_norm(py);
                uint32_t H[8], h[5];
#if BB_EXP == 1
                h[0] = px.w[0] ^ py.w[0]; h[1] = px.w[1]; h[2] = px.w[2]; h[3] = px.w[3]; h[4] = px.w[4];
#elif BB_EXP == 2
                sha256_pub(2u + (py.w[0] & 1u), px.w, H);
                h[0] = H[0]; h[1] = H[1]; h[2] = H[2]; h[3] = H[3]; h[4] = H[4];
#else
                sha256_pub(2u + (py.w[0] & 1u), px.w, H);
                ripemd160_32(H, h);
#endif
                // BPRX: the hash160's first 12 bits (byte 0, then the high half of byte 1) against the prefix
                if (P.bprxOn && (((h[0] & 0xffu) << 4) | ((h[0] >> 12) & 0xfu)) == P.bprxPrefix)
                    bprx_add(bp, idx, h[0], h[1], h[2], h[3], h[4]);
                const uint32_t b = h[0] & 0xffffu;
                if (!((bm[b >> 5] >> (b & 31)) & 1u)) continue;
                // rare (n / 65536 of the keys): binary search for word 0, then the equal run
                uint32_t lo = 0, hi = P.ntargets;
                while (lo < hi) {
                    uint32_t mid = (lo + hi) >> 1;
                    if (w0[mid] < h[0]) lo = mid + 1; else hi = mid;
                }
                for (; lo < P.ntargets && w0[lo] == h[0]; lo++) {
                    device const uint32_t *r = rest + 4 * (size_t)lo;
                    if (r[0] == h[1] && r[1] == h[2] && r[2] == h[3] && r[3] == h[4]) {
                        uint32_t k = atomic_fetch_add_explicit(nhits, 1u, memory_order_relaxed);
                        if (k < P.maxHits) { hits[k].iter = iter; hits[k].tid = tid; hits[k].delta = delta; hits[k].target = index[lo]; }
                    }
                }
            }
        }
        qx = nqx;
        qy = nqy;
    }
    fe_norm(qx);                                         // canonical: the chain check compares words
    fe_norm(qy);
#pragma unroll
    for (int i = 0; i < 8; i++) { centres[(uint)i * T + tid] = qx.w[i]; centres[(uint)(8 + i) * T + tid] = qy.w[i]; }
}
