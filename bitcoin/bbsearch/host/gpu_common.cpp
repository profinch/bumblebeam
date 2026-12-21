// What the back ends (gpu.cpp, gpu_metal.mm, gpu_cpu.cpp) share: the power setting and the self-test, which only
// uses Gpu::search.
#include "gpu.hpp"
#include <stdlib.h>
#include <string.h>
#include <set>
#include <stdexcept>
#include "util.hpp"

std::atomic<int> g_power{100};

#ifdef BB_TEST
static bool test_card(const char *v) { const char *e = getenv("BB_TEST_CARD"); return e && !strcmp(e, v); }
#else
static bool test_card(const char *) { return false; }
#endif

std::vector<GpuInfo> cards(std::string &why) {
    if (test_card("none")) { why = "none here (a test)"; return {}; }
    return gpu_list(why);
}

bool card_fails() { return test_card("fails"); }

bool Gpu::selftest(std::string &report) {
    try {
        uint8_t rnd[16];
        os_random(rnd, sizeof rnd);
        // a random place in [2^70, 2^71)
        U256 from;
        from.v[0] = 0;
        memcpy(&from.v[0], rnd, 8);
        from.v[1] = (rnd[8] & 0x3f) | 0x40;
        const uint64_t kpi = keys_per_iter();
        const uint64_t count = 2 * kpi + kpi / 3 + 7;
        std::set<uint64_t> want = {0, 1, B - 1, B, B + 1, 2 * B, 2 * B + 1, 2 * B + 2, (uint64_t)(threads - 1) * (2 * B + 1) + B,
                                   kpi - 1, kpi, kpi + B, 2 * kpi - 1, 2 * kpi, count - 1};
        // one key in every block's threads, at a random iteration and offset: every SM's work is seen
        for (uint32_t b = 0; b < blocks; b++) {
            uint64_t r[3];
            os_random(r, sizeof r);
            const uint64_t tid = (uint64_t)b * tpb + r[0] % tpb, it = r[1] % 3;
            const uint64_t i = (it * threads + tid) * (2 * B + 1) + r[2] % (2 * B + 1);
            if (i < count) want.insert(i);
        }
        while (want.size() < blocks + 40) {
            uint64_t r;
            os_random(&r, 8);
            want.insert(r % count);
        }
        std::vector<H160> targets;
        std::vector<uint64_t> at;
        for (uint64_t i : want) { targets.push_back(secp::hash160_of_key(from.add(i))); at.push_back(i); }
        targets.push_back(secp::hash160_of_key(from.add(count)));        // just past the end: never found
        if (from.v[0] > 0) targets.push_back(secp::hash160_of_key(from.sub(U256::from_u64(1))));   // just before
        for (int i = 0; i < 8; i++) { H160 d; os_random(d.data(), 20); targets.push_back(d); }
        bool stopped = false;
        double t0 = now_s();
        // two iterations in the first launch: the kernel's own loop over iterations is tested too
        const double keep = ipl;
        ipl = 2;
        std::vector<Found> got;
        try { got = search(from, count, targets, nullptr, &stopped); } catch (...) { ipl = keep; throw; }
        ipl = keep;
        double dt = now_s() - t0;
        std::set<uint64_t> seen;
        for (auto &f : got) {
            if (f.target >= at.size() || at[f.target] != f.index) { report = "a key found that was not planted (index " + std::to_string(f.index) + ")"; return false; }
            if (!seen.insert(f.index).second) { report = "a key found twice"; return false; }
        }
        if (seen.size() != want.size()) { report = std::to_string(want.size() - seen.size()) + " of " + std::to_string(want.size()) + " planted keys missed"; return false; }
        report = "all " + std::to_string(want.size()) + " planted keys found, nothing else (" + fmt_count((double)count) + " keys in " + fmt_dur(dt) + ")";
        return true;
    } catch (std::exception &e) {
        report = e.what();
        return false;
    }
}
