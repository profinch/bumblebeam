// BPRX on the host against the spec's test vector (BPRX-CLIENTS.md section 5): puzzle #26, origin 00 01 .. 1f,
// prefix baa, the block of chunks 0..3. The chunks are counted here by the host's own reference arithmetic, key after
// key, which is also what the devices' accumulators are compared with. make bprx-test
#include <stdio.h>
#include <string.h>
#include <string>
#include "../host/bprx.hpp"
#include "../host/secp.hpp"

static int fails = 0;
static void expect(bool ok, const std::string &what) {
    printf("%s  %s\n", ok ? "ok  " : "FAIL", what.c_str());
    if (!ok) fails++;
}

static std::string hexb(const uint8_t *b, size_t n) {
    static const char d[] = "0123456789abcdef";
    std::string s;
    for (size_t i = 0; i < n; i++) { s += d[b[i] >> 4]; s += d[b[i] & 15]; }
    return s;
}

int main() {
    // LEB128
    {
        std::vector<uint8_t> v;
        bprx::leb128(0, v); bprx::leb128(26, v); bprx::leb128(127, v); bprx::leb128(128, v); bprx::leb128(300, v);
        bprx::leb128(1ULL << 54, v);
        expect(hexb(v.data(), v.size()) == "001a7f8001ac02" "8080808080808020", "leb128 " + hexb(v.data(), v.size()));
    }
    bprx::Spec s;
    s.on = true;
    s.N = 26;
    for (int i = 0; i < 32; i++) s.origin[i] = (uint8_t)i;
    s.prefix = 0xbaa;
    s.nodeBits = 18;
    s.nodes = 1;
    s.j0 = 0;
    // the reference count: keys 2^25 .. 2^25 + 2^18 - 1, each hash160 by the host
    bprx::Acc acc;
    acc.prefix = s.prefix;
    acc.w.assign(6 * 4, 0);
    U256 k = U256::from_u64(1ULL << 25);
    Affine P = secp::mul_g(k), G = secp::G();
    for (uint64_t i = 0; i < (1ULL << 18); i++) {
        const H160 h = secp::hash160_of(P);
        const uint32_t top = ((uint32_t)h[0] << 4) | (h[1] >> 4);
        if (top == s.prefix) {
            uint32_t *a = &acc.w[6 * (i >> 16)];
            a[0]++;
            for (int w = 0; w < 5; w++) {
                uint32_t x;
                memcpy(&x, h.data() + 4 * w, 4);       // little-endian host: word w = bytes 4w..4w+3
                a[1 + w] ^= x;
            }
        }
        P = secp::add(P, G);
    }
    expect(acc.w[0] == 11 && acc.w[6] == 22 && acc.w[12] == 18 && acc.w[18] == 20,
           "counts " + std::to_string(acc.w[0]) + " " + std::to_string(acc.w[6]) + " " + std::to_string(acc.w[12]) + " " + std::to_string(acc.w[18]));
    uint8_t x0[20];
    memcpy(x0, &acc.w[1], 20);
    expect(hexb(x0, 20) == "baaca7881eb93ac5d974653f7fd659fc1363d3a3", "chunk 0 x " + hexb(x0, 20));
    const bprx::Hash l0 = bprx::leaf(s, 0, &acc.w[0]);
    expect(bprx::hex(l0) == "ed19cb3b371011cc40747ecbbe1edc03f12f3fa802033c992cbd56d238118180", "leaf 0 " + bprx::hex(l0));
    const std::vector<bprx::Hash> nd = bprx::nodes(s, acc);
    expect(nd.size() == 1 && bprx::hex(nd[0]) == "620df16fc25e6b88817c55a2f80b26b6164c7148a8656a6653d522d95720434e", "block node " + bprx::hex(nd[0]));
    const std::vector<bprx::Hash> p2 = bprx::path(s, acc, 0, 2);
    expect(p2.size() == 2 && bprx::hex(p2[0]) == "6b1db6fd6fe96b73049461e30ba74ededbc8bfa4327f6282d94a489c4e69ac87" &&
               bprx::hex(p2[1]) == "e9197d6e0d6d090a686d1c8c90450c22453381123e6951015d716de4b8010f3c",
           "path of pick 2");
    {
        const std::vector<std::vector<bprx::Hash>> ps = bprx::paths(s, acc, 0, {2, 0, 3});
        expect(ps.size() == 3 && ps[0] == p2 && ps[1] == bprx::path(s, acc, 0, 0) && ps[2] == bprx::path(s, acc, 0, 3), "paths of several picks from one tree");
    }
    printf("%s\n", fails ? "BPRX TEST FAILED" : "all BPRX checks passed");
    return fails ? 1 : 0;
}
