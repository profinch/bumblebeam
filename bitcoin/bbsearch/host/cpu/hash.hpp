// The CPU search's hashes: hash160 (RIPEMD-160 of SHA-256) of compressed public keys, eight at a time (nine: hash_wide_sha2). One generic
// code (hash_impl.hpp) on GCC/clang vector types: built plain (SSE2 on x86-64, NEON on arm64), with AVX2
// (hash_avx2.cpp) and the SHA-256 with the SHA extensions (hash_shani.cpp); the best one the processor has is chosen
// at the first use (on ARM64 the SHA-2 instructions with NEON: hash_arm.cpp). The host's own sha256/ripemd160
// (secp.cpp) check them in the self-test and in tests/cpu_test.cpp.
#pragma once
#include <stdint.h>

namespace cpuh {

constexpr int LANES = 8;

// x: eight keys' x coordinates as 8 big-endian 32-bit words each (word 0 the most significant); odd: y's parity.
// out: each key's hash160 as 5 32-bit words in memory order (out[k][0] = the hash's bytes 0..3 read little-endian).
typedef void (*Hash8)(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);

void hash8_plain(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
#if defined(__x86_64__) || defined(_M_X64)
void hash8_avx2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
void hash8_shani_avx2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
void hash8_shani(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
// RIPEMD-160 of eight SHA-256 digests with AVX2 (hash_avx2.cpp), for hash8_shani_avx2
void ripemd8_avx2(const uint32_t sha[LANES][8], uint32_t out[LANES][5]);
// what this processor runs (CPUID; AVX2 only when the OS saves the YMM registers): the hashes' and the field's choice
struct Features { bool avx2 = false, sha = false, bmi2 = false, adx = false; };
Features features();
#endif

#if defined(__aarch64__)
// the SHA-256 with the ARMv8 SHA-2 instructions, the RIPEMD-160 in NEON (hash_arm.cpp); sha2(): this processor has them
void hash8_sha2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
bool sha2();
// the same for WIDE keys, the RIPEMD-160 of those past the eighth in the general registers beside the eight
constexpr int WIDE = 9;
void hash_wide_sha2(const uint32_t x[WIDE][8], const uint8_t odd[WIDE], uint32_t out[WIDE][5]);
// hash8_sha2 under another address: the walker's sign to hash WIDE keys at a time with hash_wide_sha2. best() gives it
// where that is the faster (a Cortex-A76: ~12% more keys; an Apple M1: ~10% fewer), BBSEARCH_HASH=sha2-wide forces it
void hash8_sha2_wide(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]);
#endif

// the best for this processor, and its name ("AVX2", "SHA-NI + AVX2", "SSE2", "NEON", ...)
Hash8 best(const char **name);
// force one by name (tests, BBSEARCH_HASH): "plain", "avx2", "shani", "shani-avx2", "sha2", "sha2-wide"; nullptr when it cannot run
// here
Hash8 by_name(const char *name);

}  // namespace cpuh
