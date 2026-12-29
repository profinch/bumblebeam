// NVIDIA's management library (NVML, what nvidia-smi reads), opened at run time like the driver: what a card that hangs
// looks like to the driver, and the driver's Xid errors (Linux). The state is asked only when the watchdog finds a card
// hung, and for the live lines a card's temperature and power every 2 s; on Linux a thread waits for Xid errors (a wait of a second at a time, nothing polled).
#pragma once
#include <atomic>
#include <functional>
#include <memory>
#include <string>
#include <vector>
#include "gpu.hpp"

// loads NVML on a thread of its own (its start may block on a card in a bad state: the cards search meanwhile); with
// onXid (Linux, where the driver reports them) that thread then passes each Xid error of the cards listed to it (the
// card's index in `cards`). False: no NVIDIA card listed (or a Mac)
bool nvml_start(const std::vector<GpuInfo> &cards, std::function<void(size_t card, unsigned long long xid)> onXid);

// one line on what NVML says of an NVIDIA card now (temperature, power, clocks, what slows it, PCIe link, the last Xid)
// and what that points to, given to `done` from a thread of its own: NVML may block on a hung card too, so with no
// answer in timeout_s `done` is told that instead. Nothing (no call) for a processor, an AMD card or without NVML
void nvml_state(const GpuInfo &g, double timeout_s, std::function<void(const std::string &)> done);

// an NVIDIA card's temperature and power, read every 2 s by a thread of its own (NVML may block on a card in a bad
// state: `at` then stays behind). -1: not known. paused: not read (the card hangs: the watchdog asks nvml_state instead)
struct Sensor {
    std::atomic<int> temp{-1}, watts{-1};
    std::atomic<bool> hot{false};       // slowed by heat now
    std::atomic<double> at{0};          // when they were read (now_s)
    std::atomic<bool> paused{false};
};
// after nvml_start; the reading ends once nobody else holds the result. Null for a card NVML does not know
std::shared_ptr<Sensor> nvml_sensor(const GpuInfo &g);

// what an Xid error usually means (NVIDIA's list of the common ones), empty for one not listed
std::string xid_meaning(unsigned long long xid);
