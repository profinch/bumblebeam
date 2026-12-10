#include "secp.hpp"
#include <string.h>

typedef unsigned __int128 u128;

// ---------------------------------------------------------------- U256

bool U256::operator<(const U256 &o) const {
    for (int i = 3; i >= 0; i--)
        if (v[i] != o.v[i]) return v[i] < o.v[i];
    return false;
}
U256 U256::add(uint64_t x) const { return add(from_u64(x)); }
U256 U256::add(const U256 &o) const {
    U256 r;
    u128 c = 0;
    for (int i = 0; i < 4; i++) { c += (u128)v[i] + o.v[i]; r.v[i] = (uint64_t)c; c >>= 64; }
    return r;
}
U256 U256::sub(const U256 &o) const {
    U256 r;
    uint64_t borrow = 0;
    for (int i = 0; i < 4; i++) {
        u128 d = (u128)v[i] - o.v[i] - borrow;
        r.v[i] = (uint64_t)d;
        borrow = (uint64_t)(d >> 64) ? 1 : 0;
    }
    return r;
}
uint64_t U256::sub_u64(const U256 &lo, bool *fits) const {
    U256 d = sub(lo);
    if (fits) *fits = !(*this < lo) && !(d.v[1] | d.v[2] | d.v[3]);
    return d.v[0];
}
int U256::bits() const {
    for (int i = 255; i >= 0; i--)
        if (bit(i)) return i + 1;
    return 0;
}
static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
bool U256::parse_hex(const std::string &s0, U256 &out) {
    std::string s = s0;
    if (s.size() >= 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) s = s.substr(2);
    if (s.empty() || s.size() > 64) return false;
    U256 r;
    for (char c : s) {
        int d = hexval(c);
        if (d < 0) return false;
        for (int i = 3; i > 0; i--) r.v[i] = (r.v[i] << 4) | (r.v[i - 1] >> 60);
        r.v[0] = (r.v[0] << 4) | (uint64_t)d;
    }
    out = r;
    return true;
}
std::string U256::hex64() const {
    static const char *H = "0123456789abcdef";
    std::string s(64, '0');
    for (int i = 0; i < 64; i++) s[63 - i] = H[(v[i / 16] >> (4 * (i % 16))) & 15];
    return s;
}
std::string U256::hex() const {
    std::string s = hex64();
    size_t i = s.find_first_not_of('0');
    return "0x" + (i == std::string::npos ? std::string("0") : s.substr(i));
}
void U256::to_be(uint8_t out[32]) const {
    for (int i = 0; i < 32; i++) out[31 - i] = (uint8_t)(v[i / 8] >> (8 * (i % 8)));
}
U256 U256::from_be(const uint8_t in[32]) {
    U256 r;
    for (int i = 0; i < 32; i++) r.v[i / 8] |= (uint64_t)in[31 - i] << (8 * (i % 8));
    return r;
}
void U256::words32(uint32_t w[8]) const {
    for (int i = 0; i < 8; i++) w[i] = (uint32_t)(v[i / 2] >> (32 * (i % 2)));
}

// ---------------------------------------------------------------- field mod p

static const U256 P = {{0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL}};
static const uint64_t C = 0x1000003D1ULL;   // 2^256 mod p

static U256 fadd(const U256 &a, const U256 &b) {
    U256 r;
    u128 c = 0;
    for (int i = 0; i < 4; i++) { c += (u128)a.v[i] + b.v[i]; r.v[i] = (uint64_t)c; c >>= 64; }
    if (c || !(r < P)) r = r.sub(P);        // a + b < 2p: once; with a carry the wrap makes it right
    return r;
}
static U256 fsub(const U256 &a, const U256 &b) {
    U256 r = a.sub(b);
    if (a < b) r = r.add(P);
    return r;
}
static U256 fmul(const U256 &a, const U256 &b) {
    uint64_t t[8] = {0};
    for (int i = 0; i < 4; i++) {
        u128 c = 0;
        for (int j = 0; j < 4; j++) {
            c += (u128)a.v[i] * b.v[j] + t[i + j];
            t[i + j] = (uint64_t)c;
            c >>= 64;
        }
        t[i + 4] = (uint64_t)c;
    }
    U256 r;
    u128 c = 0;
    for (int i = 0; i < 4; i++) { c += (u128)t[4 + i] * C + t[i]; r.v[i] = (uint64_t)c; c >>= 64; }
    // top < 2^34: fold once more; a carry out of that is worth C again and cannot carry
    uint64_t top = (uint64_t)c;
    c = (u128)top * C;
    for (int i = 0; i < 4; i++) { c += r.v[i]; r.v[i] = (uint64_t)c; c >>= 64; }
    if (c) {
        c = C;
        for (int i = 0; i < 4; i++) { c += r.v[i]; r.v[i] = (uint64_t)c; c >>= 64; }
    }
    if (!(r < P)) r = r.sub(P);
    return r;
}
static U256 fpow(const U256 &a, const U256 &e) {
    U256 r = U256::from_u64(1);
    for (int i = e.bits() - 1; i >= 0; i--) {
        r = fmul(r, r);
        if (e.bit(i)) r = fmul(r, a);
    }
    return r;
}
static U256 finv(const U256 &a) { return fpow(a, P.sub(U256::from_u64(2))); }

// ---------------------------------------------------------------- points

namespace {
struct Jac { U256 X, Y, Z; bool inf = true; };

Jac to_jac(const Affine &a) {
    Jac j;
    if (a.inf) return j;
    j.X = a.x; j.Y = a.y; j.Z = U256::from_u64(1); j.inf = false;
    return j;
}
Affine to_aff(const Jac &j) {
    Affine a;
    if (j.inf) { a.inf = true; return a; }
    U256 zi = finv(j.Z), zi2 = fmul(zi, zi);
    a.x = fmul(j.X, zi2);
    a.y = fmul(j.Y, fmul(zi2, zi));
    a.inf = false;
    return a;
}
Jac dbl(const Jac &p) {
    if (p.inf || p.Y.is_zero()) return Jac();
    U256 A = fmul(p.X, p.X), B = fmul(p.Y, p.Y), Cc = fmul(B, B);
    U256 t = fadd(p.X, B);
    U256 D = fsub(fsub(fmul(t, t), A), Cc);
    D = fadd(D, D);
    U256 E = fadd(fadd(A, A), A), F = fmul(E, E);
    Jac r;
    r.X = fsub(F, fadd(D, D));
    U256 c8 = fadd(Cc, Cc); c8 = fadd(c8, c8); c8 = fadd(c8, c8);
    r.Y = fsub(fmul(E, fsub(D, r.X)), c8);
    r.Z = fmul(fadd(p.Y, p.Y), p.Z);
    r.inf = false;
    return r;
}
Jac jadd(const Jac &p, const Jac &q) {
    if (p.inf) return q;
    if (q.inf) return p;
    U256 z1z1 = fmul(p.Z, p.Z), z2z2 = fmul(q.Z, q.Z);
    U256 u1 = fmul(p.X, z2z2), u2 = fmul(q.X, z1z1);
    U256 s1 = fmul(p.Y, fmul(q.Z, z2z2)), s2 = fmul(q.Y, fmul(p.Z, z1z1));
    if (u1 == u2) return s1 == s2 ? dbl(p) : Jac();
    U256 h = fsub(u2, u1), r = fsub(s2, s1);
    U256 hh = fmul(h, h), hhh = fmul(h, hh), v = fmul(u1, hh);
    Jac o;
    o.X = fsub(fsub(fmul(r, r), hhh), fadd(v, v));
    o.Y = fsub(fmul(r, fsub(v, o.X)), fmul(s1, hhh));
    o.Z = fmul(fmul(p.Z, q.Z), h);
    o.inf = false;
    return o;
}
}  // namespace

namespace secp {
Affine G() {
    Affine g;
    U256::parse_hex("79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798", g.x);
    U256::parse_hex("483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8", g.y);
    g.inf = false;
    return g;
}
Affine mul_g(const U256 &k) {
    Jac acc, g = to_jac(G());
    for (int i = k.bits() - 1; i >= 0; i--) {
        acc = dbl(acc);
        if (k.bit(i)) acc = jadd(acc, g);
    }
    return to_aff(acc);
}
Affine add(const Affine &a, const Affine &b) { return to_aff(jadd(to_jac(a), to_jac(b))); }
H160 hash160_of(const Affine &p) {
    uint8_t ser[33], h[32];
    ser[0] = 2 + (uint8_t)(p.y.v[0] & 1);
    p.x.to_be(ser + 1);
    sha256(ser, 33, h);
    H160 out;
    ripemd160(h, 32, out.data());
    return out;
}
H160 hash160_of_key(const U256 &k) { return hash160_of(mul_g(k)); }
}  // namespace secp

// ---------------------------------------------------------------- SHA-256

static const uint32_t K256[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
static inline uint32_t ror32(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }
static void sha256_compress(uint32_t s[8], const uint8_t *blk) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)blk[4 * i] << 24 | (uint32_t)blk[4 * i + 1] << 16 | (uint32_t)blk[4 * i + 2] << 8 | blk[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ror32(w[i - 15], 7) ^ ror32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = ror32(w[i - 2], 17) ^ ror32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = s[0], b = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
    for (int i = 0; i < 64; i++) {
        uint32_t t1 = h + (ror32(e, 6) ^ ror32(e, 11) ^ ror32(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i];
        uint32_t t2 = (ror32(a, 2) ^ ror32(a, 13) ^ ror32(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
        h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    s[0] += a; s[1] += b; s[2] += c; s[3] += d; s[4] += e; s[5] += f; s[6] += g; s[7] += h;
}
void sha256(const uint8_t *in, size_t len, uint8_t out[32]) {
    uint32_t s[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    size_t n = len;
    while (n >= 64) { sha256_compress(s, in); in += 64; n -= 64; }
    uint8_t blk[128] = {0};
    memcpy(blk, in, n);
    blk[n] = 0x80;
    size_t tot = n + 9 <= 64 ? 64 : 128;
    uint64_t bitlen = (uint64_t)len * 8;
    for (int i = 0; i < 8; i++) blk[tot - 1 - i] = (uint8_t)(bitlen >> (8 * i));
    sha256_compress(s, blk);
    if (tot == 128) sha256_compress(s, blk + 64);
    for (int i = 0; i < 8; i++) { out[4 * i] = s[i] >> 24; out[4 * i + 1] = s[i] >> 16; out[4 * i + 2] = s[i] >> 8; out[4 * i + 3] = s[i]; }
}

// ---------------------------------------------------------------- RIPEMD-160 (table-driven, unlike the GPU's)

static const uint8_t RL[80] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
                               3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12, 1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
                               4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13};
static const uint8_t RR[80] = {5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12, 6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
                               15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13, 8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
                               12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11};
static const uint8_t SL[80] = {11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8, 7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
                               11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5, 11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
                               9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6};
static const uint8_t SR[80] = {8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6, 9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
                               9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5, 15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
                               8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11};
static inline uint32_t rol32(uint32_t x, int n) { return (x << n) | (x >> (32 - n)); }
static uint32_t rf(int j, uint32_t x, uint32_t y, uint32_t z) {
    switch (j / 16) {
        case 0: return x ^ y ^ z;
        case 1: return (x & y) | (~x & z);
        case 2: return (x | ~y) ^ z;
        case 3: return (x & z) | (y & ~z);
        default: return x ^ (y | ~z);
    }
}
static void ripemd_compress(uint32_t h[5], const uint8_t *blk) {
    static const uint32_t KL[5] = {0, 0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xA953FD4E};
    static const uint32_t KR[5] = {0x50A28BE6, 0x5C4DD124, 0x6D703EF3, 0x7A6D76E9, 0};
    uint32_t X[16];
    for (int i = 0; i < 16; i++) X[i] = (uint32_t)blk[4 * i] | (uint32_t)blk[4 * i + 1] << 8 | (uint32_t)blk[4 * i + 2] << 16 | (uint32_t)blk[4 * i + 3] << 24;
    uint32_t al = h[0], bl = h[1], cl = h[2], dl = h[3], el = h[4];
    uint32_t ar = al, br = bl, cr = cl, dr = dl, er = el;
    for (int j = 0; j < 80; j++) {
        uint32_t t = rol32(al + rf(j, bl, cl, dl) + X[RL[j]] + KL[j / 16], SL[j]) + el;
        al = el; el = dl; dl = rol32(cl, 10); cl = bl; bl = t;
        t = rol32(ar + rf(79 - j, br, cr, dr) + X[RR[j]] + KR[j / 16], SR[j]) + er;
        ar = er; er = dr; dr = rol32(cr, 10); cr = br; br = t;
    }
    uint32_t t = h[1] + cl + dr;
    h[1] = h[2] + dl + er; h[2] = h[3] + el + ar; h[3] = h[4] + al + br; h[4] = h[0] + bl + cr; h[0] = t;
}
void ripemd160(const uint8_t *in, size_t len, uint8_t out[20]) {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    size_t n = len;
    while (n >= 64) { ripemd_compress(h, in); in += 64; n -= 64; }
    uint8_t blk[128] = {0};
    memcpy(blk, in, n);
    blk[n] = 0x80;
    size_t tot = n + 9 <= 64 ? 64 : 128;
    uint64_t bitlen = (uint64_t)len * 8;
    for (int i = 0; i < 8; i++) blk[tot - 8 + i] = (uint8_t)(bitlen >> (8 * i));
    ripemd_compress(h, blk);
    if (tot == 128) ripemd_compress(h, blk + 64);
    for (int i = 0; i < 20; i++) out[i] = (uint8_t)(h[i / 4] >> (8 * (i % 4)));
}

// ---------------------------------------------------------------- HMAC / HKDF

void hmac_sha256(const uint8_t *key, size_t klen, const uint8_t *msg, size_t mlen, uint8_t out[32]) {
    uint8_t k[64] = {0};
    if (klen > 64) sha256(key, klen, k); else memcpy(k, key, klen);
    std::vector<uint8_t> in(64 + mlen);
    for (int i = 0; i < 64; i++) in[i] = k[i] ^ 0x36;
    memcpy(in.data() + 64, msg, mlen);
    uint8_t ih[32];
    sha256(in.data(), in.size(), ih);
    uint8_t o[96];
    for (int i = 0; i < 64; i++) o[i] = k[i] ^ 0x5c;
    memcpy(o + 64, ih, 32);
    sha256(o, 96, out);
}
void hkdf32(const uint8_t *salt, size_t slen, const uint8_t *ikm, size_t ilen, const std::string &info, uint8_t out[32]) {
    uint8_t prk[32];
    hmac_sha256(salt, slen, ikm, ilen, prk);
    std::vector<uint8_t> m(info.begin(), info.end());
    m.push_back(1);
    hmac_sha256(prk, 32, m.data(), m.size(), out);
}

// ---------------------------------------------------------------- encodings

static const char *B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

std::string base58check(const std::vector<uint8_t> &payload) {
    std::vector<uint8_t> d = payload;
    uint8_t h1[32], h2[32];
    sha256(d.data(), d.size(), h1);
    sha256(h1, 32, h2);
    d.insert(d.end(), h2, h2 + 4);
    std::vector<uint8_t> digits;                 // base 58, little-endian
    for (uint8_t byte : d) {
        int carry = byte;
        for (auto &x : digits) { carry += x * 256; x = carry % 58; carry /= 58; }
        while (carry) { digits.push_back(carry % 58); carry /= 58; }
    }
    std::string s;
    for (uint8_t byte : d) { if (byte) break; s += '1'; }
    for (auto it = digits.rbegin(); it != digits.rend(); ++it) s += B58[*it];
    return s;
}
bool base58check_decode(const std::string &s, std::vector<uint8_t> &payload) {
    std::vector<uint8_t> bytes;                  // base 256, little-endian
    for (char c : s) {
        const char *p = strchr(B58, c);
        if (!p || !c) return false;
        int carry = (int)(p - B58);
        for (auto &x : bytes) { carry += x * 58; x = carry & 0xff; carry >>= 8; }
        while (carry) { bytes.push_back(carry & 0xff); carry >>= 8; }
    }
    std::vector<uint8_t> d;
    for (char c : s) { if (c != '1') break; d.push_back(0); }
    d.insert(d.end(), bytes.rbegin(), bytes.rend());
    if (d.size() < 5) return false;
    uint8_t h1[32], h2[32];
    sha256(d.data(), d.size() - 4, h1);
    sha256(h1, 32, h2);
    if (memcmp(h2, d.data() + d.size() - 4, 4)) return false;
    payload.assign(d.begin(), d.end() - 4);
    return true;
}
bool p2pkh_hash160(const std::string &address, H160 &out) {
    std::vector<uint8_t> p;
    if (!base58check_decode(address, p) || p.size() != 21 || p[0] != 0x00) return false;
    memcpy(out.data(), p.data() + 1, 20);
    return true;
}
std::string p2pkh_address(const H160 &h) {
    std::vector<uint8_t> p(1, 0x00);
    p.insert(p.end(), h.begin(), h.end());
    return base58check(p);
}
static uint32_t bech32_polymod(const std::vector<uint8_t> &v) {
    static const uint32_t G[5] = {0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3};
    uint32_t c = 1;
    for (uint8_t x : v) {
        const uint32_t top = c >> 25;
        c = ((c & 0x1ffffff) << 5) ^ x;
        for (int i = 0; i < 5; i++) if ((top >> i) & 1) c ^= G[i];
    }
    return c;
}
bool btc_address_ok(const std::string &a, std::string &why) {
    if (a.empty()) { why = "empty"; return false; }
    if (a[0] == '1' || a[0] == '3') {
        std::vector<uint8_t> p;
        if (!base58check_decode(a, p)) { why = "its checksum does not match (a typo?)"; return false; }
        if (p.size() != 21 || p[0] != (a[0] == '1' ? 0x00 : 0x05)) { why = "not a Bitcoin mainnet address"; return false; }
        return true;
    }
    std::string s = a;
    bool lower = false, upper = false;
    for (char &c : s) {
        if (c >= 'a' && c <= 'z') lower = true;
        if (c >= 'A' && c <= 'Z') { upper = true; c = (char)(c - 'A' + 'a'); }
    }
    if (s.compare(0, 3, "bc1") != 0) { why = "a Bitcoin address starts with 1, 3 or bc1"; return false; }
    if (lower && upper) { why = "mixed upper and lower case"; return false; }
    if (s.size() < 14 || s.size() > 90) { why = "wrong length"; return false; }
    static const char *CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    std::vector<uint8_t> v = {3, 3, 0, 2, 3};                  // "bc" expanded: high bits, 0, low bits
    std::vector<uint8_t> d;
    for (size_t i = 3; i < s.size(); i++) {
        const char *p = strchr(CS, s[i]);
        if (!p || !s[i]) { why = "a character a bc1 address cannot have ('" + std::string(1, a[i]) + "')"; return false; }
        d.push_back((uint8_t)(p - CS));
    }
    if (d.size() < 7) { why = "too short"; return false; }
    v.insert(v.end(), d.begin(), d.end());
    const uint32_t pm = bech32_polymod(v);
    const int ver = d[0];
    if (ver > 16) { why = "unknown witness version"; return false; }
    if (pm != (ver == 0 ? 1u : 0x2bc830a3u)) { why = "its checksum does not match (a typo?)"; return false; }
    // the program: 5-bit groups to bytes, no leftover bits beyond padding
    std::vector<uint8_t> prog;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 1; i + 6 < d.size(); i++) {
        acc = (acc << 5) | d[i];
        bits += 5;
        if (bits >= 8) { bits -= 8; prog.push_back((uint8_t)(acc >> bits)); }
    }
    if (bits >= 5 || (acc & ((1u << bits) - 1))) { why = "bad padding"; return false; }
    if (prog.size() < 2 || prog.size() > 40 || (ver == 0 && prog.size() != 20 && prog.size() != 32)) { why = "wrong length"; return false; }
    return true;
}

std::string wif_compressed(const U256 &k) {
    std::vector<uint8_t> p(34);
    p[0] = 0x80;
    k.to_be(p.data() + 1);
    p[33] = 1;
    return base58check(p);
}
std::string hex(const uint8_t *b, size_t n) {
    static const char *H = "0123456789abcdef";
    std::string s;
    for (size_t i = 0; i < n; i++) { s += H[b[i] >> 4]; s += H[b[i] & 15]; }
    return s;
}
bool unhex(const std::string &s, std::vector<uint8_t> &out) {
    if (s.size() % 2) return false;
    out.clear();
    for (size_t i = 0; i < s.size(); i += 2) {
        int a = hexval(s[i]), b = hexval(s[i + 1]);
        if (a < 0 || b < 0) return false;
        out.push_back((uint8_t)(a * 16 + b));
    }
    return true;
}
static const char *B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
std::string b64(const uint8_t *b, size_t n) {
    std::string s;
    for (size_t i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)b[i] << 16 | (i + 1 < n ? (uint32_t)b[i + 1] << 8 : 0) | (i + 2 < n ? b[i + 2] : 0);
        s += B64[v >> 18]; s += B64[(v >> 12) & 63];
        s += i + 1 < n ? B64[(v >> 6) & 63] : '=';
        s += i + 2 < n ? B64[v & 63] : '=';
    }
    return s;
}
bool unb64(const std::string &s, std::vector<uint8_t> &out) {
    out.clear();
    uint32_t v = 0;
    int bits = 0;
    for (char c : s) {
        if (c == '=') break;
        const char *p = strchr(B64, c);
        if (!p || !c) return false;
        v = (v << 6) | (uint32_t)(p - B64);
        bits += 6;
        if (bits >= 8) { bits -= 8; out.push_back((uint8_t)(v >> bits)); }
    }
    return true;
}
