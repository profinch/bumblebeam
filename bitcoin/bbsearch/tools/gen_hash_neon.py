#!/usr/bin/env python3
"""Writes host/cpu/hash_neon.hpp: RIPEMD-160 of 32-byte digests with NEON (AArch64), four keys a register, two
groups interleaved (hash_arm.cpp). Run: python3 tools/gen_hash_neon.py > host/cpu/hash_neon.hpp"""

RL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
      3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12, 1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
      4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13]
RR = [5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12, 6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
      15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13, 8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
      12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11]
SL = [11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8, 7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
      11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5, 11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
      9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6]
SR = [8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6, 9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
      9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5, 15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
      8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11]
KL = [0x00000000, 0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xA953FD4E]
KR = [0x50A28BE6, 0x5C4DD124, 0x6D703EF3, 0x7A6D76E9, 0x00000000]
# the 32-byte message's block: words 0..7 the digest, 8 = 0x80, 14 = 256 (bits), the rest 0
RMSG = {8: 0x80, 14: 256}
for i in range(9, 16):
    RMSG.setdefault(i, 0)

def fl(r, b, c, d):
    return [f"veorq_u32(veorq_u32({b}, {c}), {d})", f"vbslq_u32({b}, {c}, {d})", f"veorq_u32(vornq_u32({b}, {c}), {d})",
            f"vbslq_u32({d}, {b}, {c})", f"veorq_u32({b}, vornq_u32({c}, {d}))"][r]

def fs(r, b, c, d):
    return [f"{b} ^ {c} ^ {d}", f"({b} & {c}) | (~{b} & {d})", f"({b} | ~{c}) ^ {d}", f"({b} & {d}) | ({c} & ~{d})",
            f"{b} ^ ({c} | ~{d})"][r]

def ripemd_n(G, S=0):
    """RIPEMD-160 of 4G digests (x[g][i]: group g's word i, little-endian), the G groups' rounds interleaved: their
    chains are independent, so the pipelines stay busy (one group alone waits on each round's latency). S: as many
    more digests (xs[k], their words) in the general registers beside them, whose unit the NEON rounds leave idle"""
    H = ["0x67452301u", "0xEFCDAB89u", "0x98BADCFEu", "0x10325476u", "0xC3D2E1F0u"]
    L = [f"static inline void ripemd4x{G}{'s' if S else ''}(const uint32x4_t x[][8], uint32x4_t out[][5]"
         + (", const uint32_t xs[][8], uint32_t outs[][5]" if S else "") + ") {",
         "    const uint32x4_t h0 = vdupq_n_u32(0x67452301), h1 = vdupq_n_u32(0xEFCDAB89), h2 = vdupq_n_u32(0x98BADCFE),"
         " h3 = vdupq_n_u32(0x10325476), h4 = vdupq_n_u32(0xC3D2E1F0);"]
    sides = (("l", RL, SL, KL, lambda j: j >> 4), ("r", RR, SR, KR, lambda j: 4 - (j >> 4)))
    for k in range(S):
        for sd, *_ in sides:
            L.append(f"    uint32_t a{sd}s{k} = {H[0]}, b{sd}s{k} = {H[1]}, c{sd}s{k} = {H[2]}, d{sd}s{k} = {H[3]}, e{sd}s{k} = {H[4]}, t{sd}s{k};")
    for g in range(G):
        for sd, *_ in sides:
            L.append(f"    uint32x4_t a{sd}{g} = h0, b{sd}{g} = h1, c{sd}{g} = h2, d{sd}{g} = h3, e{sd}{g} = h4, t{sd}{g};")
    for j in range(80):
        r = j >> 4
        for sd, R, S_, K, rf in sides:
            w, n = R[j], S_[j]
            for g in range(G):
                a, b, c, d, e, t = (f"{v}{sd}{g}" for v in "abcdet")
                if w < 8:
                    s, cst = f"vaddq_u32({a}, x[{g}][{w}])", K[r]
                else:
                    s, cst = a, (K[r] + RMSG[w]) & 0xffffffff
                if cst: s = f"vaddq_u32({s}, vdupq_n_u32(0x{cst:08x}u))"
                L.append(f"    {t} = vaddq_u32({s}, {fl(rf(j), b, c, d)}); "
                         f"{t} = vaddq_u32(vsriq_n_u32(vshlq_n_u32({t}, {n}), {t}, {32 - n}), {e});")
                L.append(f"    {a} = {e}; {e} = {d}; {d} = vsriq_n_u32(vshlq_n_u32({c}, 10), {c}, 22); {c} = {b}; {b} = {t};")
            for k in range(S):
                a, b, c, d, e, t = (f"{v}{sd}s{k}" for v in "abcdet")
                cst = K[r] if w < 8 else (K[r] + RMSG[w]) & 0xffffffff
                s = f"{a} + xs[{k}][{w}]" if w < 8 else a
                if cst: s += f" + 0x{cst:08x}u"
                L.append(f"    {t} = {s} + ({fs(rf(j), b, c, d)}); {t} = (({t} << {n}) | ({t} >> {32 - n})) + {e};")
                L.append(f"    {a} = {e}; {e} = {d}; {d} = ({c} << 10) | ({c} >> 22); {c} = {b}; {b} = {t};")
    for g in range(G):
        L += [f"    out[{g}][0] = vaddq_u32(vaddq_u32(h1, cl{g}), dr{g});",
              f"    out[{g}][1] = vaddq_u32(vaddq_u32(h2, dl{g}), er{g});",
              f"    out[{g}][2] = vaddq_u32(vaddq_u32(h3, el{g}), ar{g});",
              f"    out[{g}][3] = vaddq_u32(vaddq_u32(h4, al{g}), br{g});",
              f"    out[{g}][4] = vaddq_u32(vaddq_u32(h0, bl{g}), cr{g});"]
    for k in range(S):
        q = f"s{k}"
        L += [f"    outs[{k}][0] = {H[1]} + cl{q} + dr{q};", f"    outs[{k}][1] = {H[2]} + dl{q} + er{q};",
              f"    outs[{k}][2] = {H[3]} + el{q} + ar{q};", f"    outs[{k}][3] = {H[4]} + al{q} + br{q};",
              f"    outs[{k}][4] = {H[0]} + bl{q} + cr{q};"]
    L.append("}")
    return "\n".join(L)

# the digests in the general registers: one, as hash.hpp's WIDE = 9 and hash_arm.cpp's hash_wide_sha2 take it (two
# measured slower on a Cortex-A76)
SCALAR = 1
print("// Generated by tools/gen_hash_neon.py: do not edit by hand.")
print("// RIPEMD-160 of SHA-256 digests (the hash160 of compressed public keys) with NEON, four keys a register: fully")
print("// unrolled, each round's constant message words folded into its constant, rotations as SHL + SRI. Two groups'")
print("// rounds interleaved: their chains are independent (one group alone waits on each round's latency). ripemd4x2s:")
print("// a ninth digest beside them in the general registers, which the NEON rounds leave idle.")
print("#pragma once\n#include <arm_neon.h>\n#include <stdint.h>\n\nnamespace cpuh {\nnamespace neon {\n")
print(ripemd_n(2))
print()
print(ripemd_n(2, SCALAR))
print("\n}  // namespace neon\n}  // namespace cpuh")
