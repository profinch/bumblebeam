// secp256k1 field arithmetic on the GPU: p = 2^256 - 2^32 - 977.
// An element is 8 x uint32, little-endian words (w[0] least significant). Values are kept "almost reduced"
// (anywhere in [0, 2^256)) between operations; fe_norm() makes them canonical (< p) before they are hashed.
#pragma once
#include <stdint.h>

#define FE_C 0x1000003D1ULL   // 2^256 mod p = 2^32 + 977

struct fe { uint32_t w[8]; };

// AMD (HIP, hipcc): no PTX. The carry chains are plain C on 64-bit sums (the compiler makes them v_add_co / v_addc_co
// and v_mad_u64_u32), the masked-fold add and sub of the PTX build are not used. The dedicated square (BB_SQR, its C
// form below) is +1.2% on an RX 7900 XTX and takes the walk from 197 to 142 VGPRs (2026-12-24)
#if defined(__HIP_PLATFORM_AMD__)
#define BB_AMD 1
#ifndef BB_FAST_SUB
#define BB_FAST_SUB 1
#endif
#else
#define BB_AMD 0
#endif

#ifndef BB_FAST_SUB
#define BB_FAST_SUB 1
#endif
#if BB_FAST_SUB && BB_AMD
// AMD: the masked fold of the PTX build in C: one carry (borrow) chain, C added (taken off) once if it carried
// (borrowed), a second carry on a rare branch
__device__ __forceinline__ void fe_add(fe &r, const fe &a, const fe &b) {
    uint32_t cy = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) { uint64_t t = (uint64_t)a.w[i] + b.w[i] + cy; r.w[i] = (uint32_t)t; cy = (uint32_t)(t >> 32); }
    const uint32_t m0 = (0u - cy) & 977u, m1 = cy;
    uint64_t t = (uint64_t)r.w[0] + m0; r.w[0] = (uint32_t)t; uint32_t c2 = (uint32_t)(t >> 32);
    t = (uint64_t)r.w[1] + m1 + c2; r.w[1] = (uint32_t)t; c2 = (uint32_t)(t >> 32);
#pragma unroll
    for (int i = 2; i < 8; i++) { t = (uint64_t)r.w[i] + c2; r.w[i] = (uint32_t)t; c2 = (uint32_t)(t >> 32); }
    if (c2) {
        uint64_t u = (uint64_t)r.w[0] + 977u; r.w[0] = (uint32_t)u; u >>= 32;
        u += (uint64_t)r.w[1] + 1u; r.w[1] = (uint32_t)u; u >>= 32;
#pragma unroll
        for (int i = 2; i < 8; i++) { u += r.w[i]; r.w[i] = (uint32_t)u; u >>= 32; }
    }
}
__device__ __forceinline__ void fe_sub(fe &r, const fe &a, const fe &b) {
    uint32_t bw = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) { uint64_t t = (uint64_t)a.w[i] - b.w[i] - bw; r.w[i] = (uint32_t)t; bw = (uint32_t)(t >> 63); }
    const uint32_t m0 = (0u - bw) & 977u, m1 = bw;
    uint64_t t = (uint64_t)r.w[0] - m0; r.w[0] = (uint32_t)t; uint32_t b2 = (uint32_t)(t >> 63);
    t = (uint64_t)r.w[1] - m1 - b2; r.w[1] = (uint32_t)t; b2 = (uint32_t)(t >> 63);
#pragma unroll
    for (int i = 2; i < 8; i++) { t = (uint64_t)r.w[i] - b2; r.w[i] = (uint32_t)t; b2 = (uint32_t)(t >> 63); }
    if (b2) {
        int64_t u = (int64_t)r.w[0] - 977; r.w[0] = (uint32_t)u; u >>= 32;
        u += (int64_t)r.w[1] - 1; r.w[1] = (uint32_t)u; u >>= 32;
#pragma unroll
        for (int i = 2; i < 8; i++) { u += (int64_t)r.w[i]; r.w[i] = (uint32_t)u; u >>= 32; }
    }
}
#elif BB_FAST_SUB
// r = a + b (mod p), almost reduced: one PTX carry chain, then C added once if it carried (masked, branch-free); a
// second carry needs a sum within C of 2^257 and is taken on a rare branch
__device__ __forceinline__ void fe_add(fe &r, const fe &a, const fe &b) {
    uint32_t cy, cy2;
    asm("add.cc.u32 %0, %9, %17;\n\t"
        "addc.cc.u32 %1, %10, %18;\n\t"
        "addc.cc.u32 %2, %11, %19;\n\t"
        "addc.cc.u32 %3, %12, %20;\n\t"
        "addc.cc.u32 %4, %13, %21;\n\t"
        "addc.cc.u32 %5, %14, %22;\n\t"
        "addc.cc.u32 %6, %15, %23;\n\t"
        "addc.cc.u32 %7, %16, %24;\n\t"
        "addc.u32 %8, 0, 0;"
        : "=r"(r.w[0]), "=r"(r.w[1]), "=r"(r.w[2]), "=r"(r.w[3]), "=r"(r.w[4]), "=r"(r.w[5]), "=r"(r.w[6]), "=r"(r.w[7]), "=r"(cy)
        : "r"(a.w[0]), "r"(a.w[1]), "r"(a.w[2]), "r"(a.w[3]), "r"(a.w[4]), "r"(a.w[5]), "r"(a.w[6]), "r"(a.w[7]),
          "r"(b.w[0]), "r"(b.w[1]), "r"(b.w[2]), "r"(b.w[3]), "r"(b.w[4]), "r"(b.w[5]), "r"(b.w[6]), "r"(b.w[7]));
    const uint32_t m0 = (0u - cy) & 977u, m1 = cy;          // C = 2^32 + 977 if it carried
    asm("add.cc.u32 %0, %0, %9;\n\t"
        "addc.cc.u32 %1, %1, %10;\n\t"
        "addc.cc.u32 %2, %2, 0;\n\t"
        "addc.cc.u32 %3, %3, 0;\n\t"
        "addc.cc.u32 %4, %4, 0;\n\t"
        "addc.cc.u32 %5, %5, 0;\n\t"
        "addc.cc.u32 %6, %6, 0;\n\t"
        "addc.cc.u32 %7, %7, 0;\n\t"
        "addc.u32 %8, 0, 0;"
        : "+r"(r.w[0]), "+r"(r.w[1]), "+r"(r.w[2]), "+r"(r.w[3]), "+r"(r.w[4]), "+r"(r.w[5]), "+r"(r.w[6]), "+r"(r.w[7]), "=r"(cy2)
        : "r"(m0), "r"(m1));
    if (cy2) {                                               // (rare) the result is tiny now: no further carry
        uint64_t t = (uint64_t)r.w[0] + 977u; r.w[0] = (uint32_t)t; t >>= 32;
        t += (uint64_t)r.w[1] + 1u; r.w[1] = (uint32_t)t; t >>= 32;
#pragma unroll
        for (int i = 2; i < 8; i++) { t += r.w[i]; r.w[i] = (uint32_t)t; t >>= 32; }
    }
}

// r = a - b (mod p): a borrow means 2^256 too much was wrapped in, i.e. C too much mod p: C is taken off once
// (masked); a second borrow needs a difference within C of -2^256 and is taken on a rare branch
__device__ __forceinline__ void fe_sub(fe &r, const fe &a, const fe &b) {
    uint32_t bw, bw2;
    asm("sub.cc.u32 %0, %9, %17;\n\t"
        "subc.cc.u32 %1, %10, %18;\n\t"
        "subc.cc.u32 %2, %11, %19;\n\t"
        "subc.cc.u32 %3, %12, %20;\n\t"
        "subc.cc.u32 %4, %13, %21;\n\t"
        "subc.cc.u32 %5, %14, %22;\n\t"
        "subc.cc.u32 %6, %15, %23;\n\t"
        "subc.cc.u32 %7, %16, %24;\n\t"
        "subc.u32 %8, 0, 0;"
        : "=r"(r.w[0]), "=r"(r.w[1]), "=r"(r.w[2]), "=r"(r.w[3]), "=r"(r.w[4]), "=r"(r.w[5]), "=r"(r.w[6]), "=r"(r.w[7]), "=r"(bw)
        : "r"(a.w[0]), "r"(a.w[1]), "r"(a.w[2]), "r"(a.w[3]), "r"(a.w[4]), "r"(a.w[5]), "r"(a.w[6]), "r"(a.w[7]),
          "r"(b.w[0]), "r"(b.w[1]), "r"(b.w[2]), "r"(b.w[3]), "r"(b.w[4]), "r"(b.w[5]), "r"(b.w[6]), "r"(b.w[7]));
    const uint32_t m0 = bw & 977u, m1 = bw & 1u;           // bw: 0 or all ones
    asm("sub.cc.u32 %0, %0, %9;\n\t"
        "subc.cc.u32 %1, %1, %10;\n\t"
        "subc.cc.u32 %2, %2, 0;\n\t"
        "subc.cc.u32 %3, %3, 0;\n\t"
        "subc.cc.u32 %4, %4, 0;\n\t"
        "subc.cc.u32 %5, %5, 0;\n\t"
        "subc.cc.u32 %6, %6, 0;\n\t"
        "subc.cc.u32 %7, %7, 0;\n\t"
        "subc.u32 %8, 0, 0;"
        : "+r"(r.w[0]), "+r"(r.w[1]), "+r"(r.w[2]), "+r"(r.w[3]), "+r"(r.w[4]), "+r"(r.w[5]), "+r"(r.w[6]), "+r"(r.w[7]), "=r"(bw2)
        : "r"(m0), "r"(m1));
    if (bw2) {                                               // (rare) close to 2^256 now: no further borrow
        int64_t t = (int64_t)r.w[0] - 977; r.w[0] = (uint32_t)t; t >>= 32;
        t += (int64_t)r.w[1] - 1; r.w[1] = (uint32_t)t; t >>= 32;
#pragma unroll
        for (int i = 2; i < 8; i++) { t += (int64_t)r.w[i]; r.w[i] = (uint32_t)t; t >>= 32; }
    }
}
#else
// r = a + b (mod p), almost reduced. A carry out of 2^256 is worth C; adding it can carry once more (rarely).
__device__ __forceinline__ void fe_add(fe &r, const fe &a, const fe &b) {
    uint64_t t = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) { t += (uint64_t)a.w[i] + b.w[i]; r.w[i] = (uint32_t)t; t >>= 32; }
    // fold the carry back in (twice covers the rare second carry). Branch-free on purpose: making the passes
    // conditional measured slower (1.78 vs 1.81 G/s).
#pragma unroll
    for (int k = 0; k < 2; k++) {
        uint64_t c = t * FE_C; t = 0;
#pragma unroll
        for (int i = 0; i < 8; i++) {
            t += (uint64_t)r.w[i] + (i == 0 ? (uint32_t)c : i == 1 ? (uint32_t)(c >> 32) : 0);
            r.w[i] = (uint32_t)t; t >>= 32;
        }
    }
}

// r = a - b (mod p): a borrow out of 2^256 means we are 2^256 too low, i.e. C too high mod p.
__device__ __forceinline__ void fe_sub(fe &r, const fe &a, const fe &b) {
    int64_t t = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) { t += (int64_t)a.w[i] - b.w[i]; r.w[i] = (uint32_t)t; t >>= 32; }
#pragma unroll
    for (int k = 0; k < 2; k++) {                 // t is 0 or -1: subtract C per borrow
        uint64_t c = (uint64_t)(-t) * FE_C; t = 0;
#pragma unroll
        for (int i = 0; i < 8; i++) {
            t += (int64_t)r.w[i] - (i == 0 ? (int64_t)(uint32_t)c : i == 1 ? (int64_t)(uint32_t)(c >> 32) : 0);
            r.w[i] = (uint32_t)t; t >>= 32;
        }
    }
}

#endif

#if BB_AMD
// r = lo + hi * (2^32 + 977) as 10 words (r9: 0/1): hi*977 into words 0..8, hi into words 1..9, one 64-bit sum per
// word (below 2^44: no overflow)
__device__ __forceinline__ void reduce512(uint32_t r[10], const uint32_t t[16]) {
    uint64_t acc = 0;
#pragma unroll
    for (int k = 0; k < 10; k++) {
        if (k < 8) acc += (uint64_t)t[k] + (uint64_t)t[8 + k] * 977u;
        if (k >= 1 && k <= 8) acc += t[7 + k];
        r[k] = (uint32_t)acc;
        acc >>= 32;
    }
}
#else
// One row of the schoolbook product in a PTX carry chain: t[0..8] += a * b (t8 written, not read: it is 0 before; PTX operands are distinct virtual registers, so outputs never alias inputs).
// The low halves go into t0..t7 with their carry into t8, then the high halves into t1..t8 (no carry out: the partial
// product so far is below 2^(32*9) times the row's weight).
__device__ __forceinline__ void mul_row(uint32_t &t0, uint32_t &t1, uint32_t &t2, uint32_t &t3, uint32_t &t4,
                                        uint32_t &t5, uint32_t &t6, uint32_t &t7, uint32_t &t8, uint32_t a, const fe &b) {
    asm("mad.lo.cc.u32 %0, %9, %10, %0;\n\t"
        "madc.lo.cc.u32 %1, %9, %11, %1;\n\t"
        "madc.lo.cc.u32 %2, %9, %12, %2;\n\t"
        "madc.lo.cc.u32 %3, %9, %13, %3;\n\t"
        "madc.lo.cc.u32 %4, %9, %14, %4;\n\t"
        "madc.lo.cc.u32 %5, %9, %15, %5;\n\t"
        "madc.lo.cc.u32 %6, %9, %16, %6;\n\t"
        "madc.lo.cc.u32 %7, %9, %17, %7;\n\t"
        "addc.u32 %8, 0, 0;\n\t"
        "mad.hi.cc.u32 %1, %9, %10, %1;\n\t"
        "madc.hi.cc.u32 %2, %9, %11, %2;\n\t"
        "madc.hi.cc.u32 %3, %9, %12, %3;\n\t"
        "madc.hi.cc.u32 %4, %9, %13, %4;\n\t"
        "madc.hi.cc.u32 %5, %9, %14, %5;\n\t"
        "madc.hi.cc.u32 %6, %9, %15, %6;\n\t"
        "madc.hi.cc.u32 %7, %9, %16, %7;\n\t"
        "madc.hi.u32 %8, %9, %17, %8;"
        : "+r"(t0), "+r"(t1), "+r"(t2), "+r"(t3), "+r"(t4), "+r"(t5), "+r"(t6), "+r"(t7), "=r"(t8)
        : "r"(a), "r"(b.w[0]), "r"(b.w[1]), "r"(b.w[2]), "r"(b.w[3]), "r"(b.w[4]), "r"(b.w[5]), "r"(b.w[6]), "r"(b.w[7]));
}

// r = lo + hi * (2^32 + 977) as 10 words (r9: 0/1)
__device__ __forceinline__ void reduce512(uint32_t r[10], const uint32_t t[16]) {
    asm("mad.lo.cc.u32 %0, %18, %26, %10;\n\t"
        "madc.lo.cc.u32 %1, %19, %26, %11;\n\t"
        "madc.lo.cc.u32 %2, %20, %26, %12;\n\t"
        "madc.lo.cc.u32 %3, %21, %26, %13;\n\t"
        "madc.lo.cc.u32 %4, %22, %26, %14;\n\t"
        "madc.lo.cc.u32 %5, %23, %26, %15;\n\t"
        "madc.lo.cc.u32 %6, %24, %26, %16;\n\t"
        "madc.lo.cc.u32 %7, %25, %26, %17;\n\t"
        "addc.u32 %8, 0, 0;\n\t"
        "mad.hi.cc.u32 %1, %18, %26, %1;\n\t"
        "madc.hi.cc.u32 %2, %19, %26, %2;\n\t"
        "madc.hi.cc.u32 %3, %20, %26, %3;\n\t"
        "madc.hi.cc.u32 %4, %21, %26, %4;\n\t"
        "madc.hi.cc.u32 %5, %22, %26, %5;\n\t"
        "madc.hi.cc.u32 %6, %23, %26, %6;\n\t"
        "madc.hi.cc.u32 %7, %24, %26, %7;\n\t"
        "madc.hi.u32 %8, %25, %26, %8;\n\t"
        "add.cc.u32 %1, %1, %18;\n\t"
        "addc.cc.u32 %2, %2, %19;\n\t"
        "addc.cc.u32 %3, %3, %20;\n\t"
        "addc.cc.u32 %4, %4, %21;\n\t"
        "addc.cc.u32 %5, %5, %22;\n\t"
        "addc.cc.u32 %6, %6, %23;\n\t"
        "addc.cc.u32 %7, %7, %24;\n\t"
        "addc.cc.u32 %8, %8, %25;\n\t"
        "addc.u32 %9, 0, 0;"
        : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]), "=r"(r[4]), "=r"(r[5]), "=r"(r[6]), "=r"(r[7]),
          "=r"(r[8]), "=r"(r[9])
        : "r"(t[0]), "r"(t[1]), "r"(t[2]), "r"(t[3]), "r"(t[4]), "r"(t[5]), "r"(t[6]), "r"(t[7]),
          "r"(t[8]), "r"(t[9]), "r"(t[10]), "r"(t[11]), "r"(t[12]), "r"(t[13]), "r"(t[14]), "r"(t[15]), "r"(977u));
}

#endif  // BB_AMD

// the fold of the 33-bit top back into 256 bits: r = lo + top * C, then a last carry once more (it cannot carry again)
__device__ __forceinline__ void fold_top(fe &r, const uint32_t q[10]) {
    const uint64_t top = ((uint64_t)q[9] << 32) | q[8];
    uint64_t acc = (uint64_t)q[0] + top * 977u;
    uint32_t lo[8];
    lo[0] = (uint32_t)acc; acc >>= 32;
    acc += (uint64_t)q[1] + top; lo[1] = (uint32_t)acc; acc >>= 32;
#pragma unroll
    for (int k = 2; k < 8; k++) { acc += q[k]; lo[k] = (uint32_t)acc; acc >>= 32; }
#if BB_FAST_SUB
#pragma unroll
    for (int k = 0; k < 8; k++) r.w[k] = lo[k];
    if (acc) {                                    // (rare: lo within 2^43 of 2^256)
        acc = (uint64_t)r.w[0] + 977u;            r.w[0] = (uint32_t)acc; acc >>= 32;
        acc += (uint64_t)r.w[1] + 1u;             r.w[1] = (uint32_t)acc; acc >>= 32;
#pragma unroll
        for (int k = 2; k < 8; k++) { acc += r.w[k]; r.w[k] = (uint32_t)acc; acc >>= 32; }
    }
#else
    const uint64_t c = acc * FE_C;
    acc = (uint64_t)lo[0] + (uint32_t)c;          r.w[0] = (uint32_t)acc; acc >>= 32;
    acc += (uint64_t)lo[1] + (uint32_t)(c >> 32); r.w[1] = (uint32_t)acc; acc >>= 32;
#pragma unroll
    for (int k = 2; k < 8; k++) { acc += lo[k]; r.w[k] = (uint32_t)acc; acc >>= 32; }
#endif
}


#if !BB_AMD
// Two-accumulator product: the low halves of a_i*b go into A at word i, the high halves into B at word i+1, each in
// its own carry chain. The chains are independent, so ptxas interleaves them (one chain alone is ~140 dependent
// instructions, latency-bound at this occupancy); A + B is added once at the end.
#define BB_CHAIN_OPS(t, a, b) "+r"(t[0]), "+r"(t[1]), "+r"(t[2]), "+r"(t[3]), "+r"(t[4]), "+r"(t[5]), "+r"(t[6]), "+r"(t[7]), "=r"(t[8]) \
    : "r"(a), "r"(b.w[0]), "r"(b.w[1]), "r"(b.w[2]), "r"(b.w[3]), "r"(b.w[4]), "r"(b.w[5]), "r"(b.w[6]), "r"(b.w[7])
// t[0..7] += lo(a * b[j]), carry into t[8] (written, not read)
__device__ __forceinline__ void lo_chain(uint32_t *t, uint32_t a, const fe &b) {
    asm("mad.lo.cc.u32 %0, %9, %10, %0;\n\t"
        "madc.lo.cc.u32 %1, %9, %11, %1;\n\t"
        "madc.lo.cc.u32 %2, %9, %12, %2;\n\t"
        "madc.lo.cc.u32 %3, %9, %13, %3;\n\t"
        "madc.lo.cc.u32 %4, %9, %14, %4;\n\t"
        "madc.lo.cc.u32 %5, %9, %15, %5;\n\t"
        "madc.lo.cc.u32 %6, %9, %16, %6;\n\t"
        "madc.lo.cc.u32 %7, %9, %17, %7;\n\t"
        "addc.u32 %8, 0, 0;"
        : BB_CHAIN_OPS(t, a, b));
}
// t[0..7] += hi(a * b[j]), carry into t[8]
__device__ __forceinline__ void hi_chain(uint32_t *t, uint32_t a, const fe &b) {
    asm("mad.hi.cc.u32 %0, %9, %10, %0;\n\t"
        "madc.hi.cc.u32 %1, %9, %11, %1;\n\t"
        "madc.hi.cc.u32 %2, %9, %12, %2;\n\t"
        "madc.hi.cc.u32 %3, %9, %13, %3;\n\t"
        "madc.hi.cc.u32 %4, %9, %14, %4;\n\t"
        "madc.hi.cc.u32 %5, %9, %15, %5;\n\t"
        "madc.hi.cc.u32 %6, %9, %16, %6;\n\t"
        "madc.hi.cc.u32 %7, %9, %17, %7;\n\t"
        "addc.u32 %8, 0, 0;"
        : BB_CHAIN_OPS(t, a, b));
}

#endif  // BB_AMD

#ifndef BB_MUL
#define BB_MUL 1
#endif
// 512-bit schoolbook product (PTX carry chains: two instructions per 32x32 partial product), then the reduction
// hi*2^256 = hi*C (mod p), C = 2^32 + 977. Result almost reduced.
#if BB_AMD
// rows of a_i * b with a 64-bit carry: a*b + t + carry < 2^64 (v_mad_u64_u32 and an add with carry per product)
__device__ __forceinline__ void fe_mul(fe &r, const fe &a, const fe &b) {
    uint32_t t[16];
#pragma unroll
    for (int i = 0; i < 16; i++) t[i] = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) {
        uint64_t c = 0;
#pragma unroll
        for (int j = 0; j < 8; j++) {
            c += (uint64_t)a.w[i] * b.w[j] + t[i + j];
            t[i + j] = (uint32_t)c;
            c >>= 32;
        }
        t[i + 8] = (uint32_t)c;
    }
    uint32_t q[10];
    reduce512(q, t);
    fold_top(r, q);
}
#elif BB_MUL == 1
__device__ __forceinline__ void fe_mul(fe &r, const fe &a, const fe &b) {
    uint32_t t[16];
#pragma unroll
    for (int i = 0; i < 8; i++) t[i] = 0;
    mul_row(t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], a.w[0], b);
    mul_row(t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], t[9], a.w[1], b);
    mul_row(t[2], t[3], t[4], t[5], t[6], t[7], t[8], t[9], t[10], a.w[2], b);
    mul_row(t[3], t[4], t[5], t[6], t[7], t[8], t[9], t[10], t[11], a.w[3], b);
    mul_row(t[4], t[5], t[6], t[7], t[8], t[9], t[10], t[11], t[12], a.w[4], b);
    mul_row(t[5], t[6], t[7], t[8], t[9], t[10], t[11], t[12], t[13], a.w[5], b);
    mul_row(t[6], t[7], t[8], t[9], t[10], t[11], t[12], t[13], t[14], a.w[6], b);
    mul_row(t[7], t[8], t[9], t[10], t[11], t[12], t[13], t[14], t[15], a.w[7], b);
    uint32_t q[10];
    reduce512(q, t);
    fold_top(r, q);
}
#else
__device__ __forceinline__ void fe_mul(fe &r, const fe &a, const fe &b) {
    uint32_t A[17], B[18];
#pragma unroll
    for (int i = 0; i < 8; i++) { A[i] = 0; B[i + 1] = 0; }
    B[0] = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) {
        lo_chain(A + i, a.w[i], b);          // A[i..i+8]
        hi_chain(B + i + 1, a.w[i], b);      // B[i+1..i+9]
    }
    // t = A + B (B[16], B[17] are 0: the product fits in 512 bits)
    uint32_t t[16];
    uint64_t c = 0;
#pragma unroll
    for (int k = 0; k < 16; k++) { c += (uint64_t)A[k] + B[k]; t[k] = (uint32_t)c; c >>= 32; }
    uint32_t q[10];
    reduce512(q, t);
    fold_top(r, q);
}
#endif

#ifndef BB_SQR
#define BB_SQR 1
#endif
#if BB_AMD && BB_SQR
// AMD: the 28 cross products once (rows with a 64-bit carry, as fe_mul), doubled by funnel shifts, then the 8 squares
// on the diagonal
__device__ __forceinline__ void fe_sqr(fe &r, const fe &a) {
    uint32_t t[16];
#pragma unroll
    for (int i = 0; i < 16; i++) t[i] = 0;
#pragma unroll
    for (int i = 0; i < 7; i++) {
        uint64_t c = 0;
#pragma unroll
        for (int j = i + 1; j < 8; j++) {
            c += (uint64_t)a.w[i] * a.w[j] + t[i + j];
            t[i + j] = (uint32_t)c;
            c >>= 32;
        }
        t[i + 8] = (uint32_t)c;
    }
#pragma unroll
    for (int i = 15; i > 0; i--) t[i] = __funnelshift_l(t[i - 1], t[i], 1);
    t[0] = 0;
    uint64_t c = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) {
        c += (uint64_t)a.w[i] * a.w[i] + t[2 * i];
        t[2 * i] = (uint32_t)c;
        c >>= 32;
        c += t[2 * i + 1];
        t[2 * i + 1] = (uint32_t)c;
        c >>= 32;
    }
    uint32_t q[10];
    reduce512(q, t);
    fold_top(r, q);
}
#elif BB_SQR
// a dedicated square: the 28 cross products once (PTX carry chains, rows as in mul_row), doubled by funnel shifts,
// then the 8 squares on the diagonal in one chain: ~94 multiply-adds and shifts where fe_mul(a, a) takes ~136.
// +3.2% keys/s on an RTX 3090, +3.7% on an RTX 5090 (2026-12-13); tests/field_test.cu checks it against fe_mul
__device__ __forceinline__ void fe_sqr(fe &r, const fe &a) {
    uint32_t t[16];
#pragma unroll
    for (int i = 0; i < 16; i++) t[i] = 0;
    asm(
        "mad.lo.cc.u32 %0, %14, %15, %0;\n\t"
        "madc.lo.cc.u32 %1, %14, %16, %1;\n\t"
        "madc.lo.cc.u32 %2, %14, %17, %2;\n\t"
        "madc.lo.cc.u32 %3, %14, %18, %3;\n\t"
        "madc.lo.cc.u32 %4, %14, %19, %4;\n\t"
        "madc.lo.cc.u32 %5, %14, %20, %5;\n\t"
        "madc.lo.cc.u32 %6, %14, %21, %6;\n\t"
        "addc.u32 %7, 0, 0;\n\t"
        "mad.hi.cc.u32 %1, %14, %15, %1;\n\t"
        "madc.hi.cc.u32 %2, %14, %16, %2;\n\t"
        "madc.hi.cc.u32 %3, %14, %17, %3;\n\t"
        "madc.hi.cc.u32 %4, %14, %18, %4;\n\t"
        "madc.hi.cc.u32 %5, %14, %19, %5;\n\t"
        "madc.hi.cc.u32 %6, %14, %20, %6;\n\t"
        "madc.hi.u32 %7, %14, %21, %7;\n\t"
        "mad.lo.cc.u32 %2, %15, %16, %2;\n\t"
        "madc.lo.cc.u32 %3, %15, %17, %3;\n\t"
        "madc.lo.cc.u32 %4, %15, %18, %4;\n\t"
        "madc.lo.cc.u32 %5, %15, %19, %5;\n\t"
        "madc.lo.cc.u32 %6, %15, %20, %6;\n\t"
        "madc.lo.cc.u32 %7, %15, %21, %7;\n\t"
        "addc.u32 %8, 0, 0;\n\t"
        "mad.hi.cc.u32 %3, %15, %16, %3;\n\t"
        "madc.hi.cc.u32 %4, %15, %17, %4;\n\t"
        "madc.hi.cc.u32 %5, %15, %18, %5;\n\t"
        "madc.hi.cc.u32 %6, %15, %19, %6;\n\t"
        "madc.hi.cc.u32 %7, %15, %20, %7;\n\t"
        "madc.hi.u32 %8, %15, %21, %8;\n\t"
        "mad.lo.cc.u32 %4, %16, %17, %4;\n\t"
        "madc.lo.cc.u32 %5, %16, %18, %5;\n\t"
        "madc.lo.cc.u32 %6, %16, %19, %6;\n\t"
        "madc.lo.cc.u32 %7, %16, %20, %7;\n\t"
        "madc.lo.cc.u32 %8, %16, %21, %8;\n\t"
        "addc.u32 %9, 0, 0;\n\t"
        "mad.hi.cc.u32 %5, %16, %17, %5;\n\t"
        "madc.hi.cc.u32 %6, %16, %18, %6;\n\t"
        "madc.hi.cc.u32 %7, %16, %19, %7;\n\t"
        "madc.hi.cc.u32 %8, %16, %20, %8;\n\t"
        "madc.hi.u32 %9, %16, %21, %9;\n\t"
        "mad.lo.cc.u32 %6, %17, %18, %6;\n\t"
        "madc.lo.cc.u32 %7, %17, %19, %7;\n\t"
        "madc.lo.cc.u32 %8, %17, %20, %8;\n\t"
        "madc.lo.cc.u32 %9, %17, %21, %9;\n\t"
        "addc.u32 %10, 0, 0;\n\t"
        "mad.hi.cc.u32 %7, %17, %18, %7;\n\t"
        "madc.hi.cc.u32 %8, %17, %19, %8;\n\t"
        "madc.hi.cc.u32 %9, %17, %20, %9;\n\t"
        "madc.hi.u32 %10, %17, %21, %10;\n\t"
        "mad.lo.cc.u32 %8, %18, %19, %8;\n\t"
        "madc.lo.cc.u32 %9, %18, %20, %9;\n\t"
        "madc.lo.cc.u32 %10, %18, %21, %10;\n\t"
        "addc.u32 %11, 0, 0;\n\t"
        "mad.hi.cc.u32 %9, %18, %19, %9;\n\t"
        "madc.hi.cc.u32 %10, %18, %20, %10;\n\t"
        "madc.hi.u32 %11, %18, %21, %11;\n\t"
        "mad.lo.cc.u32 %10, %19, %20, %10;\n\t"
        "madc.lo.cc.u32 %11, %19, %21, %11;\n\t"
        "addc.u32 %12, 0, 0;\n\t"
        "mad.hi.cc.u32 %11, %19, %20, %11;\n\t"
        "madc.hi.u32 %12, %19, %21, %12;\n\t"
        "mad.lo.cc.u32 %12, %20, %21, %12;\n\t"
        "addc.u32 %13, 0, 0;\n\t"
        "mad.hi.u32 %13, %20, %21, %13;\n\t"
        : "+r"(t[1]), "+r"(t[2]), "+r"(t[3]), "+r"(t[4]), "+r"(t[5]), "+r"(t[6]), "+r"(t[7]), "+r"(t[8]), "+r"(t[9]), "+r"(t[10]), "+r"(t[11]), "+r"(t[12]), "+r"(t[13]), "+r"(t[14])
        : "r"(a.w[0]), "r"(a.w[1]), "r"(a.w[2]), "r"(a.w[3]), "r"(a.w[4]), "r"(a.w[5]), "r"(a.w[6]), "r"(a.w[7]));
#pragma unroll
    for (int i = 15; i > 0; i--) t[i] = __funnelshift_l(t[i - 1], t[i], 1);
    t[0] = 0;
    asm(
        "mad.lo.cc.u32 %0, %16, %16, %0;\n\t"
        "madc.hi.cc.u32 %1, %16, %16, %1;\n\t"
        "madc.lo.cc.u32 %2, %17, %17, %2;\n\t"
        "madc.hi.cc.u32 %3, %17, %17, %3;\n\t"
        "madc.lo.cc.u32 %4, %18, %18, %4;\n\t"
        "madc.hi.cc.u32 %5, %18, %18, %5;\n\t"
        "madc.lo.cc.u32 %6, %19, %19, %6;\n\t"
        "madc.hi.cc.u32 %7, %19, %19, %7;\n\t"
        "madc.lo.cc.u32 %8, %20, %20, %8;\n\t"
        "madc.hi.cc.u32 %9, %20, %20, %9;\n\t"
        "madc.lo.cc.u32 %10, %21, %21, %10;\n\t"
        "madc.hi.cc.u32 %11, %21, %21, %11;\n\t"
        "madc.lo.cc.u32 %12, %22, %22, %12;\n\t"
        "madc.hi.cc.u32 %13, %22, %22, %13;\n\t"
        "madc.lo.cc.u32 %14, %23, %23, %14;\n\t"
        "madc.hi.u32 %15, %23, %23, %15;\n\t"
        : "+r"(t[0]), "+r"(t[1]), "+r"(t[2]), "+r"(t[3]), "+r"(t[4]), "+r"(t[5]), "+r"(t[6]), "+r"(t[7]), "+r"(t[8]), "+r"(t[9]), "+r"(t[10]), "+r"(t[11]), "+r"(t[12]), "+r"(t[13]), "+r"(t[14]), "+r"(t[15])
        : "r"(a.w[0]), "r"(a.w[1]), "r"(a.w[2]), "r"(a.w[3]), "r"(a.w[4]), "r"(a.w[5]), "r"(a.w[6]), "r"(a.w[7]));
    uint32_t q[10];
    reduce512(q, t);
    fold_top(r, q);
}
#else
__device__ __forceinline__ void fe_sqr(fe &r, const fe &a) { fe_mul(r, a, a); }
#endif

// canonical form: subtract p once if a >= p  (a >= p  <=>  a + C carries out of 2^256)
__device__ __forceinline__ void fe_norm(fe &a) {
#if BB_FAST_SUB
    // a >= p needs words 2..7 all ones (p's are): one test, the full check on a rare branch
    if ((a.w[2] & a.w[3] & a.w[4] & a.w[5] & a.w[6] & a.w[7]) != 0xFFFFFFFFu) return;
#endif
    uint64_t t = (uint64_t)a.w[0] + (uint32_t)FE_C;
    uint32_t s[8];
    s[0] = (uint32_t)t; t >>= 32;
    t += (uint64_t)a.w[1] + (uint32_t)(FE_C >> 32); s[1] = (uint32_t)t; t >>= 32;
#pragma unroll
    for (int i = 2; i < 8; i++) { t += a.w[i]; s[i] = (uint32_t)t; t >>= 32; }
    if (t) {
#pragma unroll
        for (int i = 0; i < 8; i++) a.w[i] = s[i];
    }
}

__device__ __forceinline__ void fe_sqrn(fe &r, const fe &a, int n) {
    r = a;
    for (int i = 0; i < n; i++) fe_sqr(r, r);
}

// a^(p-2) with libsecp256k1's addition chain: 255 squarings, 15 multiplications.
__device__ void fe_inv(fe &r, const fe &a) {
    fe x2, x3, x6, x9, x11, x22, x44, x88, x176, x220, x223, t1;
    fe_sqr(x2, a); fe_mul(x2, x2, a);
    fe_sqr(x3, x2); fe_mul(x3, x3, a);
    fe_sqrn(x6, x3, 3); fe_mul(x6, x6, x3);
    fe_sqrn(x9, x6, 3); fe_mul(x9, x9, x3);
    fe_sqrn(x11, x9, 2); fe_mul(x11, x11, x2);
    fe_sqrn(x22, x11, 11); fe_mul(x22, x22, x11);
    fe_sqrn(x44, x22, 22); fe_mul(x44, x44, x22);
    fe_sqrn(x88, x44, 44); fe_mul(x88, x88, x44);
    fe_sqrn(x176, x88, 88); fe_mul(x176, x176, x88);
    fe_sqrn(x220, x176, 44); fe_mul(x220, x220, x44);
    fe_sqrn(x223, x220, 3); fe_mul(x223, x223, x3);
    // tail: 23 x sqr, *x22, 5 x sqr, *a, 3 x sqr, *x2, 2 x sqr, *a
    fe_sqrn(t1, x223, 23); fe_mul(t1, t1, x22);
    fe_sqrn(t1, t1, 5); fe_mul(t1, t1, a);
    fe_sqrn(t1, t1, 3); fe_mul(t1, t1, x2);
    fe_sqrn(t1, t1, 2); fe_mul(r, t1, a);
}

// canonical-only helpers (inputs already < p): no folding passes
__device__ __constant__ uint32_t FE_P[8] = {0xFFFFFC2Fu, 0xFFFFFFFEu, 0xFFFFFFFFu, 0xFFFFFFFFu,
                                            0xFFFFFFFFu, 0xFFFFFFFFu, 0xFFFFFFFFu, 0xFFFFFFFFu};

// r = p - a for canonical a != 0 (on the curve y != 0, and x + beta*x != 0): canonical
__device__ __forceinline__ void fe_neg_c(fe &r, const fe &a) {
    int64_t t = 0;
#pragma unroll
    for (int i = 0; i < 8; i++) { t += (int64_t)FE_P[i] - a.w[i]; r.w[i] = (uint32_t)t; t >>= 32; }
}

// r = a + b mod p for canonical a, b: canonical
__device__ __forceinline__ void fe_add_c(fe &r, const fe &a, const fe &b) {
    uint64_t t = 0;
    uint32_t s[8];
#pragma unroll
    for (int i = 0; i < 8; i++) { t += (uint64_t)a.w[i] + b.w[i]; s[i] = (uint32_t)t; t >>= 32; }
    uint32_t carry = (uint32_t)t;
    // s >= p  <=>  s + C carries out of 2^256 (or the sum already did)
    uint64_t u = (uint64_t)s[0] + (uint32_t)FE_C;
    uint32_t v[8];
    v[0] = (uint32_t)u; u >>= 32;
    u += (uint64_t)s[1] + (uint32_t)(FE_C >> 32); v[1] = (uint32_t)u; u >>= 32;
#pragma unroll
    for (int i = 2; i < 8; i++) { u += s[i]; v[i] = (uint32_t)u; u >>= 32; }
    const bool ge = carry | (uint32_t)u;
#pragma unroll
    for (int i = 0; i < 8; i++) r.w[i] = ge ? v[i] : s[i];
}
