// The processor build's back end of Gpu (in place of gpu.cpp's CUDA and gpu_metal.mm's Metal): the processor is one
// device, searched by every logical processor (or --threads). The same search as the kernels: a range cut into groups
// of 2B+1 keys around a centre C, each key C ± iG from one table of iG, the B+1 denominators of a group inverted at
// once (Montgomery's trick), the centre stepped by (2B+1)G with the last of them. Hashes eight keys at a time
// (cpu/hash.hpp: SHA-NI, AVX2, SSE2 or NEON, the best this processor has). Every hit is re-derived by the host's own
// reference (secp.cpp) before it counts, as the GPU's are.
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
#include "cpu/field.hpp"
#include "cpu/field52.hpp"
#if defined(__x86_64__) || defined(_M_X64)
#include "cpu/field_adx.hpp"
#include <cpuid.h>
#define BB_HAS_ADX 1
#endif
#include "cpu/hash.hpp"
#include "util.hpp"
#if defined(__x86_64__) || defined(_M_X64)
#include <cpuid.h>
#endif
#ifdef __APPLE__
#include <sys/sysctl.h>
#endif

using cpuf::Fe;

int g_cpu_threads = 0;

namespace {

constexpr uint32_t HALF = 512;                       // B: a group is 2B+1 keys around its centre
constexpr uint32_t GROUP = 2 * HALF + 1;
constexpr uint32_t UNIT_GROUPS = 256;                // a thread's unit of work: 256 groups (262,400 keys, ~0.1 s)
constexpr uint64_t UNIT_KEYS = (uint64_t)UNIT_GROUPS * GROUP;

Fe fe_of(const U256 &v) { Fe r; for (int i = 0; i < 4; i++) r.d[i] = v.v[i]; return r; }

std::string trim(const std::string &s) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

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

#ifdef BB_HAS_ADX
// the processor has BMI2 and ADX (MULX, ADCX/ADOX): the fast 4x64 field. BBSEARCH_FIELD=52 forces the portable one
bool has_adx() {
    if (const char *f = getenv("BBSEARCH_FIELD")) return !(f[0] == '5' && f[1] == '2');
    unsigned a, b, c, d;
    if (__get_cpuid_max(0, nullptr) < 7) return false;
    __cpuid_count(7, 0, a, b, c, d);
    return ((b >> 8) & 1) && ((b >> 19) & 1);          // BMI2 (ebx bit 8), ADX (ebx bit 19)
}
#endif

int threads_wanted() {
    const int hw = (int)std::max(1u, std::thread::hardware_concurrency());
    return g_cpu_threads > 0 ? std::min(g_cpu_threads, 4096) : hw;
}

}  // namespace

struct Gpu::Cpu {
    int nthreads = 1;
    cpuh::Hash8 hash = nullptr;
    const char *hashName = "";
    std::vector<Fe> gx, gy;                          // iG, i = 1..B, affine
    Fe sx, sy;                                       // (2B+1)G: the step from one centre to the next
    std::vector<f52::Fe> gx5, gy5;                   // the same in the 52-bit field
    f52::Fe sx5, sy5;
    const char *fieldName = "52-bit";
#ifdef BB_HAS_ADX
    bool useAdx = false;
    std::vector<fadx::Fe> gxA, gyA;                  // the same in the BMI2/ADX 4x64 field
    fadx::Fe sxA, syA;
#endif
};

std::vector<GpuInfo> gpu_list(std::string &why) {
    (void)why;
    GpuInfo g{};
    g.index = 0;
    g.name = cpu_name();
    g.sms = threads_wanted();
    g.major = g.minor = 0;
    g.mem = 0;
    g.pci_domain = g.pci_bus = g.pci_device = 0;
    g.watchdog = false;
    return {g};
}

bool Gpu::open(const GpuInfo &g, int blocksPerSm, std::string &why) {
    (void)blocksPerSm;
    gi = g;
    c = new Cpu();
    c->nthreads = std::max(1, g.sms);
    const char *forced = getenv("BBSEARCH_HASH");
    if (forced && *forced) {
        c->hash = cpuh::by_name(forced);
        c->hashName = forced;
        if (!c->hash) { why = std::string("BBSEARCH_HASH=") + forced + ": not on this processor (plain, avx2, shani, shani-avx2)"; return false; }
    } else c->hash = cpuh::best(&c->hashName);
    // iG for i = 1..B by additions (the host's reference arithmetic), and (2B+1)G
    c->gx.resize(HALF);
    c->gy.resize(HALF);
    const Affine G = secp::G();
    Affine p = G;
    for (uint32_t i = 0; i < HALF; i++) {
        if (i) p = secp::add(p, G);
        c->gx[i] = fe_of(p.x);
        c->gy[i] = fe_of(p.y);
    }
    const Affine s = secp::mul_g(U256::from_u64(GROUP));
    c->sx = fe_of(s.x);
    c->sy = fe_of(s.y);
    c->gx5.resize(HALF);
    c->gy5.resize(HALF);
    for (uint32_t i = 0; i < HALF; i++) { c->gx5[i] = f52::from64(c->gx[i].d); c->gy5[i] = f52::from64(c->gy[i].d); }
    c->sx5 = f52::from64(c->sx.d);
    c->sy5 = f52::from64(c->sy.d);
#ifdef BB_HAS_ADX
    c->useAdx = has_adx();
    if (c->useAdx) {
        c->fieldName = "4x64 (BMI2+ADX)";
        c->gxA.resize(HALF);
        c->gyA.resize(HALF);
        for (uint32_t i = 0; i < HALF; i++) { c->gxA[i] = fadx::from64(c->gx[i].d); c->gyA[i] = fadx::from64(c->gy[i].d); }
        c->sxA = fadx::from64(c->sx.d);
        c->syA = fadx::from64(c->sy.d);
    }
#endif
    // the GPU's names for the layout, so the shared self-test plants keys at the edges of groups, units and threads:
    // a "thread" is a group, a "block" a thread's unit of groups
    B = HALF;
    tpb = UNIT_GROUPS;
    blocks = (uint32_t)c->nthreads;
    threads = blocks * tpb;
    gi.name = g.name;
    return true;
}

Gpu::~Gpu() { delete c; }

const char *Gpu::hash_kind() const { return c ? c->hashName : ""; }
const char *Gpu::field_kind() const { return c ? c->fieldName : ""; }

namespace {

struct Targets {
    std::vector<uint32_t> bitmap;                    // 2^20 bits over word 0's low 20 bits
    struct E { uint32_t w[5]; uint32_t idx; };
    std::vector<E> es;                               // sorted by word 0
    void set(const std::vector<H160> &t) {
        bitmap.assign(1u << 15, 0);
        es.resize(t.size());
        for (size_t i = 0; i < t.size(); i++) {
            memcpy(es[i].w, t[i].data(), 20);
            es[i].idx = (uint32_t)i;
            const uint32_t b = es[i].w[0] & 0xfffff;
            bitmap[b >> 5] |= 1u << (b & 31);
        }
        std::sort(es.begin(), es.end(), [](const E &a, const E &b) { return a.w[0] < b.w[0]; });
    }
    inline bool maybe(uint32_t w0) const { const uint32_t b = w0 & 0xfffff; return (bitmap[b >> 5] >> (b & 31)) & 1; }
    // every target equal to h (a list may hold one twice)
    template <class F> void each(const uint32_t h[5], F f) const {
        auto it = std::lower_bound(es.begin(), es.end(), h[0], [](const E &e, uint32_t v) { return e.w[0] < v; });
        for (; it != es.end() && it->w[0] == h[0]; ++it)
            if (!memcmp(it->w, h, 20)) f(it->idx);
    }
};

struct Hit { uint64_t index; uint32_t target; };

// one thread's search of a unit: groups from key `first` (an index into the range), the keys below `count` only
struct Walker {
    const Gpu::Cpu *c;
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
    // a key from its normalized x and y
    inline void emit5(const f52::Fe &px, const f52::Fe &py, uint64_t index) {
        f52::words_be(x[n], px);
        odd[n] = (uint8_t)(py.n[0] & 1);
        idx[n] = index;
        if (++n == cpuh::LANES) flush();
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
            f52::Fe ncx, ncy;
            neg(ncx, cx, 1);
            neg(ncy, cy, 1);
            for (uint32_t i = 0; i < HALF; i++) add(dx5[i], c->gx5[i], ncx);
            add(dx5[HALF], c->sx5, ncx);
            acc5[0] = dx5[0];
            for (uint32_t i = 1; i <= HALF; i++) mul(acc5[i], acc5[i - 1], dx5[i]);
            f52::Fe iv;
            inv(iv, acc5[HALF]);
            for (uint32_t i = HALF; i > 0; i--) {
                f52::Fe t;
                mul(t, iv, acc5[i - 1]);
                mul(iv, iv, dx5[i]);
                dx5[i] = t;
            }
            dx5[0] = iv;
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
    inline void emitA(const fadx::Fe &px, const fadx::Fe &py, uint64_t index) {
        fadx::Fe x0 = px, y0 = py;
        fadx::normalize(x0);
        fadx::normalize(y0);
        uint32_t *w = x[n];
        w[0] = (uint32_t)(x0.d[3] >> 32); w[1] = (uint32_t)x0.d[3];
        w[2] = (uint32_t)(x0.d[2] >> 32); w[3] = (uint32_t)x0.d[2];
        w[4] = (uint32_t)(x0.d[1] >> 32); w[5] = (uint32_t)x0.d[1];
        w[6] = (uint32_t)(x0.d[0] >> 32); w[7] = (uint32_t)x0.d[0];
        odd[n] = (uint8_t)(y0.d[0] & 1);
        idx[n] = index;
        if (++n == cpuh::LANES) flush();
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
            for (uint32_t i = 0; i < HALF; i++) sub(dxA[i], c->gxA[i], cx);
            sub(dxA[HALF], c->sxA, cx);
            accA[0] = dxA[0];
            for (uint32_t i = 1; i <= HALF; i++) mul(accA[i], accA[i - 1], dxA[i]);
            fadx::Fe iv;
            inv(iv, accA[HALF]);
            for (uint32_t i = HALF; i > 0; i--) {
                fadx::Fe t;
                mul(t, iv, accA[i - 1]);
                mul(iv, iv, dxA[i]);
                dxA[i] = t;
            }
            dxA[0] = iv;
            emitA(cx, cy, centre);
            for (uint32_t i = 0; i < HALF; i++) {
                const fadx::Fe &gxi = c->gxA[i], &gyi = c->gyA[i], &di = dxA[i];
                fadx::Fe l, l2, px, py, t;
                // C + (i+1)G: lambda = (gy - cy) / (gx - cx)
                sub(t, gyi, cy);
                mul(l, t, di);
                sqr(l2, l);
                sub(px, l2, cx);
                sub(px, px, gxi);
                sub(t, cx, px);
                mul(py, l, t);
                sub(py, py, cy);
                emitA(px, py, centre + i + 1);
                // C - (i+1)G: l' = (gy + cy) / dx = -lambda; px the same, py = l'(px - cx) - cy
                add(t, gyi, cy);
                mul(l, t, di);
                sqr(l2, l);
                sub(px, l2, cx);
                sub(px, px, gxi);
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

std::vector<Found> Gpu::search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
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
    for (int i = 0; i < nt; i++) ts.emplace_back(worker);

    const double t0 = now_s();
    std::string bad;
    size_t nhits = 0;
    bool userStop = false;
    // the hits checked and handed on as they come (a find is kept before the search goes on), progress every 0.25 s
    auto drain = [&]() {
        std::vector<Hit> h;
        { std::lock_guard<std::mutex> l(mu); h.swap(pending); }
        for (const Hit &x : h) {
            if (++nhits > MAX_HITS) { if (bad.empty()) bad = "too many hits (" + std::to_string(nhits) + ")"; break; }
            if (x.target >= targets.size() || x.index >= count) { if (bad.empty()) bad = "the processor reported an impossible hit"; continue; }
            Found f{x.index, x.target, from.add(x.index)};
            if (secp::hash160_of_key(f.key) != targets[x.target]) {
                if (bad.empty()) bad = "the processor reported a key that does not match its target (it computes wrong results)";
                continue;
            }
            found.push_back(f);
            if (onFound) onFound(f);
        }
        if (!bad.empty()) stop = true;
    };
    while (true) {
        for (int i = 0; i < 25; i++) {
            sleep_ms(10);
            if (doneKeys.load() >= count || stop) break;
        }
        drain();
        const uint64_t done = std::min<uint64_t>(doneKeys.load(), count);
        const double secs = now_s() - t0;
        last_rate = secs > 0 ? done / secs : 0;
        if (done >= count || stop) break;
        if (onProgress && !onProgress(Progress{done, count, last_rate, secs})) {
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
    const uint64_t done = std::min<uint64_t>(doneKeys.load(), count);
    const double secs = now_s() - t0;
    last_rate = secs > 0 ? done / secs : 0;
    if (userStop) { if (stopped) *stopped = true; }
    else if (onProgress) onProgress(Progress{done, count, last_rate, secs});
    return found;
}
