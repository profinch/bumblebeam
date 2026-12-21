// The processor's back end of Gpu (--cpu), beside the cards' (gpu.cpp's CUDA, gpu_metal.mm's Metal): it is one device,
// searched by every logical processor (or --threads). The same search as the kernels: a range cut into groups of 2B+1
// keys around a centre C, each key C ± iG from one table of iG, the B+1 denominators of a group inverted at once
// (Montgomery's trick), the centre stepped by (2B+1)G with the last of them. Hashes eight keys at a time (cpu/hash.hpp:
// SHA-NI, AVX2, SSE2 or NEON, the best this processor has). Every hit is re-derived by the host's own reference
// (secp.cpp) before it counts, as the GPU's are.
#include "gpu.hpp"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <atomic>
#include <exception>
#include <mutex>
#include <stdexcept>
#include <thread>
#include "cpu/field52.hpp"
#if defined(__x86_64__) || defined(_M_X64)
#include "cpu/field_adx.hpp"
#include <cpuid.h>                                // the processor's brand string
#define BB_HAS_ADX 1
#endif
#include "cpu/hash.hpp"
#include "util.hpp"
#ifdef __APPLE__
#include <sys/sysctl.h>
#endif

namespace {

constexpr uint32_t HALF = 512;                       // B: a group is 2B+1 keys around its centre
constexpr uint32_t GROUP = 2 * HALF + 1;
constexpr uint32_t UNIT_GROUPS = 256;                // a thread's unit of work: 256 groups (262,400 keys, ~0.1 s)
constexpr uint64_t UNIT_KEYS = (uint64_t)UNIT_GROUPS * GROUP;

// the processor's name: its brand string (x86), the system's (macOS), or /proc/cpuinfo's (Linux on ARM)
std::string cpu_name() {
#if defined(__x86_64__) || defined(_M_X64)
    unsigned r[12];
    if (__get_cpuid_max(0x80000000, nullptr) >= 0x80000004) {
        for (unsigned i = 0; i < 3; i++) __get_cpuid(0x80000002 + i, &r[4 * i], &r[4 * i + 1], &r[4 * i + 2], &r[4 * i + 3]);
        char b[49];
        memcpy(b, r, 48);
        b[48] = 0;
        const std::string s = trim(b);
        if (!s.empty()) return s;
    }
#endif
#ifdef __APPLE__
    char b[256];
    size_t n = sizeof b;
    if (sysctlbyname("machdep.cpu.brand_string", b, &n, nullptr, 0) == 0 && n > 1) return trim(std::string(b, strnlen(b, n)));
#endif
#if defined(__linux__)
    std::string t;
    if (read_file("/proc/cpuinfo", t)) {
        for (const char *k : {"model name", "Model", "Hardware"}) {
            size_t p = 0;
            while ((p = t.find(k, p)) != std::string::npos) {
                if (p == 0 || t[p - 1] == '\n') {
                    size_t c = t.find(':', p), e = t.find('\n', p);
                    if (c != std::string::npos && c < e) { const std::string v = trim(t.substr(c + 1, e - c - 1)); if (!v.empty()) return v; }
                }
                p++;
            }
        }
    }
#endif
#if defined(__aarch64__)
    return "ARM64 processor";
#else
    return "processor";
#endif
}

// the processor has BMI2 and ADX (MULX, ADCX/ADOX): the fast 4x64 field. BBSEARCH_FIELD=52 forces the portable one
bool use_adx() {
#ifdef BB_HAS_ADX
    if (const char *f = getenv("BBSEARCH_FIELD"); f && !strcmp(f, "52")) return false;
    const cpuh::Features f = cpuh::features();
    return f.bmi2 && f.adx;
#else
    return false;
#endif
}

// the hash code: BBSEARCH_HASH's (plain, avx2, shani, shani-avx2) or the best this processor has; null if the named one
// does not run here
cpuh::Hash8 hash_wanted(const char **name, std::string &why) {
    const char *forced = getenv("BBSEARCH_HASH");
    if (!forced || !*forced) return cpuh::best(name);
    *name = forced;
    cpuh::Hash8 h = cpuh::by_name(forced);
    if (!h) why = std::string("BBSEARCH_HASH=") + forced + ": not on this processor (plain, avx2, shani, shani-avx2)";
    return h;
}

struct Cpu {
    int nthreads = 1;
    cpuh::Hash8 hash = nullptr;
    // iG for i = 1..B (affine) and (2B+1)G, the step from one centre to the next, in the field this processor uses
    std::vector<f52::Fe> gx5, gy5;                   // the 52-bit field
    f52::Fe sx5, sy5;
    bool useAdx = false;
#ifdef BB_HAS_ADX
    std::vector<fadx::Fe> gxA, gyA;                  // the BMI2/ADX 4x64 field
    fadx::Fe sxA, syA;
#endif
};

class CpuDevice : public Gpu {
public:
    ~CpuDevice() override { delete c; }
    bool open(const GpuInfo &g, int blocksPerSm, std::string &why) override;
    std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                              const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                              const std::function<void(const Found &)> &onFound) override;
private:
    Cpu *c = nullptr;
};

}  // namespace

std::unique_ptr<Gpu> new_processor() { return std::unique_ptr<Gpu>(new CpuDevice()); }

int cpu_threads() { return (int)std::max(1u, std::thread::hardware_concurrency()); }

std::vector<GpuInfo> cpu_list(int threads, std::string &why) {
    const char *hashName = "";
    if (!hash_wanted(&hashName, why)) return {};
    GpuInfo g{};                                     // index 0, no memory, PCI place or watchdog
    g.name = cpu_name();
    g.sms = threads > 0 ? std::min(threads, 4096) : cpu_threads();
    g.cpu = true;
    g.detail = std::string(use_adx() ? "4x64 (BMI2+ADX)" : "52-bit") + " field, hashes with " + hashName;
    return {g};
}

bool CpuDevice::open(const GpuInfo &g, int blocksPerSm, std::string &why) {
    (void)blocksPerSm;
    gi = g;
    c = new Cpu();
    c->nthreads = std::max(1, g.sms);
    const char *hashName = "";
    c->hash = hash_wanted(&hashName, why);
    if (!c->hash) return false;
    // iG for i = 1..B by additions (the host's reference arithmetic), and (2B+1)G
    std::vector<Affine> ig(HALF);
    ig[0] = secp::G();
    for (uint32_t i = 1; i < HALF; i++) ig[i] = secp::add(ig[i - 1], ig[0]);
    const Affine s = secp::mul_g(U256::from_u64(GROUP));
    c->useAdx = use_adx();
    if (c->useAdx) {
#ifdef BB_HAS_ADX
        c->gxA.resize(HALF);
        c->gyA.resize(HALF);
        for (uint32_t i = 0; i < HALF; i++) { c->gxA[i] = fadx::from64(ig[i].x.v); c->gyA[i] = fadx::from64(ig[i].y.v); }
        c->sxA = fadx::from64(s.x.v);
        c->syA = fadx::from64(s.y.v);
#endif
    } else {
        c->gx5.resize(HALF);
        c->gy5.resize(HALF);
        for (uint32_t i = 0; i < HALF; i++) { c->gx5[i] = f52::from64(ig[i].x.v); c->gy5[i] = f52::from64(ig[i].y.v); }
        c->sx5 = f52::from64(s.x.v);
        c->sy5 = f52::from64(s.y.v);
    }
    // the GPU's names for the layout, so the shared self-test plants keys at the edges of groups, units and threads:
    // a "thread" is a group, a "block" a thread's unit of groups
    B = HALF;
    tpb = UNIT_GROUPS;
    blocks = (uint32_t)c->nthreads;
    threads = blocks * tpb;
    return true;
}

namespace {

struct Targets {
    // word 0's low bits: 4096 bits a target, 2^15 at least (4 KB, in L1 for a few targets), 2^22 at most (512 KB, a
    // Zen 3 core's L2: 65,536 targets pass 1.6% of keys to the sorted list; measured best of 2^20..2^24)
    std::vector<uint32_t> bitmap;
    uint32_t mask = 0;
    struct E { uint32_t w[5]; uint32_t idx; };
    std::vector<E> es;                               // sorted by word 0
    void set(const std::vector<H160> &t) {
        uint32_t bits = 1u << 15;
        while (bits < (1u << 22) && bits < 4096 * t.size()) bits <<= 1;
        mask = bits - 1;
        bitmap.assign(bits / 32, 0);
        es.resize(t.size());
        for (size_t i = 0; i < t.size(); i++) {
            memcpy(es[i].w, t[i].data(), 20);
            es[i].idx = (uint32_t)i;
            const uint32_t b = es[i].w[0] & mask;
            bitmap[b >> 5] |= 1u << (b & 31);
        }
        std::sort(es.begin(), es.end(), [](const E &a, const E &b) { return a.w[0] < b.w[0]; });
    }
    inline bool maybe(uint32_t w0) const { const uint32_t b = w0 & mask; return (bitmap[b >> 5] >> (b & 31)) & 1; }
    // every target equal to h (a list may hold one twice)
    template <class F> void each(const uint32_t h[5], F f) const {
        auto it = std::lower_bound(es.begin(), es.end(), h[0], [](const E &e, uint32_t v) { return e.w[0] < v; });
        for (; it != es.end() && it->w[0] == h[0]; ++it)
            if (!memcmp(it->w, h, 20)) f(it->idx);
    }
};

struct Hit { uint64_t index; uint32_t target; };

// Montgomery's trick: every dx[i] (i = 0..HALF) replaced by its inverse, one field inversion for all; acc is scratch
template <class Fe> static inline void batch_inv(Fe *dx, Fe *acc) {
    acc[0] = dx[0];
    for (uint32_t i = 1; i <= HALF; i++) mul(acc[i], acc[i - 1], dx[i]);
    Fe iv;
    inv(iv, acc[HALF]);
    for (uint32_t i = HALF; i > 0; i--) {
        Fe t;
        mul(t, iv, acc[i - 1]);
        mul(iv, iv, dx[i]);
        dx[i] = t;
    }
    dx[0] = iv;
}

// one thread's search of a unit: groups from key `first` (an index into the range), the keys below `count` only
struct Walker {
    const Cpu *c;
    const Targets *T;
    uint64_t count;
    // eight keys waiting for the hash
    uint32_t x[cpuh::LANES][8];
    uint8_t odd[cpuh::LANES];
    uint64_t idx[cpuh::LANES];
    int n = 0;
    std::vector<Hit> hits;

    void flush() {
        if (!n) return;
        for (int k = n; k < cpuh::LANES; k++) { memset(x[k], 0, 32); odd[k] = 0; idx[k] = UINT64_MAX; }
        uint32_t h[cpuh::LANES][5];
        c->hash(x, odd, h);
        for (int k = 0; k < n; k++) {
            if (!T->maybe(h[k][0]) || idx[k] >= count) continue;
            const uint64_t i = idx[k];
            T->each(h[k], [&](uint32_t t) { hits.push_back(Hit{i, t}); });
        }
        n = 0;
    }
    // a key from its x and y (each field's words_be gives the bytes of x; odd is y's parity)
    template <class Fe> inline void emit(const Fe &px, bool yOdd, uint64_t index) {
        words_be(x[n], px);
        odd[n] = (uint8_t)yOdd;
        idx[n] = index;
        if (++n == cpuh::LANES) flush();
    }
    inline void emit5(const f52::Fe &px, const f52::Fe &py, uint64_t index) { emit(px, py.n[0] & 1, index); }

    // A group whose centre C is key 1025 or below (a range from key 513 at most): C - jG for j = 1025 (the step) or
    // j <= 512 is no longer a point the formulas can take (its dx is 0, and one 0 makes the whole batch's inverse 0).
    // Only puzzle #10's range comes this low: its keys are made one at a time by the host's reference arithmetic
    static bool low(const U256 &from, uint64_t centre) {
        const U256 k = from.add(centre);
        return !k.v[1] && !k.v[2] && !k.v[3] && k.v[0] <= GROUP;
    }
    // ... and gives the next group's centre
    Affine group_ref(const U256 &from, uint64_t centre) {
        for (uint64_t i = centre - HALF; i <= centre + HALF && i < count; i++) {
            const Affine a = secp::mul_g(from.add(i));
            fcommon::words_be64(x[n], a.x.v);
            odd[n] = (uint8_t)(a.y.v[0] & 1);
            idx[n] = i;
            if (++n == cpuh::LANES) flush();
        }
        return secp::mul_g(from.add(centre + GROUP));
    }

    std::vector<f52::Fe> dx5, acc5;
    // run() in the 52-bit field
    void run5(const U256 &from, uint64_t g0, uint32_t ng) {
        using namespace f52;
        dx5.resize(HALF + 1);
        acc5.resize(HALF + 1);
        const Affine a = secp::mul_g(from.add(g0 * GROUP + HALF));
        f52::Fe cx = from64(a.x.v), cy = from64(a.y.v);
        for (uint32_t g = 0; g < ng; g++) {
            const uint64_t centre = (g0 + g) * GROUP + HALF;
            if (centre - HALF >= count) break;
            if (low(from, centre)) {
                const Affine b = group_ref(from, centre);
                cx = from64(b.x.v);
                cy = from64(b.y.v);
                continue;
            }
            f52::Fe ncx, ncy;
            neg(ncx, cx, 1);
            neg(ncy, cy, 1);
            for (uint32_t i = 0; i < HALF; i++) add(dx5[i], c->gx5[i], ncx);
            add(dx5[HALF], c->sx5, ncx);
            batch_inv(dx5.data(), acc5.data());
            emit5(cx, cy, centre);
            for (uint32_t i = 0; i < HALF; i++) {
                const f52::Fe &gxi = c->gx5[i], &gyi = c->gy5[i], &di = dx5[i];
                f52::Fe s, ns, num, l, l2, px, py, t, nx;
                add(s, cx, gxi);
                neg(ns, s, 2);
                // C + (i+1)G
                add(num, gyi, ncy);
                mul(l, num, di);
                sqr(l2, l);
                add(px, l2, ns);
                normalize(px);
                neg(nx, px, 1);
                add(t, cx, nx);
                mul(py, l, t);
                add(py, py, ncy);
                normalize(py);
                emit5(px, py, centre + i + 1);
                // C - (i+1)G: lambda' = (gy + cy) / dx = -lambda; y = lambda' (x - cx) - cy
                add(num, gyi, cy);
                mul(l, num, di);
                sqr(l2, l);
                add(px, l2, ns);
                normalize(px);
                add(t, px, ncx);
                mul(py, l, t);
                add(py, py, ncy);
                normalize(py);
                emit5(px, py, centre - i - 1);
            }
            {
                f52::Fe num, l, l2, s, ns, nx, nnx, ny, t;
                add(num, c->sy5, ncy);
                mul(l, num, dx5[HALF]);
                sqr(l2, l);
                add(s, cx, c->sx5);
                neg(ns, s, 2);
                add(nx, l2, ns);
                normalize(nx);
                neg(nnx, nx, 1);
                add(t, cx, nnx);
                mul(ny, l, t);
                add(ny, ny, ncy);
                normalize(ny);
                cx = nx;
                cy = ny;
            }
        }
        flush();
    }

#ifdef BB_HAS_ADX
    inline void emitA(const fadx::Fe &px, fadx::Fe py, uint64_t index) {
        fadx::normalize(py);
        emit(px, py.d[0] & 1, index);
    }

    std::vector<fadx::Fe> dxA, accA;
    // run() in the BMI2/ADX 4x64 field (weak reduction: values stay below 2^256, normalized only to read bytes). The
    // (gy + cy) / dx the minus side uses is -lambda; px is the same squared, py built from (px - cx) flips it back
    void run_adx(const U256 &from, uint64_t g0, uint32_t ng) {
        using namespace fadx;
        dxA.resize(HALF + 1);
        accA.resize(HALF + 1);
        const Affine a = secp::mul_g(from.add(g0 * GROUP + HALF));
        fadx::Fe cx = from64(a.x.v), cy = from64(a.y.v);
        for (uint32_t g = 0; g < ng; g++) {
            const uint64_t centre = (g0 + g) * GROUP + HALF;
            if (centre - HALF >= count) break;
            if (low(from, centre)) {
                const Affine b = group_ref(from, centre);
                cx = from64(b.x.v);
                cy = from64(b.y.v);
                continue;
            }
            for (uint32_t i = 0; i < HALF; i++) sub(dxA[i], c->gxA[i], cx);
            sub(dxA[HALF], c->sxA, cx);
            batch_inv(dxA.data(), accA.data());
            emitA(cx, cy, centre);
            for (uint32_t i = 0; i < HALF; i++) {
                const fadx::Fe &gxi = c->gxA[i], &gyi = c->gyA[i], &di = dxA[i];
                fadx::Fe s, l, l2, px, py, t;
                add(s, cx, gxi);
                // C + (i+1)G: lambda = (gy - cy) / (gx - cx)
                sub(t, gyi, cy);
                mul(l, t, di);
                sqr(l2, l);
                sub(px, l2, s);
                sub(t, cx, px);
                mul(py, l, t);
                sub(py, py, cy);
                emitA(px, py, centre + i + 1);
                // C - (i+1)G: l' = (gy + cy) / dx = -lambda; px the same, py = l'(px - cx) - cy
                add(t, gyi, cy);
                mul(l, t, di);
                sqr(l2, l);
                sub(px, l2, s);
                sub(t, px, cx);
                mul(py, l, t);
                sub(py, py, cy);
                emitA(px, py, centre - i - 1);
            }
            // the next centre: C + (2B+1)G
            {
                fadx::Fe l, l2, nx, ny, t;
                sub(t, c->syA, cy);
                mul(l, t, dxA[HALF]);
                sqr(l2, l);
                sub(nx, l2, cx);
                sub(nx, nx, c->sxA);
                sub(t, cx, nx);
                mul(ny, l, t);
                sub(ny, ny, cy);
                cx = nx;
                cy = ny;
            }
        }
        flush();
    }
#endif
};

}  // namespace

std::vector<Found> CpuDevice::search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                     const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                     const std::function<void(const Found &)> &onFound) {
    if (stopped) *stopped = false;
    std::vector<Found> found;
    if (!count) return found;
    if (from.is_zero()) throw std::runtime_error("the range starts at key 0");
    Targets T;
    T.set(targets);
    const uint64_t units = (count + UNIT_KEYS - 1) / UNIT_KEYS;
    std::atomic<uint64_t> nextUnit{0}, doneKeys{0};
    std::atomic<bool> stop{false};
    std::mutex mu;
    std::vector<Hit> pending;
    std::string err;
    const int nt = (int)std::max<uint64_t>(1, std::min<uint64_t>((uint64_t)c->nthreads, units));

    auto worker = [&]() {
        try {
            Walker w;
            w.c = c;
            w.T = &T;
            w.count = count;
            double worked = 0;
            while (!stop) {
                const uint64_t u = nextUnit.fetch_add(1);
                if (u >= units) break;
                const double t0 = now_s();
#ifdef BB_HAS_ADX
                if (c->useAdx) w.run_adx(from, u * UNIT_GROUPS, UNIT_GROUPS);
                else
#endif
                    w.run5(from, u * UNIT_GROUPS, UNIT_GROUPS);
                if (!w.hits.empty()) {
                    std::lock_guard<std::mutex> l(mu);
                    pending.insert(pending.end(), w.hits.begin(), w.hits.end());
                    w.hits.clear();
                }
                doneKeys += std::min<uint64_t>(UNIT_KEYS, count - u * UNIT_KEYS);
                // below full power each thread rests: it works power% of the time
                const int power = g_stop ? 100 : std::max(1, std::min(100, g_power.load()));
                if (power < 100) {
                    worked += now_s() - t0;
                    if (worked >= 1.0) {
                        double rest = std::min(POWER_CYCLE_S, worked * (100 - power) / power);
                        worked = 0;
                        while (rest > 0 && !stop && !g_stop && g_power.load() <= power) {
                            const double s = std::min(rest, 0.1);
                            sleep_ms((int)(s * 1000));
                            rest -= s;
                        }
                    }
                } else worked = 0;
            }
        } catch (std::exception &e) {
            std::lock_guard<std::mutex> l(mu);
            if (err.empty()) err = e.what();
            stop = true;
        }
    };
    std::vector<std::thread> ts;
    // whatever leaves this function (a throw from onFound or onProgress, a thread that did not start) stops and joins
    // the threads first: a running std::thread destroyed would end the program
    struct Joiner {
        std::vector<std::thread> &ts;
        std::atomic<bool> &stop;
        ~Joiner() { stop = true; for (auto &t : ts) if (t.joinable()) t.join(); }
    } joiner{ts, stop};
    for (int i = 0; i < nt; i++) ts.emplace_back(worker);

    const double t0 = now_s();
    // keys done and the rate so far (kept in last_rate)
    auto progress = [&]() {
        const uint64_t done = std::min<uint64_t>(doneKeys.load(), count);
        const double secs = now_s() - t0;
        last_rate = secs > 0 ? done / secs : 0;
        return Progress{done, count, last_rate, secs};
    };
    std::string bad;
    size_t nhits = 0;
    bool userStop = false;
    // the hits checked and handed on as they come (a find is kept before the search goes on), progress every 0.25 s
    auto drain = [&]() {
        std::vector<Hit> h;
        { std::lock_guard<std::mutex> l(mu); h.swap(pending); }
        for (const Hit &x : h) {
            // past MAX_HITS only the puzzle's own key (target 0) is still checked
            if (++nhits > MAX_HITS) { if (bad.empty()) bad = "too many hits (" + std::to_string(nhits) + ")"; if (x.target) continue; }
            if (x.target >= targets.size() || x.index >= count) { if (bad.empty()) bad = "the processor reported an impossible hit"; continue; }
            Found f{x.index, x.target, from.add(x.index)};
            if (secp::hash160_of_key(f.key) != targets[x.target]) {
                if (bad.empty()) bad = "the processor reported a key that does not match its target (it computes wrong results)";
                continue;
            }
            found.push_back(f);
            // the puzzle's key: the search ends here (the pool stops every device on it), so the threads stop now
            // rather than burn the rest of the piece while the find is sealed and sent
            if (onFound) {
                if (x.target == 0) stop = true;
                onFound(f);
            }
        }
        if (!bad.empty()) stop = true;
    };
    while (true) {
        for (int i = 0; i < 25; i++) {
            sleep_ms(10);
            if (doneKeys.load() >= count || stop) break;
        }
        drain();
        const Progress p = progress();
        if (p.done >= count || stop) break;
        if (onProgress && !onProgress(p)) {
            userStop = true;
            stop = true;
            break;
        }
    }
    for (auto &t : ts) t.join();
    drain();
    {
        std::lock_guard<std::mutex> l(mu);
        if (!err.empty() && bad.empty()) bad = err;
    }
    if (!bad.empty()) throw std::runtime_error(bad);
    const Progress p = progress();
    if (userStop) { if (stopped) *stopped = true; }
    else if (onProgress) onProgress(p);
    return found;
}
