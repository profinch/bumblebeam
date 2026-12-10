// Host reference: secp256k1 (Jacobian, plain double-and-add), SHA-256, RIPEMD-160, HMAC/HKDF-SHA256, base58check.
// Written apart from the GPU code (other limb size, other formulas) so that every GPU hit is re-derived independently.
// Slow and simple: a scalar multiplication is well under a millisecond, used per hit and per range, never per key.
#pragma once
#include <stdint.h>
#include <array>
#include <string>
#include <vector>

struct U256 {                      // little-endian 64-bit limbs
    uint64_t v[4] = {0, 0, 0, 0};
    static U256 from_u64(uint64_t x) { U256 r; r.v[0] = x; return r; }
    bool is_zero() const { return !(v[0] | v[1] | v[2] | v[3]); }
    bool operator==(const U256 &o) const { return v[0] == o.v[0] && v[1] == o.v[1] && v[2] == o.v[2] && v[3] == o.v[3]; }
    bool operator!=(const U256 &o) const { return !(*this == o); }
    bool operator<(const U256 &o) const;
    U256 add(uint64_t x) const;    // modulo 2^256
    U256 add(const U256 &o) const;
    U256 sub(const U256 &o) const;
    uint64_t sub_u64(const U256 &lo, bool *fits) const;   // this - lo as uint64 (fits: no larger than 2^64 - 1)
    int bits() const;
    bool bit(int i) const { return (v[i >> 6] >> (i & 63)) & 1; }
    static bool parse_hex(const std::string &s, U256 &out);   // with or without 0x, up to 64 digits
    std::string hex() const;       // 0x + minimal digits
    std::string hex64() const;     // 64 digits, no 0x
    void to_be(uint8_t out[32]) const;
    static U256 from_be(const uint8_t in[32]);
    void words32(uint32_t w[8]) const;   // 8 little-endian 32-bit words
};

struct Affine { U256 x, y; bool inf = false; };

typedef std::array<uint8_t, 20> H160;

namespace secp {
Affine mul_g(const U256 &k);                  // k * G (k < n, k != 0)
Affine add(const Affine &a, const Affine &b);
Affine G();
H160 hash160_of(const Affine &p);             // compressed public key
H160 hash160_of_key(const U256 &k);
}

void sha256(const uint8_t *in, size_t len, uint8_t out[32]);
void ripemd160(const uint8_t *in, size_t len, uint8_t out[20]);
void hmac_sha256(const uint8_t *key, size_t klen, const uint8_t *msg, size_t mlen, uint8_t out[32]);
// HKDF-SHA256 (RFC 5869) to 32 bytes
void hkdf32(const uint8_t *salt, size_t slen, const uint8_t *ikm, size_t ilen, const std::string &info, uint8_t out[32]);

std::string base58check(const std::vector<uint8_t> &payload);
bool base58check_decode(const std::string &s, std::vector<uint8_t> &payload);
bool p2pkh_hash160(const std::string &address, H160 &out);   // "1..." address -> its hash160
std::string p2pkh_address(const H160 &h);
std::string wif_compressed(const U256 &k);
// a mainnet Bitcoin address: base58 P2PKH (1...) or P2SH (3...), or segwit bc1 (BIP173 bech32 for v0, BIP350 bech32m
// for v1+), checksum included; false with the reason
bool btc_address_ok(const std::string &a, std::string &why);
std::string hex(const uint8_t *b, size_t n);
bool unhex(const std::string &s, std::vector<uint8_t> &out);
std::string b64(const uint8_t *b, size_t n);
bool unb64(const std::string &s, std::vector<uint8_t> &out);
