// The processor's search through the Gpu interface (make cpu-walk-test), every key of a range planted: whole groups at
// random places, the lowest keys (the groups made one key at a time), short and odd counts, the edges of units and of
// the range, then random searches for a while. Each must find exactly the planted keys, once. The field and the hash
// under test: BBSEARCH_FIELD, BBSEARCH_HASH (the self-test's ~44 random keys would miss one wrong table entry).
// Arguments: threads (0: all), seconds of random searches.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <set>
#include <map>
#include "gpu.hpp"
#include "util.hpp"
std::atomic<bool> g_stop{false};
static int fails = 0;
static uint64_t r64() { uint64_t r; os_random(&r, 8); return r; }
static Gpu *dev;
// targets of indices `want` (sorted), plus decoys; expects exactly those
static bool run(const char *what, const U256 &from, uint64_t count, const std::set<uint64_t> &want) {
    std::vector<H160> targets; std::vector<uint64_t> at;
    const Affine G = secp::G();
    bool have = false; uint64_t last = 0; Affine a;
    const bool small = !from.v[1] && !from.v[2] && !from.v[3] && from.v[0] < (1ULL << 24);
    for (uint64_t i : want) {
        if (small) a = secp::mul_g(from.add(i));
        else if (have && i - last < 64) { for (; last < i; last++) a = secp::add(a, G); }
        else a = secp::mul_g(from.add(i));
        have = true; last = i;
        targets.push_back(secp::hash160_of(a)); at.push_back(i);
    }
    targets.push_back(secp::hash160_of_key(from.add(count)));
    targets.push_back(secp::hash160_of_key(from.add(count + 1)));
    if (!(from == U256::from_u64(1))) targets.push_back(secp::hash160_of_key(from.sub(U256::from_u64(1))));
    for (int i = 0; i < 4; i++) { H160 d; os_random(d.data(), 20); targets.push_back(d); }
    std::vector<Found> got;
    try { got = dev->search(from, count, targets, nullptr, nullptr); }
    catch (std::exception &e) { printf("FAIL %s: threw %s\n", what, e.what()); fails++; return false; }
    std::set<uint64_t> seen; bool ok = true;
    for (auto &f : got) {
        if (f.target >= at.size() || at[f.target] != f.index) { printf("FAIL %s: found index %llu target %u not planted\n", what, (unsigned long long)f.index, f.target); ok = false; continue; }
        if (!seen.insert(f.index).second) { printf("FAIL %s: index %llu twice\n", what, (unsigned long long)f.index); ok = false; }
    }
    if (seen.size() != want.size()) {
        int shown = 0; ok = false;
        printf("FAIL %s: %zu of %zu planted keys missed:", what, want.size() - seen.size(), want.size());
        for (uint64_t i : want) if (!seen.count(i) && shown++ < 12) printf(" %llu", (unsigned long long)i);
        printf("\n");
    }
    if (!ok) fails++;
    return ok;
}
static std::set<uint64_t> all(uint64_t n) { std::set<uint64_t> s; for (uint64_t i = 0; i < n; i++) s.insert(i); return s; }
static U256 rfrom(int bits) { U256 f; os_random(f.v, 32); for (int b = bits; b < 256; b++) f.v[b >> 6] &= ~(1ULL << (b & 63)); f.v[(bits - 1) >> 6] |= 1ULL << ((bits - 1) & 63); return f; }

int main(int argc, char **argv) {
    const int threads = argc > 1 ? atoi(argv[1]) : 0;
    const double soak = argc > 2 ? atof(argv[2]) : 20;
    std::string why;
    auto l = cpu_list(threads, why);
    if (l.empty()) { printf("no processor: %s\n", why.c_str()); return 2; }
    auto g = new_processor();
    if (!g->open(l[0], 0, why)) { printf("open: %s\n", why.c_str()); return 2; }
    dev = g.get();
    printf("%s, %d threads, %s\n", l[0].name.c_str(), l[0].sms, l[0].detail.c_str());
    std::string rep; const bool st = g->selftest(rep); printf("selftest: %s %s\n", st ? "ok" : "FAILED", rep.c_str()); fails += !st;
    char w[128];
    // 1. every key of ~15.6 groups, random places
    for (int k = 0; k < 3; k++) { const U256 f = rfrom(71); snprintf(w, sizeof w, "full 16000 @%s", f.hex().c_str()); run(w, f, 16000, all(16000)); }
    // 2. the low path and its neighbours
    for (uint64_t f : {1ULL, 2ULL, 3ULL, 500ULL, 511ULL, 512ULL, 513ULL, 514ULL, 515ULL, 1023ULL, 1024ULL, 1025ULL, 1026ULL, 1027ULL, 1537ULL, 1538ULL, 1539ULL, 2050ULL, 5000ULL}) {
        snprintf(w, sizeof w, "full 3300 from %llu", (unsigned long long)f); run(w, U256::from_u64(f), 3300, all(3300));
    }
    // 3. short and odd counts
    for (uint64_t c : {1ULL, 2ULL, 3ULL, 4ULL, 5ULL, 7ULL, 8ULL, 9ULL, 127ULL, 128ULL, 129ULL, 255ULL, 256ULL, 257ULL, 384ULL, 385ULL, 511ULL, 512ULL, 513ULL, 514ULL, 640ULL, 641ULL, 768ULL, 769ULL, 896ULL, 897ULL, 1023ULL, 1024ULL, 1025ULL, 1026ULL, 1027ULL, 1537ULL, 1538ULL, 2049ULL, 2050ULL, 2051ULL, 3075ULL}) {
        const U256 f = rfrom(71); snprintf(w, sizeof w, "full count %llu", (unsigned long long)c); run(w, f, c, all(c));
        snprintf(w, sizeof w, "full count %llu from 1", (unsigned long long)c); run(w, U256::from_u64(1), c, all(c));
    }
    // 4. units' edges (a unit = 256 groups = 262,400 keys) and the range's end
    for (int k = 0; k < 2; k++) {
        const uint64_t U = 262400, count = 2 * U + 1025 * 3 + 17 + (k ? 511 : 0);
        std::set<uint64_t> s;
        for (uint64_t i = 0; i < 1100; i++) { s.insert(i); s.insert(U - 1100 + i); s.insert(U + i); s.insert(2 * U - 1100 + i); s.insert(2 * U + i); s.insert(count - 1 - i); }
        for (int i = 0; i < 1500; i++) s.insert(r64() % count);
        const U256 f = rfrom(71); run("unit edges", f, count, s);
    }
    printf("fixed scenarios: %s\n", fails ? "FAILED" : "ok");
    // 5. soak: random places of any size, a random window fully planted + sprinkled keys, random counts
    const double t0 = now_s(); long n = 0;
    while (now_s() - t0 < soak) {
        const int bits = 30 + (int)(r64() % 220);
        const U256 f = rfrom(bits);
        const uint64_t count = 1 + r64() % 60000;
        std::set<uint64_t> s;
        const uint64_t a = r64() % count, len = std::min<uint64_t>(count - a, 3000);
        for (uint64_t i = 0; i < len; i++) s.insert(a + i);
        for (int i = 0; i < 500; i++) s.insert(r64() % count);
        snprintf(w, sizeof w, "soak #%ld bits %d count %llu", n, bits, (unsigned long long)count);
        run(w, f, count, s); n++;
    }
    printf("soak: %ld searches\n", n);
    printf(fails ? "FAILED: %d\n" : "all ok\n", fails);
    return fails ? 1 : 0;
}
