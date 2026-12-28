// BPRX leaves and Merkle nodes (see bprx.hpp)
#include "bprx.hpp"
#include <string.h>
#include <stdexcept>
#include "secp.hpp"

namespace bprx {

void leb128(uint64_t v, std::vector<uint8_t> &out) {
    do {
        uint8_t b = v & 0x7f;
        v >>= 7;
        if (v) b |= 0x80;
        out.push_back(b);
    } while (v);
}

// sha256("BPRX/leaf" || origin || var N || var j || u32 n (big-endian) || x)
Hash leaf(const Spec &s, uint64_t j, const uint32_t *acc6) {
    std::vector<uint8_t> m;
    m.reserve(80);
    static const char tag[] = "BPRX/leaf";
    m.insert(m.end(), tag, tag + 9);
    m.insert(m.end(), s.origin, s.origin + 32);
    leb128((uint64_t)s.N, m);
    leb128(j, m);
    const uint32_t n = acc6[0];
    m.push_back((uint8_t)(n >> 24)); m.push_back((uint8_t)(n >> 16)); m.push_back((uint8_t)(n >> 8)); m.push_back((uint8_t)n);
    for (int k = 0; k < 5; k++) {
        const uint32_t w = acc6[1 + k];
        m.push_back((uint8_t)w); m.push_back((uint8_t)(w >> 8)); m.push_back((uint8_t)(w >> 16)); m.push_back((uint8_t)(w >> 24));
    }
    Hash h;
    sha256(m.data(), m.size(), h.data());
    return h;
}

static Hash node2(const Hash &l, const Hash &r) {
    uint8_t m[9 + 64];
    memcpy(m, "BPRX/node", 9);
    memcpy(m + 9, l.data(), 32);
    memcpy(m + 41, r.data(), 32);
    Hash h;
    sha256(m, sizeof m, h.data());
    return h;
}

// the levels of block b's tree: levels[0] its leaves, levels.back() its node alone
static std::vector<std::vector<Hash>> tree(const Spec &s, const Acc &acc, uint32_t b) {
    if (s.nodeBits < CHUNK_BITS || s.nodeBits > 40) throw std::runtime_error("bprx: block size");
    const uint64_t L = 1ULL << (s.nodeBits - CHUNK_BITS);
    if ((uint64_t)(b + 1) * L > acc.chunks()) throw std::runtime_error("bprx: accumulators shorter than the lease");
    std::vector<std::vector<Hash>> lv(1);
    lv[0].resize(L);
    for (uint64_t i = 0; i < L; i++) {
        const uint64_t local = (uint64_t)b * L + i;
        lv[0][i] = leaf(s, s.j0 + local, &acc.w[6 * local]);
    }
    while (lv.back().size() > 1) {
        const std::vector<Hash> &d = lv.back();
        std::vector<Hash> up(d.size() / 2);
        for (size_t i = 0; i < up.size(); i++) up[i] = node2(d[2 * i], d[2 * i + 1]);
        lv.push_back(std::move(up));
    }
    return lv;
}

std::vector<Hash> nodes(const Spec &s, const Acc &acc, const std::function<bool()> &stop) {
    std::vector<Hash> out;
    for (uint32_t b = 0; b < s.nodes; b++) {
        if (stop && stop()) return {};
        out.push_back(tree(s, acc, b).back()[0]);
    }
    return out;
}

std::vector<Hash> path(const Spec &s, const Acc &acc, uint32_t block, uint64_t pick) {
    const std::vector<std::vector<Hash>> lv = tree(s, acc, block);
    if (pick >= lv[0].size()) throw std::runtime_error("bprx: pick outside the block");
    std::vector<Hash> out;
    uint64_t i = pick;
    for (size_t h = 0; h + 1 < lv.size(); h++) {
        out.push_back(lv[h][i ^ 1]);
        i >>= 1;
    }
    return out;
}

std::vector<std::vector<Hash>> paths(const Spec &s, const Acc &acc, uint32_t block, const std::vector<uint64_t> &picks) {
    const std::vector<std::vector<Hash>> lv = tree(s, acc, block);
    std::vector<std::vector<Hash>> out;
    for (uint64_t pick : picks) {
        if (pick >= lv[0].size()) throw std::runtime_error("bprx: pick outside the block");
        std::vector<Hash> p;
        uint64_t i = pick;
        for (size_t h = 0; h + 1 < lv.size(); h++) { p.push_back(lv[h][i ^ 1]); i >>= 1; }
        out.push_back(std::move(p));
    }
    return out;
}

std::string hex(const Hash &h) {
    static const char d[] = "0123456789abcdef";
    std::string s(64, '0');
    for (int i = 0; i < 32; i++) { s[2 * i] = d[h[i] >> 4]; s[2 * i + 1] = d[h[i] & 15]; }
    return s;
}

}  // namespace bprx
