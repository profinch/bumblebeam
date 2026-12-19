// make cpu-test-adx: the BMI2/ADX field (host/cpu/field_adx.hpp) against a bitwise reference, weak values included,
// and its speed (latency and throughput). Built with -mbmi2 -madx: run it only where the processor has both.
#include <stdio.h>
#include <string.h>
#include <chrono>
#include "cpu/field_adx.hpp"
#include "util.hpp"

static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { if (fails++ < 20) { printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } } while (0)

static const uint64_t P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};
static bool lt(const uint64_t a[4], const uint64_t b[4]) { for (int i = 3; i >= 0; i--) if (a[i] != b[i]) return a[i] < b[i]; return false; }
static uint64_t raw_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    unsigned __int128 c = 0;
    for (int i = 0; i < 4; i++) { c += (unsigned __int128)a[i] + b[i]; r[i] = (uint64_t)c; c >>= 64; }
    return (uint64_t)c;
}
static uint64_t raw_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t br = 0;
    for (int i = 0; i < 4; i++) { const uint64_t x = a[i] - b[i], y = x - br; br = (a[i] < b[i]) || (x < br); r[i] = y; }
    return br;
}
// the reference works on values below p: a weak value is reduced first
static void red(uint64_t r[4], const uint64_t a[4]) { memcpy(r, a, 32); if (!lt(r, P)) raw_sub(r, r, P); }
static void ref_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t t[4]; const uint64_t c = raw_add(t, a, b); if (c || !lt(t, P)) raw_sub(t, t, P); memcpy(r, t, 32);
}
static void ref_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) { uint64_t t[4]; if (raw_sub(t, a, b)) raw_add(t, t, P); memcpy(r, t, 32); }
static void ref_mul(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t acc[4] = {0, 0, 0, 0};
    for (int i = 255; i >= 0; i--) { ref_add(acc, acc, acc); if ((b[i >> 6] >> (i & 63)) & 1) ref_add(acc, acc, a); }
    memcpy(r, acc, 32);
}
static fadx::Fe val(int n) {
    fadx::Fe a;
    os_random(a.d, 32);                                  // any 256-bit value: weak ones (>= p) included
    switch (n % 16) {
        case 0: memset(a.d, 0, 32); break;
        case 1: memset(a.d, 0xff, 32); break;            // 2^256 - 1
        case 2: memcpy(a.d, P, 32); break;               // p itself (weak zero)
        case 3: memcpy(a.d, P, 32); a.d[0]--; break;
        case 4: memcpy(a.d, P, 32); a.d[0]++; break;
        case 5: a.d[1] = a.d[2] = a.d[3] = ~0ULL; a.d[0] |= 0xFFFFFFFEFFFFFC00ULL; break;   // near 2^256
        case 6: a.d[1] = a.d[2] = a.d[3] = 0; break;     // small
        default: break;
    }
    return a;
}
static bool eqn(fadx::Fe a, const uint64_t b[4]) { fadx::normalize(a); return !memcmp(a.d, b, 32); }
static double since(std::chrono::steady_clock::time_point t) { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t).count(); }

int main() {
    for (int n = 0; n < 200000; n++) {
        const fadx::Fe a = val(n), b = val(n / 16 + 7 * n);
        uint64_t ra[4], rb[4], r[4];
        red(ra, a.d); red(rb, b.d);
        fadx::Fe x;
        fadx::mul(x, a, b); if (n < 40000) { ref_mul(r, ra, rb); CHECK(eqn(x, r), "mul #%d", n); }
        fadx::add(x, a, b); ref_add(r, ra, rb); CHECK(eqn(x, r), "add #%d", n);
        fadx::sub(x, a, b); ref_sub(r, ra, rb); CHECK(eqn(x, r), "sub #%d", n);
        { fadx::Fe y = a; fadx::normalize(y); CHECK(!memcmp(y.d, ra, 32), "normalize #%d", n); }
        if (n % 64 == 0 && (ra[0] | ra[1] | ra[2] | ra[3])) {
            fadx::Fe i, one; fadx::inv(i, a); fadx::mul(one, i, a);
            const uint64_t o[4] = {1, 0, 0, 0};
            CHECK(eqn(one, o), "inv #%d", n);
        }
    }
    // a product of two weak maxima, chained: every step against the reference
    {
        fadx::Fe x = val(1);
        uint64_t rx[4]; red(rx, x.d);
        for (int i = 0; i < 20000; i++) { fadx::Fe y = val(i); uint64_t ry[4], r[4]; red(ry, y.d); fadx::mul(x, x, y); ref_mul(r, rx, ry); memcpy(rx, r, 32); CHECK(eqn(x, rx), "chain %d", i); if (fails) break; }
    }
    printf("adx field: %s\n", fails ? "FAILED" : "ok");
    fadx::Fe a = val(9), b = val(10);
    auto t = std::chrono::steady_clock::now();
    uint64_t n = 0;
    while (since(t) < 0.5) { for (int i = 0; i < 100000; i++) fadx::mul(a, a, b); n += 100000; }
    printf("adx mul latency: %.1f ns\n", since(t) / n * 1e9);
    fadx::Fe v[8];
    for (int k = 0; k < 8; k++) v[k] = val(20 + k);
    t = std::chrono::steady_clock::now(); n = 0;
    while (since(t) < 0.5) { for (int i = 0; i < 20000; i++) for (int k = 0; k < 8; k++) fadx::mul(v[k], v[k], b); n += 160000; }
    printf("adx mul throughput: %.1f ns (%llx)\n", since(t) / n * 1e9, (unsigned long long)(a.d[0] ^ v[3].d[1]));
    return fails ? 1 : 0;
}
