// hash_impl.hpp built with AVX2 (this file only: -mavx2); chosen at run time when the processor has it.
#include "hash_impl.hpp"

namespace cpuh {
void hash8_avx2(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) { impl::hash8(x, odd, out); }
// RIPEMD-160 of eight SHA-256 digests (the SHA extensions did the SHA-256)
void ripemd8_avx2(const uint32_t sha[LANES][8], uint32_t out[LANES][5]) { impl::ripemd8(sha, out); }
}
