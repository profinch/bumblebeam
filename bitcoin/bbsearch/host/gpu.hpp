// One GPU: the kernels loaded, its tables set, a range of keys searched against a list of hash160 targets.
#pragma once
#include <atomic>
#include <functional>
#include <string>
#include <vector>
#include "cudrv.hpp"
#include "secp.hpp"

// watchdog: the driver limits a kernel's run time (the card drives a display, or any card under Windows' WDDM)
struct GpuInfo { int index; std::string name; int sms, major, minor; size_t mem; int pci_domain, pci_bus, pci_device; bool watchdog; };
std::vector<GpuInfo> gpu_list(std::string &why);

struct Found { uint64_t index; uint32_t target; U256 key; };   // key = from + index, re-derived on the host

struct Progress { uint64_t done, total; double rate, seconds; };

// Power, in percent of the card's full work (10, 25, 50, 75 or 100). Below 100 the card works in a 60 s cycle: that
// share of it at full speed, then a rest. The driver keeps the clocks up for ~15 s after the last kernel (a 3090: 112 W,
// then 33 W idle), so short pauses save nearly nothing: a 3090 at 10% draws ~75 W with this cycle, 161 W with pauses
// of a second. Read before every launch: a raise ends a rest at once.
extern std::atomic<int> g_power;
extern std::atomic<bool> g_stop;      // Ctrl-C (pool.cpp): ends a rest, the piece in progress is finished at full speed
constexpr double POWER_CYCLE_S = 60;

// default blocks per SM: a card without a display takes the fastest grid (one pass of the kernel ~0.6 s on a 3090,
// ~7% faster than 8); with one, a shorter pass keeps the desktop smooth
constexpr int GRID_HEADLESS = 32;
#ifdef _WIN32
constexpr int GRID_DISPLAY = 4;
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
    // returning false stops the search (then *stopped is set). Throws std::runtime_error on a CUDA failure.
    std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                              const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                              const std::function<void(const Found &)> &onFound = nullptr);
    // planted keys at the edges of threads, iterations and the range's end must be found exactly (and nothing else)
    bool selftest(std::string &report);
    const GpuInfo &info() const { return gi; }
    uint64_t keys_per_iter() const { return (uint64_t)threads * (2 * B + 1); }
    double last_rate = 0;
private:
    void ck(CUresult r, const char *what);
    void set_global(const char *name, const void *data, size_t bytes);
    GpuInfo gi{};
    CUcontext ctx = nullptr;
    CUmodule mod = nullptr;
    CUfunction fInit = nullptr, fWalk = nullptr;
    CUstream st = nullptr;
    CUevent ev[2] = {nullptr, nullptr};
    uint32_t B = 0, threads = 0, blocks = 0, tpb = 256;
    CUdeviceptr dCentres = 0, dBitmap = 0, dW0 = 0, dRest = 0, dIndex = 0, dHits[2] = {0, 0}, dN[2] = {0, 0};
    uint32_t *hHits[2] = {nullptr, nullptr}, *hN[2] = {nullptr, nullptr};
    size_t tcap = 0;
    double ipl = 1;                     // iterations per launch, adapted to ~150 ms
    double worked = 0, lastBusy = 0;    // GPU seconds since the last rest (power below 100), the last launch's
    static constexpr uint32_t MAX_HITS = 16384;
};
