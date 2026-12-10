// A request carrying a found key, sealed for the pool server alone (the same format as the site's web/engine/seal.js):
// ECDH P-256 with a fresh key against the server's transport key, HKDF-SHA256 to one AES-256-GCM key each way, the
// path bound in as additional data. Cloudflare (which ends TLS), proxies and logs never see the key in the clear.
#pragma once
#include <stdint.h>
#include <string>
#include <vector>

struct Sealed {
    std::string body;            // the JSON to POST
    uint8_t answer_key[32];      // opens the server's sealed answer
    std::string path;
};
bool seal_request(const std::string &path, const std::string &json, const std::string &server_pub_hex, Sealed &out, std::string &why);
// the answer: {seal:1, iv, data} -> its JSON; false if it is not sealed or does not open
bool seal_open(const Sealed &s, const std::string &answer, std::string &json, std::string &why);

// at start: a request sealed for this key and an answer sealed and opened again (ECDH, HKDF, AES-GCM both ways), so a
// broken crypto library shows before any search, not at a find
bool seal_selftest(const std::string &server_pub_hex, std::string &why);

// back ends (seal_ossl.cpp / seal_cng.cpp)
bool ecdh_p256(const uint8_t peer[65], uint8_t mine[65], uint8_t shared[32], std::string &why);
bool aes256gcm(bool encrypt, const uint8_t key[32], const uint8_t iv[12], const std::string &aad,
               const std::vector<uint8_t> &in, std::vector<uint8_t> &out);   // encrypt: out = ct || tag
