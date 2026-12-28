// BPRX fingerprints (bitcoin/puzzle/BPRX-CLIENTS.md on the pool's side): for every chunk of 2^16 keys from the
// puzzle's base, the count of the keys whose hash160 begins with the lease's 12-bit prefix and the XOR of their
// hash160s; a leaf per chunk and a Merkle node per block of the lease. Credit never depends on them: a lease without
// a usable "bprx", or a device that cannot count, sends none.
#pragma once
#include <functional>
#include <stdint.h>
#include <array>
#include <string>
#include <vector>

namespace bprx {

constexpr int CHUNK_BITS = 16;

// a lease's "bprx", checked against the lease (parse in pool.cpp)
struct Spec {
    bool on = false;
    int N = 0;                  // the puzzle
    uint8_t origin[32] = {0};
    uint32_t prefix = 0;        // the 12 bits, most significant first
    int nodeBits = 0;           // a block is 2^nodeBits keys
    uint32_t nodes = 0;         // blocks in the lease
    uint64_t j0 = 0;            // the lease's first chunk, counted from the puzzle's base
};

// The devices' accumulators: 6 words a chunk from the search's first key: the count, then the XOR of the hash160s as
// 5 little-endian words (word k holds the hash160's bytes 4k..4k+3)
struct Acc {
    uint32_t prefix = 0;
    std::vector<uint32_t> w;
    uint64_t chunks() const { return w.size() / 6; }
};

using Hash = std::array<uint8_t, 32>;

// the leaf of chunk j (absolute: from the puzzle's base) from its 6 accumulator words
Hash leaf(const Spec &s, uint64_t j, const uint32_t *acc6);
// the node of each block, in order (acc covers the lease: nodes * 2^(nodeBits-16) chunks)
// (~0.15 s a block of 2^33 keys on one thread); stop, asked between blocks: true gives none (empty)
std::vector<Hash> nodes(const Spec &s, const Acc &acc, const std::function<bool()> &stop = nullptr);
// the path from the leaf of chunk `pick` (0-based in block `block`) to the block's node: the sibling at each height,
// bottom up (nodeBits - 16 of them)
std::vector<Hash> path(const Spec &s, const Acc &acc, uint32_t block, uint64_t pick);
// the paths of several picks of one block, its tree built once
std::vector<std::vector<Hash>> paths(const Spec &s, const Acc &acc, uint32_t block, const std::vector<uint64_t> &picks);

std::string hex(const Hash &h);
// unsigned LEB128, minimal, appended to out
void leb128(uint64_t v, std::vector<uint8_t> &out);

}  // namespace bprx
