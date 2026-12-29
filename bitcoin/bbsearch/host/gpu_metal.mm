// The Metal back end (macOS, Apple GPUs): the same search as gpu.cpp drives through CUDA, the kernels in
// kernel/search.metal. Their source is linked into the program as text and compiled by the system's Metal framework
// when the GPU is opened (~2 s), so neither the build nor the user needs Apple's offline Metal compiler.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <IOKit/IOKitLib.h>
#include "gpu.hpp"
#include <string.h>
#include <algorithm>
#include <stdexcept>
#include "pool.hpp"
#include "util.hpp"

// kernel/build/search.metal.src: search.metal with field.metal.h and hash.metal.h inlined (make metalsrc)
__asm__(".section __TEXT,__const\n"
        ".p2align 4\n"
        ".globl _bb_metal_src\n"
        "_bb_metal_src:\n"
        ".incbin \"kernel/build/search.metal.src\"\n"
        ".byte 0\n"
        ".text\n");
extern "C" const char bb_metal_src[];

struct Hit { uint32_t iter, tid; int32_t delta; uint32_t target; };
struct WalkParams { uint64_t limit; uint32_t iter0, iters, ntargets, maxHits, T, bprxOn, bprxPrefix, pad; };
struct VerifyParams { uint64_t limit; uint32_t iters, T; };

// Keys around each centre (2B+1 a window). Measured on an M5 Pro (16 cores): B = 256, 512, 1024 within 3% of each
// other, as are threadgroups of 128..1024 threads: the kernel is bound by the ALUs (the hashes ~55% of the time, the
// curve the rest). The grid matters more (gpu.hpp GRID_*). 512 keeps the prefix products at 16 KB a thread.
static const uint32_t METAL_B = 512;
static const int G2K = 48;
// a launch is paced to this many seconds: the GPU also draws the screen, which stays smooth at this length
static const double LAUNCH_S = 0.05;
// the system takes the GPU from a program when the screen needs it (its launch fails with "Impacting Interactivity"): no
// fault of the GPU's. The search is done again, up to so many times, with launches half as long each time, to LAUNCH_MIN_S
static const int TAKEN_MAX = 5;
static const double LAUNCH_MIN_S = 0.0125;
struct Taken : std::runtime_error { using std::runtime_error::runtime_error; };

namespace {

struct Mtl {
    id<MTLDevice> dev = nil;
    id<MTLCommandQueue> q = nil;
    id<MTLComputePipelineState> init = nil, walk = nil, verify = nil;
    id<MTLBuffer> tables = nil, centres = nil, pre = nil, bitmap = nil, w0 = nil, rest = nil, index = nil;
    id<MTLBuffer> hits[2] = {nil, nil}, nhits[2] = {nil, nil}, nbad = nil;
    id<MTLBuffer> bprx = nil;           // BPRX chunk accumulators (6 words a chunk), grown to the largest range asked
    size_t bprxCap = 0;                 // words
    id<MTLCommandBuffer> cb[2] = {nil, nil};
    size_t tcap = 0;
};

class MetalGpu : public Gpu {
public:
    ~MetalGpu() override;
    bool open(const GpuInfo &g, int blocksPerSm, std::string &why) override;
    std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                              const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                              const std::function<void(const Found &)> &onFound) override;
    bool can_bprx() const override { return true; }
private:
    std::vector<Found> search_once(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                   const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                   const std::function<void(const Found &)> &onFound);
    double launchS = LAUNCH_S, toldTaken = -1e18;
    Mtl *m = nullptr;                   // the Metal objects
};

}  // namespace

std::unique_ptr<Gpu> new_card() { return std::unique_ptr<Gpu>(new MetalGpu()); }
bool has_cards() { return true; }

static NSArray<id<MTLDevice>> *all_devices() {
    NSArray<id<MTLDevice>> *a = MTLCopyAllDevices();
    if (a.count == 0) {
        id<MTLDevice> d = MTLCreateSystemDefaultDevice();
        if (d) a = @[d];
    }
    return a;
}

// the GPU's cores (the IORegistry's gpu-core-count of its accelerator); 0 if unknown
static int gpu_cores() {
    int n = 0;
    io_iterator_t it = 0;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &it) != KERN_SUCCESS) return 0;
    io_object_t s;
    while ((s = IOIteratorNext(it))) {
        CFTypeRef v = IORegistryEntryCreateCFProperty(s, CFSTR("gpu-core-count"), kCFAllocatorDefault, 0);
        if (v) {
            if (CFGetTypeID(v) == CFNumberGetTypeID()) CFNumberGetValue((CFNumberRef)v, kCFNumberIntType, &n);
            CFRelease(v);
        }
        IOObjectRelease(s);
        if (n) break;
    }
    IOObjectRelease(it);
    return n;
}

// the newest Apple GPU family the device supports (MTLGPUFamilyApple1 = 1001 ...); 0 for none (an Intel Mac's GPU)
static int apple_family(id<MTLDevice> d) {
    for (int f = 1020; f >= 1001; f--)
        if ([d supportsFamily:(MTLGPUFamily)f]) return f - 1000;
    return 0;
}

std::vector<GpuInfo> gpu_list(std::string &why) {
    std::vector<GpuInfo> out;
    @autoreleasepool {
        NSArray<id<MTLDevice>> *a = all_devices();
        const int cores = gpu_cores();
        for (NSUInteger i = 0; i < a.count; i++) {
            id<MTLDevice> d = a[i];
            GpuInfo g{};
            g.index = (int)i;
            g.name = d.name.UTF8String;
            g.major = apple_family(d);
            g.minor = 0;
            g.sms = g.major && cores ? cores : 0;
            g.mem = (size_t)d.recommendedMaxWorkingSetSize;
            g.watchdog = !d.isHeadless;
            out.push_back(g);
        }
    }
    if (out.empty() && why.empty()) why = "no Metal GPU found";
    return out;
}

static std::string ns_err(NSError *e) { return e ? std::string(e.localizedDescription.UTF8String) : std::string("unknown error"); }

bool MetalGpu::open(const GpuInfo &g, int blocksPerSm, std::string &why) {
    gi = g;
    if (g.major < 7) {
        why = g.major ? "this GPU (Apple family " + std::to_string(g.major) + ") is too old: bbsearch needs an Apple silicon Mac (M1 or later)"
                      : "not an Apple GPU: bbsearch for Mac needs an Apple silicon Mac (M1 or later)";
        return false;
    }
    m = new Mtl();
    @autoreleasepool {
        NSArray<id<MTLDevice>> *a = all_devices();
        if ((NSUInteger)g.index >= a.count) { why = "the GPU is gone"; return false; }
        m->dev = a[g.index];
        m->q = [m->dev newCommandQueue];
        MTLCompileOptions *co = [MTLCompileOptions new];
        co.preprocessorMacros = @{@"BATCH": @(METAL_B), @"G2K": @(G2K)};
        NSError *err = nil;
        id<MTLLibrary> lib = [m->dev newLibraryWithSource:[NSString stringWithUTF8String:bb_metal_src] options:co error:&err];
        if (!lib) { why = "compiling the kernels: " + ns_err(err); return false; }
        id<MTLFunction> fi = [lib newFunctionWithName:@"init"], fw = [lib newFunctionWithName:@"walk"],
                        fv = [lib newFunctionWithName:@"verify"];
        m->init = fi ? [m->dev newComputePipelineStateWithFunction:fi error:&err] : nil;
        m->walk = fw ? [m->dev newComputePipelineStateWithFunction:fw error:&err] : nil;
        m->verify = fv ? [m->dev newComputePipelineStateWithFunction:fv error:&err] : nil;
        if (!m->init || !m->walk || !m->verify) { why = "the kernels: " + ns_err(err); return false; }
        B = METAL_B;
        tpb = (uint32_t)std::min<NSUInteger>(256, std::min(m->walk.maxTotalThreadsPerThreadgroup, m->init.maxTotalThreadsPerThreadgroup));
        tpb = std::max<uint32_t>(32, tpb / 32 * 32);
        const int cores = g.sms > 0 ? g.sms : 8;
        if (blocksPerSm <= 0) blocksPerSm = g.watchdog ? GRID_DISPLAY : GRID_HEADLESS;
        blocks = (uint32_t)(cores * blocksPerSm);
        threads = blocks * tpb;
        // the prefix products: 32 bytes per key of a window, per thread
        const size_t preBytes = (size_t)threads * B * 32;
        if (preBytes > g.mem / 2) { why = "--grid " + std::to_string(blocksPerSm) + " needs " + fmt_count((double)preBytes) + " bytes of GPU memory: try a smaller one"; return false; }
        const MTLResourceOptions shared = MTLResourceStorageModeShared, priv = MTLResourceStorageModePrivate;
        m->pre = [m->dev newBufferWithLength:preBytes options:priv];
        m->centres = [m->dev newBufferWithLength:(size_t)threads * 64 options:priv];
        m->bitmap = [m->dev newBufferWithLength:2048 * 4 options:shared];
        m->nbad = [m->dev newBufferWithLength:4 options:shared];
        for (int b = 0; b < 2; b++) {
            m->hits[b] = [m->dev newBufferWithLength:MAX_HITS * sizeof(Hit) options:shared];
            m->nhits[b] = [m->dev newBufferWithLength:4 options:shared];
        }
        if (!m->pre || !m->centres || !m->bitmap || !m->nbad || !m->hits[1] || !m->nhits[1]) { why = "out of GPU memory"; return false; }

        // tables: i*G (i = 1..B), J = T*(2B+1)*G, 2^k*G (the layout of search.metal's TB_*)
        std::vector<uint32_t> tb(16 * B + 16 + 16 * G2K);
        uint32_t *gx = tb.data(), *gy = gx + 8 * B, *jx = gy + 8 * B, *jy = jx + 8, *g2x = jy + 8, *g2y = g2x + 8 * G2K;
        Affine G = secp::G(), P = G;
        for (uint32_t i = 0; i < B; i++) {
            P.x.words32(gx + 8 * i);
            P.y.words32(gy + 8 * i);
            P = secp::add(P, G);
        }
        Affine J = secp::mul_g(U256::from_u64(keys_per_iter()));
        J.x.words32(jx);
        J.y.words32(jy);
        P = G;
        for (int k = 0; k < G2K; k++) {
            P.x.words32(g2x + 8 * k);
            P.y.words32(g2y + 8 * k);
            P = secp::add(P, P);
        }
        m->tables = [m->dev newBufferWithBytes:tb.data() length:tb.size() * 4 options:shared];
        if (!m->tables) { why = "out of GPU memory"; return false; }
    }
    return true;
}

MetalGpu::~MetalGpu() {
    if (!m) return;
    @autoreleasepool {
        for (int b = 0; b < 2; b++) if (m->cb[b]) [m->cb[b] waitUntilCompleted];
        delete m;      // ARC releases the objects
    }
}

// a launch's end: throws when it failed
static void check_launch(id<MTLCommandBuffer> cb, const char *what) {
    if (cb.status != MTLCommandBufferStatusError) return;
    const std::string why = ns_err(cb.error), text = std::string("the GPU failed ") + what + ": " + why;
    // (InnocentVictim: a launch dropped along with another one)
    if (why.find("ImpactingInteractivity") != std::string::npos || why.find("InnocentVictim") != std::string::npos) throw Taken(text);
    throw std::runtime_error(text);
}

std::vector<Found> MetalGpu::search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                    const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                    const std::function<void(const Found &)> &onFound) {
    // over all the tries: each key found is told once, and the progress only grows (a key a call while a try is behind)
    std::vector<std::pair<uint64_t, uint32_t>> told;
    uint64_t shown = 0;
    auto once = [&](const Found &f) {
        const std::pair<uint64_t, uint32_t> k{f.index, f.target};
        if (std::find(told.begin(), told.end(), k) != told.end()) return;
        told.push_back(k);
        onFound(f);
    };
    auto grows = [&](const Progress &p) {
        Progress q = p;
        if (q.done < q.total) q.done = std::min(q.total - 1, std::max(q.done, shown + 1));
        shown = std::max(shown, q.done);
        return onProgress(q);
    };
    for (int i = 1;; i++) {
        try {
            return search_once(from, count, targets, onProgress ? std::function<bool(const Progress &)>(grows) : nullptr, stopped,
                               onFound ? std::function<void(const Found &)>(once) : nullptr);
        } catch (Taken &e) {
            if (i >= TAKEN_MAX) throw;
            launchS = std::max(LAUNCH_MIN_S, launchS / 2);
            ipl = std::max(1.0, ipl / 2);
            if (now_s() - toldTaken > 600) {
                toldTaken = now_s();
                say("The Mac took the GPU for its screen for a moment: the piece is searched again, in shorter launches.");
            }
            for (double t = now_s() + 0.5 * i; now_s() < t && !g_abandon;) sleep_ms(50);
            if (g_abandon) { if (stopped) *stopped = true; return {}; }
        }
    }
}

std::vector<Found> MetalGpu::search_once(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                         const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                         const std::function<void(const Found &)> &onFound) {
    if (stopped) *stopped = false;
    std::vector<Found> found;
    if (!count) return found;
    if (from.is_zero()) throw std::runtime_error("the range starts at key 0");
    std::string bad;            // a wrong hit: thrown once the queued launch is read
    const uint64_t nchunks = bprx ? (count + 0xffff) >> 16 : 0;      // BPRX: the search's chunks of 2^16 keys
    @autoreleasepool {
    // a launch left queued by a search that threw: finished before its buffers are used again
    for (int b = 0; b < 2; b++) if (m->cb[b]) { [m->cb[b] waitUntilCompleted]; m->cb[b] = nil; }
    // targets: sorted by word 0, a bitmap over its low 16 bits
    const uint32_t n = (uint32_t)targets.size();
    struct E { uint32_t w0, rest[4], idx; };
    std::vector<E> es(n);
    uint32_t *bitmap = (uint32_t *)m->bitmap.contents;
    memset(bitmap, 0, 2048 * 4);
    for (uint32_t i = 0; i < n; i++) {
        uint32_t w[5];
        memcpy(w, targets[i].data(), 20);            // little-endian (arm64)
        es[i].w0 = w[0];
        for (int k = 0; k < 4; k++) es[i].rest[k] = w[1 + k];
        es[i].idx = i;
        bitmap[(w[0] & 0xffff) >> 5] |= 1u << (w[0] & 31);
    }
    std::sort(es.begin(), es.end(), [](const E &a, const E &b) { return a.w0 < b.w0; });
    if (n > m->tcap || !m->w0) {
        m->tcap = std::max<size_t>(n, 256);
        m->w0 = [m->dev newBufferWithLength:m->tcap * 4 options:MTLResourceStorageModeShared];
        m->rest = [m->dev newBufferWithLength:m->tcap * 16 options:MTLResourceStorageModeShared];
        m->index = [m->dev newBufferWithLength:m->tcap * 4 options:MTLResourceStorageModeShared];
        if (!m->w0 || !m->rest || !m->index) throw std::runtime_error("out of GPU memory (targets)");
    }
    {
        uint32_t *w0 = (uint32_t *)m->w0.contents, *rest = (uint32_t *)m->rest.contents, *idx = (uint32_t *)m->index.contents;
        for (uint32_t i = 0; i < n; i++) {
            w0[i] = es[i].w0;
            memcpy(&rest[4 * i], es[i].rest, 16);
            idx[i] = es[i].idx;
        }
    }

    // BPRX: the chunks' accumulators zeroed before the first launch (the search's chunks: 2^16 keys from `from`); with
    // none asked the kernel still needs a buffer bound, a small one it never writes
    const size_t bpWords = std::max<size_t>(6, (size_t)nchunks * 6);
    if (bpWords > m->bprxCap || !m->bprx) {
        m->bprx = nil;
        m->bprxCap = 0;                 // set only once the allocation succeeded
        m->bprx = [m->dev newBufferWithLength:bpWords * 4 options:MTLResourceStorageModeShared];
        if (!m->bprx) throw std::runtime_error("out of GPU memory (BPRX)");
        m->bprxCap = bpWords;
    }
    if (bprx) memset(m->bprx.contents, 0, (size_t)nchunks * 24);
    const uint32_t bpOn = bprx ? 1 : 0, bpPrefix = bprx ? bprx->prefix : 0;

    // the first centres: from*G + (B + t*(2B+1))*G
    uint32_t bxy[16];
    id<MTLCommandBuffer> initCb = nil;
    {
        Affine base = secp::mul_g(from);
        base.x.words32(bxy);
        base.y.words32(bxy + 8);
        id<MTLCommandBuffer> cb = [m->q commandBuffer];
        id<MTLComputeCommandEncoder> e = [cb computeCommandEncoder];
        [e setComputePipelineState:m->init];
        [e setBuffer:m->centres offset:0 atIndex:0];
        [e setBuffer:m->tables offset:0 atIndex:1];
        [e setBytes:bxy length:sizeof bxy atIndex:2];
        uint32_t T = threads;
        [e setBytes:&T length:4 atIndex:3];
        const NSUInteger tg = std::min<NSUInteger>(tpb, m->init.maxTotalThreadsPerThreadgroup);
        [e dispatchThreads:MTLSizeMake(threads, 1, 1) threadsPerThreadgroup:MTLSizeMake(tg, 1, 1)];
        [e endEncoding];
        [cb commit];          // the queue runs it before the first walk
        initCb = cb;
    }

    const uint64_t kpi = keys_per_iter();
    const uint64_t itersTotal = (count + kpi - 1) / kpi;
    struct Launch { uint32_t iter0, iters; double t; };
    Launch L[2];
    uint64_t next = 0;
    auto enqueue = [&](int b) {
        uint32_t it = (uint32_t)std::max<double>(1, std::min<double>(ipl, (double)(itersTotal - next)));
        L[b] = {(uint32_t)next, it, now_s()};
        *(uint32_t *)m->nhits[b].contents = 0;       // its previous launch has been read
        WalkParams p{count, (uint32_t)next, it, n, MAX_HITS, threads, bpOn, bpPrefix, 0};
        id<MTLCommandBuffer> cb = [m->q commandBuffer];
        id<MTLComputeCommandEncoder> e = [cb computeCommandEncoder];
        [e setComputePipelineState:m->walk];
        [e setBuffer:m->centres offset:0 atIndex:0];
        [e setBuffer:m->tables offset:0 atIndex:1];
        [e setBytes:&p length:sizeof p atIndex:2];
        [e setBuffer:m->bitmap offset:0 atIndex:3];
        [e setBuffer:m->w0 offset:0 atIndex:4];
        [e setBuffer:m->rest offset:0 atIndex:5];
        [e setBuffer:m->index offset:0 atIndex:6];
        [e setBuffer:m->hits[b] offset:0 atIndex:7];
        [e setBuffer:m->nhits[b] offset:0 atIndex:8];
        [e setBuffer:m->pre offset:0 atIndex:9];
        [e setBuffer:m->bprx offset:0 atIndex:10];
        [e dispatchThreads:MTLSizeMake(threads, 1, 1) threadsPerThreadgroup:MTLSizeMake(tpb, 1, 1)];
        [e endEncoding];
        [cb commit];
        m->cb[b] = cb;
        next += it;
    };

    const double t0 = now_s();
    int cur = 0;
    enqueue(0);
    bool stop = false;
    while (true) {
        // the next launch is queued before this one is read, so the GPU never waits for the host; below full power not
        // when a rest is due after this one
        const int power = g_stop ? 100 : std::max(1, std::min(100, g_power.load()));
        const bool restDue = power < 100 && worked + 2 * lastBusy >= POWER_CYCLE_S * power / 100;
        const bool queued = !stop && next < itersTotal && !restDue;
        if (queued) enqueue(cur ^ 1);
        id<MTLCommandBuffer> cb = m->cb[cur];
        [cb waitUntilCompleted];
        m->cb[cur] = nil;
        if (initCb) { check_launch(initCb, "a launch"); initCb = nil; }
        check_launch(cb, "a launch");
#ifdef BB_TEST
        // BB_TEST_GPU_TAKEN=n: every n-th launch counts as one the system took
        static int launches = 0;
        if (const char *e = getenv("BB_TEST_GPU_TAKEN")) if (atoi(e) > 0 && ++launches % atoi(e) == 0) throw Taken("TEST: taken");
#endif
        const double tn = now_s();
        // the GPU's own time on this launch
        const double busy = std::max(1e-6, cb.GPUEndTime - cb.GPUStartTime);
        const double per = busy / std::max<uint32_t>(1, L[cur].iters);
        worked = power < 100 ? worked + busy : 0;
        lastBusy = busy;
        // learnt only from searches of a full pass at least: a short one (the BPRX self-test, a small proof task) says
        // nothing of a full launch
        if (per > 0 && count >= kpi) ipl = std::max(1.0, std::min(256.0, launchS / per));
        const uint32_t nh = *(uint32_t *)m->nhits[cur].contents;
        const Hit *hh = (const Hit *)m->hits[cur].contents;
        if (nh > MAX_HITS && bad.empty()) bad = "too many hits in one launch (" + std::to_string(nh) + ")";
        for (uint32_t i = 0; i < std::min(nh, MAX_HITS); i++) {
            const Hit &h = hh[i];
            const uint64_t index = ((uint64_t)h.iter * threads + h.tid) * (2 * B + 1) + B + (int64_t)h.delta;
            if (h.target >= n || index >= count) { if (bad.empty()) bad = "the GPU reported an impossible hit"; continue; }
            Found f{index, h.target, from.add(index)};
            if (secp::hash160_of_key(f.key) != targets[h.target]) {
                if (bad.empty()) bad = "the GPU reported a key that does not match its target (the GPU computes wrong results)";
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
                // the GPU has worked `worked` s: it rests worked * (100 - power) / power, so it works power% of the time
                double rest = std::min(POWER_CYCLE_S, worked * (100 - power) / power);
                worked = 0;
                while (rest > 0 && !g_stop && g_power.load() <= power) {
                    const double s = std::min(rest, 0.1);
                    sleep_ms((int)(s * 1000));
                    rest -= s;
                }
            }
            enqueue(cur ^ 1);
        }
        cur ^= 1;
    }
    // The chain check (search.metal verify): Apple's GPUs have computed wrong results for groups of lanes, which broke
    // their chain of centres for good; the pool's hidden check keys found it before this did. A broken thread is a
    // fault of the whole search: its keys since were not searched.
    if (bad.empty()) {
        *(uint32_t *)m->nbad.contents = 0;
        VerifyParams vp{count, (uint32_t)next, threads};
        id<MTLCommandBuffer> cb = [m->q commandBuffer];
        id<MTLComputeCommandEncoder> e = [cb computeCommandEncoder];
        [e setComputePipelineState:m->verify];
        [e setBuffer:m->centres offset:0 atIndex:0];
        [e setBuffer:m->tables offset:0 atIndex:1];
        [e setBytes:bxy length:sizeof bxy atIndex:2];
        [e setBytes:&vp length:sizeof vp atIndex:3];
        [e setBuffer:m->nbad offset:0 atIndex:4];
        const NSUInteger tg = std::min<NSUInteger>(tpb, m->verify.maxTotalThreadsPerThreadgroup);
        [e dispatchThreads:MTLSizeMake(threads, 1, 1) threadsPerThreadgroup:MTLSizeMake(tg, 1, 1)];
        [e endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        check_launch(cb, "the chain check's launch");
        const uint32_t nb = *(uint32_t *)m->nbad.contents;
        if (nb) bad = "the chain check found " + std::to_string(nb) + " of " + std::to_string(threads) + " threads off their keys (the GPU computed wrong results)";
    }
    }
    if (!bad.empty()) throw std::runtime_error(bad);
    if (bprx) {
        bprx->w.clear();
        if (!(stopped && *stopped) && nchunks) {
            bprx->w.resize((size_t)nchunks * 6);
            memcpy(bprx->w.data(), m->bprx.contents, (size_t)nchunks * 24);
        }
    }
    return found;
}
