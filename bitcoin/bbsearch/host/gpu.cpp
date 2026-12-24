// The card back end (Windows, Linux): NVIDIA cards through the CUDA driver's API (cudrv.cpp) and AMD cards through
// AMD's HIP runtime (hipdrv.cpp fills the same table), both loaded at run time; one code path, a driver table per card.
// The kernels: the fatbins for NVIDIA (fatbin.cpp), the code objects for AMD (fatbin_hip.cpp).
#include "gpu.hpp"
#include "cudrv.hpp"
#include <stdint.h>
#include <string.h>
#include <algorithm>
#include <stdexcept>
#include "util.hpp"

// the kernels' fatbins, linked in by fatbin.cpp: every card's, and Blackwell's (empty if the build had no CUDA 12.8)
extern "C" const unsigned char bb_fatbin[], bb_fatbin_bw[], bb_fatbin_bw_end[];
// AMD's: a bundle of code objects, one per gfx target (empty in a build without them)
extern "C" const unsigned char bb_hsaco[], bb_hsaco_end[];

namespace {

struct Hit { uint32_t iter, tid; int32_t delta; uint32_t target; };

class CudaGpu : public Gpu {
public:
    ~CudaGpu() override;
    bool open(const GpuInfo &g, int blocksPerSm, std::string &why) override;
    std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                              const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                              const std::function<void(const Found &)> &onFound) override;
    bool can_bprx() const override { return true; }
private:
    const CuDriver *drv = &cu;          // the card's driver: NVIDIA's, or AMD's HIP (gi.vendor)
    bool amd() const { return gi.vendor == 1; }
    std::string err(CUresult r) const { return drv_err(*drv, r, amd() ? "HIP" : "CUDA"); }
    void ck(CUresult r, const char *what);
    void set_global(const char *name, const void *data, size_t bytes);
    CUcontext ctx = nullptr;
    CUmodule mod = nullptr;
    CUfunction fInit = nullptr, fWalk = nullptr;
    CUstream st = nullptr;
    CUevent ev[2] = {nullptr, nullptr};
    CUdeviceptr dCentres = 0, dBitmap = 0, dW0 = 0, dRest = 0, dIndex = 0, dHits[2] = {0, 0}, dN[2] = {0, 0};
    CUdeviceptr dBprx = 0;              // BPRX chunk accumulators (6 words a chunk), grown to the largest range asked
    size_t bprxCap = 0;
    uint32_t *hHits[2] = {nullptr, nullptr}, *hN[2] = {nullptr, nullptr};
    size_t tcap = 0;
};

}  // namespace

std::unique_ptr<Gpu> new_card() { return std::unique_ptr<Gpu>(new CudaGpu()); }
bool has_cards() { return true; }

// the cards of one driver, appended (index: the card's number among all of them)
static void list_driver(const CuDriver &cd, bool (*load)(std::string &), int vendor, const char *api, std::vector<GpuInfo> &out, std::string &why, std::string &skip) {
    if (!load(why)) return;
    int n = 0;
    CUresult r = cd.DeviceGetCount(&n);
    if (r) { why = std::string(api) + " device count: " + drv_err(cd, r, api); return; }
    for (int i = 0; i < n; i++) {
        CUdevice d;
        if (cd.DeviceGet(&d, i)) continue;
        GpuInfo g{};
        char name[256] = {0};
        cd.DeviceGetName(name, sizeof name - 1, d);
        g.index = (int)out.size();
        g.vendor = vendor;
        g.ord = i;
        g.name = name;
        cd.DeviceGetAttribute(&g.sms, CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT, d);
        cd.DeviceGetAttribute(&g.major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, d);
        cd.DeviceGetAttribute(&g.minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, d);
        cd.DeviceTotalMem(&g.mem, d);
        int wd = 1;
        cd.DeviceGetAttribute(&wd, CU_DEVICE_ATTRIBUTE_KERNEL_EXEC_TIMEOUT, d);
        g.watchdog = wd != 0;
        cd.DeviceGetAttribute(&g.pci_domain, CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID, d);
        cd.DeviceGetAttribute(&g.pci_bus, CU_DEVICE_ATTRIBUTE_PCI_BUS_ID, d);
        cd.DeviceGetAttribute(&g.pci_device, CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID, d);
        // AMD: HIP's attribute numbers checked for sense (a gfx9..gfx15 card, a sane count of compute units)
        if (vendor == 1 && (g.major < 9 || g.major > 15 || g.sms < 1 || g.sms > 4096)) {
            why = "AMD card " + std::to_string(i) + " (" + g.name + ") left out: this HIP runtime reports attributes bbsearch does not know (gfx " +
                  std::to_string(g.major) + ", " + std::to_string(g.sms) + " units): tell support@bumblebeam.org";
            skip = why;
            continue;
        }
        out.push_back(g);
    }
}

// NVIDIA's cards first, then AMD's; empty with both drivers' reasons
std::vector<GpuInfo> gpu_list(std::string &why) {
    std::vector<GpuInfo> out;
    std::string wn, wa, skip;
    list_driver(cu, cu_load, 0, "CUDA", out, wn, skip);
    list_driver(hipd, hip_load, 1, "HIP", out, wa, skip);
    // with cards: only a card listed and left out is told (a missing runtime of the other vendor is no news)
    if (out.empty()) why = !wn.empty() && !wa.empty() ? wn + "; " + wa : !wn.empty() ? wn : !wa.empty() ? wa : "no " GPU_KIND " GPU found";
    else why = skip;
    return out;
}

void CudaGpu::ck(CUresult r, const char *what) {
    if (r) throw std::runtime_error(std::string(what) + ": " + err(r));
}

void CudaGpu::set_global(const char *name, const void *data, size_t bytes) {
    CUdeviceptr p;
    size_t sz = 0;
    ck(drv->ModuleGetGlobal(&p, &sz, mod, name), name);
    if (sz != bytes) throw std::runtime_error(std::string("size of ") + name);
    ck(drv->MemcpyHtoD(p, data, bytes), name);
}

static void words(const U256 &v, uint32_t *w) { v.words32(w); }

bool CudaGpu::open(const GpuInfo &g, int blocksPerSm, std::string &why) {
    gi = g;
    drv = amd() ? &hipd : &cu;
    if (!amd() && g.major * 10 + g.minor < 61) {
        why = "compute " + std::to_string(g.major) + "." + std::to_string(g.minor) + " is too old: bbsearch needs 6.1 or newer (GTX 10xx and later)";
        return false;
    }
    try {
        CUdevice d;
        ck(drv->DeviceGet(&d, g.ord), "device");
        ck(drv->CtxCreate(&ctx, CU_CTX_SCHED_BLOCKING_SYNC, d), "cuCtxCreate");
        // Blackwell (compute 10.0+) with a driver for CUDA 12.8+: its own module first (PTX compute_100, tuned for it);
        // anything else, or that module failing to load, takes the module every card can run
        int drvVer = 0;
        const size_t bwBytes = (size_t)((uintptr_t)bb_fatbin_bw_end - (uintptr_t)bb_fatbin_bw);   // 0: built without one
        if (!amd() && g.major >= 10 && bwBytes && allow_blackwell) {
            if (drv->DriverGetVersion(&drvVer) || drvVer < 12080)
                bw_note = "the driver is older than CUDA 12.8: the common kernels (a newer driver is ~7% faster)";
            else if (CUresult r = drv->ModuleLoadDataEx(&mod, bb_fatbin_bw, 0, nullptr, nullptr))
                bw_note = "the Blackwell kernels did not load (" + err(r) + "): the common ones";
            else
                blackwell = true;
        }
        if (amd()) {
            if ((uintptr_t)bb_hsaco_end == (uintptr_t)bb_hsaco) throw std::runtime_error("this build has no kernels for AMD cards");
            if (CUresult r = drv->ModuleLoadDataEx(&mod, bb_hsaco, 0, nullptr, nullptr)) {
                if (r == 209)   // no code object for this card's gfx target
                    throw std::runtime_error("this build has no kernels for this card (" + err(r) + "): tell support@bumblebeam.org its model");
                ck(r, "loading the kernels");
            }
        } else if (!blackwell) {
            if (CUresult r = drv->ModuleLoadDataEx(&mod, bb_fatbin, 0, nullptr, nullptr)) {
                if (r == 209 || r == 222)   // no kernel image for this card / PTX newer than the driver
                    throw std::runtime_error("this build has no kernels this card and driver can run (" + err(r) + "): a newer NVIDIA driver may help; else tell support@bumblebeam.org");
                ck(r, "loading the kernels");
            }
        }
        ck(drv->ModuleGetFunction(&fInit, mod, "init"), "init");
        ck(drv->ModuleGetFunction(&fWalk, mod, "walk"), "walk");
        CUdeviceptr p;
        size_t gxBytes = 0, g2Bytes = 0;
        ck(drv->ModuleGetGlobal(&p, &gxBytes, mod, "c_gx"), "c_gx");
        ck(drv->ModuleGetGlobal(&p, &g2Bytes, mod, "c_g2x"), "c_g2x");
        B = (uint32_t)(gxBytes / 32);
        const int G2K = (int)(g2Bytes / 32);
        if (blocksPerSm <= 0) blocksPerSm = g.watchdog ? GRID_DISPLAY : GRID_HEADLESS;
        blocks = (uint32_t)(g.sms * blocksPerSm);
        threads = blocks * tpb;
        ck(drv->StreamCreate(&st, 0), "cuStreamCreate");
        for (int b = 0; b < 2; b++) {
            ck(drv->EventCreate(&ev[b], CU_EVENT_BLOCKING_SYNC), "cuEventCreate");
            ck(drv->MemAlloc(&dHits[b], MAX_HITS * sizeof(Hit)), "hits");
            ck(drv->MemAlloc(&dN[b], 4), "hit count");
            ck(drv->MemAllocHost((void **)&hHits[b], MAX_HITS * sizeof(Hit)), "hits (host)");
            ck(drv->MemAllocHost((void **)&hN[b], 4), "hit count (host)");
        }
        ck(drv->MemAlloc(&dCentres, (size_t)threads * 64), "centres");
        ck(drv->MemAlloc(&dBitmap, 2048 * 4), "bitmap");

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

CudaGpu::~CudaGpu() {
    if (!ctx) return;
    drv->CtxSetCurrent(ctx);
    // everything freed one by one (HIP has no context to destroy with them all, as CUDA has)
    for (int b = 0; b < 2; b++) {
        if (hHits[b]) drv->MemFreeHost(hHits[b]);
        if (hN[b]) drv->MemFreeHost(hN[b]);
        if (dHits[b]) drv->MemFree(dHits[b]);
        if (dN[b]) drv->MemFree(dN[b]);
        if (ev[b]) drv->EventDestroy(ev[b]);
    }
    for (CUdeviceptr p : {dCentres, dBitmap, dW0, dRest, dIndex, dBprx}) if (p) drv->MemFree(p);
    if (st) drv->StreamDestroy(st);
    if (mod && drv->ModuleUnload) drv->ModuleUnload(mod);
    drv->CtxDestroy(ctx);
}

std::vector<Found> CudaGpu::search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                   const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                   const std::function<void(const Found &)> &onFound) {
    ck(drv->CtxSetCurrent(ctx), "cuCtxSetCurrent");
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
        // freed and zeroed first, the size kept only once all three are allocated (a failed allocation leaves no stale
        // pointer for the next search or the destructor)
        for (CUdeviceptr *p : {&dW0, &dRest, &dIndex}) { if (*p) drv->MemFree(*p); *p = 0; }
        tcap = 0;
        const size_t cap = std::max<size_t>(n, 256);
        ck(drv->MemAlloc(&dW0, cap * 4), "targets");
        ck(drv->MemAlloc(&dRest, cap * 16), "targets");
        ck(drv->MemAlloc(&dIndex, cap * 4), "targets");
        tcap = cap;
    }
    std::vector<uint32_t> w0(std::max<uint32_t>(n, 1)), rest(4 * std::max<uint32_t>(n, 1)), idx(std::max<uint32_t>(n, 1));
    for (uint32_t i = 0; i < n; i++) {
        w0[i] = es[i].w0;
        memcpy(&rest[4 * i], es[i].rest, 16);
        idx[i] = es[i].idx;
    }
    ck(drv->MemcpyHtoD(dBitmap, bitmap.data(), 2048 * 4), "bitmap");
    if (n) {
        ck(drv->MemcpyHtoD(dW0, w0.data(), n * 4), "targets");
        ck(drv->MemcpyHtoD(dRest, rest.data(), n * 16), "targets");
        ck(drv->MemcpyHtoD(dIndex, idx.data(), n * 4), "targets");
    }

    // BPRX: the chunks' accumulators zeroed before the first launch (the search's chunks: 2^16 keys from `from`)
    const uint64_t nchunks = bprx ? (count + 0xffff) >> 16 : 0;
    if (bprx) {
        if (nchunks * 6 > bprxCap) {
            if (dBprx) drv->MemFree(dBprx);
            dBprx = 0;
            bprxCap = 0;                    // set only once the allocation succeeded
            ck(drv->MemAlloc(&dBprx, (size_t)nchunks * 6 * 4), "bprx");
            bprxCap = (size_t)nchunks * 6;
        }
        ck(drv->MemsetD32Async(dBprx, 0, (size_t)nchunks * 6, st), "bprx");
    }
    CUdeviceptr bp = bprx ? dBprx : 0;
    uint32_t bpPrefix = bprx ? bprx->prefix : 0;

    // the first centres: from*G + (B + t*(2B+1))*G
    Affine base = secp::mul_g(from);
    uint32_t bx[8], by[8];
    words(base.x, bx);
    words(base.y, by);
    set_global("c_bx", bx, 32);
    set_global("c_by", by, 32);
    {
        void *args[] = {&dCentres};
        ck(drv->LaunchKernel(fInit, blocks, 1, 1, tpb, 1, 1, 0, st, args, nullptr), "init");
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
        ck(drv->MemsetD32Async(dN[b], 0, 1, st), "memset");
        uint32_t iter0 = (uint32_t)next, iters = it;
        uint64_t limit = count;
        void *args[] = {&dCentres, &iter0, &iters, &limit, &dBitmap, &dW0, &dRest, &dIndex, (void *)&n, &dHits[b], &dN[b], &maxHits, &bp, &bpPrefix};
        ck(drv->LaunchKernel(fWalk, blocks, 1, 1, tpb, 1, 1, 0, st, args, nullptr), "walk");
        ck(drv->MemcpyDtoHAsync(hN[b], dN[b], 4, st), "copy");
        ck(drv->MemcpyDtoHAsync(hHits[b], dHits[b], MAX_HITS * sizeof(Hit), st), "copy");
        ck(drv->EventRecord(ev[b], st), "event");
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
        ck(drv->EventSynchronize(ev[cur]), "kernel");
        const double tn = now_s();
        // the GPU's time on this launch: from the previous launch's end when it was queued behind it, else from its own
        // start (after a pause)
        const double busy = tn - std::max(tPrev, L[cur].t);
        // the launch length adapted to ~150 ms (the desktop stays usable, WDDM's watchdog far away)
        const double per = busy / std::max<uint32_t>(1, L[cur].iters);
        tPrev = tn;
        worked = power < 100 ? worked + busy : 0;   // counted only below full power: a lowering starts a fresh cycle
        lastBusy = busy;
        // learnt only from a search of a full iteration at least: in a shorter one most threads stop at once, and its
        // time says nothing of a full launch (a BPRX self-test or a small proof task would leave the next piece one huge
        // launch: -6% on an RTX 3090 that drives a display)
        if (per > 0 && count >= kpi) ipl = std::max(1.0, std::min(256.0, 0.15 / per));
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
    // the fingerprints only of a search run to its end (a stopped one's are incomplete: the caller sends none)
    if (bprx) {
        bprx->w.clear();
        if (!(stopped && *stopped) && nchunks) {
            bprx->w.resize((size_t)nchunks * 6);
            ck(drv->MemcpyDtoH(bprx->w.data(), dBprx, (size_t)nchunks * 24), "bprx");
        }
    }
    return found;
}
