// bbsearch GPU kernels: every key of a contiguous range [from, from + limit) to its compressed P2PKH hash160, matched
// against a set of targets.
//
// Layout: thread t at iteration j owns the window of 2B+1 keys centred on index c = (j*T + t)*(2B+1) + B (keys
// from + c - B .. from + c + B). One Montgomery batch inversion of x(iG) - x(Q), i = 1..B, plus x(J) - x(Q) for the
// step to its next centre (J = T*(2B+1)*G), gives both Q + iG and Q - iG (same x difference). Then SHA-256 and
// RIPEMD-160 per key: the hashes are almost the whole cost.
//
// Built to a fatbin (SASS for the common cards + PTX for newer ones) and loaded by the host through the CUDA driver
// API, so the program itself needs no CUDA toolkit: the NVIDIA driver is enough. The same source builds for AMD cards
// with hipcc (make hipco: a code object per gfx target, loaded through HIP's module API; field.cuh's BB_AMD paths).

#if defined(__HIPCC__)
#include <hip/hip_runtime.h>
#endif
#include <stdint.h>
#include "field.cuh"
#include "hash.cuh"

#ifndef BATCH
#define BATCH 960
#endif
#define G2K 48
#ifndef BB_EXP
#define BB_EXP 0
#endif                       // 2^k * G for k < G2K: init() starts each thread at from + m*G, m < 2^G2K

struct Hit {
    uint32_t iter, tid;
    int32_t delta;                   // key index = (iter*T + tid)*(2B+1) + B + delta
    uint32_t target;                 // index into the target list as sent by the host
};

extern "C" {
__constant__ uint32_t c_gx[BATCH][8];    // x(i*G), i = 1..B (index i-1); B = 960 keeps all tables within 64 KB
__constant__ uint32_t c_gy[BATCH][8];
__constant__ uint32_t c_jx[8], c_jy[8];  // J = T*(2B+1)*G
__constant__ uint32_t c_g2x[G2K][8];     // 2^k * G
__constant__ uint32_t c_g2y[G2K][8];
__constant__ uint32_t c_bx[8], c_by[8];  // from * G
}

__device__ __forceinline__ void ld(fe &r, const uint32_t *p) {
#pragma unroll
    for (int i = 0; i < 8; i++) r.w[i] = p[i];
}

// ---------------------------------------------------------------- init: each thread's first centre

// Jacobian (X, Y, Z) += affine (x2, y2); never called with equal or opposite points (the scalars differ: see init)
__device__ void madd(fe &X, fe &Y, fe &Z, const fe &x2, const fe &y2) {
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
    fe_sub(t, t, v);                      // X3 = r^2 - H^3 - 2V
    fe_mul(Z, Z, h);                      // Z3 = Z*H
    fe_sub(v, v, t);
    fe_mul(v, r, v);
    fe_mul(hhh, Y, hhh);
    fe_sub(Y, v, hhh);                    // Y3 = r(V - X3) - Y*H^3
    X = t;
}

// centre of thread t: from*G + m*G, m = B + t*(2B+1) (a few thousand field operations, once per range)
extern "C" __global__ void __launch_bounds__(256) init(uint32_t *centres) {
    const uint32_t tid = blockIdx.x * blockDim.x + threadIdx.x;
    const uint64_t m = (uint64_t)BATCH + (uint64_t)tid * (2 * BATCH + 1);
    fe X, Y, Z, x2, y2;
    ld(X, c_bx);
    ld(Y, c_by);
    Z = fe{{1, 0, 0, 0, 0, 0, 0, 0}};
    for (int k = 0; k < G2K; k++) {
        if (!((m >> k) & 1)) continue;
        ld(x2, c_g2x[k]);
        ld(y2, c_g2y[k]);
        madd(X, Y, Z, x2, y2);
    }
    fe zi, zi2, zi3;
    fe_inv(zi, Z);
    fe_sqr(zi2, zi);
    fe_mul(zi3, zi2, zi);
    fe_mul(X, X, zi2);
    fe_mul(Y, Y, zi3);
#pragma unroll
    for (int i = 0; i < 8; i++) {
        centres[16 * (size_t)tid + i] = X.w[i];
        centres[16 * (size_t)tid + 8 + i] = Y.w[i];
    }
}

// ---------------------------------------------------------------- walk

struct Targets {
    const uint32_t *bitmap;           // 2^16 bits over the low 16 bits of word 0
    const uint32_t *w0;               // word 0 of every target, sorted
    const uint32_t *rest;             // words 1..4 of the target w0[i] (4 per entry)
    const uint32_t *index;            // its index in the host's list
    uint32_t n;
    uint32_t *bprx;                   // BPRX: 6 words a chunk of 2^16 keys (count, XOR of the hash160s); null: off
    uint32_t bprxPrefix;              // the 12 bits a candidate's hash160 begins with
};

// BPRX: a candidate into its chunk's count and XOR (one key in 4096: out of line, so the walk's hot code stays as it was)
__device__ __noinline__ void bprx_add(uint32_t *bprx, uint64_t idx, const uint32_t h[5]) {
    uint32_t *a = bprx + 6 * (size_t)(idx >> 16);
    atomicAdd(a, 1u);
#pragma unroll
    for (int k = 0; k < 5; k++) atomicXor(a + 1 + k, h[k]);
}

__device__ __forceinline__ void check(const fe &x, const fe &y, uint64_t idx, uint64_t limit, uint32_t iter,
                                      uint32_t tid, int32_t delta, const uint32_t *bm, const Targets &tg, Hit *hits,
                                      uint32_t *nhits, uint32_t maxHits) {
    if (idx >= limit) return;
    fe xn = x, yn = y;
    fe_norm(xn);
    fe_norm(yn);
    uint32_t H[8], h[5];
#if BB_EXP == 1
    // experiment: no hashes (the elliptic-curve part's own speed)
    h[0] = xn.w[0] ^ yn.w[0]; h[1] = xn.w[1]; h[2] = xn.w[2]; h[3] = xn.w[3]; h[4] = xn.w[4];
    (void)H;
#elif BB_EXP == 2
    // experiment: SHA-256 only
    sha256_pub(2u + (yn.w[0] & 1u), xn.w, H);
    h[0] = H[0]; h[1] = H[1]; h[2] = H[2]; h[3] = H[3]; h[4] = H[4];
#else
    sha256_pub(2u + (yn.w[0] & 1u), xn.w, H);
    ripemd160_32(H, h);
#endif
    // BPRX: a key whose hash160 begins with the prefix (its first 12 bits: byte 0, then the high half of byte 1) goes
    // into its chunk's count and XOR. Atomics, so lanes, iterations and the +-iG pairs may meet in any order; every key
    // of the range is checked here exactly once
    if (tg.bprx && (((h[0] & 0xffu) << 4) | ((h[0] >> 12) & 0xfu)) == tg.bprxPrefix) bprx_add(tg.bprx, idx, h);
    const uint32_t b = h[0] & 0xffffu;
    if (!((bm[b >> 5] >> (b & 31)) & 1u)) return;
    // rare (n / 65536 of the keys): binary search for word 0, then the equal run
    uint32_t lo = 0, hi = tg.n;
    while (lo < hi) {
        uint32_t mid = (lo + hi) >> 1;
        if (tg.w0[mid] < h[0]) lo = mid + 1; else hi = mid;
    }
    for (; lo < tg.n && tg.w0[lo] == h[0]; lo++) {
        const uint32_t *r = tg.rest + 4 * (size_t)lo;
        if (r[0] == h[1] && r[1] == h[2] && r[2] == h[3] && r[3] == h[4]) {
            uint32_t k = atomicAdd(nhits, 1u);
            if (k < maxHits) { hits[k].iter = iter; hits[k].tid = tid; hits[k].delta = delta; hits[k].target = tg.index[lo]; }
        }
    }
}

// P = Q + (gx, gy) given inv = 1 / (gx - Qx)
__device__ __forceinline__ void add_pt(fe &rx, fe &ry, const fe &qx, const fe &qy, const fe &gx, const fe &gy,
                                       const fe &inv) {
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

#ifndef MINB
#define MINB 2
#endif
// CUDA: at least MINB blocks per SM. HIP's second argument means something else (waves per execution unit): the
// thread count alone there
#if defined(__HIP_PLATFORM_AMD__) && defined(BB_WAVES)
// at least BB_WAVES waves per SIMD: the compiler keeps the VGPRs within what that leaves
#define BB_WALK_BOUNDS __launch_bounds__(256) __attribute__((amdgpu_waves_per_eu(BB_WAVES)))
#elif defined(__HIP_PLATFORM_AMD__)
#define BB_WALK_BOUNDS __launch_bounds__(256)
#else
#define BB_WALK_BOUNDS __launch_bounds__(256, MINB)
#endif
// iterations iter0 .. iter0+iters-1 of a range of `limit` keys; T = gridDim.x * blockDim.x
extern "C" __global__ void BB_WALK_BOUNDS
walk(uint32_t *centres, uint32_t iter0, uint32_t iters, uint64_t limit, const uint32_t *bitmap, const uint32_t *w0,
     const uint32_t *rest, const uint32_t *index, uint32_t ntargets, Hit *hits, uint32_t *nhits, uint32_t maxHits,
     uint32_t *bprx, uint32_t bprxPrefix) {
    __shared__ uint32_t bm[2048];
    for (int i = threadIdx.x; i < 2048; i += blockDim.x) bm[i] = bitmap[i];
    __syncthreads();
    const Targets tg = {bitmap, w0, rest, index, ntargets, bprx, bprxPrefix};

    const uint32_t tid = blockIdx.x * blockDim.x + threadIdx.x;
    const uint64_t T = (uint64_t)gridDim.x * blockDim.x;
    fe qx, qy;
    ld(qx, centres + 16 * (size_t)tid);
    ld(qy, centres + 16 * (size_t)tid + 8);
    fe pre[BATCH];                                       // prefix products of the x differences (local memory)

    for (uint32_t it = 0; it < iters; it++) {
        const uint32_t iter = iter0 + it;
        const uint64_t c = ((uint64_t)iter * T + tid) * (2 * BATCH + 1) + BATCH;   // the centre's key index
        if (c - BATCH >= limit) break;                   // the whole window is past the range (a last partial pass)
        fe acc, d, g;
        ld(g, c_gx[0]);
        fe_sub(acc, g, qx);
        pre[0] = acc;
        for (int i = 1; i < BATCH; i++) {
            ld(g, c_gx[i]);
            fe_sub(d, g, qx);
            fe_mul(acc, acc, d);
            pre[i] = acc;
        }
        ld(g, c_jx);
        fe_sub(d, g, qx);
        fe_mul(acc, acc, d);
        fe inv;
        fe_inv(inv, acc);                                // 1 / (d_1 * ... * d_B * d_J)

        fe invj, nqx, nqy, gyj;
        fe_mul(invj, inv, pre[BATCH - 1]);               // 1 / d_J
        fe_mul(inv, inv, d);                             // 1 / (d_1 * ... * d_B)
        ld(gyj, c_jy);
        add_pt(nqx, nqy, qx, qy, g, gyj, invj);

        // i = B .. 1: Q + iG and Q - iG; i = 0: Q itself. One call site of the hashes (they are ~4000 instructions:
        // three inlined copies would not fit the instruction cache)
        for (int i = BATCH; i >= 0; i--) {
            fe di, gx, gy;
            if (i > 0) {
                if (i > 1) fe_mul(di, inv, pre[i - 2]); else di = inv;   // 1 / d_i
                ld(gx, c_gx[i - 1]);
                fe_sub(d, gx, qx);
                fe_mul(inv, inv, d);                     // drop d_i from the running inverse
                ld(gy, c_gy[i - 1]);
            }
#pragma unroll 1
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
                check(px, py, c + delta, limit, iter, tid, delta, bm, tg, hits, nhits, maxHits);
            }
        }
        qx = nqx;
        qy = nqy;
    }
#pragma unroll
    for (int i = 0; i < 8; i++) {
        centres[16 * (size_t)tid + i] = qx.w[i];
        centres[16 * (size_t)tid + 8 + i] = qy.w[i];
    }
}
