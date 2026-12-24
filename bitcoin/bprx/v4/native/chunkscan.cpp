// chunkscan: the BPRX v4 (draft 4.4) chunk search on the processor. For each chunk of 2^16 keys it finds the
// candidates (keys whose hash160 of the compressed public key starts with a 12-bit prefix) and prints the chunk's
// count and the XOR of their hash160s: the input of a leaf (BPRX.md 4.1). A reference for the prototype, not a fast
// engine: secp256k1 in 4 x 64-bit limbs, one field inversion per 256 keys (Montgomery's trick over 256 lanes),
// SHA-256 and RIPEMD-160 from OpenSSL.
//
//   chunkscan <first key, hex> <chunks> <prefix, 3 hex digits> [threads] [--list]
//   chunkscan <first key, hex> - <prefix, 3 hex digits> [threads]      chunk indexes (from the first key) on stdin
//
// prints one line per chunk, in order: "<chunk index from 0> <count> <xor, 40 hex>"; with --list also
// "c <chunk> <key offset in the chunk> <hash160>" for every candidate.
#include <openssl/sha.h>
#include <openssl/ripemd.h>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

typedef unsigned __int128 u128;
typedef uint64_t u64;

struct Fe { u64 v[4]; };                      // little-endian limbs, value < p
static const u64 P0 = 0xFFFFFFFEFFFFFC2FULL, P1 = ~0ULL, P2 = ~0ULL, P3 = ~0ULL;
static const u64 RC = 0x1000003D1ULL;          // 2^256 mod p

static inline bool geq_p(const Fe &a) {
    if (a.v[3] != P3 || a.v[2] != P2 || a.v[1] != P1) return false;
    return a.v[0] >= P0;
}
static inline void sub_p(Fe &a) {             // a -= p (a >= p)
    u128 t = (u128)a.v[0] - P0; a.v[0] = (u64)t; u64 b = (u64)(t >> 64) & 1;
    t = (u128)a.v[1] - P1 - b; a.v[1] = (u64)t; b = (u64)(t >> 64) & 1;
    t = (u128)a.v[2] - P2 - b; a.v[2] = (u64)t; b = (u64)(t >> 64) & 1;
    a.v[3] = a.v[3] - P3 - b;
}
static inline Fe fadd(const Fe &a, const Fe &b) {
    Fe r; u128 c = 0;
    for (int i = 0; i < 4; i++) { c += (u128)a.v[i] + b.v[i]; r.v[i] = (u64)c; c >>= 64; }
    if (c) { // r + 2^256 = r + RC (mod p)
        u128 t = (u128)r.v[0] + RC; r.v[0] = (u64)t; t >>= 64;
        for (int i = 1; i < 4 && t; i++) { t += r.v[i]; r.v[i] = (u64)t; t >>= 64; }
    }
    if (geq_p(r)) sub_p(r);
    return r;
}
static inline Fe fsub(const Fe &a, const Fe &b) {
    Fe r; u64 br = 0;
    for (int i = 0; i < 4; i++) { u128 t = (u128)a.v[i] - b.v[i] - br; r.v[i] = (u64)t; br = (u64)(t >> 64) & 1; }
    if (br) { // add p back
        u128 c = (u128)r.v[0] + P0; r.v[0] = (u64)c; c >>= 64;
        c += (u128)r.v[1] + P1; r.v[1] = (u64)c; c >>= 64;
        c += (u128)r.v[2] + P2; r.v[2] = (u64)c; c >>= 64;
        c += (u128)r.v[3] + P3; r.v[3] = (u64)c;
    }
    return r;
}
static inline Fe fmul(const Fe &a, const Fe &b) {
    u64 t[8] = {0};
    for (int i = 0; i < 4; i++) {
        u128 c = 0;
        for (int j = 0; j < 4; j++) { c += (u128)a.v[i] * b.v[j] + t[i + j]; t[i + j] = (u64)c; c >>= 64; }
        t[i + 4] = (u64)c;
    }
    // fold high 256 bits: lo + hi * RC
    u64 r[5]; u128 c = 0;
    for (int i = 0; i < 4; i++) { c += (u128)t[i + 4] * RC + t[i]; r[i] = (u64)c; c >>= 64; }
    r[4] = (u64)c;
    // fold r[4] * RC
    Fe o; c = (u128)r[4] * RC + r[0]; o.v[0] = (u64)c; c >>= 64;
    for (int i = 1; i < 4; i++) { c += r[i]; o.v[i] = (u64)c; c >>= 64; }
    if (c) { u128 d = (u128)o.v[0] + RC; o.v[0] = (u64)d; d >>= 64; for (int i = 1; i < 4 && d; i++) { d += o.v[i]; o.v[i] = (u64)d; d >>= 64; } }
    if (geq_p(o)) sub_p(o);
    return o;
}
static inline Fe fsqr(const Fe &a) { return fmul(a, a); }
static Fe finv(const Fe &a) {                 // a^(p-2)
    // p - 2 = FFFF...FFFE FFFFFC2D
    static const u64 e[4] = {0xFFFFFFFEFFFFFC2DULL, ~0ULL, ~0ULL, ~0ULL};
    Fe r = {{1, 0, 0, 0}};
    for (int i = 255; i >= 0; i--) {
        r = fsqr(r);
        if ((e[i / 64] >> (i % 64)) & 1) r = fmul(r, a);
    }
    return r;
}
static bool fis0(const Fe &a) { return !(a.v[0] | a.v[1] | a.v[2] | a.v[3]); }
static bool feq(const Fe &a, const Fe &b) { return !memcmp(a.v, b.v, 32); }

struct Pt { Fe x, y; bool inf; };
static Fe hexfe(const char *h) { Fe r = {{0, 0, 0, 0}}; for (int i = 0; i < 64; i++) { int c = h[i]; int d = c <= '9' ? c - '0' : (c | 32) - 'a' + 10; int bit = (63 - i) * 4; r.v[bit / 64] |= (u64)d << (bit % 64); } return r; }
static const Pt G = {hexfe("79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798"),
                     hexfe("483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8"), false};

static Pt padd(const Pt &a, const Pt &b) {
    if (a.inf) return b; if (b.inf) return a;
    Fe l;
    if (feq(a.x, b.x)) {
        if (!feq(a.y, b.y) || fis0(a.y)) return Pt{{{0}}, {{0}}, true};
        Fe x2 = fsqr(a.x), num = fadd(fadd(x2, x2), x2), den = fadd(a.y, a.y);
        l = fmul(num, finv(den));
    } else l = fmul(fsub(b.y, a.y), finv(fsub(b.x, a.x)));
    Pt r; r.inf = false;
    r.x = fsub(fsub(fsqr(l), a.x), b.x);
    r.y = fsub(fmul(l, fsub(a.x, r.x)), a.y);
    return r;
}
// k * G for k given as big-endian bytes (up to 32)
static Pt mulg(const uint8_t k[32]) {
    Pt r = {{{0}}, {{0}}, true}, q = G;
    for (int i = 255; i >= 0; i--) {
        r = padd(r, r);
        if ((k[31 - i / 8] >> (i % 8)) & 1) r = padd(r, q);
    }
    return r;
}
static void addk(uint8_t k[32], u128 add) {   // k += add (big-endian)
    u128 c = 0;
    for (int i = 31; i >= 0 && (add || c); i--) { c += k[i] + (u128)(uint8_t)add; add >>= 8; k[i] = (uint8_t)c; c >>= 8; }
}

static void h160(const Pt &p, uint8_t out[20]) {
    uint8_t pub[33]; pub[0] = (p.y.v[0] & 1) ? 3 : 2;
    for (int i = 0; i < 32; i++) pub[1 + i] = (uint8_t)(p.x.v[(31 - i) / 8] >> (((31 - i) % 8) * 8));
    uint8_t s[32]; SHA256(pub, 33, s); RIPEMD160(s, 32, out);
}

static const int CB = 16, LANES = 256, STEPS = (1 << CB) / LANES;

struct Acc { uint32_t n; uint8_t x[20]; };

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "usage: chunkscan <first key hex> <chunks> <prefix 3 hex> [threads] [--list]\n"); return 2; }
    uint8_t k0[32] = {0};
    { std::string h = argv[1]; if (h.size() > 64) return 2; h = std::string(64 - h.size(), '0') + h;
      for (int i = 0; i < 32; i++) k0[i] = (uint8_t)strtoul(h.substr(i * 2, 2).c_str(), 0, 16); }
    std::vector<u64> idx;
    if (!strcmp(argv[2], "-")) { unsigned long long v; while (scanf("%llu", &v) == 1) idx.push_back(v); }
    else { const u64 n = strtoull(argv[2], 0, 10); idx.resize(n); for (u64 i = 0; i < n; i++) idx[i] = i; }
    const u64 chunks = idx.size();
    const unsigned prefix = (unsigned)strtoul(argv[3], 0, 16) & 0xFFF;
    int threads = (int)std::thread::hardware_concurrency(); bool list = false;
    for (int i = 4; i < argc; i++) { if (!strcmp(argv[i], "--list")) list = true; else threads = atoi(argv[i]); }
    if (threads < 1) threads = 1;
    std::vector<Acc> acc(chunks);
    std::vector<std::vector<std::string>> lists(list ? chunks : 0);
    // lane step: 256 * G
    uint8_t ls[32] = {0}; addk(ls, STEPS); const Pt LSTEP = mulg(ls);
    std::atomic<u64> next{0};
    auto work = [&]() {
        std::vector<Pt> P(LANES); std::vector<Fe> d(LANES), pre(LANES);
        for (;;) {
            const u64 c = next.fetch_add(1); if (c >= chunks) break;
            uint8_t k[32]; memcpy(k, k0, 32); addk(k, (u128)idx[c] << CB);   // chunk indexes up to 2^64 (#71: 2^54)
            P[0] = mulg(k);
            for (int l = 1; l < LANES; l++) P[l] = padd(P[l - 1], LSTEP);   // lane l starts at k + l*STEPS
            Acc a; a.n = 0; memset(a.x, 0, 20);
            for (int t = 0; t < STEPS; t++) {
                for (int l = 0; l < LANES; l++) {
                    uint8_t h[20]; h160(P[l], h);
                    if ((((unsigned)h[0] << 4) | (h[1] >> 4)) == prefix) {
                        a.n++; for (int i = 0; i < 20; i++) a.x[i] ^= h[i];
                        if (list) { char b[64]; std::string s; for (int i = 0; i < 20; i++) { snprintf(b, 4, "%02x", h[i]); s += b; }
                            lists[c].push_back(std::to_string(l * STEPS + t) + " " + s); }
                    }
                }
                if (t == STEPS - 1) break;
                // P[l] += G for every lane, one inversion (no lane can hit x = Gx in a puzzle range of a few keys)
                for (int l = 0; l < LANES; l++) d[l] = fsub(G.x, P[l].x);
                pre[0] = d[0]; for (int l = 1; l < LANES; l++) pre[l] = fmul(pre[l - 1], d[l]);
                Fe inv = finv(pre[LANES - 1]);
                for (int l = LANES - 1; l >= 0; l--) {
                    Fe il = l ? fmul(inv, pre[l - 1]) : inv; if (l) inv = fmul(inv, d[l]);
                    Fe lam = fmul(fsub(G.y, P[l].y), il);
                    Fe x3 = fsub(fsub(fsqr(lam), P[l].x), G.x);
                    P[l].y = fsub(fmul(lam, fsub(P[l].x, x3)), P[l].y); P[l].x = x3;
                }
            }
            acc[c] = a;
        }
    };
    std::vector<std::thread> ts; for (int i = 0; i < threads; i++) ts.emplace_back(work); for (auto &t : ts) t.join();
    for (u64 c = 0; c < chunks; c++) {
        printf("%llu %u ", (unsigned long long)idx[c], acc[c].n); for (int i = 0; i < 20; i++) printf("%02x", acc[c].x[i]); printf("\n");
        if (list) for (auto &s : lists[c]) printf("c %llu %s\n", (unsigned long long)idx[c], s.c_str());
    }
    return 0;
}
