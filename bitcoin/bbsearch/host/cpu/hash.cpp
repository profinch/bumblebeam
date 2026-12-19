// The plain build of hash_impl.hpp (SSE2 on x86-64, NEON on arm64) and the choice of the best one at run time.
#include "hash_impl.hpp"
#include <string.h>
#if defined(__x86_64__) || defined(_M_X64)
#include <cpuid.h>
#endif

namespace cpuh {

void hash8_plain(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) { impl::hash8(x, odd, out); }

#if defined(__x86_64__) || defined(_M_X64)
static void cpu_has(bool &avx2, bool &sha) {
    avx2 = sha = false;
    unsigned a, b, c, d;
    if (!__get_cpuid(1, &a, &b, &c, &d)) return;
    const bool osxsave = (c >> 27) & 1, avx = (c >> 28) & 1, sse41 = (c >> 19) & 1, ssse3 = (c >> 9) & 1;
    bool ymm = false;
    if (osxsave && avx) {
        unsigned lo, hi;
        __asm__ volatile("xgetbv" : "=a"(lo), "=d"(hi) : "c"(0));
        ymm = (lo & 6) == 6;              // the OS saves XMM and YMM
    }
    if (__get_cpuid_max(0, nullptr) < 7) return;
    __cpuid_count(7, 0, a, b, c, d);
    avx2 = ymm && ((b >> 5) & 1);
    sha = sse41 && ssse3 && ((b >> 29) & 1);
}
#endif

Hash8 by_name(const char *name) {
    if (!strcmp(name, "plain")) return hash8_plain;
#if defined(__x86_64__) || defined(_M_X64)
    bool avx2, sha;
    cpu_has(avx2, sha);
    if (!strcmp(name, "avx2")) return avx2 ? hash8_avx2 : nullptr;
    if (!strcmp(name, "shani")) return sha ? hash8_shani : nullptr;
    if (!strcmp(name, "shani-avx2")) return sha && avx2 ? hash8_shani_avx2 : nullptr;
#endif
    return nullptr;
}

Hash8 best(const char **name) {
#if defined(__x86_64__) || defined(_M_X64)
    bool avx2, sha;
    cpu_has(avx2, sha);
    if (sha && avx2) { if (name) *name = "SHA-NI + AVX2"; return hash8_shani_avx2; }
    if (avx2) { if (name) *name = "AVX2"; return hash8_avx2; }
    if (sha) { if (name) *name = "SHA-NI + SSE2"; return hash8_shani; }
    if (name) *name = "SSE2";
#elif defined(__aarch64__)
    if (name) *name = "NEON";
#else
    if (name) *name = "plain";
#endif
    return hash8_plain;
}

}  // namespace cpuh
