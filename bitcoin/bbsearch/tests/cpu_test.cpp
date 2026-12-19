// The processor build's own checks (make cpu-test): its field (host/cpu/field.hpp) against a slow bitwise reference
// and the host's points, its hashes (host/cpu/hash*.cpp, every build this processor runs) against the host's
// sha256/ripemd160, then a speed line for each hash build and for the field.
#include <stdio.h>
#include <string.h>
#include <chrono>
#include "cpu/field.hpp"
#include "cpu/field52.hpp"
#include "cpu/hash.hpp"
#include "secp.hpp"
#include "util.hpp"

using cpuf::Fe;

static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { if (fails++ < 20) { printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } } while (0)

static const uint64_t P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};

// the reference: 256-bit values as 4 limbs, plain compare/add/sub, mul by double-and-add (slow, obviously right)
static bool lt(const uint64_t a[4], const uint64_t b[4]) {
    for (int i = 3; i >= 0; i--) if (a[i] != b[i]) return a[i] < b[i];
    return false;
}
static uint64_t raw_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    unsigned __int128 c = 0;
    for (int i = 0; i < 4; i++) { c += (unsigned __int128)a[i] + b[i]; r[i] = (uint64_t)c; c >>= 64; }
    return (uint64_t)c;
}
static uint64_t raw_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t br = 0;
    for (int i = 0; i < 4; i++) {
        const uint64_t x = a[i] - b[i], y = x - br;
        br = (a[i] < b[i]) || (x < br);
        r[i] = y;
    }
    return br;
}
static void ref_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t t[4];
    const uint64_t c = raw_add(t, a, b);
    if (c || !lt(t, P)) raw_sub(t, t, P);
    memcpy(r, t, 32);
}
static void ref_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t t[4];
    if (raw_sub(t, a, b)) raw_add(t, t, P);
    memcpy(r, t, 32);
}
static void ref_mul(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t acc[4] = {0, 0, 0, 0};
    for (int i = 255; i >= 0; i--) {
        ref_add(acc, acc, acc);
        if ((b[i >> 6] >> (i & 63)) & 1) ref_add(acc, acc, a);
    }
    memcpy(r, acc, 32);
}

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

static bool eq(const Fe &a, const uint64_t b[4]) { return !memcmp(a.d, b, 32); }

static void field_tests() {
    for (int n = 0; n < 4000; n++) {
        const Fe a = n < 64 ? edge(n) : rnd_fe(), b = n < 64 ? edge(n / 8) : rnd_fe();
        uint64_t r[4];
        Fe x;
        cpuf::add(x, a, b); ref_add(r, a.d, b.d); CHECK(eq(x, r), "add #%d", n);
        cpuf::sub(x, a, b); ref_sub(r, a.d, b.d); CHECK(eq(x, r), "sub #%d", n);
        cpuf::neg(x, a); { uint64_t z[4] = {0, 0, 0, 0}; ref_sub(r, z, a.d); } CHECK(eq(x, r), "neg #%d", n);
        cpuf::mul(x, a, b); ref_mul(r, a.d, b.d); CHECK(eq(x, r), "mul #%d", n);
        cpuf::sqr(x, a); ref_mul(r, a.d, a.d); CHECK(eq(x, r), "sqr #%d", n);
        bool zero = !(a.d[0] | a.d[1] | a.d[2] | a.d[3]);
        if (!zero && n % 8 == 0) {
            Fe i, one;
            cpuf::inv(i, a);
            cpuf::mul(one, i, a);
            const uint64_t o[4] = {1, 0, 0, 0};
            CHECK(eq(one, o), "inv #%d", n);
        }
    }
    // the curve: k*G + G == (k+1)*G through the field's affine addition, against the host's points
    for (int n = 0; n < 200; n++) {
        U256 k;
        os_random(k.v, 32);
        k.v[3] &= 0x7fffffffffffffffULL;
        if (k.is_zero()) k.v[0] = 5;
        const Affine p = secp::mul_g(k), g = secp::G(), q = secp::mul_g(k.add(1));
        Fe px, py, gx, gy, l, t, d, x3, y3;
        memcpy(px.d, p.x.v, 32); memcpy(py.d, p.y.v, 32); memcpy(gx.d, g.x.v, 32); memcpy(gy.d, g.y.v, 32);
        cpuf::sub(d, gx, px); cpuf::inv(d, d); cpuf::sub(t, gy, py); cpuf::mul(l, t, d);
        cpuf::sqr(x3, l); cpuf::sub(x3, x3, px); cpuf::sub(x3, x3, gx);
        cpuf::sub(t, px, x3); cpuf::mul(y3, l, t); cpuf::sub(y3, y3, py);
        CHECK(eq(x3, q.x.v) && eq(y3, q.y.v), "point add #%d", n);
    }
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
}

// a key's hash160 by the host
static H160 host_h160(const uint32_t x[8], bool odd) {
    uint8_t pk[33];
    pk[0] = odd ? 3 : 2;
    for (int i = 0; i < 8; i++) for (int k = 0; k < 4; k++) pk[1 + 4 * i + k] = (uint8_t)(x[i] >> (24 - 8 * k));
    uint8_t s[32];
    H160 h;
    sha256(pk, 33, s);
    ripemd160(s, 32, h.data());
    return h;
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

static double secs_since(std::chrono::steady_clock::time_point t) { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t).count(); }

int main() {
    field_tests();
    printf("field: %s\n", fails ? "FAILED" : "ok");
    field52_tests();
    printf("field52: %s\n", fails ? "FAILED" : "ok");
    const char *names[] = {"plain", "avx2", "shani", "shani-avx2"};
    for (const char *n : names) {
        cpuh::Hash8 f = cpuh::by_name(n);
        if (!f) { printf("hash %-10s not on this processor\n", n); continue; }
        const int before = fails;
        hash_tests(n, f);
        // speed: keys a second, one thread
        uint32_t x[cpuh::LANES][8], out[cpuh::LANES][5];
        uint8_t odd[cpuh::LANES] = {0, 1, 0, 1, 0, 1, 0, 1};
        os_random(x, sizeof x);
        auto t = std::chrono::steady_clock::now();
        uint64_t keys = 0;
        while (secs_since(t) < 0.5) { for (int i = 0; i < 1000; i++) { f(x, odd, out); x[0][0] += out[0][0]; } keys += 1000 * cpuh::LANES; }
        printf("hash %-10s %s  %.2f M keys/s a thread\n", n, fails == before ? "ok    " : "FAILED", keys / secs_since(t) / 1e6);
    }
    const char *bn = "";
    cpuh::best(&bn);
    printf("best: %s\n", bn);
    {
        Fe a = rnd_fe(), b = rnd_fe();
        auto t = std::chrono::steady_clock::now();
        uint64_t n = 0;
        while (secs_since(t) < 0.5) { for (int i = 0; i < 100000; i++) cpuf::mul(a, a, b); n += 100000; }
        printf("field mul: %.1f ns\n", secs_since(t) / n * 1e9);
        t = std::chrono::steady_clock::now(); n = 0;
        while (secs_since(t) < 0.5) { for (int i = 0; i < 100000; i++) cpuf::sqr(a, a); n += 100000; }
        printf("field sqr: %.1f ns (%llx)\n", secs_since(t) / n * 1e9, (unsigned long long)a.d[0]);
        f52::Fe x = f52::from64(a.d), y = f52::from64(b.d);
        t = std::chrono::steady_clock::now(); n = 0;
        while (secs_since(t) < 0.5) { for (int i = 0; i < 100000; i++) f52::mul(x, x, y); n += 100000; }
        printf("field52 mul: %.1f ns\n", secs_since(t) / n * 1e9);
        t = std::chrono::steady_clock::now(); n = 0;
        while (secs_since(t) < 0.5) { for (int i = 0; i < 100000; i++) f52::sqr(x, x); n += 100000; }
        printf("field52 sqr: %.1f ns (%llx)\n", secs_since(t) / n * 1e9, (unsigned long long)x.n[0]);
    }
    printf(fails ? "FAILED: %d\n" : "all ok\n", fails);
    return fails ? 1 : 0;
}
