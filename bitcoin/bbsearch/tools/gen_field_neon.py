#!/usr/bin/env python3
# Writes host/cpu/field_neon.hpp: secp256k1's field on four values at once with NEON (AArch64), the scheme of
# libsecp256k1's 10x26 field (MIT): ten 26-bit limbs, the product's columns reduced as they are summed with
# 2^260 = 0x3D10 + 0x400 * 2^26 (mod p). Run: python3 tools/gen_field_neon.py > host/cpu/field_neon.hpp

def columns(sq):
    """the product's steps as in the 10x26 mul: d0 (column 9), then for k = 0..8 the c column k and the d column k+10.
    For a square the pair (i, j), (j, i) is one product of 2a[i] and a[j]."""
    def terms(k, lo, hi):
        t = [(i, k - i) for i in range(lo, hi + 1) if 0 <= k - i <= 9]
        if not sq: return [(f"a.n[{i}]", f"b.n[{j}]") for i, j in t]
        out = []
        for i, j in t:
            if i < j: out.append((f"a2[{i}]", f"a.n[{j}]"))
            elif i == j: out.append((f"a.n[{i}]", f"a.n[{i}]"))
        return out
    d0 = terms(9, 0, 9)
    steps = [(terms(k, 0, k) if k else [], terms(k + 10, k + 1, 9)) for k in range(9)]
    return d0, steps

def body(sq):
    """The 10x26 product's steps. Each column's products go to a fresh accumulator (UMULL, then UMLAL), added to the
    running c or d only once the carry before it is done: the products never wait on the carries, so the multiplies
    of the next columns run while one column is reduced"""
    L = []
    d0, steps = columns(sq)
    if sq: L.append("    uint32x4_t a2[9]; for (int i = 0; i < 9; i++) a2[i] = vshlq_n_u32(a.n[i], 1);")
    def sum_into(name, terms):
        (x0, y0), rest = terms[0], terms[1:]
        L.append(f"    Acc {name} = mull({x0}, {y0});")
        for x, y in rest: L.append(f"    madd({name}, {x}, {y});")
    sum_into("d", d0)
    L.append("    const uint32x4_t t9 = low26(d); shr26(d);")
    a0 = ("a.n[0]", "a.n[0]") if sq else ("a.n[0]", "b.n[0]")
    sum_into("c", [a0])
    for k, (cp, dp) in enumerate(steps):
        if cp:
            sum_into(f"pc{k}", cp)
        sum_into(f"pd{k}", dp)
        if cp: L.append(f"    acc(c, pc{k});")
        L.append(f"    acc(d, pd{k});")
        L.append(f"    const uint32x4_t u{k} = low26(d); shr26(d); maddk(c, u{k}, R0);")
        if k < 8: L.append(f"    const uint32x4_t t{k} = low26(c); shr26(c); addshl10(c, u{k});")
    L += ["    r.n[3] = t3; r.n[4] = t4; r.n[5] = t5; r.n[6] = t6; r.n[7] = t7;",
          "    r.n[8] = low26(c); shr26(c); addshl10(c, u8);",
          "    maddw(c, d, R0); addw(c, t9);",
          "    r.n[9] = vandq_u32(pack(c), vdupq_n_u32(M >> 4)); shr22(c); maddw(c, d, R1 << 4);",
          "    d = mul977(c); addw(d, t0);",
          "    r.n[0] = low26(d); shr26(d);",
          "    addshl6(d, c); addw(d, t1);",
          "    r.n[1] = low26(d); shr26(d);",
          "    addw(d, t2); r.n[2] = pack(d);"]
    return "\n".join(L)

# field52.hpp's mul and sqr, statement by statement, their names apart from the NEON product's
S_MUL = """u128 sc, sd; uint64_t st3, st4, stx, su0;
const uint64_t x0 = A.n[0], x1 = A.n[1], x2 = A.n[2], x3 = A.n[3], x4 = A.n[4];
const uint64_t y0 = B.n[0], y1 = B.n[1], y2 = B.n[2], y3 = B.n[3], y4 = B.n[4];
sd = (u128)x0 * y3 + (u128)x1 * y2;
sd += (u128)x2 * y1 + (u128)x3 * y0;
sc = (u128)x4 * y4;
sd += (u128)R52 * (uint64_t)sc; sc >>= 64;
st3 = (uint64_t)sd & M52; sd >>= 52;
sd += (u128)x0 * y4 + (u128)x1 * y3;
sd += (u128)x2 * y2 + (u128)x3 * y1;
sd += (u128)x4 * y0;
sd += (u128)(R52 << 12) * (uint64_t)sc;
st4 = (uint64_t)sd & M52; sd >>= 52;
stx = st4 >> 48; st4 &= (M52 >> 4);
sc = (u128)x0 * y0;
sd += (u128)x1 * y4 + (u128)x2 * y3;
sd += (u128)x3 * y2 + (u128)x4 * y1;
su0 = (uint64_t)sd & M52; sd >>= 52;
su0 = (su0 << 4) | stx;
sc += (u128)su0 * (R52 >> 4);
rs.n[0] = (uint64_t)sc & M52; sc >>= 52;
sc += (u128)x0 * y1 + (u128)x1 * y0;
sd += (u128)x2 * y4 + (u128)x3 * y3;
sd += (u128)x4 * y2;
sc += (u128)((uint64_t)sd & M52) * R52; sd >>= 52;
rs.n[1] = (uint64_t)sc & M52; sc >>= 52;
sc += (u128)x0 * y2 + (u128)x1 * y1;
sc += (u128)x2 * y0;
sd += (u128)x3 * y4 + (u128)x4 * y3;
sc += (u128)R52 * (uint64_t)sd; sd >>= 64;
rs.n[2] = (uint64_t)sc & M52; sc >>= 52;
sc += (u128)(R52 << 12) * (uint64_t)sd + st3;
rs.n[3] = (uint64_t)sc & M52; sc >>= 52;
sc += st4;
rs.n[4] = (uint64_t)sc;"""
S_SQR = """u128 sc, sd; uint64_t st3, st4, stx, su0;
uint64_t x0 = A.n[0], x1 = A.n[1], x2 = A.n[2], x3 = A.n[3], x4 = A.n[4];
sd = (u128)(x0 * 2) * x3 + (u128)(x1 * 2) * x2;
sc = (u128)x4 * x4;
sd += (u128)R52 * (uint64_t)sc; sc >>= 64;
st3 = (uint64_t)sd & M52; sd >>= 52;
x4 *= 2;
sd += (u128)x0 * x4 + (u128)(x1 * 2) * x3;
sd += (u128)x2 * x2;
sd += (u128)(R52 << 12) * (uint64_t)sc;
st4 = (uint64_t)sd & M52; sd >>= 52;
stx = st4 >> 48; st4 &= (M52 >> 4);
sc = (u128)x0 * x0;
sd += (u128)x1 * x4 + (u128)(x2 * 2) * x3;
su0 = (uint64_t)sd & M52; sd >>= 52;
su0 = (su0 << 4) | stx;
sc += (u128)su0 * (R52 >> 4);
rs.n[0] = (uint64_t)sc & M52; sc >>= 52;
x0 *= 2;
sc += (u128)x0 * x1;
sd += (u128)x2 * x4 + (u128)x3 * x3;
sc += (u128)((uint64_t)sd & M52) * R52; sd >>= 52;
rs.n[1] = (uint64_t)sc & M52; sc >>= 52;
sc += (u128)x0 * x2 + (u128)x1 * x1;
sd += (u128)x3 * x4;
sc += (u128)R52 * (uint64_t)sd; sd >>= 64;
rs.n[2] = (uint64_t)sc & M52; sc >>= 52;
sc += (u128)(R52 << 12) * (uint64_t)sd + st3;
rs.n[3] = (uint64_t)sc & M52; sc >>= 52;
sc += st4;
rs.n[4] = (uint64_t)sc;"""

def body5(sq):
    """The four lanes' product with a fifth value's (52-bit limbs, the general registers' multiplier) between its
    statements: a line of the one, then as many of the other as keeps both spread evenly"""
    nl = body(sq).split("\n")
    sl = ["    " + x for x in (S_SQR if sq else S_MUL).split("\n")]
    head, sl = sl[:2 if sq else 3], sl[2 if sq else 3:]
    out, done = list(head), 0
    for i, x in enumerate(nl):
        out.append(x)
        want = (i + 1) * len(sl) // len(nl)
        out += sl[done:want]
        done = want
    return "\n".join(out)

print(r'''// Generated by tools/gen_field_neon.py: do not edit by hand.
// The CPU search's field on ARM64: four values at once with NEON, each 26-bit limb of the four one uint32x4 (lane j
// the value j). The scheme of libsecp256k1's 10x26 field (MIT), written here for this search: ten 26-bit limbs (the
// last 22 bits), magnitude m as there (each limb at most 2m(2^26 - 1)); a product or square takes inputs of magnitude
// 8 at most and gives magnitude 1, normalize() gives the one value below p. Why NEON: a Cortex-A76 (Raspberry Pi 5)
// multiplies 64 x 64 bits once in 3-4 cycles (MUL, UMULH), but 2 x (32 x 32) bits every cycle (UMLAL): 4 values here
// cost 2.75 times less than 4 in field52.hpp. tests/cpu_test.cpp checks it against a bitwise reference.
#pragma once
#include <arm_neon.h>
#include <stdint.h>
#include "field_common.hpp"
#include "field52.hpp"

namespace fneon {

static const uint32_t M = 0x3FFFFFF, R0 = 0x3D10, R1 = 0x400;

struct Fe { uint32x4_t n[10]; };
// a 64-bit accumulator a lane: lanes 0, 1 in lo, lanes 2, 3 in hi
struct Acc { uint64x2_t lo, hi; };

static inline Acc mull(uint32x4_t a, uint32x4_t b) { return Acc{vmull_u32(vget_low_u32(a), vget_low_u32(b)), vmull_high_u32(a, b)}; }
static inline void acc(Acc &s, const Acc &x) { s.lo = vaddq_u64(s.lo, x.lo); s.hi = vaddq_u64(s.hi, x.hi); }
static inline void madd(Acc &s, uint32x4_t a, uint32x4_t b) {            // s += a * b
    s.lo = vmlal_u32(s.lo, vget_low_u32(a), vget_low_u32(b));
    s.hi = vmlal_high_u32(s.hi, a, b);
}
static inline void maddk(Acc &s, uint32x4_t a, uint32_t k) {             // s += a * k
    s.lo = vmlal_n_u32(s.lo, vget_low_u32(a), k);
    s.hi = vmlal_high_n_u32(s.hi, a, k);
}
static inline void maddw(Acc &s, const Acc &x, uint32_t k) {             // s += x * k (x below 2^32: the carry past column 18)
    s.lo = vmlal_n_u32(s.lo, vmovn_u64(x.lo), k);
    s.hi = vmlal_n_u32(s.hi, vmovn_u64(x.hi), k);
}
// x * 977 (R0 >> 4) and s += x * 64 (R1 >> 4) by shifts: x here (the product's part past 2^256) may pass 2^32
static inline uint64x2_t m977(uint64x2_t x) {
    return vaddq_u64(vsubq_u64(vsubq_u64(vshlq_n_u64(x, 10), vshlq_n_u64(x, 5)), vshlq_n_u64(x, 4)), x);
}
static inline Acc mul977(const Acc &x) { return Acc{m977(x.lo), m977(x.hi)}; }
static inline void addshl6(Acc &s, const Acc &x) { s.lo = vaddq_u64(s.lo, vshlq_n_u64(x.lo, 6)); s.hi = vaddq_u64(s.hi, vshlq_n_u64(x.hi, 6)); }
// s += a * R1 (2^10) by a widening shift: the multiplier is the busy pipeline
static inline void addshl10(Acc &s, uint32x4_t a) {
    s.lo = vaddq_u64(s.lo, vshll_n_u32(vget_low_u32(a), 10));
    s.hi = vaddq_u64(s.hi, vshll_high_n_u32(a, 10));
}
static inline void addw(Acc &s, uint32x4_t a) { s.lo = vaddw_u32(s.lo, vget_low_u32(a)); s.hi = vaddw_high_u32(s.hi, a); }
static inline void shr26(Acc &s) { s.lo = vshrq_n_u64(s.lo, 26); s.hi = vshrq_n_u64(s.hi, 26); }
static inline void shr22(Acc &s) { s.lo = vshrq_n_u64(s.lo, 22); s.hi = vshrq_n_u64(s.hi, 22); }
static inline uint32x4_t pack(const Acc &s) { return vcombine_u32(vmovn_u64(s.lo), vmovn_u64(s.hi)); }
static inline uint32x4_t low26(const Acc &s) { return vandq_u32(pack(s), vdupq_n_u32(M)); }

// four values from 4x64-bit limbs each (below 2^256)
static inline Fe from64(const uint64_t *d0, const uint64_t *d1, const uint64_t *d2, const uint64_t *d3) {
    const uint64_t *d[4] = {d0, d1, d2, d3};
    uint32_t t[10][4];
    for (int j = 0; j < 4; j++) {
        const uint64_t *v = d[j];
        t[0][j] = (uint32_t)(v[0] & M);
        t[1][j] = (uint32_t)((v[0] >> 26) & M);
        t[2][j] = (uint32_t)((v[0] >> 52 | v[1] << 12) & M);
        t[3][j] = (uint32_t)((v[1] >> 14) & M);
        t[4][j] = (uint32_t)((v[1] >> 40 | v[2] << 24) & M);
        t[5][j] = (uint32_t)((v[2] >> 2) & M);
        t[6][j] = (uint32_t)((v[2] >> 28) & M);
        t[7][j] = (uint32_t)((v[2] >> 54 | v[3] << 10) & M);
        t[8][j] = (uint32_t)((v[3] >> 16) & M);
        t[9][j] = (uint32_t)(v[3] >> 42);
    }
    Fe r;
    for (int i = 0; i < 10; i++) r.n[i] = vld1q_u32(t[i]);
    return r;
}
// one value in all four lanes
static inline Fe splat64(const uint64_t *d) { return from64(d, d, d, d); }
// lane 0 of a in all four
static inline Fe dup0(const Fe &a) { Fe r; for (int i = 0; i < 10; i++) r.n[i] = vdupq_laneq_u32(a.n[i], 0); return r; }

static inline void add(Fe &r, const Fe &a, const Fe &b) { for (int i = 0; i < 10; i++) r.n[i] = vaddq_u32(a.n[i], b.n[i]); }

// r = -a, a of magnitude m at most: 2(m+1)p - a; magnitude m + 1
static inline void neg(Fe &r, const Fe &a, int m) {
    const uint32_t k = 2 * (uint32_t)(m + 1);
    r.n[0] = vsubq_u32(vdupq_n_u32(0x3FFFC2Fu * k), a.n[0]);
    r.n[1] = vsubq_u32(vdupq_n_u32(0x3FFFFBFu * k), a.n[1]);
    for (int i = 2; i < 9; i++) r.n[i] = vsubq_u32(vdupq_n_u32(0x3FFFFFFu * k), a.n[i]);
    r.n[9] = vsubq_u32(vdupq_n_u32(0x03FFFFFu * k), a.n[9]);
}

// magnitude 1: the top's bits past 2^256 folded (2^256 = 2^32 + 977 mod p), the carries moved up
static inline void normalize_weak(Fe &r) {
    const uint32x4_t m = vdupq_n_u32(M);
    const uint32x4_t x = vshrq_n_u32(r.n[9], 22);
    r.n[9] = vandq_u32(r.n[9], vdupq_n_u32(M >> 4));
    r.n[0] = vmlaq_n_u32(r.n[0], x, 0x3D1);
    r.n[1] = vaddq_u32(r.n[1], vshlq_n_u32(x, 6));
    for (int i = 0; i < 9; i++) {
        r.n[i + 1] = vaddq_u32(r.n[i + 1], vshrq_n_u32(r.n[i], 26));
        r.n[i] = vandq_u32(r.n[i], m);
    }
}

// the one value below p: after the weak pass one fold of 2^256 - p (0x1000003D1, the 2^256 dropped) when a 2^256 is
// left (the top's bit 22) or the value is p or more; the two never meet
static inline void normalize(Fe &r) {
    normalize_weak(r);
    // below 2^256 - 2^234 in every lane (the top below 0x3FFFFF): already the one value below p. Otherwise (about once
    // in 4 million) the exact test and fold below
    if (vmaxvq_u32(vcgeq_u32(r.n[9], vdupq_n_u32(M >> 4))) == 0) return;
    const uint32x4_t m = vdupq_n_u32(M), one = vdupq_n_u32(1);
    // p or more (below 2^256): the top 22 bits and limbs 2..8 all ones, and adding 2^256 - p = 0x3D1 + 0x40 * 2^26 to
    // limbs 0, 1 carries out of limb 1 (p's limb 1 is 0x3FFFFBF: bit 32 is 0)
    uint32x4_t mid = r.n[2];
    for (int i = 3; i < 9; i++) mid = vandq_u32(mid, r.n[i]);
    const uint32x4_t low = vaddq_u32(vaddq_u32(r.n[1], vdupq_n_u32(0x40)), vshrq_n_u32(vaddq_u32(r.n[0], vdupq_n_u32(0x3D1)), 26));
    const uint32x4_t big = vandq_u32(vandq_u32(vceqq_u32(r.n[9], vdupq_n_u32(M >> 4)), vceqq_u32(mid, m)),
                                     vcgtq_u32(low, m));
    const uint32x4_t x = vorrq_u32(vshrq_n_u32(r.n[9], 22), vandq_u32(big, one));
    r.n[0] = vmlaq_n_u32(r.n[0], x, 0x3D1);
    r.n[1] = vaddq_u32(r.n[1], vshlq_n_u32(x, 6));
    for (int i = 0; i < 9; i++) {
        r.n[i + 1] = vaddq_u32(r.n[i + 1], vshrq_n_u32(r.n[i], 26));
        r.n[i] = vandq_u32(r.n[i], m);
    }
    r.n[9] = vandq_u32(r.n[9], vdupq_n_u32(M >> 4));
}

// a normalized value's 8 little-endian 32-bit words, each for the four lanes (w[0] the least significant)
static inline void words_le(uint32x4_t w[8], const Fe &a) {
    const uint32x4_t *n = a.n;
    w[0] = vorrq_u32(n[0], vshlq_n_u32(n[1], 26));
    w[1] = vorrq_u32(vshrq_n_u32(n[1], 6), vshlq_n_u32(n[2], 20));
    w[2] = vorrq_u32(vshrq_n_u32(n[2], 12), vshlq_n_u32(n[3], 14));
    w[3] = vorrq_u32(vshrq_n_u32(n[3], 18), vshlq_n_u32(n[4], 8));
    w[4] = vorrq_u32(vorrq_u32(vshrq_n_u32(n[4], 24), vshlq_n_u32(n[5], 2)), vshlq_n_u32(n[6], 28));
    w[5] = vorrq_u32(vshrq_n_u32(n[6], 4), vshlq_n_u32(n[7], 22));
    w[6] = vorrq_u32(vshrq_n_u32(n[7], 10), vshlq_n_u32(n[8], 16));
    w[7] = vorrq_u32(vshrq_n_u32(n[8], 16), vshlq_n_u32(n[9], 10));
}
// a normalized value's 4x64 limbs, lane j
static inline void to64(uint64_t d[4], const Fe &a, int j) {
    uint32x4_t w[8];
    words_le(w, a);
    uint32_t t[8][4];
    for (int i = 0; i < 8; i++) vst1q_u32(t[i], w[i]);
    for (int i = 0; i < 4; i++) d[i] = (uint64_t)t[2 * i][j] | (uint64_t)t[2 * i + 1][j] << 32;
}

static inline void mul(Fe &r, const Fe &a, const Fe &b) {
''' + body(False) + r'''
}

static inline void sqr(Fe &r, const Fe &a) {
''' + body(True) + r'''
}

// Five values at once: four in the lanes and one more of the 52-bit field (rs = A * B), whose multiplies run in the
// general registers' unit while the lanes' run in NEON's: on a Cortex-A76 the fifth is nearly free (5 products in
// ~128 ns against 4 in ~120), as long as the two kinds of instructions stay mixed. GCC keeps the statements' order at
// -O1 only (above it all the 64-bit multiplies move to the start, and the fifth costs its full ~58 ns), hence the
// attribute (its helpers must still inline: tests/cpu_test.cpp's speed lines show a loss if a compiler stops); clang
// has none and gains nothing (the search times each field at the start and takes the fastest).
// The same limbs as mul/sqr and f52::mul/sqr give; r may be a or b, rs may be A or B
#if defined(__GNUC__) && !defined(__clang__)
#define BB_MIXED __attribute__((noinline, optimize("O1")))
#else
#define BB_MIXED __attribute__((noinline))
#endif
BB_MIXED static void mul5(Fe &r, const Fe &a, const Fe &b, f52::Fe &rs, const f52::Fe &A, const f52::Fe &B) {
    typedef unsigned __int128 u128;
    const uint64_t M52 = f52::M52, R52 = f52::R;
''' + body5(False) + r'''
}

BB_MIXED static void sqr5(Fe &r, const Fe &a, f52::Fe &rs, const f52::Fe &A) {
    typedef unsigned __int128 u128;
    const uint64_t M52 = f52::M52, R52 = f52::R;
''' + body5(True) + r'''
}

// r = a^-1 in every lane (magnitude 8 at most; a 0 in one lane gives 0 in all); magnitude 1. One inversion for the
// four: their product is inverted by inv_var (shifts and subtractions, ~5 us on a Cortex-A76 against ~25 for four
// lanes' inv_chain), each lane's inverse is that times the other three
static inline void inv(Fe &r, const Fe &a) {
    Fe A, B, C, P;
    for (int i = 0; i < 10; i++) A.n[i] = vrev64q_u32(a.n[i]);           // a1 a0 a3 a2
    mul(B, a, A);                                                        // a0a1 a0a1 a2a3 a2a3
    for (int i = 0; i < 10; i++) C.n[i] = vextq_u32(B.n[i], B.n[i], 2);  // a2a3 a2a3 a0a1 a0a1
    mul(P, B, C);                                                        // a0a1a2a3 in every lane
    normalize(P);
    uint64_t p[4], q[4];
    to64(p, P, 0);
    fcommon::inv_var(q, p);
    const Fe Q = splat64(q);
    mul(r, Q, A);
    mul(r, r, C);
}

// ... and the fifth value's with them (rs = as^-1, as of magnitude 8 at most; a 0 anywhere gives 0 in all): still one
// inversion, of the five's product
static inline void inv5(Fe &r, const Fe &a, f52::Fe &rs, const f52::Fe &as) {
    Fe A, B, C, P;
    for (int i = 0; i < 10; i++) A.n[i] = vrev64q_u32(a.n[i]);
    mul(B, a, A);
    for (int i = 0; i < 10; i++) C.n[i] = vextq_u32(B.n[i], B.n[i], 2);
    mul(P, B, C);
    normalize(P);
    uint64_t p[4], t[4], q[4];
    to64(p, P, 0);
    const f52::Fe P5 = f52::from64(p);               // the four lanes' product
    f52::Fe T, Q5;
    f52::mul(T, P5, as);
    f52::normalize(T);
    f52::to64(t, T);
    fcommon::inv_var(q, t);
    const f52::Fe TI = f52::from64(q);               // 1 / (the five's product)
    f52::mul(Q5, TI, as);                            // 1 / (the four's)
    f52::mul(rs, TI, P5);
    f52::normalize(Q5);
    f52::to64(q, Q5);
    const Fe Q = splat64(q);
    mul(r, Q, A);
    mul(r, r, C);
}

}  // namespace fneon''')
