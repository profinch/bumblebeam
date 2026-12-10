// seal back end: macOS CryptoKit (seal_ck.swift), so the Mac build needs no OpenSSL
#include "seal.hpp"

extern "C" int bb_ck_ecdh_p256(const uint8_t *peer, uint8_t *mine, uint8_t *shared);
extern "C" int bb_ck_aes256gcm(int enc, const uint8_t *key, const uint8_t *iv, const uint8_t *aad, long aadLen,
                               const uint8_t *in, long len, uint8_t *out);

bool ecdh_p256(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32], std::string &why) {
    switch (bb_ck_ecdh_p256(peer, mine, shared)) {
    case 0: return true;
    case 1: why = "server key"; return false;
    default: why = "ECDH failed"; return false;
    }
}

bool aes256gcm(bool enc, const uint8_t key[32], const uint8_t iv[12], const std::string &aad,
               const std::vector<uint8_t> &in, std::vector<uint8_t> &out) {
    if (!enc && in.size() < 16) return false;
    out.assign(enc ? in.size() + 16 : in.size() - 16, 0);
    return bb_ck_aes256gcm(enc ? 1 : 0, key, iv, (const uint8_t *)aad.data(), (long)aad.size(), in.data(), (long)in.size(),
                           out.data()) == 0;
}
