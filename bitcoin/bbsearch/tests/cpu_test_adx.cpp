// make cpu-test-adx: the BMI2/ADX field (host/cpu/field_adx.hpp) against a bitwise reference, weak values included,
// and its speed (latency and throughput). Built with -mbmi2 -madx: run it only where the processor has both.
#include <stdio.h>
#include <string.h>
#include "cpu/field_adx.hpp"
#include "util.hpp"
#include "cpu_ref.hpp"

// the reference works on values below p: a weak value is reduced first
static void red(uint64_t r[4], const uint64_t a[4]) { memcpy(r, a, 32); if (!lt(r, P)) raw_sub(r, r, P); }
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
    double t = now_s();
    uint64_t n = 0;
    while ((now_s() - t) < 0.5) { for (int i = 0; i < 100000; i++) fadx::mul(a, a, b); n += 100000; }
    printf("adx mul latency: %.1f ns\n", (now_s() - t) / n * 1e9);
    fadx::Fe v[8];
    for (int k = 0; k < 8; k++) v[k] = val(20 + k);
    t = now_s(); n = 0;
    while ((now_s() - t) < 0.5) { for (int i = 0; i < 20000; i++) for (int k = 0; k < 8; k++) fadx::mul(v[k], v[k], b); n += 160000; }
    printf("adx mul throughput: %.1f ns (%llx)\n", (now_s() - t) / n * 1e9, (unsigned long long)(a.d[0] ^ v[3].d[1]));
    return fails ? 1 : 0;
}
