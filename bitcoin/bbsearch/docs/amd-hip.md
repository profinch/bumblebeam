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
| RX 7900 XTX gfx1100 | 2.71   | +23%              |
| RX 9070 XT gfx1201  | 2.06   | -6%               |

Steps that got there on the 7900 XTX: baseline C port 2.43 -> dedicated square (`BB_SQR`) 2.62
-> masked-fold add/sub (`BB_FAST_SUB`) 2.71. Grid 32-64 blocks/SM, BATCH 960 all near-optimal;
`amdgpu_waves_per_eu` above the natural 7-10 only spills.

## Where the time goes (7900 XTX, BB_EXP breakdown)
- EC / field only (no hashes): 3.71 G/s
- + SHA-256:                    3.22 G/s
- + RIPEMD-160 (full):          2.71 G/s

So the field arithmetic is ~73% of the cost on AMD, the opposite of NVIDIA (hashes dominate there).
The walk spends it in local-memory scratch (the BATCH prefix products, ~30 KB/lane).

## Tried and rejected: 9x29-bit limbs
A micro-benchmark of the field in 9 limbs of 29 bits (products summed in 64 bits, no per-product
carry) measured **+16% on fe_mul** in isolation (27.2 vs 23.5 G mul/s on a 7900 XTX). That looked
like the biggest lever, so the whole field was reimplemented in 9x29 (validated against exact
integers: add/sub/mul/sqr on 400k edge+random values, 0 mismatches) and wired through the walk.

**It is ~11% slower end to end** (2.39 vs 2.70 G keys/s), not faster. The walk is bound by the
local-memory (scratch) traffic of the `pre[BATCH]` prefix-product array, not by multiply ALU
throughput, so the isolated-mul win never appears. In 9x29 each element is 12% larger and the
slowdown tracks that growth exactly (scratch 34576 vs 30800 bytes/lane). Storing `pre[]` packed
back to 8 words equalized the scratch but the pack/unpack cost left it at 2.34. Across BATCH 480,
640, 960, 1440 every 9x29 variant lost. Conclusion: for this memory-bound kernel the 8x32 field is
the right representation on AMD; the 9x29 code was removed.

The real ceiling here is the scratch traffic of the batch-inversion prefix products. A genuine win
would come from reducing that (a different inversion batching), not from the field element layout.
