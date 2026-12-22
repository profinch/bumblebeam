// The plain build of hash_impl.hpp (SSE2 on x86-64, NEON on arm64) and the choice of the best one at run time.
#include "hash_impl.hpp"
#include <string.h>
#include <algorithm>
#include <chrono>
#if defined(__x86_64__) || defined(_M_X64)
#include <cpuid.h>
#endif
#if defined(__aarch64__) && defined(__linux__)
#include <sys/auxv.h>
#ifndef HWCAP_SHA2
#define HWCAP_SHA2 (1 << 6)
#endif
#endif

namespace cpuh {

void hash8_plain(const uint32_t x[LANES][8], const uint8_t odd[LANES], uint32_t out[LANES][5]) { impl::hash8(x, odd, out); }

#if defined(__x86_64__) || defined(_M_X64)
Features features() {
    Features f;
    unsigned a, b, c, d;
    if (!__get_cpuid(1, &a, &b, &c, &d)) return f;
    const bool osxsave = (c >> 27) & 1, avx = (c >> 28) & 1, sse41 = (c >> 19) & 1, ssse3 = (c >> 9) & 1;
    bool ymm = false;
    if (osxsave && avx) {
        unsigned lo, hi;
        __asm__ volatile("xgetbv" : "=a"(lo), "=d"(hi) : "c"(0));
        ymm = (lo & 6) == 6;              // the OS saves XMM and YMM
    }
    if (__get_cpuid_max(0, nullptr) < 7) return f;
    __cpuid_count(7, 0, a, b, c, d);
    f.avx2 = ymm && ((b >> 5) & 1);
    f.sha = sse41 && ssse3 && ((b >> 29) & 1);
    f.bmi2 = (b >> 8) & 1;
    f.adx = (b >> 19) & 1;
    return f;
}
#endif

#if defined(__aarch64__)
// the kernel's word on the SHA-2 instructions (Linux); every Apple silicon has them
bool sha2() {
#if defined(__APPLE__)
    return true;
#elif defined(__linux__)
    return (getauxval(AT_HWCAP) & HWCAP_SHA2) != 0;
#else
    return false;
#endif
}
// nine keys a pass when that is the faster here: timed once, a key's share of each, the best of three
static bool wide_faster() {
    static const bool r = [] {
        uint32_t x[WIDE][8], out[WIDE][5];
        uint8_t odd[WIDE] = {};
        memset(x, 0x5a, sizeof x);
        double t8 = 1e9, t9 = 1e9;
        for (int k = 0; k < 3; k++) {
            const auto t0 = std::chrono::steady_clock::now();
            for (int i = 0; i < 2000; i++) { hash8_sha2(x, odd, out); x[0][0] += out[0][0]; }
            const auto t1 = std::chrono::steady_clock::now();
            for (int i = 0; i < 2000; i++) { hash_wide_sha2(x, odd, out); x[0][0] += out[0][0]; }
            const auto t2 = std::chrono::steady_clock::now();
            t8 = std::min(t8, std::chrono::duration<double>(t1 - t0).count() / LANES);
            t9 = std::min(t9, std::chrono::duration<double>(t2 - t1).count() / WIDE);
        }
        return t9 < t8;
    }();
    return r;
}
#endif

Hash8 by_name(const char *name) {
    if (!strcmp(name, "plain")) return hash8_plain;
#if defined(__x86_64__) || defined(_M_X64)
    const Features f = features();
    const bool avx2 = f.avx2, sha = f.sha;
    if (!strcmp(name, "avx2")) return avx2 ? hash8_avx2 : nullptr;
    if (!strcmp(name, "shani")) return sha ? hash8_shani : nullptr;
    if (!strcmp(name, "shani-avx2")) return sha && avx2 ? hash8_shani_avx2 : nullptr;
#endif
#if defined(__aarch64__)
    if (!strcmp(name, "sha2")) return sha2() ? hash8_sha2 : nullptr;
    if (!strcmp(name, "sha2-wide")) return sha2() ? hash8_sha2_wide : nullptr;
#endif
    return nullptr;
}

Hash8 best(const char **name) {
#if defined(__x86_64__) || defined(_M_X64)
    const Features f = features();
    const bool avx2 = f.avx2, sha = f.sha;
    if (sha && avx2) { if (name) *name = "SHA-NI + AVX2"; return hash8_shani_avx2; }
    if (avx2) { if (name) *name = "AVX2"; return hash8_avx2; }
    if (sha) { if (name) *name = "SHA-NI + SSE2"; return hash8_shani; }
    if (name) *name = "SSE2";
#elif defined(__aarch64__)
    if (sha2() && wide_faster()) { if (name) *name = "SHA-2 + NEON, 9 keys"; return hash8_sha2_wide; }
    if (sha2()) { if (name) *name = "SHA-2 + NEON"; return hash8_sha2; }
    if (name) *name = "NEON";
#else
    if (name) *name = "plain";
#endif
    return hash8_plain;
}

}  // namespace cpuh
