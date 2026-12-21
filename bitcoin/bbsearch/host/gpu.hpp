// One GPU: the kernels loaded, its tables set, a range of keys searched against a list of hash160 targets.
#pragma once
#include <atomic>
#include <functional>
#include <string>
#include <vector>
#if !defined(__APPLE__) && !defined(BB_CPU)
#include "cudrv.hpp"
#endif
#include "secp.hpp"

// the kind of GPU this build drives, for messages. BB_CPU: the processor build (gpu_cpu.cpp), which drives the
// processor through the same interface: one device, its threads as the "multiprocessors"
// DEVICE: what searches, in messages ("No usable ..."); DEV, DEVS: it, one or more ("the card(s)"); FINDER: who found
// a key. SLICES: the search stops exactly at a slice's end, so the build asks the pool for slices (the GPU kernels
// search whole launches). BENCH_*: --bench's runs, PIECE_BITS keys each, MIN_PIECES and MIN_S at least, against
// TARGETS targets. UA_TAG: after "bbsearch/<version>" in the User-Agent. CARD_NAME: the reports carry the device's name
// (the pool's gpuname.js names cards from it; a processor's brand would read as its built-in graphics)
#if defined(BB_CPU)
#define GPU_KIND "CPU"
#define DEVICE "processor"
#define DEV "processor"
#define DEVS "processor"
#define FINDER "this computer"
#define UA_TAG " (cpu)"
#define FAULT_HINT "undoing an overclock or an undervolt may help"
#define FIND_TAG "cpu"                               // a find file's last part: bbsearch-FOUND-...-cpu0.bbfind
#define WHO_TAG "cpu:"                               // its id in bbsearch-state.json: a Mac's CPU and GPU share a name
constexpr bool SLICES = true, CARD_NAME = false;
constexpr int BENCH_PIECE_BITS = 26, BENCH_MIN_PIECES = 2, BENCH_TARGETS = 256;   // as the pool runs it
constexpr double BENCH_MIN_S = 20;                    // a processor's speed settles after the first seconds (clocks, heat)
#else
#if defined(__APPLE__)
#define GPU_KIND "Apple"
#else
#define GPU_KIND "NVIDIA"
#endif
#define DEVICE GPU_KIND " GPU"
#define DEV "card"
#define DEVS "card(s)"
#define FINDER "one of your cards"
#define UA_TAG ""
#define FAULT_HINT "a driver update or undoing an overclock may help"
#define FIND_TAG "gpu"
#define WHO_TAG ""
constexpr bool SLICES = false, CARD_NAME = true;
constexpr int BENCH_PIECE_BITS = 33, BENCH_MIN_PIECES = 4, BENCH_TARGETS = 256;   // as the pool runs it: pieces of 2^33 keys
constexpr double BENCH_MIN_S = 0;
#endif

// watchdog: the driver limits a kernel's run time (the card drives a display, or any card under Windows' WDDM).
// detail: what describe() adds after the name (the processor build: its field and hash code). On a Mac (gpu_metal.mm): sms = the GPU's cores, major.minor = its Apple GPU family (e.g. 9.0 for apple9), mem = the
// memory it may use (unified with the CPU's), pci_* = 0.
struct GpuInfo { int index; std::string name; int sms, major, minor; size_t mem; int pci_domain, pci_bus, pci_device; bool watchdog; std::string detail; };
std::vector<GpuInfo> gpu_list(std::string &why);

struct Found { uint64_t index; uint32_t target; U256 key; };   // key = from + index, re-derived on the host

struct Progress { uint64_t done, total; double rate, seconds; };

// Power, in percent of the card's full work (10, 25, 50, 75 or 100). Below 100 the card works in a 60 s cycle: that
// share of it at full speed, then a rest. The driver keeps the clocks up for ~15 s after the last kernel (a 3090: 112 W,
// then 33 W idle), so short pauses save nearly nothing: a 3090 at 10% draws ~75 W with this cycle, 161 W with pauses
// of a second. Read before every launch: a raise ends a rest at once.
extern std::atomic<int> g_power;
#ifdef BB_CPU
// the processor build: the threads to search with (--threads; 0: every logical processor)
extern int g_cpu_threads;
#endif
extern std::atomic<bool> g_stop;      // Ctrl-C (pool.cpp): ends a rest, the piece in progress is finished at full speed
constexpr double POWER_CYCLE_S = 60;

// default blocks per SM: a card without a display takes the fastest grid (one pass of the kernel ~0.6 s on a 3090,
// ~7% faster than 8); with one, a shorter pass keeps the desktop smooth. On a Mac: threadgroups per GPU core, 8 in
// both cases (an M5 Pro: 0.39 G keys/s at 8, ~20% less at 4, slower again at 16; one pass of 2^25 keys ~85 ms)
#ifdef __APPLE__
constexpr int GRID_HEADLESS = 8;
constexpr int GRID_DISPLAY = 8;
#else
constexpr int GRID_HEADLESS = 32;
#endif
#if defined(_WIN32)
constexpr int GRID_DISPLAY = 4;
#elif defined(__APPLE__)
#else
constexpr int GRID_DISPLAY = 8;
#endif

class Gpu {
public:
    // blocksPerSm: grid size per SM (0: default, see GRID_*)
    bool open(const GpuInfo &g, int blocksPerSm, std::string &why);
    ~Gpu();
    // Searches keys from .. from + count - 1. Every hit is re-derived on the host and checked against its target; a
    // checked one goes to onFound at once (before the search goes on: a find is kept whatever happens after it). A hit
    // that does not check (the card computed wrong) or more hits than the buffer holds stop the search, and it throws
    // once the launch already queued is read (its checked hits still reach onFound). onProgress after every launch;
    // returning false stops the search (then *stopped is set). Throws std::runtime_error on a CUDA (Metal) failure.
    std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                              const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                              const std::function<void(const Found &)> &onFound = nullptr);
    // planted keys at the edges of threads, iterations and the range's end must be found exactly (and nothing else)
    bool selftest(std::string &report);
    const GpuInfo &info() const { return gi; }
    uint64_t keys_per_iter() const { return (uint64_t)threads * (2 * B + 1); }
    double last_rate = 0;
    bool blackwell = false;             // CUDA: the card runs the Blackwell module (kernel-blackwell.fatbin)
    bool allow_blackwell = true;        // CUDA: false before open() takes the common module on any card
    std::string bw_note;                // CUDA: why a Blackwell card runs the common module (empty: it does not, or no
                                        // Blackwell module was built in)
private:
    GpuInfo gi{};
    uint32_t B = 0, threads = 0, blocks = 0, tpb = 256;
    double ipl = 1;                     // iterations per launch, adapted to ~150 ms (Metal: LAUNCH_S in gpu_metal.mm)
    double worked = 0, lastBusy = 0;    // GPU seconds since the last rest (power below 100), the last launch's
    static constexpr uint32_t MAX_HITS = 16384;
#if defined(BB_CPU)
public:
    struct Cpu;                         // the processor's tables (gpu_cpu.cpp)
private:
    Cpu *c = nullptr;
#elif defined(__APPLE__)
    struct Mtl;                         // the Metal objects (gpu_metal.mm)
    Mtl *m = nullptr;
#else
    void ck(CUresult r, const char *what);
    void set_global(const char *name, const void *data, size_t bytes);
    CUcontext ctx = nullptr;
    CUmodule mod = nullptr;
    CUfunction fInit = nullptr, fWalk = nullptr;
    CUstream st = nullptr;
    CUevent ev[2] = {nullptr, nullptr};
    CUdeviceptr dCentres = 0, dBitmap = 0, dW0 = 0, dRest = 0, dIndex = 0, dHits[2] = {0, 0}, dN[2] = {0, 0};
    uint32_t *hHits[2] = {nullptr, nullptr}, *hN[2] = {nullptr, nullptr};
    size_t tcap = 0;
#endif
};
