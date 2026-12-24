# bbsearch on AMD (HIP)

The same kernels and host code as the CUDA build, over AMD's HIP runtime. Users need only ROCm's
`libamdhip64.so` (Linux) or the Radeon driver's `amdhip64_*.dll` (Windows), no HIP SDK.

## Build
    make hipco HIP_ARCH=gfx1100     # kernels: one code object per gfx target (ROCm 7.1+, hipcc)
    make linux-hip                  # ./bbsearch-hip  (g++, loads libamdhip64 at run time)
    make field-test-hip             # field arithmetic against exact integers on the card

`HIP_ARCH` default covers RDNA2 (gfx1030), RDNA3 (gfx1100/1101/1102), RDNA4 (gfx1200/1201); wave32.

## How it fits
- `host/hipdrv.cpp` fills the same `CuDriver` table as `cudrv.cpp` from HIP's entry points, so
  `host/gpu.cpp` is one code path for both vendors.
- `host/fatbin_hip.cpp` links the `.hsaco` bundle in; there is no second (Blackwell) module.
- `kernel/field.cuh`: `BB_AMD` paths replace the PTX carry-chain asm with plain C 64-bit sums
  (the compiler emits `v_add_co` / `v_mad_u64_u32`). `fe_mul`, the masked-fold `fe_add`/`fe_sub`
  (`BB_FAST_SUB`, default on) and the dedicated square (`BB_SQR`, default on) all have C forms.
- `tools/gen_hash.py`: AMD uses a plain add where NVIDIA (pre-Blackwell) uses the IMAD-pipe trick.

## Measured (Salad, pool pieces of 2^33 keys, 2026-12-24, ROCm 7.2)
| Card              | G keys/s | vs RTX 3090 (2.2) |
|-------------------|----------|-------------------|
| RX 7900 XTX gfx1100 | 2.78   | +26%              |
| RX 9070 XT gfx1201  | 2.07   | -6%               |
| Radeon PRO V620 gfx1030, half (Windows, Azure) | 0.79 | |

Steps that got there on the 7900 XTX: baseline C port 2.43 -> dedicated square (`BB_SQR`) 2.62
-> masked-fold add/sub (`BB_FAST_SUB`) 2.70 -> hashes for RDNA 2.78 (RIPEMD F2/F4 in xor form, one
`v_bfi_b32` each; `SHA_K` as `static const`, so every K is an immediate instead of 64 scalar
registers spilled to vector lanes: A/B on one host 2.69 -> 2.78, and 1.97 -> 2.07 on a 9070 XT).
Grid 32 blocks/SM and BATCH 960 near-optimal (grid 64: +0.7% on the XTX but -10% on the 9070 XT).
The 9070 XT varies 1.83-2.07 across rented hosts (power limits); compare only A/B on one host.

## Where the time goes (7900 XTX, BB_EXP breakdown)
- EC / field only (no hashes): 3.71 G/s
- + SHA-256:                    3.22 G/s
- + RIPEMD-160 (full):          2.71 G/s

So the field arithmetic is ~73% of the cost on AMD, the opposite of NVIDIA (hashes dominate there).
The walk is bound by instructions at 196 VGPRs / 7 waves per SIMD, not by memory: sub-batching the
inversion cut the scratch of the prefix products 10x (30800 -> 3152 bytes/lane) and only got slower
(2.65 -> 2.46, the extra inversions are pure ALU) while the VGPRs and occupancy did not move.

## Tried and rejected: 9x29-bit limbs
A micro-benchmark of the field in 9 limbs of 29 bits (products summed in 64 bits, no per-product
carry) measured **+16% on fe_mul** in isolation (27.2 vs 23.5 G mul/s on a 7900 XTX). That looked
like the biggest lever, so the whole field was reimplemented in 9x29 (validated against exact
integers: add/sub/mul/sqr on 400k edge+random values, 0 mismatches) and wired through the walk.

**It is ~11% slower end to end** (2.39 vs 2.70 G keys/s), not faster: in the walk the 9x29 forms
are more instructions in total (81 products per multiply, the conversions at the edges), and the
walk is instruction-bound, so the better-scheduled isolated multiply never shows. Storing `pre[]`
packed back to 8 words left it at 2.34. Every 9x29 variant lost; the code was removed.

## Also tried, no gain
- Sub-batched inversion (S = 480 .. 96): slower at every size (see above).
- Compiler flags: `-mcumode` 2.32, `-mllvm -amdgpu-sched-strategy=max-ilp` 2.61 (247 VGPRs, 5
  waves), `-amdgpu-enable-delay-alu=0` 1.89, memory-clause limits neutral: the default `-O3` wins.
- wave64: the self-test hangs. BATCH 1440+ on gfx1100 hung on one host (scratch past ~32 KB/lane?),
  passed to 1200 on another; 960 is the default and the fastest anyway.
- RIPEMD lines interleaved by hand: no gain, the scheduler already interleaves them.

What is left is at the op-count floor for this algorithm: the hashes (~2440 vector ops a key) and
the 8x32 field at 196 VGPRs. A further gain would need fewer instructions in the elliptic-curve part
at the same register count.
