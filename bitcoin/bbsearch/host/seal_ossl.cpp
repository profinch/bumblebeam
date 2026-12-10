// seal back end: OpenSSL libcrypto (1.1 or 3.x; the release links libcrypto in statically, so the user needs none)
#include "seal.hpp"
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/obj_mac.h>
#include <string.h>

bool ecdh_p256(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32], std::string &why) {
    bool ok = false;
    EC_KEY *me = nullptr, *them = nullptr;
    EC_POINT *pt = nullptr;
    const EC_GROUP *g = nullptr;
    int len = 0;
    me = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    if (!me || EC_KEY_generate_key(me) != 1) { why = "P-256 key generation failed"; goto done; }
    g = EC_KEY_get0_group(me);
    if (EC_POINT_point2oct(g, EC_KEY_get0_public_key(me), POINT_CONVERSION_UNCOMPRESSED, mine, 65, nullptr) != 65) { why = "P-256 public key"; goto done; }
    them = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    pt = EC_POINT_new(g);
    if (!them || !pt || EC_POINT_oct2point(g, pt, peer, 65, nullptr) != 1 || EC_KEY_set_public_key(them, pt) != 1 ||
        EC_KEY_check_key(them) != 1) { why = "server key"; goto done; }
    len = ECDH_compute_key(shared, 32, EC_KEY_get0_public_key(them), me, nullptr);
    if (len != 32) { why = "ECDH failed"; goto done; }
    ok = true;
done:
    EC_POINT_free(pt);
    EC_KEY_free(them);
    EC_KEY_free(me);
    return ok;
}

bool aes256gcm(bool enc, const uint8_t key[32], const uint8_t iv[12], const std::string &aad,
               const std::vector<uint8_t> &in, std::vector<uint8_t> &out) {
    EVP_CIPHER_CTX *c = EVP_CIPHER_CTX_new();
    if (!c) return false;
    bool ok = false;
    int n = 0, m = 0;
    size_t body = enc ? in.size() : (in.size() >= 16 ? in.size() - 16 : 0);
    if (!enc && in.size() < 16) goto done;
    out.assign(body + (enc ? 16 : 0), 0);
    if (enc) {
        if (EVP_EncryptInit_ex(c, EVP_aes_256_gcm(), nullptr, key, iv) != 1) goto done;
        if (EVP_EncryptUpdate(c, nullptr, &n, (const uint8_t *)aad.data(), (int)aad.size()) != 1) goto done;
        if (EVP_EncryptUpdate(c, out.data(), &n, in.data(), (int)body) != 1) goto done;
        if (EVP_EncryptFinal_ex(c, out.data() + n, &m) != 1) goto done;
        if (EVP_CIPHER_CTX_ctrl(c, EVP_CTRL_GCM_GET_TAG, 16, out.data() + body) != 1) goto done;
    } else {
        if (EVP_DecryptInit_ex(c, EVP_aes_256_gcm(), nullptr, key, iv) != 1) goto done;
        if (EVP_DecryptUpdate(c, nullptr, &n, (const uint8_t *)aad.data(), (int)aad.size()) != 1) goto done;
        if (EVP_DecryptUpdate(c, out.data(), &n, in.data(), (int)body) != 1) goto done;
        if (EVP_CIPHER_CTX_ctrl(c, EVP_CTRL_GCM_SET_TAG, 16, (void *)(in.data() + body)) != 1) goto done;
        if (EVP_DecryptFinal_ex(c, out.data() + n, &m) != 1) goto done;
    }
    ok = true;
done:
    EVP_CIPHER_CTX_free(c);
    return ok;
}
