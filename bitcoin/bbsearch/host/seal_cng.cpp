// seal back end: Windows CNG (bcrypt.dll), no other library
#include "seal.hpp"
#include <windows.h>
#include <bcrypt.h>
#include <string.h>

#ifndef BCRYPT_KDF_RAW_SECRET
#define BCRYPT_KDF_RAW_SECRET L"TRUNCATE"
#endif
#define OKS(x) ((x) >= 0)

bool ecdh_p256(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32], std::string &why) {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_KEY_HANDLE me = nullptr, them = nullptr;
    BCRYPT_SECRET_HANDLE sec = nullptr;
    bool ok = false;
    uint8_t blob[sizeof(BCRYPT_ECCKEY_BLOB) + 64];
    ULONG got = 0;
    BCRYPT_ECCKEY_BLOB *h = (BCRYPT_ECCKEY_BLOB *)blob;
    uint8_t raw[32];
    if (!OKS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_ECDH_P256_ALGORITHM, nullptr, 0))) { why = "CNG ECDH P-256 unavailable"; goto done; }
    if (!OKS(BCryptGenerateKeyPair(alg, &me, 256, 0)) || !OKS(BCryptFinalizeKeyPair(me, 0))) { why = "P-256 key generation failed"; goto done; }
    if (!OKS(BCryptExportKey(me, nullptr, BCRYPT_ECCPUBLIC_BLOB, blob, sizeof blob, &got, 0)) || got != sizeof blob) { why = "P-256 public key"; goto done; }
    mine[0] = 4;
    memcpy(mine + 1, blob + sizeof(BCRYPT_ECCKEY_BLOB), 64);
    h->dwMagic = BCRYPT_ECDH_PUBLIC_P256_MAGIC;
    h->cbKey = 32;
    memcpy(blob + sizeof(BCRYPT_ECCKEY_BLOB), peer + 1, 64);
    if (!OKS(BCryptImportKeyPair(alg, nullptr, BCRYPT_ECCPUBLIC_BLOB, &them, blob, sizeof blob, 0))) { why = "server key"; goto done; }
    if (!OKS(BCryptSecretAgreement(me, them, &sec, 0))) { why = "ECDH failed"; goto done; }
    // the raw shared x, which CNG returns little-endian
    if (!OKS(BCryptDeriveKey(sec, BCRYPT_KDF_RAW_SECRET, nullptr, raw, 32, &got, 0)) || got != 32) { why = "ECDH secret"; goto done; }
    for (int i = 0; i < 32; i++) shared[i] = raw[31 - i];
    ok = true;
done:
    if (sec) BCryptDestroySecret(sec);
    if (them) BCryptDestroyKey(them);
    if (me) BCryptDestroyKey(me);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    SecureZeroMemory(raw, sizeof raw);
    return ok;
}

bool aes256gcm(bool enc, const uint8_t key[32], const uint8_t iv[12], const std::string &aad,
               const std::vector<uint8_t> &in, std::vector<uint8_t> &out) {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_KEY_HANDLE k = nullptr;
    bool ok = false;
    ULONG got = 0;
    const size_t body = enc ? in.size() : (in.size() >= 16 ? in.size() - 16 : 0);
    uint8_t tag[16];
    BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
    BCRYPT_INIT_AUTH_MODE_INFO(info);
    info.pbNonce = (PUCHAR)iv;
    info.cbNonce = 12;
    info.pbAuthData = (PUCHAR)aad.data();
    info.cbAuthData = (ULONG)aad.size();
    info.pbTag = tag;
    info.cbTag = 16;
    if (!enc && in.size() < 16) return false;
    if (!enc) memcpy(tag, in.data() + body, 16);
    if (!OKS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, nullptr, 0))) goto done;
    if (!OKS(BCryptSetProperty(alg, BCRYPT_CHAINING_MODE, (PUCHAR)BCRYPT_CHAIN_MODE_GCM, sizeof(BCRYPT_CHAIN_MODE_GCM), 0))) goto done;
    if (!OKS(BCryptGenerateSymmetricKey(alg, &k, nullptr, 0, (PUCHAR)key, 32, 0))) goto done;
    out.assign(body + (enc ? 16 : 0), 0);
    if (enc) {
        if (!OKS(BCryptEncrypt(k, (PUCHAR)in.data(), (ULONG)body, &info, nullptr, 0, out.data(), (ULONG)body, &got, 0))) goto done;
        memcpy(out.data() + body, tag, 16);
    } else {
        if (!OKS(BCryptDecrypt(k, (PUCHAR)in.data(), (ULONG)body, &info, nullptr, 0, out.data(), (ULONG)body, &got, 0))) goto done;
    }
    ok = true;
done:
    if (k) BCryptDestroyKey(k);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
}
