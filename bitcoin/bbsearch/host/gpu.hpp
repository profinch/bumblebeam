// One device that searches: a card (gpu.cpp through CUDA, gpu_metal.mm through Metal) or the processor (gpu_cpu.cpp).
// A range of keys is searched against a list of hash160 targets.
#pragma once
#include <atomic>
#include <functional>
#include <memory>
#include <string>
#include <vector>
#include "secp.hpp"
#include "bprx.hpp"

#if defined(__APPLE__)
#define GPU_KIND "Apple"
#else
#define GPU_KIND "NVIDIA or AMD"
#endif

// What differs between a card and the processor for the pool client. dev: it, in messages; fault: what may help when it
// computes wrong; find: a find file's last part (bbsearch-FOUND-...-cpu0.bbfind); who: before its name in
// bbsearch-state.json (a Mac's CPU and GPU share a name); ua: after "bbsearch/<version>" in the User-Agent, by which the
// pool tells the processor from a card, so a request never carries both kinds' work; name: the reports carry the
// device's name (the pool's gpuname.js names cards from it; a processor's brand would read as its built-in graphics);
// slices: the search stops exactly at a slice's end, so it asks the pool for slices (the kernels search whole launches).
// bench*: --bench's runs of 2^benchBits keys, benchMin of them and benchSecs at least (a processor's speed settles after
// the first seconds: clocks, heat)
struct Traits {
    const char *dev, *fault, *find, *who, *ua;
    bool name, slices;
    int benchBits, benchMin;
    double benchSecs;
};
inline constexpr Traits CARD = {"card", "a driver update or undoing an overclock may help", "gpu", "", "", true, false, 33, 4, 0};
inline constexpr Traits PROCESSOR = {"processor", "undoing an overclock or an undervolt may help", "cpu", "cpu:", " (cpu)", false, true, 26, 2, 20};
constexpr int BENCH_TARGETS = 256;                    // as the pool runs it

// watchdog: the driver limits a kernel's run time (the card drives a display, or any card under Windows' WDDM).
// On a Mac (gpu_metal.mm): sms = the GPU's cores, major.minor = its Apple GPU family (e.g. 9.0 for apple9), mem = the
// memory it may use (unified with the CPU's), pci_* = 0. The processor (cpu): sms = its threads, detail = its field and
// hash code, the rest 0.
struct GpuInfo { int index; std::string name; int sms, major, minor; size_t mem; int pci_domain, pci_bus, pci_device; bool watchdog; std::string detail; bool cpu;
    int vendor = 0, ord = 0;      // a card: 0 NVIDIA (CUDA), 1 AMD (HIP); ord its number in its own driver
   
    const Traits &traits() const { return cpu ? PROCESSOR : CARD; } };
std::vector<GpuInfo> gpu_list(std::string &why);                  // the cards; empty with the reason
std::vector<GpuInfo> cards(std::string &why);                     // gpu_list; a test build may hide them (BB_TEST_CARD=none)
bool card_fails();                                                // a test build's BB_TEST_CARD=fails: no card opens
std::vector<GpuInfo> cpu_list(int threads, std::string &why);     // the processor, with `threads` of them (0: all)
int cpu_threads();                                                // the logical processors

struct Found { uint64_t index; uint32_t target; U256 key; };   // key = from + index, re-derived on the host

// behind: a search done again (a Mac's GPU taken for its screen) has so many keys to catch up with `done`, which never falls
struct Progress { uint64_t done, total; double rate, seconds; uint64_t behind = 0; };

// Power, in percent of the card's full work (10, 25, 50, 75 or 100). Below 100 the card works in a 60 s cycle: that
// share of it at full speed, then a rest. The driver keeps the clocks up for ~15 s after the last kernel (a 3090: 112 W,
// then 33 W idle), so short pauses save nearly nothing: a 3090 at 10% draws ~75 W with this cycle, 161 W with pauses
// of a second. Read before every launch: a raise ends a rest at once.
extern std::atomic<int> g_power;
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
    virtual ~Gpu() {}
    // blocksPerSm: grid size per SM (0: default, see GRID_*); the processor has none
    virtual bool open(const GpuInfo &g, int blocksPerSm, std::string &why) = 0;
    // Searches keys from .. from + count - 1. Every hit is re-derived on the host and checked against its target; a
    // checked one goes to onFound at once (before the search goes on: a find is kept whatever happens after it). A hit
    // that does not check (the card computed wrong) or more hits than the buffer holds stop the search, and it throws
    // once the launch already queued is read (its checked hits still reach onFound). onProgress after every launch;
    // returning false stops the search (then *stopped is set). Throws std::runtime_error on a CUDA (Metal) failure.
    virtual std::vector<Found> search(const U256 &from, uint64_t count, const std::vector<H160> &targets,
                                      const std::function<bool(const Progress &)> &onProgress, bool *stopped,
                                      const std::function<void(const Found &)> &onFound = nullptr) = 0;
    // planted keys at the edges of threads, iterations and the range's end must be found exactly (and nothing else)
    bool selftest(std::string &report);
    // BPRX: set before search() to have the search count the candidates of acc->prefix per chunk of 2^16 keys from its
    // first key into acc->w (sized and zeroed by search). Back ends that cannot count leave it alone:
    // can_bprx() false. bprx_selftest: the spec's known answer (#26, chunks 0..3) through this device's search
    bprx::Acc *bprx = nullptr;
    virtual bool can_bprx() const { return false; }
    bool bprx_selftest(std::string &report);
    const GpuInfo &info() const { return gi; }
    uint64_t keys_per_iter() const { return (uint64_t)threads * (2 * B + 1); }
    double last_rate = 0;
    bool blackwell = false;             // CUDA: the card runs the Blackwell module (kernel-blackwell.fatbin)
    bool allow_blackwell = true;        // CUDA: false before open() takes the common module on any card
    std::string bw_note;                // CUDA: why a Blackwell card runs the common module (empty: it does not, or no
                                        // Blackwell module was built in)
protected:
    GpuInfo gi{};
    uint32_t B = 0, threads = 0, blocks = 0, tpb = 256;
    double ipl = 1;                     // iterations per launch, adapted to ~150 ms (Metal: LAUNCH_S in gpu_metal.mm)
    double worked = 0, lastBusy = 0;    // GPU seconds since the last rest (power below 100), the last launch's
    static constexpr uint32_t MAX_HITS = 16384;
};

std::unique_ptr<Gpu> new_card();        // the build's card back end; null in a build without one (gpu_none.cpp)
std::unique_ptr<Gpu> new_processor();
bool has_cards();                       // the build has a card back end
