// The processor build's own checks (make cpu-test): the 52-bit field (host/cpu/field52.hpp), on ARM64 the NEON one
// (host/cpu/field_neon.hpp) too, against a slow bitwise reference (tests/cpu_ref.hpp) and the host's points, its hashes
// (host/cpu/hash*.cpp, every build this processor runs) against the host's hash160, then a speed line for each hash
// build and for the fields. The BMI2/ADX field has its own: make cpu-test-adx.
#include <stdio.h>
#include <string.h>
#include "cpu_ref.hpp"
#include "cpu/field52.hpp"
#if defined(__aarch64__)
#include "cpu/field_neon.hpp"
#endif
#include "cpu/hash.hpp"
#include "secp.hpp"
#include "util.hpp"

struct Fe { uint64_t d[4]; };                                // a value below p, 4 little-endian 64-bit words

static Fe rnd_fe() {
    Fe a;
    do { os_random(a.d, 32); } while (!lt(a.d, P));
    return a;
}
static Fe edge(int k) {
    Fe a{{0, 0, 0, 0}};
    switch (k % 8) {
        case 0: break;                                       // 0
        case 1: a.d[0] = 1; break;
        case 2: memcpy(a.d, P, 32); a.d[0] -= 1; break;      // p - 1
        case 3: memcpy(a.d, P, 32); a.d[0] -= 2; break;
        case 4: a.d[0] = 0x1000003D0ULL; break;              // 2^256 - p - 1
        case 5: a.d[3] = 1ULL << 63; break;
        case 6: a.d[0] = a.d[1] = a.d[2] = ~0ULL; a.d[3] = 0x7fffffffffffffffULL; break;
        default: a.d[0] = 0xFFFFFFFEFFFFFC2EULL; a.d[1] = a.d[2] = a.d[3] = ~0ULL; break;
    }
    return a;
}

// the 52-bit field: values of every magnitude up to 8 (sums of normalized ones, negations), against the reference
static bool eq52(f52::Fe a, const uint64_t b[4]) {
    f52::normalize(a);
    uint64_t d[4];
    f52::to64(d, a);
    return !memcmp(d, b, 32);
}
static void field52_tests() {
    for (int n = 0; n < 20000; n++) {
        // a: the sum of ka values (magnitude ka), b likewise; their values mod p kept by the reference
        const int ka = 1 + n % 8, kb = 1 + (n / 8) % 8;
        uint64_t ra[4] = {0, 0, 0, 0}, rb[4] = {0, 0, 0, 0}, r[4];
        f52::Fe a{{0, 0, 0, 0, 0}}, b{{0, 0, 0, 0, 0}};
        for (int i = 0; i < ka; i++) { const Fe v = n < 512 ? edge(n + i) : rnd_fe(); f52::Fe w = f52::from64(v.d); f52::add(a, a, w); ref_add(ra, ra, v.d); }
        for (int i = 0; i < kb; i++) { const Fe v = n < 512 ? edge(n / 3 + i) : rnd_fe(); f52::Fe w = f52::from64(v.d); f52::add(b, b, w); ref_add(rb, rb, v.d); }
        f52::Fe x;
        CHECK(eq52(a, ra), "52 sum #%d", n);
        f52::mul(x, a, b); ref_mul(r, ra, rb); CHECK(eq52(x, r), "52 mul #%d (m %d, %d)", n, ka, kb);
        f52::sqr(x, a); ref_mul(r, ra, ra); CHECK(eq52(x, r), "52 sqr #%d (m %d)", n, ka);
        // -a of magnitude ka + 1, then a product with it (magnitude <= 8: ka <= 7)
        if (ka <= 7) {
            f52::neg(x, a, ka); { uint64_t z[4] = {0, 0, 0, 0}; ref_sub(r, z, ra); } CHECK(eq52(x, r), "52 neg #%d (m %d)", n, ka);
            f52::Fe y; f52::mul(y, x, b); uint64_t r2[4]; ref_mul(r2, r, rb); CHECK(eq52(y, r2), "52 mul by neg #%d", n);
        }
        f52::Fe w = a; f52::normalize_weak(w); CHECK(eq52(w, ra), "52 weak #%d", n);
        if (n % 16 == 0 && (ra[0] | ra[1] | ra[2] | ra[3])) {
            f52::Fe i, one; f52::inv(i, a); f52::mul(one, i, a);
            const uint64_t o[4] = {1, 0, 0, 0};
            CHECK(eq52(one, o), "52 inv #%d", n);
        }
    }
    // normalize at the edges: p, p + 1, 2p - 1 as raw limbs (magnitude 1 and 2)
    {
        f52::Fe a{{f52::P0, f52::P1, f52::P1, f52::P1, f52::P4}};
        const uint64_t z[4] = {0, 0, 0, 0}, one[4] = {1, 0, 0, 0};
        CHECK(eq52(a, z), "52 normalize p");
        a.n[0]++; CHECK(eq52(a, one), "52 normalize p + 1");
    }
    // the curve: k*G + G == (k+1)*G through the field's affine addition, against the host's points
    for (int n = 0; n < 200; n++) {
        U256 k;
        os_random(k.v, 32);
        k.v[3] &= 0x7fffffffffffffffULL;
        if (k.is_zero()) k.v[0] = 5;
        const Affine p = secp::mul_g(k), g = secp::G(), q = secp::mul_g(k.add(1));
        using namespace f52;
        const f52::Fe px = from64(p.x.v), py = from64(p.y.v), gx = from64(g.x.v), gy = from64(g.y.v);
        f52::Fe l, t, d, di, x3, y3, n1;
        neg(n1, px, 1); add(d, gx, n1); inv(di, d);          // 1 / (gx - px)
        neg(n1, py, 1); add(t, gy, n1); mul(l, t, di);       // lambda
        sqr(x3, l); neg(n1, px, 1); add(x3, x3, n1); neg(n1, gx, 1); add(x3, x3, n1);
        neg(n1, x3, 5); add(t, px, n1); mul(y3, l, t); neg(n1, py, 1); add(y3, y3, n1);   // x3 of magnitude 5
        CHECK(eq52(x3, q.x.v) && eq52(y3, q.y.v), "52 point add #%d", n);
    }
}

#if defined(__aarch64__)
// the NEON field, four values in its lanes: each lane a sum of 1..8 values (edges first, then random ones), against the
// reference lane by lane; then limbs at the most magnitude 8 allows (2 * 8 * (2^26 - 1)), and p, p + 1 as raw limbs
static bool eqn(fneon::Fe a, int j, const uint64_t b[4]) {
    fneon::normalize(a);
    uint64_t d[4];
    fneon::to64(d, a, j);
    return !memcmp(d, b, 32);
}
// raw limbs' value mod p
static void limbs_modp(uint64_t r[4], const uint32_t n[10]) {
    uint64_t acc[4] = {0, 0, 0, 0};
    for (int i = 9; i >= 0; i--) {
        for (int s = 0; s < 26; s++) ref_add(acc, acc, acc);
        const uint64_t t[4] = {n[i], 0, 0, 0};
        ref_add(acc, acc, t);
    }
    memcpy(r, acc, 32);
}
// the five values' product and square: the same limbs as the lanes' and the 52-bit field's own, operands of every
// magnitude to 8, results over an operand too; the five's inversion against each field's
static void mix_tests() {
    for (int n = 0; n < 20000; n++) {
        fneon::Fe a, b, x, y;
        f52::Fe A, B, X, Y;
        const int ma = 1 + n % 8, mb = 1 + (n / 8) % 8;
        for (int i = 0; i < 10; i++) {
            uint32_t w[8];
            os_random(w, sizeof w);
            const uint32_t top = i == 9 ? fneon::M >> 4 : fneon::M;
            for (int j = 0; j < 4; j++) { w[j] = n < 64 ? 2 * ma * top : w[j] % (2 * ma * top + 1); w[4 + j] = n < 64 ? 2 * mb * top : w[4 + j] % (2 * mb * top + 1); }
            a.n[i] = vld1q_u32(w);
            b.n[i] = vld1q_u32(w + 4);
        }
        for (int i = 0; i < 5; i++) {
            uint64_t w[2];
            os_random(w, sizeof w);
            const uint64_t top = i == 4 ? f52::M48 : f52::M52;
            A.n[i] = n < 64 ? 2 * ma * top : w[0] % (2 * ma * top + 1);
            B.n[i] = n < 64 ? 2 * mb * top : w[1] % (2 * mb * top + 1);
        }
        fneon::mul(x, a, b);
        f52::mul(X, A, B);
        fneon::mul5(y, a, b, Y, A, B);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "mul5 #%d", n);
        y = a; Y = A;
        fneon::mul5(y, y, b, Y, Y, B);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "mul5 over a #%d", n);
        y = b; Y = B;
        fneon::mul5(y, a, y, Y, A, Y);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "mul5 over b #%d", n);
        fneon::sqr(x, a);
        f52::sqr(X, A);
        fneon::sqr5(y, a, Y, A);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "sqr5 #%d", n);
        y = a; Y = A;
        fneon::sqr5(y, y, Y, Y);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "sqr5 over a #%d", n);
        fneon::mul5(y, a, a, Y, A, A);
        fneon::mul(x, a, a);
        f52::mul(X, A, A);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "mul5 a * a #%d", n);
        y = a; Y = A;
        fneon::mul5(y, y, y, Y, Y, Y);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "mul5 r = a = b #%d", n);
        if (n < 256) {
            // edges: 0, 1, p - 1 in a lane or the fifth value (a 0 anywhere gives 0 in all five)
            static const uint64_t E[3][4] = {{0, 0, 0, 0}, {1, 0, 0, 0},
                                             {0xFFFFFFFEFFFFFC2EULL, ~0ULL, ~0ULL, ~0ULL}};
            uint64_t v[5][4];
            for (int j = 0; j < 5; j++) { const int e = (n / (j ? 3 * j : 1)) % 4; if (e < 3) memcpy(v[j], E[e], 32); else os_random(v[j], 32), v[j][3] >>= 1; }
            a = fneon::from64(v[0], v[1], v[2], v[3]);
            A = f52::from64(v[4]);
            fneon::inv5(y, a, Y, A);
            fneon::normalize(y);
            f52::normalize(Y);
            bool zero = false;
            for (int j = 0; j < 5; j++) zero |= !(v[j][0] | v[j][1] | v[j][2] | v[j][3]);
            uint64_t r[4], one[4] = {1, 0, 0, 0}, z[4] = {0, 0, 0, 0};
            for (int j = 0; j < 4; j++) {
                fneon::to64(r, y, j);
                if (zero) { CHECK(!memcmp(r, z, 32), "inv5 edge #%d lane %d not 0", n, j); continue; }
                uint64_t m[4]; ref_mul(m, r, v[j]);
                CHECK(!memcmp(m, one, 32), "inv5 edge #%d lane %d", n, j);
            }
            f52::to64(r, Y);
            if (zero) CHECK(!memcmp(r, z, 32), "inv5 edge #%d fifth not 0", n);
            else { uint64_t m[4]; ref_mul(m, r, v[4]); CHECK(!memcmp(m, one, 32), "inv5 edge #%d fifth", n); }
            continue;
        }
        if (n % 16) continue;
        fneon::inv(x, a);
        f52::inv(X, A);
        fneon::inv5(y, a, Y, A);
        fneon::normalize(x); fneon::normalize(y);
        f52::normalize(X); f52::normalize(Y);
        CHECK(!memcmp(&x, &y, sizeof x) && !memcmp(&X, &Y, sizeof X), "inv5 #%d", n);
    }
}
static void fneon_tests() {
    using fneon::Fe;
    for (int n = 0; n < 20000; n++) {
        int ka[4], kb[4], ma = 0;
        uint64_t ra[4][4] = {}, rb[4][4] = {}, r[4];
        Fe a, b;
        for (int i = 0; i < 10; i++) a.n[i] = b.n[i] = vdupq_n_u32(0);
        for (int j = 0; j < 4; j++) { ka[j] = 1 + (n + j) % 8; kb[j] = 1 + (n / 8 + 3 * j) % 8; ma = ka[j] > ma ? ka[j] : ma; }
        for (int s = 0; s < 8; s++) {
            uint64_t za[4][4] = {}, zb[4][4] = {};
            for (int j = 0; j < 4; j++) {
                if (s < ka[j]) { const ::Fe v = n < 512 ? edge(n + s + j) : rnd_fe(); ref_add(ra[j], ra[j], v.d); memcpy(za[j], v.d, 32); }
                if (s < kb[j]) { const ::Fe v = n < 512 ? edge(n / 3 + s + 2 * j) : rnd_fe(); ref_add(rb[j], rb[j], v.d); memcpy(zb[j], v.d, 32); }
            }
            const Fe wa = fneon::from64(za[0], za[1], za[2], za[3]), wb = fneon::from64(zb[0], zb[1], zb[2], zb[3]);
            fneon::add(a, a, wa);
            fneon::add(b, b, wb);
        }
        Fe x;
        for (int j = 0; j < 4; j++) CHECK(eqn(a, j, ra[j]), "neon sum #%d lane %d", n, j);
        fneon::mul(x, a, b);
        for (int j = 0; j < 4; j++) { ref_mul(r, ra[j], rb[j]); CHECK(eqn(x, j, r), "neon mul #%d lane %d (m %d, %d)", n, j, ka[j], kb[j]); }
        fneon::sqr(x, a);
        for (int j = 0; j < 4; j++) { ref_mul(r, ra[j], ra[j]); CHECK(eqn(x, j, r), "neon sqr #%d lane %d (m %d)", n, j, ka[j]); }
        if (ma <= 7) {
            fneon::neg(x, a, ma);
            Fe y;
            fneon::mul(y, x, b);
            for (int j = 0; j < 4; j++) {
                const uint64_t z[4] = {0, 0, 0, 0};
                uint64_t na[4], r2[4];
                ref_sub(na, z, ra[j]);
                CHECK(eqn(x, j, na), "neon neg #%d lane %d", n, j);
                ref_mul(r2, na, rb[j]);
                CHECK(eqn(y, j, r2), "neon mul by neg #%d lane %d", n, j);
            }
        }
        Fe w = a;
        fneon::normalize_weak(w);
        for (int j = 0; j < 4; j++) CHECK(eqn(w, j, ra[j]), "neon weak #%d lane %d", n, j);
        bool nz = true;
        for (int j = 0; j < 4; j++) nz = nz && (ra[j][0] | ra[j][1] | ra[j][2] | ra[j][3]);
        if (n % 16 == 0 && nz) {
            Fe i, one;
            fneon::inv(i, a);
            fneon::mul(one, i, a);
            const uint64_t o[4] = {1, 0, 0, 0};
            for (int j = 0; j < 4; j++) CHECK(eqn(one, j, o), "neon inv #%d lane %d", n, j);
        }
    }
    const uint32_t top[10] = {0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFF};
    for (int n = 0; n < 4000; n++) {
        uint32_t A[4][10], B[4][10];
        for (int j = 0; j < 4; j++)
            for (int i = 0; i < 10; i++) {
                const uint32_t mx = 16 * top[i];
                uint32_t r1, r2;
                os_random(&r1, 4);
                os_random(&r2, 4);
                A[j][i] = n < 4 || n % 4 == 0 ? mx : r1 % (mx + 1);
                B[j][i] = n < 4 || n % 4 == 1 ? mx : r2 % (mx + 1);
            }
        Fe a, b, x;
        for (int i = 0; i < 10; i++) {
            uint32_t ta[4], tb[4];
            for (int j = 0; j < 4; j++) { ta[j] = A[j][i]; tb[j] = B[j][i]; }
            a.n[i] = vld1q_u32(ta);
            b.n[i] = vld1q_u32(tb);
        }
        fneon::mul(x, a, b);
        for (int j = 0; j < 4; j++) {
            uint64_t va[4], vb[4], r[4];
            limbs_modp(va, A[j]);
            limbs_modp(vb, B[j]);
            CHECK(eqn(a, j, va), "neon normalize, magnitude 8 #%d lane %d", n, j);
            ref_mul(r, va, vb);
            CHECK(eqn(x, j, r), "neon mul, magnitude 8 #%d lane %d", n, j);
        }
        fneon::sqr(x, a);
        for (int j = 0; j < 4; j++) { uint64_t va[4], r[4]; limbs_modp(va, A[j]); ref_mul(r, va, va); CHECK(eqn(x, j, r), "neon sqr, magnitude 8 #%d lane %d", n, j); }
    }
    {
        const uint32_t p[10] = {0x3FFFC2F, 0x3FFFFBF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF, 0x3FFFFF};
        Fe a;
        for (int i = 0; i < 10; i++) a.n[i] = vdupq_n_u32(p[i]);
        const uint64_t z[4] = {0, 0, 0, 0}, one[4] = {1, 0, 0, 0};
        CHECK(eqn(a, 0, z), "neon normalize p");
        a.n[0] = vaddq_u32(a.n[0], vdupq_n_u32(1));
        CHECK(eqn(a, 3, one), "neon normalize p + 1");
    }
}
#endif

// a key's hash160 by the host
static H160 host_h160(const uint32_t x[8], bool odd) {
    uint8_t be[32];
    for (int i = 0; i < 8; i++) for (int k = 0; k < 4; k++) be[4 * i + k] = (uint8_t)(x[i] >> (24 - 8 * k));
    Affine a{};
    a.x = U256::from_be(be);
    a.y.v[0] = odd;                                          // only y's parity goes into the compressed key
    return secp::hash160_of(a);
}

static void hash_tests(const char *name, cpuh::Hash8 f) {
    for (int n = 0; n < 2000; n++) {
        uint32_t x[cpuh::LANES][8], out[cpuh::LANES][5];
        uint8_t odd[cpuh::LANES];
        os_random(x, sizeof x);
        os_random(odd, sizeof odd);
        for (auto &o : odd) o &= 1;
        if (n == 0) memset(x, 0, sizeof x);
        if (n == 1) memset(x, 0xff, sizeof x);
        f(x, odd, out);
        for (int k = 0; k < cpuh::LANES; k++) {
            const H160 h = host_h160(x[k], odd[k]);
            CHECK(!memcmp(out[k], h.data(), 20), "%s: hash #%d lane %d", name, n, k);
        }
    }
}

int main() {
    field52_tests();
    printf("field52: %s\n", fails ? "FAILED" : "ok");
#if defined(__aarch64__)
    {
        const int before = fails;
        fneon_tests();
        printf("field_neon: %s\n", fails == before ? "ok" : "FAILED");
        const int b5 = fails;
        mix_tests();
        printf("field_neon + 52 (five values): %s\n", fails == b5 ? "ok" : "FAILED");
    }
#endif
    const char *names[] = {"plain", "avx2", "shani", "shani-avx2", "sha2", "sha2-wide"};
    for (const char *n : names) {
        cpuh::Hash8 f = cpuh::by_name(n);
        if (!f) { printf("hash %-10s not on this processor\n", n); continue; }
        const int before = fails;
        hash_tests(n, f);
        // speed: keys a second, one thread
        uint32_t x[cpuh::LANES][8], out[cpuh::LANES][5];
        uint8_t odd[cpuh::LANES] = {0, 1, 0, 1, 0, 1, 0, 1};
        os_random(x, sizeof x);
        double t = now_s();
        uint64_t keys = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 1000; i++) { f(x, odd, out); x[0][0] += out[0][0]; } keys += 1000 * cpuh::LANES; }
        printf("hash %-10s %s  %.2f M keys/s a thread\n", n, fails == before ? "ok    " : "FAILED", keys / (now_s() - t) / 1e6);
    }
#if defined(__aarch64__)
    if (cpuh::sha2()) {
        // the wide hash against the eight's (itself checked above), then its speed
        const int before = fails, W = cpuh::WIDE;
        uint32_t x[16][8], ow[cpuh::WIDE][5], o8[16][5];
        uint8_t odd[16];
        for (int it = 0; it < 20000; it++) {
            os_random(x, sizeof x);
            os_random(odd, sizeof odd);
            for (auto &o : odd) o &= 1;
            if (it < 64) memset(x, it & 1 ? 0xff : 0, sizeof x), x[it % W][(it / W) % 8] ^= 1u << (it % 32);
            cpuh::hash_wide_sha2(x, odd, ow);
            cpuh::hash8_sha2(x, odd, o8);
            cpuh::hash8_sha2(x + 8, odd + 8, o8 + 8);
            if (memcmp(ow, o8, sizeof ow)) { fails++; break; }
        }
        double t = now_s();
        uint64_t keys = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 1000; i++) { cpuh::hash_wide_sha2(x, odd, ow); x[0][0] += ow[0][0]; } keys += 1000 * W; }
        printf("hash %-10s %s  %.2f M keys/s a thread (%d keys)\n", "sha2 wide", fails == before ? "ok    " : "FAILED", keys / (now_s() - t) / 1e6, W);
    }
#endif
    const char *bn = "";
    cpuh::best(&bn);
    printf("best: %s\n", bn);
    {
        const Fe a = rnd_fe(), b = rnd_fe();
        double t;
        uint64_t n;
        f52::Fe x = f52::from64(a.d), y = f52::from64(b.d);
        t = now_s(); n = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 100000; i++) f52::mul(x, x, y); n += 100000; }
        printf("field52 mul: %.1f ns\n", (now_s() - t) / n * 1e9);
        t = now_s(); n = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 100000; i++) f52::sqr(x, x); n += 100000; }
        printf("field52 sqr: %.1f ns (%llx)\n", (now_s() - t) / n * 1e9, (unsigned long long)x.n[0]);
    }
#if defined(__aarch64__)
    {
        // four Fe of four lanes: a value's share of a product, as the search runs them (independent ones in flight)
        fneon::Fe x[4], y;
        for (int k = 0; k < 4; k++) { const Fe a = rnd_fe(), b = rnd_fe(), c = rnd_fe(), d = rnd_fe(); x[k] = fneon::from64(a.d, b.d, c.d, d.d); }
        { const Fe a = rnd_fe(); y = fneon::splat64(a.d); }
        double t = now_s();
        uint64_t n = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 10000; i++) for (int k = 0; k < 4; k++) fneon::mul(x[k], x[k], y); n += 160000; }
        printf("field_neon mul: %.1f ns a value\n", (now_s() - t) / n * 1e9);
        t = now_s(); n = 0;
        while ((now_s() - t) < 0.5) { for (int i = 0; i < 10000; i++) for (int k = 0; k < 4; k++) fneon::sqr(x[k], x[k]); n += 160000; }
        printf("field_neon sqr: %.1f ns a value (%x)\n", (now_s() - t) / n * 1e9, vgetq_lane_u32(x[0].n[0], 0));
    }
#endif
    printf(fails ? "FAILED: %d\n" : "all ok\n", fails);
    return fails ? 1 : 0;
}
