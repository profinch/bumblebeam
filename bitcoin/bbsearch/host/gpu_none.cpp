// A build without a card back end (Linux on ARM64, make linux-nogpu): the processor only.
#include "gpu.hpp"

std::vector<GpuInfo> gpu_list(std::string &why) {
    why = "this build searches on the processor only";
    return {};
}

std::unique_ptr<Gpu> new_card() { return nullptr; }
bool has_cards() { return false; }
