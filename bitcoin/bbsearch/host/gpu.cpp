#include "gpu.hpp"
#include <string.h>
#include <algorithm>
#include <set>
#include <stdexcept>
#include "util.hpp"

// the kernels' fatbin, linked in by fatbin.cpp
extern "C" const unsigned char bb_fatbin[];

struct Hit { uint32_t iter, tid; int32_t delta; uint32_t target; };

std::atomic<int> g_power{100};

std::vector<GpuInfo> gpu_list(std::string &why) {
    std::vector<GpuInfo> out;
    if (!cu_load(why)) return out;
    int n = 0;
    CUresult r = cu.DeviceGetCount(&n);
    if (r) { why = "cuDeviceGetCount: " + cu_err(r); return out; }
    for (int i = 0; i < n; i++) {
        CUdevice d;
        if (cu.DeviceGet(&d, i)) continue;
        GpuInfo g;
        char name[256] = {0};
        cu.DeviceGetName(name, sizeof name - 1, d);
        g.index = i;
        g.name = name;
        cu.DeviceGetAttribute(&g.sms, CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT, d);
        cu.DeviceGetAttribute(&g.major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, d);
        cu.DeviceGetAttribute(&g.minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, d);
        cu.DeviceTotalMem(&g.mem, d);
        g.pci_domain = g.pci_bus = g.pci_device = 0;
        int wd = 1;
        cu.DeviceGetAttribute(&wd, CU_DEVICE_ATTRIBUTE_KERNEL_EXEC_TIMEOUT, d);
        g.watchdog = wd != 0;
        cu.DeviceGetAttribute(&g.pci_domain, CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID, d);
        cu.DeviceGetAttribute(&g.pci_bus, CU_DEVICE_ATTRIBUTE_PCI_BUS_ID, d);
        cu.DeviceGetAttribute(&g.pci_device, CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID, d);
        out.push_back(g);
    }
    if (out.empty() && why.empty()) why = "no NVIDIA GPU found";
    return out;
}

void Gpu::ck(CUresult r, const char *what) {
    if (r) throw std::runtime_error(std::string(what) + ": " + cu_err(r));
}

void Gpu::set_global(const char *name, const void *data, size_t bytes) {
    CUdeviceptr p;
    size_t sz = 0;
    ck(cu.ModuleGetGlobal(&p, &sz, mod, name), name);
    if (sz != bytes) throw std::runtime_error(std::string("size of ") + name);
    ck(cu.MemcpyHtoD(p, data, bytes), name);
}

static void words(const U256 &v, uint32_t *w) { v.words32(w); }

bool Gpu::open(const GpuInfo &g, int blocksPerSm, std::string &why) {
    gi = g;
    if (g.major * 10 + g.minor < 61) {
        why = "compute " + std::to_string(g.major) + "." + std::to_string(g.minor) + " is too old: bbsearch needs 6.1 or newer (GTX 10xx and later)";
        return false;
    }
    try {
        CUdevice d;
        ck(cu.DeviceGet(&d, g.index), "cuDeviceGet");
        ck(cu.CtxCreate(&ctx, CU_CTX_SCHED_BLOCKING_SYNC, d), "cuCtxCreate");
        if (CUresult r = cu.ModuleLoadDataEx(&mod, bb_fatbin, 0, nullptr, nullptr)) {
            if (r == 209 || r == 222)   // no kernel image for this card / PTX newer than the driver
                throw std::runtime_error("this build has no kernels this card and driver can run (" + cu_err(r) + "): a newer NVIDIA driver may help; else tell support@bumblebeam.org");
            ck(r, "loading the kernels");
        }
        ck(cu.ModuleGetFunction(&fInit, mod, "init"), "init");
        ck(cu.ModuleGetFunction(&fWalk, mod, "walk"), "walk");
        CUdeviceptr p;
        size_t gxBytes = 0, g2Bytes = 0;
        ck(cu.ModuleGetGlobal(&p, &gxBytes, mod, "c_gx"), "c_gx");
        ck(cu.ModuleGetGlobal(&p, &g2Bytes, mod, "c_g2x"), "c_g2x");
        B = (uint32_t)(gxBytes / 32);
        const int G2K = (int)(g2Bytes / 32);
        if (blocksPerSm <= 0) blocksPerSm = g.watchdog ? GRID_DISPLAY : GRID_HEADLESS;
        blocks = (uint32_t)(g.sms * blocksPerSm);
        threads = blocks * tpb;
        ck(cu.StreamCreate(&st, 0), "cuStreamCreate");
        for (int b = 0; b < 2; b++) {
            ck(cu.EventCreate(&ev[b], CU_EVENT_BLOCKING_SYNC), "cuEventCreate");
            ck(cu.MemAlloc(&dHits[b], MAX_HITS * sizeof(Hit)), "hits");
            ck(cu.MemAlloc(&dN[b], 4), "hit count");
            ck(cu.MemAllocHost((void **)&hHits[b], MAX_HITS * sizeof(Hit)), "hits (host)");
            ck(cu.MemAllocHost((void **)&hN[b], 4), "hit count (host)");
        }
        ck(cu.MemAlloc(&dCentres, (size_t)threads * 64), "centres");
        ck(cu.MemAlloc(&dBitmap, 2048 * 4), "bitmap");

        // tables: i*G (i = 1..B), J = T*(2B+1)*G, 2^k*G
        std::vector<uint32_t> gx(8 * B), gy(8 * B);
        Affine G = secp::G(), P = G;
        for (uint32_t i = 0; i < B; i++) {
            words(P.x, &gx[8 * i]);
            words(P.y, &gy[8 * i]);
            P = secp::add(P, G);
        }
        set_global("c_gx", gx.data(), gx.size() * 4);
        set_global("c_gy", gy.data(), gy.size() * 4);
        Affine J = secp::mul_g(U256::from_u64(keys_per_iter()));
        uint32_t jx[8], jy[8];
        words(J.x, jx);
        words(J.y, jy);
        set_global("c_jx", jx, 32);
        set_global("c_jy", jy, 32);
        std::vector<uint32_t> g2x(8 * G2K), g2y(8 * G2K);
        P = G;
        for (int k = 0; k < G2K; k++) {
            words(P.x, &g2x[8 * k]);
            words(P.y, &g2y[8 * k]);
            P = secp::add(P, P);
        }
        set_global("c_g2x", g2x.data(), g2x.size() * 4);
        set_global("c_g2y", g2y.data(), g2y.size() * 4);
    } catch (std::exception &e) {
        why = e.what();
        return false;
    }
    return true;
}

Gpu::~Gpu() {
    if (!ctx) return;
    cu.CtxSetCurrent(ctx);
    for (int b = 0; b < 2; b++) {
        if (hHits[b]) cu.MemFreeHost(hHits[b]);
        if (hN[b]) cu.MemFreeHost(hN[b]);
    }
    cu.CtxDestroy(ctx);
}

std::vector<Found> Gpu::search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                               const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                               const std::function<void(const Found &)> &onFound) {
    ck(cu.CtxSetCurrent(ctx), "cuCtxSetCurrent");
    if (stopped) *stopped = false;
    std::vector<Found> found;
    if (!count) return found;
    if (from.is_zero()) throw std::runtime_error("the range starts at key 0");

    // targets: sorted by word 0, a bitmap over its low 16 bits
    const uint32_t n = (uint32_t)targets.size();
    struct E { uint32_t w0, rest[4], idx; };
    std::vector<E> es(n);
    std::vector<uint32_t> bitmap(2048, 0);
    for (uint32_t i = 0; i < n; i++) {
        uint32_t w[5];
        memcpy(w, targets[i].data(), 20);            // little-endian hosts (x86-64)
        es[i].w0 = w[0];
        for (int k = 0; k < 4; k++) es[i].rest[k] = w[1 + k];
        es[i].idx = i;
        bitmap[(w[0] & 0xffff) >> 5] |= 1u << (w[0] & 31);
    }
    std::sort(es.begin(), es.end(), [](const E &a, const E &b) { return a.w0 < b.w0; });
    if (n > tcap) {
        if (dW0) { cu.MemFree(dW0); cu.MemFree(dRest); cu.MemFree(dIndex); }
        tcap = std::max<size_t>(n, 256);
        ck(cu.MemAlloc(&dW0, tcap * 4), "targets");
        ck(cu.MemAlloc(&dRest, tcap * 16), "targets");
        ck(cu.MemAlloc(&dIndex, tcap * 4), "targets");
    }
    std::vector<uint32_t> w0(std::max<uint32_t>(n, 1)), rest(4 * std::max<uint32_t>(n, 1)), idx(std::max<uint32_t>(n, 1));
    for (uint32_t i = 0; i < n; i++) {
        w0[i] = es[i].w0;
        memcpy(&rest[4 * i], es[i].rest, 16);
        idx[i] = es[i].idx;
    }
    ck(cu.MemcpyHtoD(dBitmap, bitmap.data(), 2048 * 4), "bitmap");
    if (n) {
        ck(cu.MemcpyHtoD(dW0, w0.data(), n * 4), "targets");
        ck(cu.MemcpyHtoD(dRest, rest.data(), n * 16), "targets");
        ck(cu.MemcpyHtoD(dIndex, idx.data(), n * 4), "targets");
    }

    // the first centres: from*G + (B + t*(2B+1))*G
    Affine base = secp::mul_g(from);
    uint32_t bx[8], by[8];
    words(base.x, bx);
    words(base.y, by);
    set_global("c_bx", bx, 32);
    set_global("c_by", by, 32);
    {
        void *args[] = {&dCentres};
        ck(cu.LaunchKernel(fInit, blocks, 1, 1, tpb, 1, 1, 0, st, args, nullptr), "init");
    }

    const uint64_t kpi = keys_per_iter();
    const uint64_t itersTotal = (count + kpi - 1) / kpi;
    uint32_t maxHits = MAX_HITS;
    struct Launch { uint32_t iter0, iters; double t; };
    Launch L[2];
    uint64_t next = 0;
    auto enqueue = [&](int b) {
        uint32_t it = (uint32_t)std::max<double>(1, std::min<double>(ipl, (double)(itersTotal - next)));
        L[b] = {(uint32_t)next, it, now_s()};
        ck(cu.MemsetD32Async(dN[b], 0, 1, st), "memset");
        uint32_t iter0 = (uint32_t)next, iters = it;
        uint64_t limit = count;
        void *args[] = {&dCentres, &iter0, &iters, &limit, &dBitmap, &dW0, &dRest, &dIndex, (void *)&n, &dHits[b], &dN[b], &maxHits};
        ck(cu.LaunchKernel(fWalk, blocks, 1, 1, tpb, 1, 1, 0, st, args, nullptr), "walk");
        ck(cu.MemcpyDtoHAsync(hN[b], dN[b], 4, st), "copy");
        ck(cu.MemcpyDtoHAsync(hHits[b], dHits[b], MAX_HITS * sizeof(Hit), st), "copy");
        ck(cu.EventRecord(ev[b], st), "event");
        next += it;
    };

    const double t0 = now_s();
    int cur = 0;
    enqueue(0);
    double tPrev = t0;
    bool stop = false;
    std::string bad;            // a wrong hit: thrown once the queued launch is read
    while (true) {
        // the next launch is queued before this one is read, so the GPU never waits for the host; below full power not
        // when a rest is due after this one
        const int power = g_stop ? 100 : std::max(1, std::min(100, g_power.load()));
        const bool restDue = power < 100 && worked + 2 * lastBusy >= POWER_CYCLE_S * power / 100;
        const bool queued = !stop && next < itersTotal && !restDue;
        if (queued) enqueue(cur ^ 1);
        ck(cu.EventSynchronize(ev[cur]), "kernel");
        const double tn = now_s();
        // the GPU's time on this launch: from the previous launch's end when it was queued behind it, else from its own
        // start (after a pause)
        const double busy = tn - std::max(tPrev, L[cur].t);
        // the launch length adapted to ~150 ms (the desktop stays usable, WDDM's watchdog far away)
        const double per = busy / std::max<uint32_t>(1, L[cur].iters);
        tPrev = tn;
        worked = power < 100 ? worked + busy : 0;   // counted only below full power: a lowering starts a fresh cycle
        lastBusy = busy;
        if (per > 0) ipl = std::max(1.0, std::min(256.0, 0.15 / per));
        const uint32_t nh = *hN[cur];
        if (nh > MAX_HITS && bad.empty()) bad = "too many hits in one launch (" + std::to_string(nh) + ")";
        for (uint32_t i = 0; i < std::min(nh, MAX_HITS); i++) {
            const Hit &h = ((Hit *)hHits[cur])[i];
            const uint64_t index = ((uint64_t)h.iter * threads + h.tid) * (2 * B + 1) + B + (int64_t)h.delta;
            if (h.target >= n || index >= count) { if (bad.empty()) bad = "the GPU reported an impossible hit"; continue; }
            Found f{index, h.target, from.add(index)};
            if (secp::hash160_of_key(f.key) != targets[h.target]) {
                if (bad.empty()) bad = "the GPU reported a key that does not match its target (the card computes wrong results)";
                continue;
            }
            found.push_back(f);
            if (onFound) onFound(f);
        }
        if (!bad.empty()) stop = true;
        const uint64_t done = std::min<uint64_t>(count, (uint64_t)(L[cur].iter0 + L[cur].iters) * kpi);
        const double secs = tn - t0;
        last_rate = secs > 0 ? done / secs : 0;
        // a stop still reads the launch already queued: a key in it counts
        if (!stop && onProgress && !onProgress(Progress{done, count, last_rate, secs})) {
            stop = true;
            if (stopped) *stopped = true;
        }
        if (!queued) {
            if (stop || next >= itersTotal) break;
            if (restDue) {
                // the card has worked `worked` s: it rests worked * (100 - power) / power, so it works power% of the time
                double rest = std::min(POWER_CYCLE_S, worked * (100 - power) / power);
                worked = 0;
                while (rest > 0 && !g_stop && g_power.load() <= power) {
                    const double s = std::min(rest, 0.1);
                    sleep_ms((int)(s * 1000));
                    rest -= s;
                }
                tPrev = now_s();
            }
            enqueue(cur ^ 1);
        }
        cur ^= 1;
    }
    if (!bad.empty()) throw std::runtime_error(bad);
    return found;
}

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
