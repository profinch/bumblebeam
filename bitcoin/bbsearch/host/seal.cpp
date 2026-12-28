#include "seal.hpp"
#include "nlohmann/json.hpp"
#include "secp.hpp"
#include "util.hpp"

using json = nlohmann::json;

static void key_for(const uint8_t shared[32], const std::string &way, const std::string &path, uint8_t out[32]) {
    uint8_t salt[32] = {0};
    hkdf32(salt, 32, shared, 32, "bumblebeam-puzzle seal 1|" + way + "|" + path, out);
}

bool seal_request(const std::string &path, const std::string &plain, const std::string &pub_hex, Sealed &out, std::string &why) {
    std::vector<uint8_t> peer;
    if (!unhex(pub_hex, peer) || peer.size() != 65 || peer[0] != 4) { why = "bad server key"; return false; }
    uint8_t mine[65], shared[32], kreq[32];
    if (!ecdh_p256(peer.data(), mine, shared, why)) return false;
    key_for(shared, "request", path, kreq);
    key_for(shared, "answer", path, out.answer_key);
    uint8_t iv[12];
    os_random(iv, 12);
    std::vector<uint8_t> ct;
    if (!aes256gcm(true, kreq, iv, path, std::vector<uint8_t>(plain.begin(), plain.end()), ct)) { why = "AES-GCM failed"; return false; }
    json b = {{"seal", 1}, {"iv", b64(iv, 12)}, {"data", b64(ct.data(), ct.size())}, {"epk", b64(mine, 65)}};
    out.body = b.dump();
    out.path = path;
    return true;
}

bool seal_open(const Sealed &s, const std::string &answer, std::string &plain, std::string &why) {
    json a = json::parse(answer, nullptr, false);
    // the types too: value() throws on another one, and whatever answers here must not end the sending of a find
    const auto is = [&](const char *k, bool number) { return a.contains(k) && (number ? a[k].is_number_integer() : a[k].is_string()); };
    if (a.is_discarded() || !a.is_object() || !is("seal", true) || a["seal"] != 1) { why = "not sealed"; return false; }
    std::vector<uint8_t> iv, data, pt;
    if (!is("iv", false) || !is("data", false) || !unb64(a["iv"].get<std::string>(), iv) || iv.size() != 12 || !unb64(a["data"].get<std::string>(), data)) { why = "bad sealed answer"; return false; }
    if (!aes256gcm(false, s.answer_key, iv.data(), s.path, data, pt)) { why = "the sealed answer does not open"; return false; }
    plain.assign(pt.begin(), pt.end());
    return true;
}

bool seal_selftest(const std::string &pub, std::string &why) {
    Sealed s;
    if (!seal_request("/api/pool/found", "{\"test\":1}", pub, s, why)) return false;
    json b = json::parse(s.body, nullptr, false);
    std::vector<uint8_t> epk;
    if (!b.is_object() || !unb64(b.value("epk", ""), epk) || epk.size() != 65 || epk[0] != 4) { why = "sealed request malformed"; return false; }
    // an answer as the server seals it, opened as a find's answer is
    const std::string msg = "{\"ok\":true}";
    uint8_t iv[12];
    os_random(iv, 12);
    std::vector<uint8_t> ct;
    if (!aes256gcm(true, s.answer_key, iv, s.path, std::vector<uint8_t>(msg.begin(), msg.end()), ct)) { why = "AES-GCM failed"; return false; }
    json a = {{"seal", 1}, {"iv", b64(iv, 12)}, {"data", b64(ct.data(), ct.size())}};
    std::string back;
    if (!seal_open(s, a.dump(), back, why) || back != msg) { why = "AES-GCM does not open what it sealed" + (why.empty() ? std::string() : ": " + why); return false; }
    ct[0] ^= 1;     // a tampered answer must not open
    a["data"] = b64(ct.data(), ct.size());
    std::string w2;
    if (seal_open(s, a.dump(), back, w2)) { why = "AES-GCM opened a tampered answer"; return false; }
    return true;
}
