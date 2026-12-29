#include "nvml.hpp"
#include <atomic>
#include <memory>
#include <mutex>
#include <thread>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "util.hpp"

std::string xid_meaning(unsigned long long xid) {
    switch (xid) {
    case 13: return "graphics engine exception: often an unstable overclock, or the kernel itself";
    case 31: return "GPU memory page fault";
    case 32: return "invalid or corrupted push buffer stream";
    case 43: return "GPU stopped processing";
    case 45: return "preemptive cleanup after an earlier error";
    case 48: return "double-bit ECC error";
    case 56: return "display engine error";
    case 57: return "error programming the video memory interface";
    case 61: case 62: return "internal micro-controller error (power, heat or the card itself)";
    case 63: case 64: return "ECC page retirement";
    case 69: return "graphics engine class error";
    case 74: return "NVLink error";
    case 79: return "the card fell off the bus (its riser, PCIe power or the power supply)";
    case 92: return "high single-bit ECC error rate";
    case 94: case 95: return "ECC memory error";
    case 109: return "context switch timeout";
    case 119: case 120: return "GSP firmware timeout or error (the driver)";
    case 154: return "the driver asks for a recovery action (a reset or a reboot)";
    default: return "";
    }
}

#if defined(__APPLE__)

bool nvml_start(const std::vector<GpuInfo> &, std::function<void(size_t, unsigned long long)>) { return false; }
void nvml_state(const GpuInfo &, double, std::function<void(const std::string &)>) {}
std::shared_ptr<Sensor> nvml_sensor(const GpuInfo &) { return nullptr; }

#else

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

typedef int nvmlReturn_t;
typedef struct nvmlDevice_st *nvmlDevice_t;
typedef struct nvmlEventSet_st *nvmlEventSet_t;
struct nvmlUtilization_t { unsigned int gpu, memory; };
// nvmlEventData_t (v2's fields; room to spare for a driver's longer one)
struct nvmlEventData_t { nvmlDevice_t device; unsigned long long eventType, eventData; unsigned int gpuInstanceId, computeInstanceId; unsigned char spare[64]; };

static const nvmlReturn_t NVML_SUCCESS = 0, NVML_ERROR_NOT_FOUND = 6, NVML_ERROR_TIMEOUT = 10, NVML_ERROR_GPU_IS_LOST = 15;
static const unsigned long long XID_EVENT = 0x8;   // nvmlEventTypeXidCriticalError

static struct {
    nvmlReturn_t (*Init)();
    const char *(*ErrorString)(nvmlReturn_t);
    nvmlReturn_t (*HandleByPci)(const char *, nvmlDevice_t *);
    nvmlReturn_t (*Temperature)(nvmlDevice_t, int, unsigned int *);
    nvmlReturn_t (*Power)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*PowerLimit)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*Clock)(nvmlDevice_t, int, unsigned int *);
    nvmlReturn_t (*Reasons)(nvmlDevice_t, unsigned long long *);
    nvmlReturn_t (*Pstate)(nvmlDevice_t, int *);
    nvmlReturn_t (*Util)(nvmlDevice_t, nvmlUtilization_t *);
    nvmlReturn_t (*Fan)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*LinkGen)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*LinkWidth)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*MaxLinkGen)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*MaxLinkWidth)(nvmlDevice_t, unsigned int *);
    nvmlReturn_t (*SetCreate)(nvmlEventSet_t *);
    nvmlReturn_t (*Register)(nvmlDevice_t, unsigned long long, nvmlEventSet_t);
    nvmlReturn_t (*SetWait)(nvmlEventSet_t, nvmlEventData_t *, unsigned int);
} nv;
static std::atomic<bool> nv_ok{false};   // set once the handles are taken (nvml_start's thread)
static std::atomic<bool> nv_starting{false}, nv_none{false};   // started; found no NVML (said nothing of a hung card)

// the last Xid error of each card (by its PCI address), for the state of one that hangs; the handles NVML gave at the
// start (a card that fell off the bus may no longer be found by its address, while its handle says it is lost)
// (never destroyed: detached threads may still use them while the program exits)
static std::mutex &xid_m = *new std::mutex;
static auto &handles = *new std::vector<std::pair<std::string, nvmlDevice_t>>;
static auto &xid_last = *new std::vector<std::pair<std::string, std::pair<unsigned long long, double>>>;

// once, on nvml_start's thread
static bool nvml_load() {
#ifdef _WIN32
    // System32 since the 2019 drivers (only there: not the program's folder), NVSMI's folder before
    HMODULE h = LoadLibraryExA("nvml.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!h) {
        char p[MAX_PATH];
        const DWORD n = GetEnvironmentVariableA("ProgramW6432", p, MAX_PATH);
        if (n && n < MAX_PATH - 40) h = LoadLibraryA((std::string(p) + "\\NVIDIA Corporation\\NVSMI\\nvml.dll").c_str());
    }
    auto sym = [&](const char *s) -> void * { return h ? (void *)GetProcAddress(h, s) : nullptr; };
#else
    void *h = dlopen("libnvidia-ml.so.1", RTLD_NOW);
    if (!h) h = dlopen("libnvidia-ml.so", RTLD_NOW);
    auto sym = [&](const char *s) -> void * { return h ? dlsym(h, s) : nullptr; };
#endif
    if (!h) return false;
    // what the state needs; the rest may be missing (an old driver): that part is left out
    *(void **)&nv.Init = sym("nvmlInit_v2");
    if (!nv.Init) *(void **)&nv.Init = sym("nvmlInit");
    *(void **)&nv.HandleByPci = sym("nvmlDeviceGetHandleByPciBusId_v2");
    if (!nv.HandleByPci) *(void **)&nv.HandleByPci = sym("nvmlDeviceGetHandleByPciBusId");
    if (!nv.Init || !nv.HandleByPci || nv.Init() != NVML_SUCCESS) return false;
    *(void **)&nv.ErrorString = sym("nvmlErrorString");
    *(void **)&nv.Temperature = sym("nvmlDeviceGetTemperature");
    *(void **)&nv.Power = sym("nvmlDeviceGetPowerUsage");
    *(void **)&nv.PowerLimit = sym("nvmlDeviceGetEnforcedPowerLimit");
    *(void **)&nv.Clock = sym("nvmlDeviceGetClockInfo");
    *(void **)&nv.Reasons = sym("nvmlDeviceGetCurrentClocksEventReasons");
    if (!nv.Reasons) *(void **)&nv.Reasons = sym("nvmlDeviceGetCurrentClocksThrottleReasons");
    *(void **)&nv.Pstate = sym("nvmlDeviceGetPerformanceState");
    *(void **)&nv.Util = sym("nvmlDeviceGetUtilizationRates");
    *(void **)&nv.Fan = sym("nvmlDeviceGetFanSpeed");
    *(void **)&nv.LinkGen = sym("nvmlDeviceGetCurrPcieLinkGeneration");
    *(void **)&nv.LinkWidth = sym("nvmlDeviceGetCurrPcieLinkWidth");
    *(void **)&nv.MaxLinkGen = sym("nvmlDeviceGetMaxPcieLinkGeneration");
    *(void **)&nv.MaxLinkWidth = sym("nvmlDeviceGetMaxPcieLinkWidth");
    *(void **)&nv.SetCreate = sym("nvmlEventSetCreate");
    *(void **)&nv.Register = sym("nvmlDeviceRegisterEvents");
    *(void **)&nv.SetWait = sym("nvmlEventSetWait_v2");
    return true;
}

// the card's PCI address as NVML takes it
static std::string pci_id(const GpuInfo &g) {
    char b[48];
    snprintf(b, sizeof b, "%08x:%02x:%02x.0", g.pci_domain, g.pci_bus, g.pci_device);
    return b;
}

static bool is_nvidia_card(const GpuInfo &g) { return !g.cpu && g.vendor == 0; }

// NVML's start may block on a card in a bad state (nvmlInit touches every card): on a thread of its own, so the cards
// search meanwhile; until it is done (nv_ok) a hung card's state is not asked
static void start_thread(std::vector<GpuInfo> cards, std::function<void(size_t, unsigned long long)> onXid) {
    if (!nvml_load()) { nv_none = true; return; }
    for (auto &g : cards) {
        nvmlDevice_t d = nullptr;
        if (is_nvidia_card(g) && nv.HandleByPci(pci_id(g).c_str(), &d) == NVML_SUCCESS) {
            std::lock_guard<std::mutex> l(xid_m);
            handles.push_back({pci_id(g), d});
        }
    }
    nv_ok = true;
    // Xid errors: Linux's driver reports them through NVML (Windows' does not: there they are in the System log)
    if (!onXid || !nv.SetCreate || !nv.Register || !nv.SetWait) return;
    nvmlEventSet_t set = nullptr;
    if (nv.SetCreate(&set) != NVML_SUCCESS) return;
    std::vector<std::pair<nvmlDevice_t, size_t>> devs;
    {
        std::lock_guard<std::mutex> l(xid_m);
        for (size_t i = 0; i < cards.size(); i++)
            for (auto &h : handles)
                if (h.first == pci_id(cards[i]) && nv.Register(h.second, XID_EVENT, set) == NVML_SUCCESS) devs.push_back({h.second, i});
    }
    if (devs.empty()) return;
    std::vector<std::string> ids;
    for (auto &g : cards) ids.push_back(pci_id(g));
    for (;;) {
        nvmlEventData_t e{};
        const nvmlReturn_t r = nv.SetWait(set, &e, 1000);
        if (r == NVML_ERROR_TIMEOUT) continue;
        if (r != NVML_SUCCESS) { sleep_ms(1000); continue; }
        if (!(e.eventType & XID_EVENT)) continue;
        for (auto &d : devs) {
            if (d.first != e.device) continue;
            {
                std::lock_guard<std::mutex> l(xid_m);
                bool seen = false;
                for (auto &x : xid_last) if (x.first == ids[d.second]) { x.second = {e.eventData, now_s()}; seen = true; }
                if (!seen) xid_last.push_back({ids[d.second], {e.eventData, now_s()}});
            }
            onXid(d.second, e.eventData);
        }
    }
}

bool nvml_start(const std::vector<GpuInfo> &cards, std::function<void(size_t, unsigned long long)> onXid) {
    bool any = false;
    for (auto &g : cards) any = any || is_nvidia_card(g);
    if (!any) return false;
    nv_starting = true;
    std::thread(start_thread, cards, onXid).detach();
    return true;
}

static std::string err_of(nvmlReturn_t r) {
    const char *s = nv.ErrorString ? nv.ErrorString(r) : nullptr;
    return s ? std::string(s) : "NVML error " + std::to_string(r);
}

// what NVML says of the card, and what it points to
static std::string state_of(const GpuInfo &g) {
#ifdef BB_TEST
    // a test build's BB_TEST_NVML=hang: NVML blocks as on a card whose driver is stuck
    if (const char *e = getenv("BB_TEST_NVML")) if (!strcmp(e, "hang")) sleep_ms(60000);
#endif
    nvmlDevice_t d = nullptr;
    {
        std::lock_guard<std::mutex> l(xid_m);
        for (auto &h : handles) if (h.first == pci_id(g)) d = h.second;
    }
    if (!d) {
        const nvmlReturn_t r = nv.HandleByPci(pci_id(g).c_str(), &d);
        if (r == NVML_ERROR_GPU_IS_LOST) return "the driver has lost the card (fell off the bus): its riser, PCIe power cables or the power supply, or the card itself";
        if (r == NVML_ERROR_NOT_FOUND) return "the driver no longer lists it (fallen off the bus?): its riser, PCIe power cables or the power supply, or the card itself";
        if (r != NVML_SUCCESS) return "no state of it (" + err_of(r) + ")";
    }
    std::string s;
    bool lost = false;
    auto add = [&](const std::string &x) { s += (s.empty() ? "" : ", ") + x; };
    auto ok = [&](nvmlReturn_t rr) { if (rr == NVML_ERROR_GPU_IS_LOST) lost = true; return rr == NVML_SUCCESS; };
    unsigned int v = 0, w = 0;
    if (nv.Temperature && ok(nv.Temperature(d, 0, &v))) add(std::to_string(v) + " C");
    if (nv.Power && ok(nv.Power(d, &v))) {
        std::string p = std::to_string(v / 1000) + " W";
        if (nv.PowerLimit && ok(nv.PowerLimit(d, &w))) p += " of a " + std::to_string(w / 1000) + " W limit";
        add(p);
    }
    if (nv.Clock && ok(nv.Clock(d, 1, &v))) add("SM " + std::to_string(v) + " MHz");
    int ps = -1;
    if (nv.Pstate && ok(nv.Pstate(d, &ps)) && ps >= 0 && ps < 32) add("P" + std::to_string(ps));
    nvmlUtilization_t u{};
    if (nv.Util && ok(nv.Util(d, &u))) add("load " + std::to_string(u.gpu) + "%");
    if (nv.Fan && ok(nv.Fan(d, &v))) add("fan " + std::to_string(v) + "%");
    unsigned int gen = 0, wid = 0, mg = 0, mw = 0;
    if (nv.LinkGen && nv.LinkWidth && ok(nv.LinkGen(d, &gen)) && ok(nv.LinkWidth(d, &wid))) {
        std::string l = "PCIe Gen" + std::to_string(gen) + " x" + std::to_string(wid);
        if (nv.MaxLinkGen && nv.MaxLinkWidth && ok(nv.MaxLinkGen(d, &mg)) && ok(nv.MaxLinkWidth(d, &mw)) && (mg != gen || mw != wid))
            l += " (card Gen" + std::to_string(mg) + " x" + std::to_string(mw) + ")";
        add(l);
    }
    if (lost) return "the driver has lost the card (fell off the bus): its riser, PCIe power cables or the power supply, or the card itself";
    // what slows it now, and what that points to
    std::string why;
    unsigned long long rs = 0;
    if (nv.Reasons && ok(nv.Reasons(d, &rs))) {
        std::string by;
        auto r1 = [&](unsigned long long bit, const char *name) { if (rs & bit) by += (by.empty() ? "" : ", ") + std::string(name); };
        r1(0x4, "its power limit");
        r1(0x20, "its temperature limit");
        r1(0x8, "a hardware slowdown");
        r1(0x40, "hardware overheating");
        r1(0x80, "a power brake (its power supply signalled)");
        if (!by.empty()) add("slowed by " + by);
    }
    {
        std::lock_guard<std::mutex> l(xid_m);
        for (auto &x : xid_last)
            if (x.first == pci_id(g) && now_s() - x.second.second < 1800) {
                const std::string m = xid_meaning(x.second.first);
                add("last Xid " + std::to_string(x.second.first) + (m.empty() ? "" : " (" + m + ")") + " " + std::to_string((int)(now_s() - x.second.second)) + " s ago");
                if (!m.empty()) why = "Xid " + std::to_string(x.second.first) + ", " + m;
            }
    }
    // the strongest sign first: the driver's own error, then what the card's hardware signalled
    if (why.empty() && (rs & 0x80)) why = "the power brake: its power (the PCIe power cables, the power supply)";
    if (why.empty() && (rs & 0x40)) why = "it overheated: its cooling";
    if (why.empty() && (rs & 0x8)) why = "the hardware slowdown: its power or cooling";
    // its load is no sign: the driver's sample may still hold the launches before the hang
    if (why.empty()) return s + ". Nothing here names the cause: the card itself, its power, riser or clocks (another slot and cable tell which)";
    return s + ". Points to " + why;
}

std::shared_ptr<Sensor> nvml_sensor(const GpuInfo &g) {
    if (!is_nvidia_card(g) || !nv_starting) return nullptr;
    auto s = std::make_shared<Sensor>();
    const std::string id = pci_id(g);
    std::thread([s, id] {
        while (!nv_ok) { if (nv_none || s.use_count() == 1) return; sleep_ms(200); }
        nvmlDevice_t d = nullptr;
        {
            std::lock_guard<std::mutex> l(xid_m);
            for (auto &h : handles) if (h.first == id) d = h.second;
        }
        if (!d) return;
        for (; s.use_count() > 1; sleep_ms(2000)) {
            if (s->paused) continue;
            unsigned int t = 0, p = 0;
            unsigned long long rs = 0;
            const bool tOk = nv.Temperature && nv.Temperature(d, 0, &t) == NVML_SUCCESS, pOk = nv.Power && nv.Power(d, &p) == NVML_SUCCESS;
            s->temp = tOk ? (int)t : -1;
            s->watts = pOk ? (int)((p + 500) / 1000) : -1;
            s->hot = nv.Reasons && nv.Reasons(d, &rs) == NVML_SUCCESS && (rs & 0x60);
            s->at = now_s();
        }
    }).detach();
    return s;
}

void nvml_state(const GpuInfo &g, double timeout_s, std::function<void(const std::string &)> done) {
    if (!is_nvidia_card(g) || !nv_starting || nv_none) return;
    if (!nv_ok) { done("NVML is not ready (still starting, or blocked by a card in a bad state)"); return; }
    // NVML on a hung card may block too: asked on a thread of its own; told the one that comes first, its answer or none
    struct Shared { std::mutex m; bool told = false; };
    auto sh = std::make_shared<Shared>();
    auto tell = [sh, done](const std::string &t) {
        {
            std::lock_guard<std::mutex> l(sh->m);
            if (sh->told) return;
            sh->told = true;
        }
        done(t);
    };
    const GpuInfo gc = g;
    std::thread([gc, tell] { tell(state_of(gc)); }).detach();
    std::thread([timeout_s, tell] {
        sleep_ms((int)(timeout_s * 1000));
        tell("NVML gave no answer about it in " + std::to_string((int)timeout_s) + " s (the driver may be stuck on it)");
    }).detach();
}

#endif
