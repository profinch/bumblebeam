// The processor's back end of Gpu (--cpu), beside the cards' (gpu.cpp's CUDA, gpu_metal.mm's Metal): it is one device,
// searched by every logical processor (or --threads). The same search as the kernels: a range cut into groups of 2B+1
// keys around a centre C, each key C ± iG from one table of iG, the B+1 denominators of a group inverted at once
// (Montgomery's trick), the centre stepped by (2B+1)G with the last of them. Hashes eight keys at a time (cpu/hash.hpp:
// SHA-NI, AVX2, SSE2, the ARMv8 SHA-2 instructions or NEON, the best this processor has). On ARM64 the field may run
// four values at once in NEON (cpu/field_neon.hpp, when faster here). Every hit is re-derived by the host's own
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
#include "cpu/field52.hpp"
#if defined(__x86_64__) || defined(_M_X64)
#include "cpu/field_adx.hpp"
#include <cpuid.h>                                // the processor's brand string
#define BB_HAS_ADX 1
#endif
#if defined(__aarch64__)
#include "cpu/field_neon.hpp"
#define BB_HAS_NEON 1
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
constexpr uint32_t QUARTER = HALF / 4;               // the NEON field's four lanes: lane L takes iG for i = q + 128L + 1
static_assert(HALF % 4 == 0, "the NEON walker's lanes share a group's B keys evenly");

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

// the hash code: BBSEARCH_HASH's (plain, avx2, shani, shani-avx2, sha2) or the best this processor has; null if the named one
// does not run here
cpuh::Hash8 hash_wanted(const char **name, std::string &why) {
    const char *forced = getenv("BBSEARCH_HASH");
    if (!forced || !*forced) return cpuh::best(name);
    *name = forced;
    cpuh::Hash8 h = cpuh::by_name(forced);
    if (!h) why = std::string("BBSEARCH_HASH=") + forced + ": not on this processor (plain, avx2, shani, shani-avx2, sha2)";
    return h;
}

struct Cpu {
    int nthreads = 1;
    cpuh::Hash8 hash = nullptr;
    // iG for i = 1..B (affine) and (2B+1)G, the step from one centre to the next, in the field this processor uses
    std::vector<f52::Fe> gx5, gy5;                   // the 52-bit field
    f52::Fe sx5, sy5;
    bool useAdx = false, useNeon = false;
#ifdef BB_HAS_NEON
    std::vector<fneon::Fe> gxN, gyN;                 // the NEON field, QUARTER entries of four lanes
    fneon::Fe sxN, syN, oneN;                        // (2B+1)G and 1 in every lane
#endif
#ifdef BB_HAS_ADX
    std::vector<fadx::Fe> gxA, gyA;                  // the BMI2/ADX 4x64 field
    fadx::Fe sxA, syA;
#endif
};

// the tables of the fields this search may use: iG for i = 1..B (the host's reference arithmetic) and (2B+1)G; adx and
// neon: those fields' too
void fill_tables(Cpu *c, bool adx, bool neon) {
    std::vector<Affine> ig(HALF);
    ig[0] = secp::G();
    for (uint32_t i = 1; i < HALF; i++) ig[i] = secp::add(ig[i - 1], ig[0]);
    const Affine s = secp::mul_g(U256::from_u64(GROUP));
    c->gx5.resize(HALF);
    c->gy5.resize(HALF);
    for (uint32_t i = 0; i < HALF; i++) { c->gx5[i] = f52::from64(ig[i].x.v); c->gy5[i] = f52::from64(ig[i].y.v); }
    c->sx5 = f52::from64(s.x.v);
    c->sy5 = f52::from64(s.y.v);
#ifdef BB_HAS_ADX
    if (adx) {
        c->gxA.resize(HALF);
        c->gyA.resize(HALF);
        for (uint32_t i = 0; i < HALF; i++) { c->gxA[i] = fadx::from64(ig[i].x.v); c->gyA[i] = fadx::from64(ig[i].y.v); }
        c->sxA = fadx::from64(s.x.v);
        c->syA = fadx::from64(s.y.v);
    }
#else
    (void)adx;
#endif
#ifdef BB_HAS_NEON
    if (neon) {
        c->gxN.resize(QUARTER);
        c->gyN.resize(QUARTER);
        for (uint32_t q = 0; q < QUARTER; q++) {
            const Affine &a0 = ig[q], &a1 = ig[q + QUARTER], &a2 = ig[q + 2 * QUARTER], &a3 = ig[q + 3 * QUARTER];
            c->gxN[q] = fneon::from64(a0.x.v, a1.x.v, a2.x.v, a3.x.v);
            c->gyN[q] = fneon::from64(a0.y.v, a1.y.v, a2.y.v, a3.y.v);
        }
        c->sxN = fneon::splat64(s.x.v);
        c->syN = fneon::splat64(s.y.v);
        const uint64_t one[4] = {1, 0, 0, 0};
        c->oneN = fneon::splat64(one);
    }
#else
    (void)neon;
#endif
}

#ifdef BB_HAS_NEON
// ARM64: the NEON field when it is the faster here (BBSEARCH_FIELD=52 or neon forces one). A Cortex-A76 (Raspberry
// Pi 5) multiplies 64 x 64 bits once in 3-4 cycles but 32 x 32 twice a cycle in NEON: its four lanes search ~1.6
// times faster there; a core with fast 64-bit multipliers (Apple's) may not gain. Timed once, on a few groups each
bool neon_field();
#endif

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
#ifdef BB_HAS_NEON
    const char *field = neon_field() ? "26-bit NEON (4 lanes)" : "52-bit";
#else
    const char *field = use_adx() ? "4x64 (BMI2+ADX)" : "52-bit";
#endif
    g.detail = std::string(field) + " field, hashes with " + hashName;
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
    c->useAdx = use_adx();
#ifdef BB_HAS_NEON
    c->useNeon = neon_field();
#endif
    fill_tables(c, c->useAdx, c->useNeon);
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

// Montgomery's trick: every dx[i] (i = 0..last) replaced by its inverse, one field inversion for all; acc is scratch
template <class Fe> static inline void batch_inv(Fe *dx, Fe *acc, uint32_t last = HALF) {
    acc[0] = dx[0];
    for (uint32_t i = 1; i <= last; i++) mul(acc[i], acc[i - 1], dx[i]);
    Fe iv;
    inv(iv, acc[last]);
    for (uint32_t i = last; i > 0; i--) {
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
    // keys waiting for the hash, which takes eight at a time, or WIDE (ARM64's with the SHA-2 instructions: the
    // buffer then fills to four of them, so keys that come four at a time need no moving)
#if defined(__aarch64__)
    static constexpr int WIDE = cpuh::WIDE;
#else
    static constexpr int WIDE = cpuh::LANES;
#endif
    static constexpr int BUF = 4 * WIDE;
    uint32_t x[BUF][8];
    uint8_t odd[BUF];
    uint64_t idx[BUF];
    int n = 0;
#if defined(__aarch64__)
    bool nine() const { return c->hash == cpuh::hash8_sha2; }
#else
    bool nine() const { return false; }
#endif
    int cap() const { return nine() ? BUF : cpuh::LANES; }
    std::vector<Hit> hits;

    // n keys hashed and looked up, a hash's worth at a time (the last one filled up with zero keys)
    void hash_keys(uint32_t x[][8], uint8_t odd[], uint64_t idx[], int n) {
        const int W = nine() ? WIDE : cpuh::LANES;
        for (int o = 0; o < n; o += W) {
            const int m = n - o < W ? n - o : W;
            for (int k = o + m; k < o + W; k++) { memset(x[k], 0, 32); odd[k] = 0; }
            uint32_t h[WIDE][5];
#if defined(__aarch64__)
            if (W == WIDE) cpuh::hash_wide_sha2(x + o, odd + o, h);
            else
#endif
                c->hash(x + o, odd + o, h);
            for (int k = 0; k < m; k++) {
                if (!T->maybe(h[k][0]) || idx[o + k] >= count) continue;
                const uint64_t i = idx[o + k];
                T->each(h[k], [&](uint32_t t) { hits.push_back(Hit{i, t}); });
            }
        }
    }
    void flush() {
        if (!n) return;
        hash_keys(x, odd, idx, n);
        n = 0;
    }
    // a key from its x and y (each field's words_be gives the bytes of x; odd is y's parity)
    template <class Fe> inline void emit(const Fe &px, bool yOdd, uint64_t index) {
        words_be(x[n], px);
        odd[n] = (uint8_t)yOdd;
        idx[n] = index;
        if (++n == cap()) flush();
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
            if (++n == cap()) flush();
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

#ifdef BB_HAS_NEON
    // r[L] = (a[L], b[L], c[L], d[L]): four registers of one word each for four keys, as one key's four words each
    static inline void rows(uint32x4_t r[4], uint32x4_t a, uint32x4_t b, uint32x4_t c, uint32x4_t d) {
        const uint32x4_t t0 = vtrn1q_u32(a, b), t1 = vtrn2q_u32(a, b), t2 = vtrn1q_u32(c, d), t3 = vtrn2q_u32(c, d);
        r[0] = vreinterpretq_u32_u64(vtrn1q_u64(vreinterpretq_u64_u32(t0), vreinterpretq_u64_u32(t2)));
        r[1] = vreinterpretq_u32_u64(vtrn1q_u64(vreinterpretq_u64_u32(t1), vreinterpretq_u64_u32(t3)));
        r[2] = vreinterpretq_u32_u64(vtrn2q_u64(vreinterpretq_u64_u32(t0), vreinterpretq_u64_u32(t2)));
        r[3] = vreinterpretq_u32_u64(vtrn2q_u64(vreinterpretq_u64_u32(t1), vreinterpretq_u64_u32(t3)));
    }
    // four keys from the NEON field's lanes: x (normalized) and y's parity (normalized); lane L's index base + d * L.
    // The words go from the registers to the hash's rows (most significant first) without a pass through memory
    inline void emit4(const fneon::Fe &px, const fneon::Fe &py, uint64_t base, int64_t d) {
        if (n & 3) flush();                          // after keys made one at a time (the lowest groups)
        uint32x4_t w[8], hi[4], lo[4];
        fneon::words_le(w, px);
        rows(hi, w[7], w[6], w[5], w[4]);
        rows(lo, w[3], w[2], w[1], w[0]);
        uint32_t par[4];
        vst1q_u32(par, vandq_u32(py.n[0], vdupq_n_u32(1)));
        for (int L = 0; L < 4; L++) {
            vst1q_u32(x[n + L], hi[L]);
            vst1q_u32(x[n + L] + 4, lo[L]);
            odd[n + L] = (uint8_t)par[L];
            idx[n + L] = base + (uint64_t)(d * L);
        }
        n += 4;
        if (n == cap()) flush();
    }
    // the groups' centres, one a group, wait apart: the lanes' keys stay four and four
    uint32_t xc[WIDE][8];
    uint8_t oddc[WIDE];
    uint64_t idxc[WIDE];
    int nc = 0;
    void flush_centres() {
        if (nc) hash_keys(xc, oddc, idxc, nc);
        nc = 0;
    }

    std::vector<fneon::Fe> dxN, accN;
    // run() in the NEON field: the group's B pairs of keys C +- iG as QUARTER entries of four lanes (lane L: i = q +
    // 128L + 1), one batch inversion of QUARTER + 1 entries (the last: the step's dx in lane 0, 1 in the others), the
    // centre the same in every lane. The same formulas and magnitudes as run5
    void run_neon(const U256 &from, uint64_t g0, uint32_t ng) {
        using namespace fneon;
        dxN.resize(QUARTER + 1);
        accN.resize(QUARTER + 1);
        const uint32x4_t lane0 = vsetq_lane_u32(~0u, vdupq_n_u32(0), 0);
        const Affine a = secp::mul_g(from.add(g0 * GROUP + HALF));
        fneon::Fe cx = splat64(a.x.v), cy = splat64(a.y.v);
        for (uint32_t g = 0; g < ng; g++) {
            const uint64_t centre = (g0 + g) * GROUP + HALF;
            if (centre - HALF >= count) break;
            if (low(from, centre)) {
                const Affine b = group_ref(from, centre);
                cx = splat64(b.x.v);
                cy = splat64(b.y.v);
                continue;
            }
            fneon::Fe ncx, ncy;
            neg(ncx, cx, 1);
            neg(ncy, cy, 1);
            for (uint32_t q = 0; q < QUARTER; q++) add(dxN[q], c->gxN[q], ncx);
            {
                fneon::Fe st;
                add(st, c->sxN, ncx);
                for (int i = 0; i < 10; i++) dxN[QUARTER].n[i] = vbslq_u32(lane0, st.n[i], c->oneN.n[i]);
            }
            batch_inv(dxN.data(), accN.data(), QUARTER);
            {
                uint64_t d[4], e[4];
                to64(d, cx, 0);
                to64(e, cy, 0);
                fcommon::words_be64(xc[nc], d);
                oddc[nc] = (uint8_t)(e[0] & 1);
                idxc[nc] = centre;
                if (++nc == (nine() ? WIDE : cpuh::LANES)) flush_centres();
            }
            for (uint32_t q = 0; q < QUARTER; q++) {
                const fneon::Fe &gxq = c->gxN[q], &gyq = c->gyN[q], &dq = dxN[q];
                fneon::Fe s, ns, num, l, l2, px, py, t, nx;
                add(s, cx, gxq);
                neg(ns, s, 2);
                // C + iG
                add(num, gyq, ncy);
                mul(l, num, dq);
                sqr(l2, l);
                add(px, l2, ns);
                normalize(px);
                neg(nx, px, 1);
                add(t, cx, nx);
                mul(py, l, t);
                add(py, py, ncy);
                normalize(py);
                emit4(px, py, centre + q + 1, (int64_t)QUARTER);
                // C - iG: lambda' = (gy + cy) / dx = -lambda; y = lambda' (x - cx) - cy
                add(num, gyq, cy);
                mul(l, num, dq);
                sqr(l2, l);
                add(px, l2, ns);
                normalize(px);
                add(t, px, ncx);
                mul(py, l, t);
                add(py, py, ncy);
                normalize(py);
                emit4(px, py, centre - q - 1, -(int64_t)QUARTER);
            }
            // the next centre: C + (2B+1)G, in lane 0, then in every lane
            {
                fneon::Fe num, l, l2, s, ns, nx, nnx, ny, t;
                add(num, c->syN, ncy);
                mul(l, num, dxN[QUARTER]);
                sqr(l2, l);
                add(s, cx, c->sxN);
                neg(ns, s, 2);
                add(nx, l2, ns);
                normalize(nx);
                neg(nnx, nx, 1);
                add(t, cx, nnx);
                mul(ny, l, t);
                add(ny, ny, ncy);
                normalize(ny);
                cx = dup0(nx);
                cy = dup0(ny);
            }
        }
        flush();
        flush_centres();
    }
#endif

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

#ifdef BB_HAS_NEON
bool neon_field() {
    static const bool r = [] {
        // any other value: the choice below, as on x86
        if (const char *f = getenv("BBSEARCH_FIELD"); f && (!strcmp(f, "neon") || !strcmp(f, "52"))) return f[0] == 'n';
        Cpu cpu;
        cpu.hash = cpuh::best(nullptr);
        fill_tables(&cpu, false, true);
        Targets T;
        T.set({});
        Walker w;
        w.c = &cpu;
        w.T = &T;
        w.count = UINT64_MAX;
        U256 from;
        from.v[1] = 1;                               // far from key 0 (no group made one key at a time)
        double t52 = 1e9, tn = 1e9;
        for (int k = 0; k < 3; k++) {
            double t0 = now_s();
            w.run5(from, 0, 4);
            t52 = std::min(t52, now_s() - t0);
            t0 = now_s();
            w.run_neon(from, 0, 4);
            tn = std::min(tn, now_s() - t0);
        }
        return tn < t52;
    }();
    return r;
}
#endif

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
#ifdef BB_HAS_NEON
                if (c->useNeon) w.run_neon(from, u * UNIT_GROUPS, UNIT_GROUPS);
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
