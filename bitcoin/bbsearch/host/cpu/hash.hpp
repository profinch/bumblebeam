// The CPU search's hashes: hash160 (RIPEMD-160 of SHA-256) of compressed public keys, eight at a time. One generic
// code (hash_impl.hpp) on GCC/clang vector types: built plain (SSE2 on x86-64, NEON on arm64), with AVX2
// (hash_avx2.cpp) and the SHA-256 with the SHA extensions (hash_shani.cpp); the best one the processor has is chosen
// at the first use. The host's own sha256/ripemd160 (secp.cpp) check them in the self-test and in tests/cpu_test.cpp.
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

// the best for this processor, and its name ("AVX2", "SHA-NI + AVX2", "SSE2", "NEON", ...)
Hash8 best(const char **name);
// force one by name (tests, --hash): "plain", "avx2", "shani", "shani-avx2"; nullptr when it cannot run here
Hash8 by_name(const char *name);

}  // namespace cpuh
