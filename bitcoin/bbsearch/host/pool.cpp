#include <signal.h>
#include "pool.hpp"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <cstdlib>
#include <condition_variable>
#include <deque>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#include "nlohmann/json.hpp"
#include "gpu.hpp"
#include "net.hpp"
#include "nvml.hpp"
#include "seal.hpp"
#include "term.hpp"
#include "secp.hpp"
#include "util.hpp"

#include "puzzles.inc"

using json = nlohmann::json;

// the public half of the pool server's transport key (web/engine/seal.js TRANSPORT_PUB)
static const char *TRANSPORT_PUB =
    "042ecd9a89e7c560fe99cb8115556137f1269e7b9f2749f2a17bbd7785614cb9dd26903eea456bea0c4c76b3166ac3bb16299f78511049fe4acbe875294a1c176e";

std::atomic<bool> g_stop{false};
std::atomic<bool> g_hurry{false};
std::atomic<bool> g_finish{false}, g_abandon{false}, g_can_abandon{false};
std::atomic<int> g_sending{0};
std::atomic<bool> g_stuck{false};
std::atomic<bool> g_hung_any{false};
void (*g_quit_stuck)(int) = nullptr;
void (*g_quit_at_once)(int) = nullptr;
void (*g_quit_hard)(int) = nullptr;
static std::atomic<int> g_unreported{0};      // finished pieces whose reports are not answered yet
static std::atomic<int> g_asking{0};          // requests for pieces under way
static std::atomic<int> g_releasing{0}, g_released{0};   // pieces given back: not answered yet; answered since g_abandon
static std::atomic<bool> g_found{false};      // a key of the puzzle: every card stops at once
static std::atomic<int> g_exit{0};            // the exit code: 3 once the pool refused this client for good
static std::atomic<int64_t> g_skew{0};        // the pool's clock minus ours, s (0 while within 30 s)
const char *(*g_stop_msg)() = nullptr;
const char *(*g_abandon_msg)() = nullptr;
std::atomic<bool> g_say_stop{false}, g_say_abandon{false};
static bool g_brief = false;                   // a terminal: the start as a header (run_pool) in place of the log's lines

// the pool's time now: its deadlines (a lease's expires) are in its clock, and a computer's clock may be hours off
static int64_t srv_now() { return unix_now() + g_skew; }

static std::string stamped(const std::string &s) {
    time_t t = time(nullptr);
    struct tm lt;
#ifdef _WIN32
    localtime_s(&lt, &t);
#else
    localtime_r(&t, &lt);
#endif
    char b[16];
    strftime(b, sizeof b, "%H:%M:%S", &lt);
    return std::string(b) + "  " + s;
}
void say(const std::string &s) { term_line(stamped(s)); }

static std::string norm_addr(std::string a) {
    while (!a.empty() && isspace((unsigned char)a.back())) a.pop_back();
    while (!a.empty() && isspace((unsigned char)a.front())) a.erase(a.begin());
    if (a.size() > 3 && (a[0] == 'b' || a[0] == 'B') && (a[1] == 'c' || a[1] == 'C') && a[2] == '1')
        std::transform(a.begin(), a.end(), a.begin(), [](unsigned char c) { return (char)tolower(c); });
    return a;
}

// interruptible wait; false once a stop came
static bool wait_s(double s) {
    const double until = now_s() + s;
    while (!g_stop && !g_found && now_s() < until) sleep_ms(200);
    return !g_stop && !g_found;
}

// ---------------------------------------------------------------- API

// a field of an answer, or def when it is not there or of another type (json's own value() throws on that, and an
// exception on a request's thread would end the program)
template <class T> static T val(const json &j, const char *k, const T &def) {
    try {
        const auto it = j.find(k);
        if (it != j.end()) return it->template get<T>();
    } catch (std::exception &) { }
    return def;
}

struct Answer {
    int status = 0;
    json body;
    std::string error;          // the server's words, or why there was no answer
    bool api = false;           // the API's own JSON: a 200 with an object, or an error object ({ error })
    bool ok() const { return status == 200 && api; }
    // a refusal that asking again cannot change: the API's own error with a 4xx other than 403 (a CDN's), 408, 429
    bool refused() const { return api && status >= 400 && status < 500 && status != 403 && status != 408 && status != 429; }
};

static void note_date(int64_t date) {
    if (!date) return;
    const int64_t k = date - unix_now();
    const int64_t was = g_skew.exchange(std::llabs(k) > 30 ? k : 0);
    if (std::llabs(k) > 120 && std::llabs(was - k) > 60)
        say("This computer's clock is " + fmt_dur((double)std::llabs(k)) + " " + (k > 0 ? "behind" : "ahead of") +
            " the pool's: deadlines follow the pool's clock (setting the clock right is better still).");
}

// ua: the User-Agent tag of the device it is for (Traits::ua)
// the server's words, for a terminal or a log: printable ASCII only (an escape would reach the terminal)
static std::string plain(std::string s) {
    for (char &c : s) if (c < 0x20 || c > 0x7e) c = '?';
    return s;
}

static Answer api_post(const Options &o, const std::string &path, const json &body, const char *ua, int timeout_s = 30) {
    Answer a;
    HttpResp r = http_request("POST", o.server + path, body.dump(), timeout_s, ua);
    a.status = r.status;
    if (!r.status) { a.error = r.error.empty() ? "no answer" : r.error; return a; }
    a.body = json::parse(r.body, nullptr, false);
    if (a.body.is_discarded()) a.body = json();
    if (a.status == 200) a.api = a.body.is_object();
    else a.api = a.body.is_object() && a.body.contains("error") && a.body["error"].is_string();
    if (a.status != 200) a.error = a.api ? plain(a.body["error"].get<std::string>()) : "HTTP " + std::to_string(a.status) + " (not the pool's answer)";
    else if (!a.api) a.error = "an answer that is not the pool's (a proxy, or a network's login page?)";
    // the clock only from the API's own answer: a portal's page may carry any Date
    if (a.api) note_date(r.date);
    return a;
}

struct Lease {
    std::string id;
    int puzzle = 0;
    std::string address;
    U256 from, to;
    uint64_t count = 0;
    int pieces = 1;                 // more: a pack, that many pieces in a row under one lease
    std::vector<H160> targets;
    int64_t expires = 0, hold = 1800;
    bprx::Spec bp;                  // the lease's "bprx", when usable (bp.on)
    bool proof = false;             // a BPRX proof task (lease "bp-..."): the block searched again, paths reported
    std::vector<std::string> picks; // its picks: chunk offsets in the block, as the pool wrote them
};

// a lease's "bprx" (BPRX-CLIENTS.md section 1), checked against the lease: anything off and none is sent (the lease is
// still searched and credited on its check keys)
static void parse_bprx(const json &j, Lease &L) {
    L.bp = bprx::Spec();
    try {
        if (!j.contains("bprx") || !j["bprx"].is_object()) return;
        const json &b = j["bprx"];
        if (val(b, "v", 0) != 1) return;
        bprx::Spec s;
        s.N = b.at("N").get<int>();
        if (s.N != L.puzzle) return;
        std::vector<uint8_t> o;
        if (!unhex(b.at("origin").get<std::string>(), o) || o.size() != 32) return;
        memcpy(s.origin, o.data(), 32);
        const std::string px = b.at("prefix").get<std::string>();
        if (px.size() != 3 || px.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos) return;
        s.prefix = (uint32_t)strtoul(px.c_str(), nullptr, 16);
        s.nodeBits = b.at("node_bits").get<int>();
        const int64_t n = b.at("nodes").get<int64_t>();
        if (s.nodeBits < bprx::CHUNK_BITS || s.nodeBits > 40 || n < 1 || (uint64_t)n > (L.count >> s.nodeBits)) return;
        s.nodes = (uint32_t)n;
        if ((uint64_t)s.nodes << s.nodeBits != L.count) return;
        // the lease starts on a chunk boundary from the puzzle's base; its first chunk's number fits 64 bits
        U256 base = U256::from_u64(1);
        for (int i = 0; i < L.puzzle - 1; i++) base = base.add(base);
        const U256 off = L.from.sub(base);
        if ((off.v[0] & 0xffff) || off.v[2] || off.v[3] || (off.v[1] >> 16)) return;
        s.j0 = (off.v[0] >> 16) | (off.v[1] << 48);
        s.on = true;
        L.bp = s;
    } catch (std::exception &) {
        L.bp = bprx::Spec();
    }
}

// the leases held that are packs, by id: how many pieces each is (one when not here). A lease goes about by its id (given
// back by the watchdog, a stop, a request's thread), so its count is kept here and not carried along
struct Packs {
    static void add(const std::string &id, int n) { if (n > 1) { std::lock_guard<std::mutex> l(mu()); m()[id] = n; } }
    static int of(const std::string &id) { std::lock_guard<std::mutex> l(mu()); auto i = m().find(id); return i == m().end() ? 1 : i->second; }
    static void drop(const std::string &id) { std::lock_guard<std::mutex> l(mu()); m().erase(id); }
private:
    // never destroyed: a request's thread may still ask as the process ends
    static std::mutex &mu() { static std::mutex *x = new std::mutex; return *x; }
    static std::map<std::string, int> &m() { static auto *x = new std::map<std::string, int>; return *x; }
};

// a lease as the server sent it, checked against the built-in puzzle list: the server is not trusted with the target
static bool parse_lease(const json &j, Lease &L, std::string &why) {
    try {
        L.id = j.at("lease").get<std::string>();
        L.puzzle = j.at("puzzle").get<int>();
        L.address = j.at("address").get<std::string>();
        if (L.puzzle < 1 || L.puzzle > 160 || L.address != PUZZLE_ADDRESSES[L.puzzle - 1]) { why = "the server sent a piece for an address that is not puzzle #" + std::to_string(L.puzzle) + "'s"; return false; }
        H160 want;
        p2pkh_hash160(L.address, want);
        if (!U256::parse_hex(j.at("from").get<std::string>(), L.from) || !U256::parse_hex(j.at("to").get<std::string>(), L.to)) { why = "bad range"; return false; }
        U256 lo, hi;
        lo = U256::from_u64(1);
        for (int i = 0; i < L.puzzle - 1; i++) lo = lo.add(lo);            // 2^(n-1)
        hi = lo.add(lo).sub(U256::from_u64(1));                           // 2^n - 1
        if (L.from < lo || hi < L.to || L.to < L.from) { why = "the piece is outside puzzle #" + std::to_string(L.puzzle) + "'s range"; return false; }
        bool fits = false;
        uint64_t span = L.to.sub_u64(L.from, &fits);
        if (!fits || span >= (1ULL << 40)) { why = "the piece is too large"; return false; }
        L.count = span + 1;
        const json &t = j.at("targets");
        if (!t.is_array() || t.empty() || t.size() > 65536) { why = "bad targets"; return false; }
        L.targets.clear();
        for (auto &x : t) {
            std::vector<uint8_t> b;
            if (!x.is_string() || !unhex(x.get<std::string>(), b) || b.size() != 20) { why = "bad target"; return false; }
            H160 h;
            memcpy(h.data(), b.data(), 20);
            L.targets.push_back(h);
        }
        if (L.targets[0] != want) { why = "the piece's first target is not puzzle #" + std::to_string(L.puzzle) + "'s address"; return false; }
        L.expires = val(j, "expires", (int64_t)0);
        L.hold = val(j, "hold", (int64_t)1800);
        // a pack says how many pieces it is (only counted and shown: anything odd is one)
        L.pieces = 1;
        if (j.contains("pieces") && j["pieces"].is_number_integer()) {
            const int64_t n = j["pieces"].get<int64_t>();
            if (n > 1 && n <= 65536 && L.count % (uint64_t)n == 0) L.pieces = (int)n;
        }
        Packs::add(L.id, L.pieces);
    } catch (std::exception &e) {
        why = std::string("bad lease: ") + e.what();
        return false;
    }
    parse_bprx(j, L);
    return true;
}

// a BPRX proof task (BPRX-CLIENTS.md section 4): one block of puzzle keys searched again for its fingerprints. No check
// keys and no targets come with it: the puzzle's own address (from the built-in list) is still searched, so a key in the
// block is a find as anywhere else
static bool parse_proof(const json &j, Lease &L, std::string &why) {
    try {
        L.id = j.at("lease").get<std::string>();
        if (L.id.compare(0, 3, "bp-") != 0 || L.id.size() > 64) { why = "a proof task with a strange lease"; return false; }
        L.puzzle = j.at("puzzle").get<int>();
        if (L.puzzle < 1 || L.puzzle > 160) { why = "a proof task for an unknown puzzle"; return false; }
        L.address = PUZZLE_ADDRESSES[L.puzzle - 1];
        H160 want;
        p2pkh_hash160(L.address, want);
        if (!U256::parse_hex(j.at("from").get<std::string>(), L.from) || !U256::parse_hex(j.at("to").get<std::string>(), L.to)) { why = "a proof task with a bad range"; return false; }
        U256 lo = U256::from_u64(1);
        for (int i = 0; i < L.puzzle - 1; i++) lo = lo.add(lo);
        const U256 hi = lo.add(lo).sub(U256::from_u64(1));
        if (L.from < lo || hi < L.to || L.to < L.from) { why = "a proof task outside its puzzle's range"; return false; }
        bool fits = false;
        const uint64_t span = L.to.sub_u64(L.from, &fits);
        if (!fits || span >= (1ULL << 40)) { why = "a proof task too large"; return false; }
        L.count = span + 1;
        L.targets.assign(1, want);
        L.expires = val(j, "expires", (int64_t)0);
        L.hold = 0;                     // answered by its end and 10 minutes of grace, no more
        L.proof = true;
        parse_bprx(j, L);
        if (!L.bp.on || L.bp.nodes != 1) { why = "a proof task without a usable bprx"; return false; }
        const uint64_t per = 1ULL << (L.bp.nodeBits - bprx::CHUNK_BITS);
        const json &pk = j.at("picks");
        if (!pk.is_array() || pk.empty() || pk.size() > 4096) { why = "a proof task with bad picks"; return false; }
        L.picks.clear();
        for (auto &x : pk) {
            if (!x.is_string()) { why = "a proof task with bad picks"; return false; }
            const std::string v = x.get<std::string>();
            if (v.empty() || v.size() > 19 || v.find_first_not_of("0123456789") != std::string::npos || strtoull(v.c_str(), nullptr, 10) >= per) { why = "a proof task with a pick outside its block"; return false; }
            L.picks.push_back(v);
        }
    } catch (std::exception &e) {
        why = std::string("bad proof task: ") + e.what();
        return false;
    }
    return true;
}

struct LeaseResult {
    bool ok = false, fatal = false;
    double wait = 30;               // before asking again
    Lease L;
    std::vector<Lease> more;        // the rest of a run of pieces, searched after L
    std::string msg;
    bool badProof = false;          // a proof task this client could not read: it asks for none again
};

// Pieces in runs: a fast card asks for as many as take it ~RUN_S (at most RUN_MAX; the pool gives at most what the
// card proved), so a farm makes a lease and a report request every ~RUN_S a card, not one a piece (the pool's front
// limits requests per network). A run's pieces are leases of their own: each searched, reported and given back alone
static constexpr double RUN_S = 20;
// the pool lets a searched piece go after this long without a ping (puzzle/api pool.js SILENT, 300 s), less a margin
static double piece_silent_s() {
#ifdef BB_TEST
    if (const char *e = getenv("BB_TEST_SILENT_S")) return atof(e);
#endif
    return 280;
}
static constexpr int RUN_MAX = 16;
// the most a finished lease's report waits for its fingerprints, s
static constexpr double FINGERPRINT_S = 120;
// BPRX proof tasks: how often a card that can do them asks for one (a single lease with bprx_proof)
static constexpr double PROOF_EVERY_S = 600;

// how often a piece being searched is pinged, s: the pool's `ping_s` in its lease and ping answers (every device's the
// same), 5..60; 20 where a lease has none (a pool from before it shows a device's speed for 30 s after a ping). A piece's
// first ping comes after PING_FIRST_S whatever it says: the pool counts the pieces taken and given back by it
static constexpr int PING_FIRST_S = 5, PING_S = 20, PING_MAX_S = 60;
static std::atomic<int> g_ping_s{PING_S};
static void note_ping_s(const json &j, bool lease) {
    if (j.is_object() && j.contains("ping_s") && j["ping_s"].is_number())
        g_ping_s = (int)std::max((double)PING_FIRST_S, std::min((double)PING_MAX_S, j["ping_s"].get<double>()));
    else if (lease) g_ping_s = PING_S;
}

static LeaseResult lease_once(const Options &o, const std::string &who, const Traits &dev, int pieces, bool proof = false) {
    g_asking++;
    struct Asked { ~Asked() { g_asking--; } } asked;
    LeaseResult r;
    json body = {{"addr", o.addr}, {"slots", 65536}, {"who", who}};
    // BPRX proof tasks: asked for on single leases only (never in a run), by a card that passed the BPRX self-test
    if (proof && pieces <= 1 && !dev.slices) body["bprx_proof"] = true;
    if (dev.slices) {
        // runs of slices of 2^24 keys, as many as the pool gives (its BATCH_MAX, 64, and what this device proved it
        // searches in 15 minutes); a whole piece instead once it proved it searches one in 30 minutes
        body["size"] = "slice";
        body["slices"] = 64;
    }
    if (!o.ref.empty()) body["ref"] = o.ref;
    if (!o.worker.empty()) body["worker"] = o.worker;
    // always sent (1 too): the pool lets a lease asked for so hold what its network earned over the open limit
    body["pieces"] = std::max(1, std::min(pieces, RUN_MAX));
    Answer a = api_post(o, "/api/pool/lease", body, dev.ua);
    if (a.ok()) {
        // a run ({ leases: [...] }), or a single piece when one was asked for
        std::vector<json> got;
        if (a.body.contains("leases")) {
            const json &ls = a.body["leases"];
            if (!ls.is_array() || ls.empty() || ls.size() > (size_t)RUN_MAX) { r.msg = "an answer that is not a run of pieces (a proxy in the way?)"; return r; }
            for (auto &x : ls) got.push_back(x);
        } else got.push_back(a.body);
        note_ping_s(a.body.contains("ping_s") ? a.body : got[0], true);
        // a proof task comes alone, in place of a piece
        if (got.size() == 1 && got[0].is_object() && got[0].contains("kind") && got[0]["kind"].is_string() && got[0]["kind"].get<std::string>() == "proof") {
            Lease L;
            std::string why;
            if (!parse_proof(got[0], L, why)) { r.msg = why + " (no more proof tasks asked for)"; r.wait = 5; r.badProof = true; return r; }
            r.L = L;
            r.ok = true;
            return r;
        }
        for (size_t i = 0; i < got.size(); i++) {
            // an object without a lease is not a lease answer (a proxy's {}): asked again, as no answer is
            if (!got[i].is_object() || !got[i].contains("lease") || !got[i]["lease"].is_string()) { r.msg = "an answer that is not a piece (a proxy in the way?)"; r.more.clear(); return r; }
            Lease L;
            std::string why;
            if (!parse_lease(got[i], L, why)) { r.fatal = true; r.msg = why + ". Stopped: please tell support@bumblebeam.org."; r.more.clear(); return r; }
            if (i == 0) r.L = L; else r.more.push_back(L);
        }
        r.ok = true;
        return r;
    }
    r.msg = a.error;
    if (a.refused() && a.status == 426) { r.fatal = true; r.msg = "this client is older than the pool: get the new bbsearch (" + a.error + ")"; }
    else if (a.refused() && a.status == 400) { r.fatal = true; }
    else if (a.status == 429 && a.api) {
        if (a.error.find("given back") != std::string::npos) r.wait = 900;
        else if (a.error.find("pieces open") != std::string::npos) r.wait = 30;
        else { uint8_t j; os_random(&j, 1); r.wait = 10 + (j % 6); }
    }
    return r;
}

// ---------------------------------------------------------------- background requests: reports, releases, pings

// a card's PCI address as nvidia-smi writes it ("06:00.0", the domain before it when not 0): its numbers in bbsearch
// follow the driver's order (CUDA: the fastest first), not the bus, so the address tells which card is which. Empty for
// the processor and a Mac's GPU
static std::string bus_of(const GpuInfo &g) {
#if defined(__APPLE__)
    (void)g;
    return "";
#else
    if (g.cpu) return "";
    char b[32];
    if (g.pci_domain) snprintf(b, sizeof b, "%04x:%02x:%02x.0", g.pci_domain, g.pci_bus, g.pci_device);
    else snprintf(b, sizeof b, "%02x:%02x.0", g.pci_bus, g.pci_device);
    return b;
#endif
}

// the watchdog: a device whose search gives no sign of life for this long hangs (a card's launch that never ends). A
// launch is ~0.15 s; below full power a card rests up to POWER_CYCLE_S inside a search, so the limit is well past that
static double hang_limit_s() {
#ifdef BB_TEST
    if (const char *e = getenv("BB_TEST_HANG_S")) return atof(e);
#endif
    return 2 * POWER_CYCLE_S;
}

// a stop other than Ctrl-C (SIGTERM, a hang-up, the pool's refusal) finishes a piece in progress that takes at most this
static double stop_finish_s() {
#ifdef BB_TEST
    if (const char *e = getenv("BB_TEST_FINISH_S")) return atof(e);
#endif
    return 90;
}

// Ctrl-C again (g_abandon): the searches end, what they hold goes back, and the process ends ABANDON_S after it whatever
// has or has not answered (a card that hangs, the pool). A search that has not returned after ABANDON_WAIT_S (one that
// gave no sign of life for ABANDON_QUIET_S before: ABANDON_HUNG_S) is a stuck card's: its piece is given back without it.
// ABANDON_HARD_S: the end even when the last words cannot be written
static constexpr double ABANDON_S = 2, ABANDON_WAIT_S = 1.4, ABANDON_HUNG_S = 0.8, ABANDON_QUIET_S = 2, ABANDON_HARD_S = 2.3;
// the end after g_abandon: what became of the pieces, then the process ends. Called by the run's own end or by the time
// limit's thread, whichever is first; the other never returns
[[noreturn]] static void quit_abandoned() {
    static std::atomic<bool> once{false};
    if (once.exchange(true)) while (true) sleep_ms(1000);
    set_title("bbsearch | stopped");
    term_end();
    const int back = g_released, open = g_releasing, rep = g_unreported, asked = g_asking;
    if (g_unsaved) say("A find was in this program's memory only and could not be saved: it is LOST.");
    else if (g_sending) say("A find has not reached the pool yet: it is kept sealed, and the next start sends it again.");
    if (back) say(std::to_string(back) + " unfinished piece(s) given back to the pool (no credit for them).");
    if (open) say("The pool has not taken back " + std::to_string(open) + " unfinished piece(s) in time: it does so by itself later (no credit for them).");
    if (asked) say("A request for new pieces was still under way: any it brought go back to the pool by themselves later.");
    if (rep) say(std::to_string(rep) + " finished piece(s) not reported: no answer from the pool in time.");
    if (!back && !open && !rep && !asked && !g_sending && !g_unsaved) say("Stopped: nothing was left to give back.");
    if (g_quit_at_once) g_quit_at_once(130);
    fflush(stdout);
    std::_Exit(130);
}

// this thread takes no signals: a Ctrl-C handled on it could block there in writing its words (a full pipe), and the end
// it is there for would not come
static void no_signals_here() {
#ifndef _WIN32
    sigset_t all;
    sigfillset(&all);
    pthread_sigmask(SIG_BLOCK, &all, nullptr);
#endif
}

struct Worker;

struct Job {
    enum Kind { REPORT, RELEASE, PING } kind;
    Worker *w = nullptr;
    std::string lease;
    json body;
    int64_t deadline = 0;          // the pool's clock: give up after (reports)
    int tries = 0;
    double next_at = 0;
    uint64_t keys = 0;
    int pieces = 1;                         // of its leases, a pack each of its own (set as it is pushed)
    bool hurried = false;                   // due at once after g_abandon, once whatever its next_at
    bool proof = false;                     // a BPRX proof task's answer (credited 0: not a piece)
    bool settled = false;                   // its answer is taken (credited or refused): never sent again
    std::function<void(json &)> finish;     // run by build_loop before the first send (BPRX nodes, paths)
};

struct Worker {
    int n = 0;                     // our index (for the log)
    GpuInfo gi;
    std::unique_ptr<Gpu> gpu;
    std::string who;
    std::atomic<uint64_t> credited{0}, credited_keys{0}, failed{0};
    std::atomic<double> rate{0};   // keys/s over the last RATE_WINDOW s, rests and gaps between pieces included
    // keys searched so far (all pieces) at moments of the last RATE_WINDOW s: the card's real pace. A piece's own
    // average (Progress::rate) is its pace while it ran; below full power a piece of ~12 s mostly runs inside a work
    // span and showed the full speed (a 3060 Laptop at 50%: 680 M/s shown, 330 done)
    static constexpr double RATE_WINDOW = 120;
    double keysBefore = 0;         // the finished pieces' keys
    std::deque<std::pair<double, double>> pace;   // (time, keys searched by then): the work thread's only
    void note_keys(double t, double keys) {
        pace.emplace_back(t, keys);
        while (pace.size() > 2 && pace[1].first <= t - RATE_WINDOW) pace.pop_front();
        const double dt = t - pace.front().first;
        if (dt >= 5) rate = (keys - pace.front().second) / dt;
    }
    // what it holds, for the live lines: the pieces it asked for in one go (a pack, a run of pieces or slices), searched
    // one after another; keys 0: none now
    std::atomic<uint64_t> runKeys{0}, runDone{0};
    std::atomic<int> runPieces{0};
    // the run asked for ahead and not begun: a stop searches it too, when it takes at most 90 s (draining())
    std::atomic<uint64_t> nextKeys{0};
    std::atomic<int> nextPieces{0};
    bool then_next() const { const double r = rate, k = (double)nextKeys; return g_stop && !g_found && !g_hurry && k > 0 && r > 0 && k / r <= 90; }
    double all() const { return (double)runKeys + (then_next() ? (double)nextKeys : 0.0); }
    double left() const { const double r = rate, k = all() - (double)runDone; return r > 0 && k > 0 ? k / r : 0; }
    std::atomic<bool> fault{false}, dead{false};
    int planted = 0;                   // the keys its self-test planted and found
    std::shared_ptr<Sensor> sensor;    // an NVIDIA card's temperature and power (the live lines)
    std::atomic<bool> bprxOk{false};   // passed the BPRX self-test: counts and sends fingerprints
    std::atomic<int> solved{0};        // a report said this puzzle is solved: the pieces held of it go back
    std::atomic<int> pingBack{0};   // s between pings while they get no answer (doubled up to PING_MAX_S); 0: they do
    // the wait before a piece's next ping (first: it had none yet; never backed off, or one failed ping would end those of
    // a card whose pieces are shorter than the wait: only an answered ping clears pingBack)
    int ping_wait(bool first) const { const int b = pingBack; return first ? PING_FIRST_S : b ? b : g_ping_s.load(); }
    std::mutex m;
    std::string gone;              // a lease the server said is no longer ours (a ping's refusal)
    std::string cur;               // the lease being searched, and its end as the last ping moved it
    int64_t curExpires = 0, curHold = 0;
    // the watchdog (run_pool's loop, under m): `beat` is the last sign of life of the search in progress, 0 while none
    // is. Hung: no sign of life for hang_limit_s(); the pieces it holds (held) went back to the pool then, and it shows 0
    // until its search returns. held: the pieces it holds besides cur (those ahead, a run asked for meanwhile)
    std::atomic<double> beat{0};
    std::atomic<bool> hung{false};
    double hungAt = 0;
    std::vector<std::string> held;
    std::vector<std::string> heldNext;   // under m: the pieces of a run asked for (ask_ahead) and not taken in yet
    std::atomic<int> asking{0};    // runs being asked for on a thread of their own (ask_ahead)
    std::atomic<bool> finding{false};   // its search came back with the key: the end waits for it, hung or not
    bool letGo = false;            // under m: the end after g_abandon gave its piece back (it came too late to report it)
    std::atomic<bool> returned{false};  // its search marked hung has returned (came_back under way): not stuck
    std::thread th;
    // "GPU 3": its lines keep the form monitors read; the watchdog's name it with its PCI address too (named), so the
    // card that hangs is found in nvidia-smi and the rig
    std::string tag() const { return gi.cpu ? "CPU" : "GPU " + std::to_string(gi.index); }
    std::string named() const {
        const std::string b = bus_of(gi);
        return tag() + (b.empty() ? "" : " (PCI " + b + ")");
    }
    const Traits &dev() const { return gi.traits(); }
};

class Requests {
public:
    explicit Requests(const Options &o) : o(o) {
        for (int i = 0; i < 4; i++) ths.emplace_back([this] { loop(); });
        const int cores = (int)std::thread::hardware_concurrency();
        for (int i = 0; i < std::max(1, std::min(4, cores / 2)); i++) ths.emplace_back([this] { build_loop(); });
    }
    void push(Job j) {
        // a report waits a moment, so the reports of all cards finishing about now go in one request (not in a hurry:
        // a closed window has ~5 s)
        j.pieces = pieces_of(j);
        if (j.kind == Job::REPORT && !j.proof) g_unreported += j.pieces;
        if (j.kind == Job::RELEASE) g_releasing += j.pieces;
        // the heavy part of a report (BPRX trees, ~10 s for a pack) on threads of its own, so no ping or release waits for it
        if (j.finish) {
            { std::lock_guard<std::mutex> l(m); prep.push_back(std::move(j)); }
            bcv.notify_one();
            return;
        }
        if (j.kind == Job::REPORT && !j.tries && !g_hurry) j.next_at = std::max(j.next_at, now_s() + REPORT_GATHER_S);
        { std::lock_guard<std::mutex> l(m); q.push_back(std::move(j)); }
        cv.notify_one();
    }
    // waits until every report is answered (or `secs` passed); then the threads end
    void finish(double secs) {
        double until = now_s() + secs;
        while (now_s() < until) {
            {
                std::lock_guard<std::mutex> l(m);
                if (!prep.empty() || building) until = now_s() + secs;      // a report still being made (at most FINGERPRINT_S)
                else if (q.empty() && busy == 0) break;
            }
            sleep_ms(200);
        }
        { std::lock_guard<std::mutex> l(m); quit = true; }
        cv.notify_all();
        bcv.notify_all();
        for (auto &t : ths) t.join();
        std::lock_guard<std::mutex> l(m);
        size_t left = 0;
        for (auto *d : {&q, &prep}) for (auto &j : *d) if (j.kind == Job::REPORT && !j.proof) left += j.pieces;
        if (left) say(std::to_string(left) + " finished piece(s) not reported before exit (no answer from the pool): they go back to it.");
    }
private:
    static int pieces_of(const Job &j) {
        if (!j.body.contains("leases")) return Packs::of(val(j.body, "lease", std::string()));
        int n = 0;
        for (const json &x : j.body["leases"]) n += Packs::of(x.get<std::string>());
        return n;
    }
    // answered for good: its leases need no count any more
    static void forget(const Job &j) {
        if (!j.body.contains("leases")) Packs::drop(val(j.body, "lease", std::string()));
        else for (const json &x : j.body["leases"]) Packs::drop(x.get<std::string>());
    }
    void loop() {
        std::unique_lock<std::mutex> l(m);
        while (true) {
            if (quit) return;
            // the first job due: reports and releases before pings
            auto it = q.end();
            double soonest = 1e18, t = now_s();
            for (auto i = q.begin(); i != q.end(); ++i) {
                if (i->next_at <= t || (g_hurry && i->kind == Job::REPORT && !i->tries) || (g_abandon && i->kind != Job::PING && !i->hurried)) { if (it == q.end() || (it->kind == Job::PING && i->kind != Job::PING)) it = i; }
                else soonest = std::min(soonest, i->next_at);
            }
            if (it == q.end()) {
                // wait_until on the system clock, not wait_for: built with gcc 10+, wait_for's steady clock needs
                // pthread_cond_clockwait (glibc 2.30), and the release runs on glibc 2.25 (a clock step only moves a poll)
                if (soonest < 1e18) cv.wait_until(l, std::chrono::system_clock::now() + std::chrono::milliseconds((int)std::max(50.0, std::min(250.0, (soonest - t) * 1000))));  // 250 ms: sees g_hurry
                else cv.wait(l);
                continue;
            }
            Job j = std::move(*it);
            q.erase(it);
            if (g_abandon) j.hurried = true;
            // the other reports due, and those still gathering (sent for the first time), go with it, up to a run's most
            // (the pool answers each on its own); a card's never with the processor's: the pool reads which it was from the
            // request's User-Agent
            std::vector<Job> run_;
            run_.push_back(std::move(j));
            if (run_[0].kind == Job::REPORT)
                for (auto i = q.begin(); i != q.end() && run_.size() < (size_t)RUN_MAX;) {
                    if (i->kind == Job::REPORT && (i->next_at <= t || !i->tries || (g_abandon && !i->hurried)) && i->w->gi.cpu == run_[0].w->gi.cpu) { run_.push_back(std::move(*i)); i = q.erase(i); }
                    else ++i;
                }
            busy++;
            l.unlock();
            std::vector<bool> again;
            try { again = run_.size() > 1 ? run_reports(run_) : std::vector<bool>{run(run_[0])}; }
            catch (std::exception &e) {
                // an answer nothing here expected is no answer: asked again while there is time
                say("A request to the pool: " + std::string(e.what()) + ".");
                again.assign(run_.size(), false);
                for (size_t i = 0; i < run_.size(); i++) {
                    Job &x = run_[i];
                    x.next_at = now_s() + 30;
                    again[i] = x.kind == Job::REPORT ? !x.settled && srv_now() + 5 < x.deadline : x.kind == Job::RELEASE && x.tries < 3;
                    x.tries++;
                    if (!again[i] && x.kind == Job::RELEASE) g_releasing -= x.pieces;
                }
            }
            l.lock();
            busy--;
            for (size_t i = 0; i < run_.size(); i++) {
                if (again[i]) {
                    if (g_abandon) { run_[i].hurried = true; run_[i].next_at = now_s() + 0.3; }   // little time left
                    q.push_back(std::move(run_[i]));
                }
                else if (run_[i].kind != Job::PING) {
                    if (run_[i].kind == Job::REPORT && !run_[i].proof) g_unreported -= run_[i].pieces;
                    forget(run_[i]);
                }
            }
        }
    }
    void build_loop() {
        std::unique_lock<std::mutex> l(m);
        while (!quit) {
            if (prep.empty()) { bcv.wait(l); continue; }
            Job j = std::move(prep.front());
            prep.pop_front();
            building++;
            l.unlock();
            try { j.finish(j.body); } catch (std::exception &e) { say("BPRX: " + std::string(e.what()) + " (the report goes without fingerprints)"); j.body.erase("bprx"); }
            j.finish = nullptr;           // the counts (up to ~400 MB for a pack) go here
            if (!g_hurry) j.next_at = now_s() + REPORT_GATHER_S;
            l.lock();
            building--;
            q.push_back(std::move(j));
            cv.notify_one();
        }
    }
    // a run of reports in one request, each answered on its own. true: send that one again later
    std::vector<bool> run_reports(std::vector<Job> &js) {
        json body = {{"reports", json::array()}};
        for (auto &j : js) body["reports"].push_back(j.body);
        Answer a = api_post(o, "/api/pool/report", body, js[0].w->dev().ua);
        std::vector<bool> again(js.size(), false);
        if (a.ok() && a.body.contains("results") && a.body["results"].is_array() && a.body["results"].size() == js.size()) {
            for (size_t i = 0; i < js.size(); i++) {
                const json &x = a.body["results"][i];
                Answer one;
                if (x.is_array() && x.size() == 2 && x[0].is_number_integer()) {
                    one.status = x[0].get<int>();
                    one.body = x[1];
                    if (one.status == 200) one.api = one.body.is_object();
                    else one.api = one.body.is_object() && one.body.contains("error") && one.body["error"].is_string();
                    if (one.status != 200) one.error = one.api ? plain(one.body["error"].get<std::string>()) : "HTTP " + std::to_string(one.status);
                } else { one.status = 0; one.error = "no answer for it in the run"; }
                again[i] = settle(js[i], one);
            }
            return again;
        }
        // the run itself refused (too large: nginx's 413, or the API's 4xx): each report sent alone, never settled by the
        // run's answer (that would drop their credit)
        if (a.status == 413 || a.refused()) {
            for (size_t i = 0; i < js.size(); i++) again[i] = settle(js[i], api_post(o, "/api/pool/report", js[i].body, js[i].w->dev().ua));
            return again;
        }
        // a 200 that is not a run's answer (a proxy's {}) is no answer: sent again, never taken as credited
        Answer na = a;
        if (a.ok()) { na.status = 0; na.api = false; na.error = "an answer that is not the pool's (a proxy in the way?)"; }
        // no answer, a 429, a 5xx: each one as if sent alone
        for (size_t i = 0; i < js.size(); i++) again[i] = settle(js[i], na);
        return again;
    }
    // true: send again later
    bool run(Job &j) {
        Worker *w = j.w;
        if (j.kind == Job::PING) {
            Answer a = api_post(o, "/api/pool/ping", j.body, w->dev().ua, 15);
            if (a.ok()) {
                w->pingBack = 0;
                note_ping_s(a.body, false);
                // a ping moves the lease's end on (the pool keeps a piece being searched up to 6 h)
                std::lock_guard<std::mutex> l(w->m);
                if (w->cur == j.lease) {
                    if (a.body.contains("expires") && a.body["expires"].is_number_integer()) w->curExpires = a.body["expires"].get<int64_t>();
                    if (a.body.contains("hold") && a.body["hold"].is_number_integer()) w->curHold = a.body["hold"].get<int64_t>();
                }
            } else if (a.refused() && (a.status == 404 || a.status == 409 || a.status == 410)) {
                // the API's own refusal: the lease is gone (expired, given away, or its puzzle solved)
                std::lock_guard<std::mutex> l(w->m);
                w->gone = j.lease;
            } else if (!a.refused()) {
                w->pingBack = w->pingBack ? std::min(PING_MAX_S, w->pingBack * 2) : g_ping_s.load();
            }
            return false;
        }
        if (j.kind == Job::RELEASE) {
            Answer a = api_post(o, "/api/pool/release", j.body, w->dev().ua, 15);
            // taken, or refused for good (404: no longer open); else (no answer, a 429, a 5xx) again, after g_abandon to the end
            if (!a.ok() && !a.refused() && (++j.tries < 3 || g_abandon)) { j.next_at = now_s() + (g_hurry ? 1 : 5); return true; }
            if (a.ok() && g_abandon) {
                // a run's answer: one [status, body] a piece
                if (a.body.contains("results") && a.body["results"].is_array()) {
                    const json &rs = a.body["results"], &ids = j.body.contains("leases") ? j.body["leases"] : json();
                    for (size_t i = 0; i < rs.size() && i < ids.size(); i++)
                        if (rs[i].is_array() && !rs[i].empty() && rs[i][0].is_number_integer() && rs[i][0].get<int>() == 200) g_released += Packs::of(ids[i].get<std::string>());
                } else g_released += j.pieces;
            }
            g_releasing -= j.pieces;
            return false;
        }
        return settle(j, api_post(o, "/api/pool/report", j.body, w->dev().ua));
    }
    // a report's answer: credited, sent again later (true), or refused
    bool settle(Job &j, const Answer &a) {
        const bool again = settle_one(j, a);
        j.settled = !again;
        return again;
    }
    bool settle_one(Job &j, const Answer &a) {
        Worker *w = j.w;
        // credited: the pool's own { ok: true } (a proxy's 200 {} is no answer)
        const bool credited = a.ok() && val(a.body, "ok", false) == true;
        if (j.proof) {
            // a proof task's answer is no piece: taken or not, it counts in no total
            if (credited) say(w->tag() + ": proof task answered.");
            else if (!a.refused() && srv_now() + 5 < j.deadline) { j.tries++; j.next_at = now_s() + std::min(120.0, 5.0 * (1 << std::min(5, j.tries))); return true; }
            else say(w->tag() + ": proof task not taken: " + (a.error.empty() ? std::string("no answer before its end") : a.error) + ".");
            return false;
        }
        if (!credited && a.ok()) {
            if (srv_now() + 5 < j.deadline) { j.tries++; j.next_at = now_s() + std::min(120.0, 5.0 * (1 << std::min(5, j.tries))); return true; }
            w->failed += j.pieces;
            say(w->tag() + ": report: no answer from the pool before its deadline.");
            return false;
        }
        if (credited || (a.refused() && a.status == 409 && a.error.size() >= 8 && a.error.compare(a.error.size() - 8, 8, " is done") == 0)) {
            w->credited += j.pieces;
            w->credited_keys += j.keys;
            return false;
        }
        if (!a.refused() && srv_now() + 5 < j.deadline) {
            double wait = std::min(120.0, 5.0 * (1 << std::min(5, j.tries)));
            if (!j.tries) say(w->tag() + ": report: " + a.error + "; sent again shortly.");
            j.tries++;
            j.next_at = now_s() + wait;
            return true;
        }
        w->failed += j.pieces;
        say(w->tag() + ": report refused: " + a.error);
        if (a.status == 410 && a.refused() && a.error.find("is solved") != std::string::npos) {
            const size_t h = a.error.find('#');
            const int n = h == std::string::npos ? 0 : atoi(a.error.c_str() + h + 1);
            if (n > 0) w->solved = n;
        }
        if (a.status == 422 && a.refused()) {
            say(w->tag() + ": the pool's hidden checks found keys missing in a piece: this " + w->dev().dev + " may skip keys. It is tested again before it searches on.");
            w->fault = true;
        }
        return false;
    }
    static constexpr double REPORT_GATHER_S = 3;
    const Options &o;
    std::mutex m;
    std::condition_variable cv;
    std::condition_variable bcv;
    std::deque<Job> q, prep;       // prep: reports whose fingerprints are to be made (build_loop), then in q
    std::vector<std::thread> ths;
    int busy = 0, building = 0;
    bool quit = false;
};

// pieces given back in runs (each counts against the payout address's limit on pieces given back)
static void release_ids(Requests &rq, Worker &w, const std::vector<std::string> &ids) {
    for (size_t i = 0; i < ids.size();) {
        Job j{Job::RELEASE};
        j.w = &w;
        j.body = {{"leases", json::array()}};
        for (; i < ids.size() && j.body["leases"].size() < (size_t)RUN_MAX; i++) j.body["leases"].push_back(ids[i]);
        if (j.body["leases"].size() == 1) j.body = {{"lease", j.body["leases"][0]}};
        rq.push(std::move(j));
    }
}

// the pieces of a lease answer (a proof task is no piece: never given back)
static std::vector<std::string> ids_of(const LeaseResult &r) {
    std::vector<std::string> v;
    if (!r.ok) return v;
    if (!r.L.proof) v.push_back(r.L.id);
    for (auto &x : r.more) if (!x.proof) v.push_back(x.id);
    return v;
}

// ---------------------------------------------------------------- a find

// A find is kept only sealed for the pool, as the site's own .bbfind (web/keep.js, v 2): the key is never written in
// the clear, shown or logged. It is in memory only while it is sealed; from then on the sealed bytes are all there is,
// and they are sent as they are, every time (the pool takes the same find again). The .bbfind is written before
// anything is sent; a restart sends every .bbfind the pool has not answered. Only the pool's server opens it.
struct Find {
    std::string path;          // the file (a .bbfind, or an older bbsearch's .txt); empty while no directory took it
    std::string name;          // the file's name, for a directory that takes it later
    std::string text;          // the .bbfind itself, while it is not on disk yet
    std::string sealed;        // the sealed body for /api/pool/found
    std::string check;         // the sealed body for /api/pool/found/check (empty: none)
    std::string commitment;
    int puzzle = 0;
    bool opens = false;        // sealed by this run: the pool's sealed answer opens with `s`
    Sealed s;
    std::string answer_path() const { return path + ".answer.json"; }
};

std::atomic<int> g_unsaved{0};                 // finds not on disk yet (sealing, or no directory took them): in memory only

static std::string field_of(const std::string &text, const std::string &label) {
    size_t p = 0;
    while ((p = text.find(label, p)) != std::string::npos) {
        if (p == 0 || text[p - 1] == '\n') {
            size_t a = text.find_first_not_of(' ', p + label.size()), e = text.find_first_of(" \r\n", a);
            if (a != std::string::npos) return text.substr(a, e == std::string::npos ? std::string::npos : e - a);
        }
        p += label.size();
    }
    return "";
}

// the directories a find may be written to: --out, else the home directory, else the current one
static std::vector<std::string> find_dirs(const Options &o) {
    std::vector<std::string> dirs = {o.outdir};
    const char *home = getenv("HOME");
#ifdef _WIN32
    if (!home) home = getenv("USERPROFILE");
#endif
    if (home && *home) dirs.push_back(home);
    dirs.push_back(".");
    return dirs;
}

static bool ascii_ok(const std::string &v, size_t max) {
    if (v.empty() || v.size() > max) return false;
    for (unsigned char c : v) if (c < 0x21 || c > 0x7e) return false;
    return true;
}

static bool ends_with(const std::string &s, const std::string &tail) {
    return s.size() >= tail.size() && s.compare(s.size() - tail.size(), tail.size(), tail) == 0;
}

static std::string iso_utc(int64_t t) {
    time_t tt = (time_t)t;
    struct tm g;
#ifdef _WIN32
    gmtime_s(&g, &tt);
#else
    gmtime_r(&tt, &g);
#endif
    char b[32];
    strftime(b, sizeof b, "%Y-%m-%dT%H:%M:%SZ", &g);
    return b;
}

// the find sealed for /api/pool/found ({ lease, key, salt, payout, commitment }, as the site sends it) and the salt
// sealed for /api/pool/found/check; false only if sealing fails (the start's self-test makes that unlikely)
static bool seal_find(const Options &o, const std::string &lease, const U256 &key, const std::string &payout,
                      const std::string &salt, Find &f, std::string &why) {
    const std::string pub = o.transport_pub.empty() ? TRANSPORT_PUB : o.transport_pub;
    json body = {{"lease", lease}, {"key", key.hex()}, {"salt", salt}, {"payout", payout}, {"commitment", f.commitment}};
    json chk = {{"commitment", f.commitment}, {"salt", salt}};
    std::string plain = body.dump();
    Sealed c;
    const bool ok = seal_request("/api/pool/found", plain, pub, f.s, why) && seal_request("/api/pool/found/check", chk.dump(), pub, c, why);
    std::fill(plain.begin(), plain.end(), '\0');
    if (!ok) return false;
    f.sealed = f.s.body;
    f.check = c.body;
    f.opens = true;
    return true;
}

// a find's file: written to --out, else the home directory, else the current one; false with the reasons
static bool save_find(const Options &o, Find &f, std::string &whys) {
    whys.clear();
    for (auto &d : find_dirs(o)) {
        const std::string p = d + "/" + f.name;
        std::string why;
        if (write_private(p, f.text, why)) { f.path = p; f.text.clear(); return true; }
        whys += (whys.empty() ? "" : "; ") + why;
    }
    return false;
}

// what the pool says of a find, for the screen and the answer file: never the key (`published` once it is public)
static json find_view(json v) {
    if (v.is_object()) v.erase("published");
    return v;
}

// a sealed answer of the pool (seal.js): a 200 with { seal: 1, iv, data } is the pool's own; any other 200 is not
static bool looks_sealed(const std::string &body) {
    json a = json::parse(body, nullptr, false);
    return a.is_object() && val(a, "seal", 0) == 1 && a.contains("iv") && a["iv"].is_string() && a.contains("data") && a["data"].is_string();
}

// sends a find until the pool's own sealed answer says it has it, or the pool refuses it; the answer is noted next to
// the file (<file>.answer.json: a find with one is not sent again at the next start). Never gives up by itself
static void send_find(const Options &o, Find &f) {
    g_sending++;
    for (;;) {
        // a find no directory took yet: tried again before every send
        if (f.path.empty() && !f.text.empty()) {
            std::string whys;
            if (save_find(o, f, whys)) {
                g_unsaved--;
                say("The sealed find is saved now: " + f.path + ".");
            }
        }
        const std::string where = f.path.empty() ? std::string("this program's memory only: do NOT stop bbsearch until the pool has it")
                                                 : f.path + " (sealed: only the pool opens it)";
        HttpResp r = http_request("POST", o.server + "/api/pool/found", f.sealed, 60);
        std::string err, why;
        if (r.status == 200) {
            // only the pool opens a sealed request and seals its answer: one that is not sealed (or, sealed by this
            // run, does not open) came from something in the way (a portal, a proxy), and the find is sent again
            json a;
            bool taken = false;
            if (f.opens) {
                std::string ans;
                if (seal_open(f.s, r.body, ans, why)) a = json::parse(ans, nullptr, false);
                taken = a.is_object() && val(a, "ok", false) == true;
                if (!taken) err = a.is_object() ? "the pool's answer without ok: " + plain(find_view(a).dump().substr(0, 200)) : "an answer that is not the pool's (" + why + ")";
            } else {
                taken = looks_sealed(r.body);
                if (!taken) err = "an answer that is not the pool's (not sealed)";
            }
            if (taken) {
                note_date(r.date);
                json view = f.opens && a.contains("find") ? find_view(a["find"]) : json();
                // a find sent from its file: its state from found/check, asked with the salt sealed in the file
                if (!f.opens && !f.check.empty()) {
                    HttpResp c = http_request("POST", o.server + "/api/pool/found/check", f.check, 30);
                    json cj = json::parse(c.body, nullptr, false);
                    if (c.status == 200 && cj.is_object() && val(cj, "recorded", false)) view = find_view(cj);
                }
                std::string status = view.is_object() ? plain(val(view, "status", std::string())) : "";
                say("The pool has the find" + (status.empty() ? std::string(".") : " (" + status + ")."));
                if (view.is_object()) say("Its answer: " + plain(view.dump()));
                json note = {{"taken", iso_utc(unix_now())}, {"commitment", f.commitment}};
                if (view.is_object()) note["find"] = view;
                std::string w2;
                if (!f.path.empty() && !write_private(f.answer_path(), note.dump(2) + "\n", w2)) say("(" + w2 + ")");
                say("Follow it on https://puzzle.bumblebeam.org/proof ." + (f.path.empty() || ends_with(f.path, ".txt") ? std::string() : " The sealed find stays in " + f.path + "."));
                if (f.path.empty()) { g_unsaved--; f.text.clear(); }
                if (ends_with(f.path, ".txt"))
                    say("  " + f.path + " was written by an older bbsearch and holds the key in the clear: the pool has the find now, so delete that file once you no longer need it.");
                break;
            }
        } else {
            json e = json::parse(r.body, nullptr, false);
            const bool api = e.is_object() && e.contains("error") && e["error"].is_string();
            err = r.status ? (api ? plain(e["error"].get<std::string>()) : "HTTP " + std::to_string(r.status)) : r.error;
            if (api && r.status >= 400 && r.status < 500 && r.status != 403 && r.status != 408 && r.status != 429) {
                say("The pool refused the find: " + err + ". It is kept in " + where + "; send it to support@bumblebeam.org.");
                std::string w2;
                if (!f.path.empty()) write_private(f.answer_path(), json({{"refused", r.status}, {"error", err}}).dump() + "\n", w2);
                g_exit = 4;
                // a refused find no file took: kept trying to save it, so support can have it (the key is in no other form)
                while (f.path.empty() && !f.text.empty()) {
                    std::string whys;
                    if (save_find(o, f, whys)) { g_unsaved--; say("The sealed find is saved now: " + f.path + ": send it to support@bumblebeam.org."); break; }
                    say("The sealed find still cannot be saved (" + whys + "): do NOT stop bbsearch, free some space or fix --out; tried again in 15 s.");
                    sleep_ms(15000);
                }
                break;
            }
        }
        say("The find did not get through (" + err + "): sent again in 15 s. It is in " + where +
            (f.path.empty() ? "." : "; keep this running (if it stops, the next start sends it)."));
        sleep_ms(15000);
    }
    g_sending--;
}

// a key of the puzzle: sealed at once and kept only sealed, then sent. Every card stops (the puzzle is over for this pool)
static void found_key(const Options &o, Worker &w, const Lease &L, const U256 &key) {
    g_found = true;
    Find f;
    f.puzzle = L.puzzle;
    const std::string payout = norm_addr(o.addr);
    uint8_t salt[32], kb[32];
    os_random(salt, 32);
    key.to_be(kb);
    std::vector<uint8_t> pre(kb, kb + 32);
    pre.insert(pre.end(), payout.begin(), payout.end());
    pre.insert(pre.end(), salt, salt + 32);
    uint8_t c[32];
    sha256(pre.data(), pre.size(), c);
    std::fill(pre.begin(), pre.end(), 0);
    memset(kb, 0, sizeof kb);
    f.commitment = hex(c, 32);
    std::string saltHex = hex(salt, 32);
    memset(salt, 0, sizeof salt);

    say("################################################################################");
    say("  " + w.tag() + " FOUND THE KEY OF PUZZLE #" + std::to_string(L.puzzle) + " (" + L.address + ")");
    // sealed before anything else; a seal that fails is tried again every 10 s, never given up (the key is nowhere else)
    std::string why;
    g_unsaved++;
    for (int i = 0; !seal_find(o, L.id, key, payout, saltHex, f, why); i++) {
        if (!i) say("  The find cannot be sealed yet (" + why + "): tried again every 10 s. Do NOT stop bbsearch.");
        sleep_ms(10000);
    }
    std::fill(saltHex.begin(), saltHex.end(), '\0');

    json bb = {{"v", 2},
               {"what", "A find sealed for the BumbleBeam puzzle pool by bbsearch: only its server can open it. Send it from any device at "
                        "https://puzzle.bumblebeam.org/send, or mail it to support@bumblebeam.org."},
               {"path", "/api/pool/found"}, {"sealed", json::parse(f.sealed)}, {"puzzle", L.puzzle}, {"address", L.address},
               {"payout", payout}, {"commitment", f.commitment}, {"lease", L.id}, {"source", "pool"},
               {"created", iso_utc(unix_now())}, {"app", "bbsearch " BBSEARCH_VERSION},
               {"check", {{"path", "/api/pool/found/check"}, {"sealed", json::parse(f.check)}}}};
    f.text = bb.dump(2) + "\n";
    char name[128];
    snprintf(name, sizeof name, "bbsearch-FOUND-puzzle%d-%lld-%s%d.bbfind", L.puzzle, (long long)unix_now(), w.dev().find, w.gi.index);
    f.name = name;
    std::string whys;
    if (save_find(o, f, whys)) {
        g_unsaved--;
        say("  Kept sealed in " + f.path + ": only the pool opens it (the key is written nowhere in the clear).");
        say("  Safe to mail to support@bumblebeam.org or to post on puzzle.bumblebeam.org/send from any device.");
    } else {
        say("  The sealed find could not be saved (" + whys + ").");
        say("  It is in this program's memory only: do NOT stop bbsearch until the pool has it.");
        say("  Saving it is tried again before every send (free some space, or fix --out).");
    }
    say("  Sending it sealed to the pool: the prize is claimed through a private relay.");
    say("################################################################################");
    send_find(o, f);
}

// finds the pool has not answered yet (a stop or a crash while sending), in every place a find is written: sent again.
// A .bbfind is sent as it is; a .txt of bbsearch 0.3.2 or older (the key in the clear) is sealed here in memory
static std::vector<Find> pending_finds(const Options &o) {
    std::vector<Find> out;
    std::vector<std::string> seen;
    for (auto &d : find_dirs(o)) {
        const std::vector<std::string> names = list_dir(d);
        for (auto &n : names) {
            if (n.compare(0, 15, "bbsearch-FOUND-") != 0) continue;
            const bool txt = ends_with(n, ".txt"), bbf = ends_with(n, ".bbfind");
            if (!txt && !bbf) continue;
            // an older bbsearch's .bbfind next to its .txt: the .txt's find, sent once
            if (bbf && std::find(names.begin(), names.end(), n.substr(0, n.size() - 7) + ".txt") != names.end()) continue;
            if (std::find(seen.begin(), seen.end(), n) != seen.end()) continue;    // the same directory by two names
            seen.push_back(n);
            Find f;
            f.path = d + "/" + n;
            if (file_exists(f.answer_path())) continue;
            std::string t;
            if (!read_file(f.path, t)) {
                say("A find the pool may not have, that this user cannot read: " + f.path + ". Run bbsearch as the user that wrote it, or send the file to support@bumblebeam.org.");
                continue;
            }
            sscanf(n.c_str(), "bbsearch-FOUND-puzzle%d", &f.puzzle);
            if (bbf) {
                json j = json::parse(t, nullptr, false);
                std::vector<uint8_t> b;
                const bool good = j.is_object() && val(j, "v", 0) == 2 && val(j, "path", std::string()) == "/api/pool/found" && j.contains("sealed") &&
                                  j["sealed"].is_object() && val(j["sealed"], "seal", 0) == 1 && j.contains("commitment") && j["commitment"].is_string() &&
                                  unhex(j["commitment"].get<std::string>(), b) && b.size() == 32;
                if (!good) { say("A find file that cannot be read back: " + f.path + " (send it to support@bumblebeam.org)."); continue; }
                f.sealed = j["sealed"].dump();
                f.commitment = j["commitment"].get<std::string>();
                if (j.contains("check") && j["check"].is_object() && val(j["check"], "path", std::string()) == "/api/pool/found/check" &&
                    j["check"].contains("sealed") && j["check"]["sealed"].is_object())
                    f.check = j["check"]["sealed"].dump();
            } else {
                const std::string lease = field_of(t, "lease"), payout = field_of(t, "payout");
                std::string salt = field_of(t, "salt");
                f.commitment = field_of(t, "commitment");
                U256 key;
                std::vector<uint8_t> b1, b2;
                std::string why;
                if (!ascii_ok(lease, 64) || !ascii_ok(payout, 100) || !unhex(salt, b1) || b1.size() != 32 ||
                    !unhex(f.commitment, b2) || b2.size() != 32 || !U256::parse_hex(field_of(t, "key (hex)"), key) ||
                    !seal_find(o, lease, key, payout, salt, f, why)) {
                    say("A find file that cannot be read back: " + f.path + " (send it to support@bumblebeam.org).");
                    continue;
                }
                std::fill(t.begin(), t.end(), '\0');
            }
            out.push_back(f);
        }
    }
    return out;
}

// ---------------------------------------------------------------- one device

static bool card_test(Worker &w, bool brief = false) {
    std::string rep;
    const bool ok = w.gpu->selftest(rep);
    if (!ok || !brief) say(w.tag() + ": self-test " + (ok ? "passed: " : "FAILED: ") + rep);
    w.planted = ok && rep.compare(0, 4, "all ") == 0 ? atoi(rep.c_str() + 4) : 0;
    w.bprxOk = false;
    if (ok && w.gpu->can_bprx()) {
        // BPRX fingerprints are sent only by a device that gets the known answer (credit never depends on them)
        std::string b;
        w.bprxOk = w.gpu->bprx_selftest(b);
        if (!w.bprxOk || !brief) say(w.tag() + ": " + (w.bprxOk ? b : b + ": this " + w.dev().dev + " sends no BPRX fingerprints") + ".");
    }
    return ok;
}

static size_t pieces_in(const std::deque<Lease> &v) {
    size_t n = 0;
    for (auto &x : v) n += x.proof ? 0 : x.pieces;
    return n;
}

static void work(const Options &o, Requests &rq, Worker &w) {
    std::vector<double> faults;     // times of hard faults (3 in 30 minutes: the card stops)
    std::future<LeaseResult> next;
    bool haveNext = false;
    int lost = 0;                   // pieces in a row that ran out or were taken back: a growing pause
    std::deque<Lease> ahead;        // the rest of a run of pieces, searched in turn
    auto give_back = [&](const Lease &L) {
        Job j{Job::RELEASE};
        j.w = &w; j.lease = L.id; j.body = {{"lease", L.id}};
        rq.push(std::move(j));
    };
    // the pieces held ahead, given back in runs. Each counts against the payout address's limit on pieces given back
    // (an unpinged piece given back is offset only by pieces being searched), so a stop searches them first (below)
    // and only a puzzle solved, a find or a long rest of them goes back
    auto give_back_ahead = [&] {
        while (!ahead.empty()) {
            Job j{Job::RELEASE};
            j.w = &w;
            j.body = {{"leases", json::array()}};
            while (!ahead.empty() && j.body["leases"].size() < (size_t)RUN_MAX) { j.body["leases"].push_back(ahead.front().id); ahead.pop_front(); }
            if (j.body["leases"].size() == 1) j.body = {{"lease", j.body["leases"][0]}};
            rq.push(std::move(j));
        }
    };
    // how many pieces to ask for: those that take this card ~RUN_S at its pace (one while its pace is unknown)
    auto run_of = [&](uint64_t pieceKeys) {
        const double r = w.rate;
        if (!(r > 0) || !pieceKeys) return 1;
        return (int)std::max(1.0, std::min((double)RUN_MAX, std::floor(r * RUN_S / (double)pieceKeys)));
    };
    uint64_t lastCount = 0;
    bool proofsOff = o.no_proofs;   // --no-proofs, or a proof task this client could not read
    // BPRX proof tasks come only on a single lease, and a fast card asks for its pieces in runs: so a card that can do
    // them asks for one piece with bprx_proof at its first lease and then every PROOF_EVERY_S (no task: a piece as any)
    double lastProofAsk = -1e18;
    bool proofRest = false;         // the last request that asked for one got nothing: the next is a plain one
    auto proofRefused = [&] { lastProofAsk = -1e18; proofRest = true; };
    auto proofDue = [&] {
        if (proofRest) { proofRest = false; return false; }
        if (proofsOff || w.gi.cpu || !w.bprxOk.load() || now_s() - lastProofAsk < PROOF_EVERY_S) return false;
        lastProofAsk = now_s();
        return true;
    };
    // a lease of n pieces, or of one with bprx_proof when one is due
    // (a request that got no piece, e.g. a 429, was no asking: after a plain one the next asks for a proof task again)
    auto ask = [&](int n) {
        const bool pr = proofDue();
        LeaseResult r = lease_once(o, w.who, w.dev(), pr ? 1 : n, pr);
        if (pr && !r.ok) proofRefused();
        return r;
    };
    bool nextProof = false;         // the run asked for ahead (ask_ahead) asked for a proof task
    bool newRun = true;             // pieces came in since the live lines' run was counted
    auto take = [&](LeaseResult &r) { newRun = true; if (r.badProof) proofsOff = true; for (auto &x : r.more) ahead.push_back(std::move(x)); r.more.clear(); };
    auto halted = [] { return g_stop || g_found; };
    // a run asked for while a piece is searched. Its pieces are held (w.held) for the watchdog; asked for while the card
    // hangs, they go back at once (the hung card's others went back already)
    auto ask_ahead = [&](int n, bool pr) {
        nextProof = pr;
        w.asking++;
        next = std::async(std::launch::async, [&o, &w, &rq, n, pr] {
            LeaseResult r = lease_once(o, w.who, w.dev(), n, pr);
            const std::vector<std::string> ids = ids_of(r);
            bool back = false;
            {
                std::lock_guard<std::mutex> l(w.m);
                if (w.hung || w.letGo) back = true;      // letGo: Ctrl-C again, nobody takes them in any more
                else {
                    w.heldNext.insert(w.heldNext.end(), ids.begin(), ids.end());
                    uint64_t k = 0;
                    int c = 0;
                    if (r.ok && !r.L.proof) { k = r.L.count; c = r.L.pieces; }
                    for (auto &x : r.more) { k += x.count; c += x.pieces; }
                    w.nextPieces = c;
                    w.nextKeys = k;
                }
            }
            if (back) { release_ids(rq, w, ids); r = LeaseResult(); r.msg = "given back: the " + std::string(w.dev().dev) + " hung"; r.wait = 0; }
            w.asking--;
            return r;
        });
        haveNext = true;
    };
    // the run asked for, taken in (its pieces are then those ahead, held at the next search's start)
    auto take_next = [&] {
        LeaseResult n = next.get();
        haveNext = false;
        if (nextProof && !n.ok) proofRefused();
        std::lock_guard<std::mutex> l(w.m);
        w.heldNext.clear();
        w.nextKeys = 0;
        w.nextPieces = 0;
        return n;
    };
    // the end of a search for the watchdog; true: it hung meanwhile (the pieces it held ahead went back then; the one it
    // searched is its own still). Marked returned at once, so the program's end waits for it instead of leaving it
    auto search_over = [&] {
        std::lock_guard<std::mutex> l(w.m);
        w.beat = 0;
        if (w.hung) w.returned = true;
        return w.hung.load();
    };
    // a search that hung has returned: those it held ahead went back while it hung, so they are dropped; a run asked for
    // meanwhile goes back too (ask_ahead, while still hung), then the watchdog is cleared. The hang's length in s
    auto came_back = [&] {
        if (haveNext) take_next();
        double at;
        { std::lock_guard<std::mutex> l(w.m); w.hung = false; w.returned = false; w.held.clear(); w.heldNext.clear(); at = w.hungAt; }
        ahead.clear();
        w.rate = 0;
        w.pace.clear();
        const double secs = now_s() - at;
        say(w.named() + ": it answers again (" + fmt_dur(secs) + " without an answer): searching on.");
        return secs;
    };
    auto fault = [&](const std::string &why) {
        say(w.tag() + ": " + why);
        const double t = now_s();
        faults.push_back(t);
        faults.erase(std::remove_if(faults.begin(), faults.end(), [&](double x) { return t - x > 1800; }), faults.end());
        if (faults.size() >= 3) { say(w.tag() + ": wrong results 3 times in 30 minutes: this " + w.dev().dev + " stops (" + w.dev().fault + ")."); return false; }
        // the self-test is watched as a search is: a card that hangs in it is said to, and its pieces go back
        bool passed;
        {
            std::lock_guard<std::mutex> l(w.m);
            w.cur.clear();
            w.held.clear();
            for (auto &x : ahead) if (!x.proof) w.held.push_back(x.id);
            w.beat = now_s();
        }
        passed = card_test(w);
        if (search_over()) came_back();
        if (!passed) { say(w.tag() + ": stops."); return false; }
        return true;
    };
#ifdef BB_TEST
    // a test build's BB_TEST_HANG=n:s blocks the n-th search for s seconds before it starts (as a hung card's launch);
    // BB_TEST_HANG_LATE=n:s blocks it inside, once its next run is asked for (held: those pieces go back too)
    int searches = 0;
    bool lateDone = false;
    auto test_spec = [&](const char *name, double &secs) {
        const char *e = getenv(name);
        int n = 0;
        return e && sscanf(e, "%d:%lf", &n, &secs) == 2 && n == searches;
    };
    auto test_hang = [&] {
        ++searches;
        double secs = 0;
        if (test_spec("BB_TEST_HANG", secs)) sleep_ms((int)(secs * 1000));
    };
    auto test_hang_late = [&] {
        double secs = 0;
        if (!lateDone && haveNext && test_spec("BB_TEST_HANG_LATE", secs)) { lateDone = true; sleep_ms((int)(secs * 1000)); }
    };
#endif
    double pieceSecs = 0, pieceKeys = 0;   // the last lease's time and keys: its pace
    // a stop searches the pieces held ahead to the end too, while they take at most 90 s (a run is ~RUN_S)
    bool toldDrain = false;
    auto draining = [&] {
        if (g_abandon) return false;
        // a run asked for before the stop came: held as the others
        if (g_stop && !g_found && haveNext && ahead.empty()) { LeaseResult n = take_next(); if (n.ok) { ahead.push_back(n.L); take(n); } }
        if (!g_stop || g_found || g_hurry || ahead.empty()) return false;
        // their time at the last lease's pace, else (none done yet) at the speed so far; neither known: given back. By their
        // keys: a pack may be ahead of single pieces, or one of those of a pack
        const double r = pieceSecs > 0 ? pieceKeys / pieceSecs : w.rate.load();
        double keys = 0;
        for (auto &x : ahead) keys += (double)x.count;
        if (!(r > 0) || keys / r > 90) return false;
        if (!toldDrain) { toldDrain = true; if (!term_live()) say(w.tag() + ": searching the " + std::to_string(pieces_in(ahead)) + " piece(s) it holds to the end first (" + fmt_dur(keys / r) + ")."); }
        return true;
    };

    while (!g_found && (!g_stop || draining())) {
        if (w.fault.exchange(false) && !fault("a piece failed the pool's checks")) break;
        // a puzzle solved (a report said so): the pieces held of it go back (a next puzzle's stay); at a stop no new
        // piece is asked for
        if (const int sp = w.solved.exchange(0)) {
            std::deque<Lease> keep;
            for (auto &x : ahead) if (x.puzzle > sp) keep.push_back(std::move(x)); else give_back(x);
            ahead.swap(keep);
            if (g_stop && ahead.empty()) break;
        }
        Lease L;
        LeaseResult r;
        bool fromAhead = false;
        if (!ahead.empty()) { r.ok = true; r.L = std::move(ahead.front()); ahead.pop_front(); fromAhead = true; }
        else if (haveNext) { r = take_next(); take(r); }
        else { r = ask(run_of(lastCount)); take(r); }
        while (!r.ok && !halted()) {
            if (r.fatal) { say(w.tag() + ": no piece: " + r.msg); g_exit = 3; g_stop = true; break; }
            w.runKeys = 0;
            say(w.tag() + ": no piece: " + r.msg + ". Trying again in " + std::to_string((int)r.wait) + " s.");
            if (!wait_s(r.wait)) break;
            r = ask(run_of(lastCount));
            take(r);
        }
        if (!r.ok) break;
        L = r.L;
        if (!L.proof) lastCount = L.count;
        if (g_found) { if (!L.proof) give_back(L); break; }
        // a proof task at a stop: dropped (it is not a piece: the pool hands it out again after its end)
        if (g_stop && L.proof) continue;
        // a stop while this was asked for: held as the others (draining() decides)
        if (g_stop && !fromAhead) { ahead.push_front(L); continue; }
        uint64_t rest = L.count;
        for (auto &x : ahead) rest += x.count;
        if (newRun || rest > w.runKeys) { newRun = false; w.runDone = 0; w.runKeys = rest; }
        w.runPieces = (int)pieces_in(ahead) + (L.proof ? 0 : L.pieces);     // those not finished yet
        const uint64_t runBefore = w.runKeys - rest;
        w.runDone = runBefore;
        {
            std::lock_guard<std::mutex> l(w.m);
            w.gone.clear();
            w.cur = L.id;
            w.curExpires = L.expires;
            w.curHold = L.hold;
        }

        const double t0 = now_s();
        double lastPing = t0, lastDone = 0;
        uint64_t lastReal = 0;
        bool pinged = false;
        double silent = 0;              // the longest the pool heard nothing of this piece, s
        bool gone = false, late = false;
        double told = -1e18;            // when the time left of a stop was said last
        auto progress = [&](const Progress &p) {
            // a sign of life is keys searched: the processor's search calls this every 0.25 s whatever its threads do
            w.runDone = runBefore + (p.done > p.behind ? p.done - p.behind : 0);
            if (p.done - p.behind != lastReal) { lastReal = p.done - p.behind; w.beat = now_s(); }
            if (g_found || (g_abandon && p.done < p.total)) return false;    // one searched to its end is reported
            { std::lock_guard<std::mutex> l(w.m); if (w.gone == L.id) { gone = true; return false; } }
            const double left = p.rate > 0 ? (p.total - p.done + p.behind) / p.rate : 1e9;
            // Ctrl-C finishes the piece in progress however long it takes (Ctrl-C again gives it back); a stop that may be
            // cut short (SIGTERM, a closed window, a hang-up), or the pool's refusal, only one that takes 90 s at most
            if (g_stop) {
                if (left > stop_finish_s() && (g_hurry || !g_finish)) return false;
                if (p.rate > 0 && now_s() - told >= 60 && !term_live()) {
                    told = now_s();
                    say(w.tag() + ": finishing the " + (L.pieces > 1 ? std::to_string(L.pieces) + " pieces" : std::string("piece")) + " in progress (" + fmt_dur(left) + " left).");
                }
            }
            // the next piece asked for shortly before this one ends, so the card goes straight on
            // (a run's next piece is already here: asked for when the run's last one is under way)
            if (!haveNext && !g_stop && ahead.empty() && left < 8) { const bool pr = proofDue(); ask_ahead(pr ? 1 : run_of(L.proof ? lastCount : L.count), pr); }
#ifdef BB_TEST
            test_hang_late();
#endif
            const double t = now_s();
            lastDone = (double)p.done;
            if (w.pace.empty()) w.rate = p.rate;            // the first seconds: the piece's own pace
            w.note_keys(t, w.keysBefore + (double)p.done);
            silent = std::max(silent, t - lastPing);
            if (!L.proof && t - lastPing >= w.ping_wait(!pinged)) {
                pinged = true;
                lastPing = t;
                Job j{Job::PING};
                j.w = &w; j.lease = L.id; j.body = {{"lease", L.id}, {"rate", (double)(int64_t)p.rate}};
                rq.push(std::move(j));
            }
            // past the last moment the pool takes its report (in the pool's clock): no use searching it further
            int64_t exp, hold;
            { std::lock_guard<std::mutex> l(w.m); exp = w.curExpires; hold = w.curHold; }
            if (exp && srv_now() > exp + 600 + hold) { late = true; return false; }
            return true;
        };
        // a key of the puzzle is kept and sent the moment it is checked, before the search goes on
        bool mine = false;           // this card found it: its piece is the find's, never given back
        // sealing and sending the key may take long (a pool that does not answer): the watchdog stands aside meanwhile
        auto onFound = [&](const Found &f) {
            if (f.target != 0) return;
            mine = true;
            // the end waits for this card's find (finding), even one marked hung whose launch came back with the key;
            // g_sending from here on, so no end sees no find in flight before found_key counts its own
            {
                std::lock_guard<std::mutex> l(w.m);
                w.beat = 0;
                w.finding = true;
                g_sending++;
            }
            struct Sent { ~Sent() { g_sending--; } } sent;    // balanced however found_key ends
            found_key(o, w, L, f.key);
            // the find is with the pool: watched again as any (its piece is never given back); one marked hung is on its way
            // out of its search (returned), not stuck
            std::lock_guard<std::mutex> l(w.m);
            w.cur.clear();
            if (w.hung) w.returned = true;
            w.finding = false;
            w.beat = now_s();
        };
        std::vector<Found> found;
        bool stopped = false;
        // BPRX: the chunk accumulators of this lease, live before the search starts (moved into the report after it)
        const bool counting = L.bp.on && w.bprxOk && w.gpu->can_bprx();
        auto acc = std::make_shared<bprx::Acc>();
        acc->prefix = L.bp.prefix;
        w.gpu->bprx = counting ? acc.get() : nullptr;
        {
            std::lock_guard<std::mutex> l(w.m);
            w.held.clear();
            for (auto &x : ahead) if (!x.proof) w.held.push_back(x.id);
            w.beat = now_s();
        }
        try {
#ifdef BB_TEST
            test_hang();
#endif
            found = w.gpu->search(L.from, L.count, L.targets, progress, &stopped, onFound);
            w.gpu->bprx = nullptr;
        } catch (std::exception &e) {
            w.gpu->bprx = nullptr;
            // a card that hung kept its piece (the watchdog gave back only those held): it is handled as any here
            if (search_over()) came_back();
            if (g_found) { if (!mine && !L.proof) give_back(L); break; }
            if (!L.proof) give_back(L);
            if (!fault(std::string("piece failed: ") + e.what())) break;
            continue;
        }
        // a card that hung kept its piece (a find from it must stay the finder's): searched to the end, it is reported;
        // after a hang past the pool's silence limit (5 min since its last ping, sent some time before the hang; the ping of
        // the search's return comes too late) the pool has let it go: dropped
        double hungFor = 0;
        if (search_over()) hungFor = came_back();
        if (hungFor > 0 && !L.proof && std::max(silent, now_s() - lastPing) > piece_silent_s() && !mine) {   // a proof task is never pinged
            say(w.tag() + ": the piece it searched is given up (no word to the pool for that long): the next one.");
            give_back(L);                    // still open there when it was never pinged; else the pool just says so
            continue;
        }
        const double secs = now_s() - t0;
        // from here on the piece is this thread's to report or give back, unless the end after g_abandon let it go just now
        {
            std::lock_guard<std::mutex> l(w.m);
            if (w.letGo && !mine) break;
            w.cur.clear();
        }
        w.keysBefore += stopped ? lastDone : (double)L.count;
        if (g_found) { if (!mine && !L.proof) give_back(L); break; }     // the finder's piece is the find's: never given back
        if (stopped) {
            if (gone) Packs::drop(L.id);
            if (gone) say(w.tag() + ": the piece is no longer ours (the pool did not hear from us for a while): the next one.");
            else if (late) say(w.tag() + ": the piece ran past its lease: given back" +
                               (lost ? std::string(" (again: is this computer's clock right? the pool's could not be read)") : std::string(".")));
            if (!gone && !L.proof) give_back(L);
            if (gone || late) {
                // never a quick round of pieces taken and lost (each counts against the payout address)
                w.runKeys = 0;
                const double pause = std::min(300.0, 10.0 * (1 << std::min(5, lost++)));
                say(w.tag() + ": waiting " + std::to_string((int)pause) + " s before the next piece.");
                w.rate = 0;
                w.pace.clear();
                if (!wait_s(pause)) break;
            }
            continue;
        }
        lost = 0;
        const bool counted = counting && acc->chunks() == (L.count >> bprx::CHUNK_BITS);
        if (L.proof) {
            // a proof task: the paths of its picks, no keys, no credit (a find in it went its own way above)
            if (!counted) { say(w.tag() + ": proof task not answered (" + std::string(counting ? "the count came out short" : "no BPRX count") + ")."); continue; }
            Job j{Job::REPORT};
            j.w = &w; j.lease = L.id; j.keys = 0; j.proof = true;
            j.body = {{"lease", L.id}};
            j.deadline = L.expires + 600;
            const bprx::Spec sp = L.bp;
            const std::vector<std::string> picks = L.picks;
            j.finish = [acc, sp, picks](json &b) {
                std::vector<uint64_t> at;
                for (const std::string &pk : picks) at.push_back(strtoull(pk.c_str(), nullptr, 10));
                const std::vector<std::vector<bprx::Hash>> ps = bprx::paths(sp, *acc, 0, at);   // the tree once
                json paths = json::object();
                for (size_t i = 0; i < picks.size(); i++) {
                    json a = json::array();
                    for (const bprx::Hash &h : ps[i]) a.push_back(bprx::hex(h));
                    paths[picks[i]] = a;
                }
                b["bprx"] = {{"paths", paths}};
            };
            rq.push(std::move(j));
            continue;
        }
        if (hungFor <= 0) { pieceSecs = secs; pieceKeys = (double)L.count; }
        json keys = json::array();
        for (auto &f : found) keys.push_back(f.key.hex());
        Job j{Job::REPORT};
        j.w = &w; j.lease = L.id; j.keys = L.count;
        j.body = {{"lease", L.id}, {"keys", keys}, {"rate", (double)(int64_t)(L.count / std::max(secs, 1e-3))}};
        if (w.dev().name) j.body["gpu"] = w.gi.name;
        { std::lock_guard<std::mutex> l(w.m); j.deadline = w.curExpires + 600 + w.curHold; }
        // BPRX: one node per block, the trees built by the queue's build_loop (a 2^33 piece is 2^17 leaves)
        if (counted) {
            const bprx::Spec sp = L.bp;
            // credit never waits for them: at a stop with little time, or past FINGERPRINT_S (many packs ended at once on a slow
            // computer; the pool lets a lease go after 300 s without a word), the report goes without
            const double until = now_s() + FINGERPRINT_S;
            const std::string who = w.tag();
            j.finish = [acc, sp, until, who](json &b) {
                const std::vector<bprx::Hash> nd = bprx::nodes(sp, *acc, [until] {
#ifdef BB_TEST
                    // BB_TEST_TREE_MS=n: that much longer a block, said (tests press Ctrl-C meanwhile)
                    if (const char *e = getenv("BB_TEST_TREE_MS")) { say("TEST: a tree"); sleep_ms(atoi(e)); }
#endif
                    return g_hurry || g_abandon || now_s() > until;
                });
                if (nd.empty()) {
                    if (!g_hurry && !g_abandon) say(who + ": the BPRX fingerprints took too long: the report goes without them (credited all the same).");
                    return;
                }
                json nodes = json::array();
                for (const bprx::Hash &h : nd) nodes.push_back(bprx::hex(h));
                b["bprx"] = {{"nodes", nodes}};
            };
        }
        rq.push(std::move(j));
    }
    // pieces asked for ahead and never searched: given back (never pinged, so they cost nothing)
    if (haveNext) { LeaseResult n = take_next(); if (n.ok) { ahead.push_front(n.L); take(n); } }
    give_back_ahead();
}

// ---------------------------------------------------------------- a device's lasting name in the pool (`who`)

// one per device, kept in --out (bbsearch-state.json): the pool's checks follow a card across restarts as a browser's
static std::string who_of(const Options &o, const GpuInfo &g) {
    const std::string path = o.outdir + "/bbsearch-state.json";
    static std::mutex mu;
    std::lock_guard<std::mutex> l(mu);
    std::string t;
    json st = read_file(path, t) ? json::parse(t, nullptr, false) : json::object();
    if (!st.is_object()) st = json::object();
    if (!st.contains("who") || !st["who"].is_object()) st["who"] = json::object();
    char id[320];
    snprintf(id, sizeof id, "%s%s@%04x:%02x:%02x", g.traits().who, g.name.c_str(), g.pci_domain, g.pci_bus, g.pci_device);
    auto &w = st["who"];
    if (w.contains(id) && w[id].is_string() && w[id].get<std::string>().size() == 32) return w[id].get<std::string>();
    uint8_t r[16];
    os_random(r, 16);
    w[id] = hex(r, 16);
    if (!write_replace(path, st.dump(1) + "\n")) say("Cannot write " + path + ": this " + g.traits().dev + " gets a new name in the pool at every start.");
    return w[id].get<std::string>();
}

Known known_devices(const std::string &outdir) {
    Known k;
    std::string t;
    json st = read_file(outdir + "/bbsearch-state.json", t) ? json::parse(t, nullptr, false) : json();
    if (!st.is_object() || !st.contains("who") || !st["who"].is_object()) return k;
    for (auto &x : st["who"].items()) (x.key().compare(0, strlen(PROCESSOR.who), PROCESSOR.who) == 0 ? k.cpu : k.cards) = true;
    return k;
}

// ---------------------------------------------------------------- entry points

// what to say when no card is usable and the processor was not asked for
static const char *TRY_CPU = "To search on the processor: --cpu (or cpu = yes in bbsearch.conf).";

static bool wants_cpu(const Options &o) { return o.cpu || (!has_cards() && !o.gpu && o.gpus.empty()); }
static bool wants_cards(const Options &o) { return !o.no_gpu && (o.gpu || !o.gpus.empty() || !wants_cpu(o)); }

// the cards to search with (--gpus: some of them); missing: asked for and not there. Where none is usable the program
// ends unless the processor was asked for: a start before the driver is up must end, to be started again
static std::vector<GpuInfo> pick_cards(const Options &o, bool *missing = nullptr) {
    std::vector<GpuInfo> out;
    if (!wants_cards(o)) return out;
    std::string why;
    auto all = cards(why);
    if (!all.empty() && !why.empty()) say("Note: " + why + ".");      // a card listed but left out (the others search)
    if (all.empty()) {
        say(has_cards() ? "No usable " GPU_KIND " GPU: " + why + "." : std::string("This build has no cards: it searches on the processor only."));
        if (missing) *missing = true;
        return out;
    }
    if (o.gpus.empty()) return all;
    for (int i : o.gpus) {
        auto it = std::find_if(all.begin(), all.end(), [&](const GpuInfo &g) { return g.index == i; });
        if (it == all.end()) { say("There is no GPU " + std::to_string(i) + ": skipped."); if (missing) *missing = true; }
        else out.push_back(*it);
    }
    return out;
}

// the processor; beside `cards` that search a logical processor is left free for each (their threads feed them), at
// most half of all
static std::vector<GpuInfo> pick_cpu(const Options &o, int cards) {
    const int hw = cpu_threads(), n = o.threads ? o.threads : std::max(1, hw - std::min(cards, hw / 2));
    std::string why;
    auto c = cpu_list(n, why);
    if (c.empty()) say("No usable processor: " + why);
    return c;
}

static std::string describe(const GpuInfo &g) {
    char b[256];
    if (g.cpu) {
        snprintf(b, sizeof b, "CPU: %s, %d thread%s, %s", g.name.c_str(), g.sms, g.sms == 1 ? "" : "s", g.detail.c_str());
        return b;
    }
#if defined(__APPLE__)
    snprintf(b, sizeof b, "GPU %d: %s, %d cores, Apple GPU family %d, %.1f GB usable", g.index, g.name.c_str(), g.sms, g.major, g.mem / 1073741824.0);
#else
    if (g.vendor == 1)
        snprintf(b, sizeof b, "GPU %d: %s, PCI %s, %d units, gfx %d.%d, %.1f GB", g.index, g.name.c_str(), bus_of(g).c_str(), g.sms, g.major, g.minor, g.mem / 1073741824.0);
    else
        snprintf(b, sizeof b, "GPU %d: %s, PCI %s, %d SMs, compute %d.%d, %.1f GB", g.index, g.name.c_str(), bus_of(g).c_str(), g.sms, g.major, g.minor, g.mem / 1073741824.0);
#endif
    return std::string(b) + (g.watchdog ? ", display" : ", no display");
}

// every card, and the processor (what --cpu would use). 1 when what was asked for is not there: the cards, or with --cpu
// the processor
int run_list(const Options &o) {
    std::string why, whyCpu;
    auto all = cards(why);
    if (all.empty() && has_cards()) printf("No usable " GPU_KIND " GPU: %s\n", why.c_str());
    else if (!all.empty() && !why.empty()) printf("Note: %s\n", why.c_str());
    const auto c = cpu_list(o.threads, whyCpu);
    if (c.empty()) printf("No usable processor: %s\n", whyCpu.c_str());
    for (auto &g : all) printf("%s\n", describe(g).c_str());
    // the threads it searches with beside the cards (--cpu --gpu): one left free a card, as pick_cpu
    int searching = 0;   // the cards that would search beside it (--gpus: those of them listed here)
    for (auto &g : all) searching += o.gpus.empty() || std::find(o.gpus.begin(), o.gpus.end(), g.index) != o.gpus.end();
    const int hw = cpu_threads(), beside = hw - std::min(searching, hw / 2);
    for (auto &g : c) {
        std::string with = has_cards() ? " (with --cpu" : "";
        if (!o.threads && searching && beside < g.sms) with += "; " + std::to_string(beside) + " threads with --cpu --gpu";
        printf("%s%s\n", describe(g).c_str(), (with + (has_cards() ? ")" : "")).c_str());
    }
    return (wants_cpu(o) ? c.empty() : all.empty()) ? 1 : 0;
}

// the first line of a run: the version, and where the settings came from
static void say_version(const Options &o) {
    say("bbsearch " BBSEARCH_VERSION + (o.conf.empty() ? std::string() : ", settings from " + o.conf));
    if (!o.note.empty()) say(o.note);
}

static bool open_gpu(const Options &o, Worker &w, bool allowBlackwell = true) {
    std::string why;
    w.gpu.reset();                      // the old context goes before the new one is made
    w.gpu = w.gi.cpu ? new_processor() : new_card();
    w.gpu->allow_blackwell = allowBlackwell;
    const double t0 = now_s();
    if (!w.gi.cpu && card_fails()) { say(w.tag() + ": cannot use it: a test"); return false; }
    if (!w.gpu->open(w.gi, o.grid, why)) { say(w.tag() + ": cannot use it: " + why); return false; }
    if (!w.gi.cpu && now_s() - t0 > 3) say(w.tag() + ": kernels compiled for this card in " + fmt_dur(now_s() - t0) + " (once: the driver keeps them).");
    if (w.gpu->blackwell) say(w.tag() + ": the kernels tuned for Blackwell.");
    if (!w.gpu->bw_note.empty()) say(w.tag() + ": " + w.gpu->bw_note + ".");
    return true;
}

// open and self-test a card; a Blackwell module that fails its self-test (the driver's compile of it gone wrong) gives
// way to the common one, tested afresh
static bool open_tested(const Options &o, Worker &w) {
    if (!open_gpu(o, w)) return false;
    if (card_test(w, g_brief)) return true;
    if (!w.gpu->blackwell) return false;
    say(w.tag() + ": trying the common kernels instead of Blackwell's.");
    return open_gpu(o, w, false) && card_test(w, g_brief);
}

int run_selftest(const Options &o, bool bench) {
    say_version(o);
    int bad = 0, ncards = 0;
    // BB_BPRX_CROSS=bits with --bench: every device counts the same 2^bits keys (a random chunk-aligned place in #71's
    // range) and the counts must agree: the cards and the processor are independent implementations
    const char *cx = getenv("BB_BPRX_CROSS");
    const int crossBits = cx ? std::max(16, std::min(36, atoi(cx))) : 0;
    U256 crossFrom = U256::from_u64(0);
    uint32_t crossPrefix = 0;
    if (crossBits) {
        uint8_t r[12];
        os_random(r, sizeof r);
        memcpy(&crossFrom.v[0], r, 8);
        crossFrom.v[0] &= ~0xffffULL;
        crossFrom.v[1] = (r[8] & 0x3f) | 0x40;
        crossPrefix = ((uint32_t)r[9] << 4 | (r[10] >> 4)) & 0xfff;
    }
    bprx::Acc crossRef;
    std::string crossRefDev;
    auto test = [&](const GpuInfo &g) {
        Worker w;
        w.gi = g;
        say(describe(g));
        if (!open_tested(o, w)) { bad++; return; }
        ncards += !g.cpu;
        if (!bench) return;
        U256 from;
        uint8_t rnd[16];
        os_random(rnd, 16);
        memcpy(&from.v[0], rnd, 8);
        from.v[1] = (rnd[8] & 0x3f) | 0x40;      // a random place in #71's range
        std::vector<H160> t(BENCH_TARGETS);
        for (auto &h : t) os_random(h.data(), 20);
        // runs of 2^benchBits keys (Traits), each one a search of its own (its start set up anew)
        bool st = false;
        const Traits &d = w.dev();
        const uint64_t piece = 1ULL << d.benchBits;
        const std::string pieceName = std::string(d.slices ? " runs of 2^" : " pool pieces of 2^") + std::to_string(d.benchBits) + " keys, ";
        // below full power two whole work-and-rest cycles at least, so the rate is the cycle's average
        int pieces = 0;
        // with the BPRX count on, as the pool's leases ask for it (a random prefix)
        bprx::Acc bacc;
        uint8_t pr[2];
        os_random(pr, 2);
        bacc.prefix = ((uint32_t)pr[0] << 4 | (pr[1] >> 4)) & 0xfff;
        const double t0 = now_s();
        try {
            while (!g_stop && (pieces < d.benchMin || now_s() - t0 < d.benchSecs || (g_power < 100 && now_s() - t0 < 2 * POWER_CYCLE_S))) {
                w.gpu->bprx = w.bprxOk ? &bacc : nullptr;
                w.gpu->search(from.add(pieces * piece), piece, t, [&](const Progress &) { return !g_stop; }, &st);
                w.gpu->bprx = nullptr;
                pieces++;
            }
        } catch (std::exception &e) { w.gpu->bprx = nullptr; say(w.tag() + ": " + e.what()); bad++; return; }
        const double dt = now_s() - t0;
        if (!pieces) return;
        say(w.tag() + ": " + fmt_rate(pieces * piece / dt) + " (" + std::to_string(pieces) + pieceName + fmt_dur(dt / pieces) +
            " each" + (g_power < 100 ? ", power " + std::to_string(g_power.load()) + "%" : std::string("")) +
            (w.bprxOk ? ", BPRX counted" : "") + ")");
        if (crossBits && w.bprxOk && !g_stop) {
            bprx::Acc a;
            a.prefix = crossPrefix;
            const double c0 = now_s();
            try {
                w.gpu->bprx = &a;
                w.gpu->search(crossFrom, 1ULL << crossBits, t, [&](const Progress &) { return !g_stop; }, &st);
                w.gpu->bprx = nullptr;
            } catch (std::exception &e) { w.gpu->bprx = nullptr; say(w.tag() + ": BPRX cross-check: " + e.what()); bad++; return; }
            uint64_t cand = 0;
            for (uint64_t i = 0; i < a.chunks(); i++) cand += a.w[6 * i];
            if (crossRefDev.empty()) {
                crossRef = a;
                crossRefDev = w.tag();
                say(w.tag() + ": BPRX cross-check: 2^" + std::to_string(crossBits) + " keys at " + crossFrom.hex() + ", prefix " +
                    std::to_string(crossPrefix) + ": " + std::to_string(a.chunks()) + " chunks, " + std::to_string(cand) + " candidates (" + fmt_dur(now_s() - c0) + ")");
            } else if (a.w == crossRef.w) {
                say(w.tag() + ": BPRX cross-check: the same counts as " + crossRefDev + " (" + std::to_string(cand) + " candidates)");
            } else {
                uint64_t diff = 0;
                for (uint64_t i = 0; i < std::min(a.chunks(), crossRef.chunks()); i++)
                    if (memcmp(&a.w[6 * i], &crossRef.w[6 * i], 24)) diff++;
                say(w.tag() + ": BPRX cross-check: DIFFERS from " + crossRefDev + " in " + std::to_string(diff) + " chunk(s)");
                bad++;
            }
        }
    };
    bool missing = false;
    const auto gl = pick_cards(o, &missing);
    for (auto &g : gl) test(g);
    const auto cl = wants_cpu(o) ? pick_cpu(o, ncards) : std::vector<GpuInfo>();
    for (auto &g : cl) test(g);
    if (!ncards && !wants_cpu(o)) say(TRY_CPU);
    return bad || missing || (gl.empty() && cl.empty()) ? 1 : 0;
}

// "2 cards and the processor"
static std::string searches_on(const std::vector<std::unique_ptr<Worker>> &ws) {
    size_t cards = 0;
    for (auto &w : ws) cards += !w->gi.cpu;
    const std::string c = !cards ? "" : std::to_string(cards) + (cards == 1 ? " card" : " cards");
    return cards == ws.size() ? c : c + (cards ? " and " : "") + "the processor";
}

static std::string pad(const std::string &s, size_t n) { return s.size() < n ? s + std::string(n - s.size(), ' ') : s; }

// "RTX 3060 Laptop"
static std::string brief_name(const GpuInfo &g) {
    std::string n = g.name;
    for (const char *p : {"NVIDIA ", "GeForce ", "AMD Radeon "}) if (n.compare(0, strlen(p), p) == 0) n.erase(0, strlen(p));
    if (ends_with(n, " GPU")) n.erase(n.size() - 4);
    if (n.find(" with ") != std::string::npos) n.erase(n.find(" with "));        // "AMD Ryzen 9 5900HX with Radeon Graphics"
    return n;
}

// a device's technical side, a cell each
struct Tech { std::string pci, mem, units, arch, display; };
static Tech tech_of(const GpuInfo &g) {
    Tech t;
    t.pci = bus_of(g);
    if (g.cpu) { t.units = std::to_string(g.sms) + (g.sms == 1 ? " thread" : " threads"); return t; }
    char b[48];
    snprintf(b, sizeof b, "%.0f GB", g.mem / 1073741824.0);
    t.mem = b;
#if defined(__APPLE__)
    t.units = std::to_string(g.sms) + " cores";
    t.arch = "family " + std::to_string(g.major);
#else
    t.units = std::to_string(g.sms) + (g.vendor == 1 ? " CUs" : " SMs");
    t.arch = (g.vendor == 1 ? "gfx " : "compute ") + std::to_string(g.major) + "." + std::to_string(g.minor);
#endif
    t.display = g.watchdog ? "display" : "no display";
    return t;
}

// a line of the header: its name, then the words
static std::string head(const std::string &name, const std::string &text) {
    return name + std::string(name.size() < 9 ? 9 - name.size() : 1, ' ') + " " + text;
}

// the words of a Ctrl-C while the live lines are on (the signal handler only asks for them). The pieces in progress and
// their time as the run's loop last saw them
static std::atomic<int> g_doing{0};
static std::atomic<double> g_doing_left{0};
static std::atomic<bool> g_looping{false};          // the main loop runs: it counts what is being searched
static std::atomic<bool> g_doing_stop{false};       // counted after the stop: the runs asked for ahead are in them
static void words_loop() {
    no_signals_here();
    auto line = [](const char *(*f)()) { const std::string s = trim(f ? f() : ""); if (!s.empty()) say(s); };
    while (!g_say_stop && !g_say_abandon) sleep_ms(50);
    if (g_say_stop && !g_say_abandon) {
        int n = g_doing;
        double left = g_doing_left;
        for (int i = 0; i < 40 && g_looping && !g_doing_stop && !g_say_abandon; i++) sleep_ms(50);
        if (g_doing_stop && g_doing > 0) { n = g_doing; left = g_doing_left; }      // (small pieces: between two of them, 0)
        if (g_finish && !g_unsaved && !g_sending && n > 0)
            say("Stopping: finishing " + std::to_string(n) + (n == 1 ? " piece" : " pieces") + (left > 0 ? ", " + fmt_dur(left) + " left" : std::string()) +
                ". Ctrl-C again quits now, without credit for " + (n == 1 ? "it." : "them."));
        else line(g_stop_msg);
    }
    while (!g_say_abandon) sleep_ms(50);
    line(g_abandon_msg);
}

static std::string bar(double part, int size) {
    const int n = std::max(0, std::min(size, (int)(part * size)));
    return "[" + std::string(n, '#') + TERM_DIM + std::string(size - n, '-') + TERM_END "]";
}
// "78 C  92 W", red while heat slows the card; empty when not known (or not read for 10 s: NVML is stuck)
static std::string sensors_of(const Worker &w) {
    const auto &s = w.sensor;
    if (!s || w.hung || now_s() - s->at > 10) return "";
    std::string t;
    if (s->temp >= 0) t = std::to_string(s->temp.load()) + " C";
    if (s->hot && !t.empty()) t = TERM_BAD + t + ", slowed by heat" TERM_END;
    if (s->watts >= 0) t += (t.empty() ? "" : "  ") + std::to_string(s->watts.load()) + " W";
    return t;
}
static std::string percent(double part) { return std::to_string(std::max(0, std::min(100, (int)(part * 100)))) + "%"; }

// all devices together, as the live lines, the title and the log's line say it
struct Sum { double rate = 0, part = -1, left = 0; uint64_t credited = 0, keys = 0, failed = 0; int pieces = 0; std::string hung; };
static Sum sum_of(const std::vector<std::unique_ptr<Worker>> &ws) {
    Sum s;
    double all = 0, done = 0;
    for (auto &w : ws) {
        s.credited += w->credited;
        s.keys += w->credited_keys;
        s.failed += w->failed;
        if (w->dead) continue;
        if (w->hung) { s.hung += (s.hung.empty() ? "" : ", ") + w->tag(); continue; }
        s.rate += w->rate;
        if (!w->runKeys) continue;
        all += w->all();
        done += (double)w->runDone;
        s.left = std::max(s.left, w->left());
        s.pieces += w->runPieces + (w->then_next() ? w->nextPieces.load() : 0);
    }
    if (all > 0) s.part = done / all;                      // -1: nothing held now
    return s;
}

static std::vector<std::string> live_lines(const std::vector<std::unique_ptr<Worker>> &ws, const Sum &s, double secs, bool wide = true) {
    std::vector<std::string> out;
    // a window too narrow for them: shorter bars and gaps
    auto fit = [&](std::vector<std::string> v) {
        if (wide) for (auto &l : v) if ((int)term_len(l) >= term_width()) return live_lines(ws, s, secs, false);
        return v;
    };
    const std::string sep = wide ? "  |  " : " | ";
    auto cell = [](std::string t, size_t n) { return t.size() < n ? std::string(n - t.size(), ' ') + t : t; };
    auto held = [&](double part, double left) {
        return part < 0 ? std::string("waiting for a piece") : bar(part, wide ? 20 : 10) + cell(percent(part), 5) + "  " + cell(fmt_clock(left), 4) + " left";
    };
    const std::string tail = std::to_string(s.credited) + (s.credited == 1 ? " piece" : " pieces") + (s.failed ? ", " + std::to_string(s.failed) + " refused" : "") +
                             sep + "uptime " + fmt_clock(secs) + (g_power < 100 ? sep + "power " + std::to_string(g_power.load()) + "%" : std::string());
    const std::string speed = s.rate > 0 ? fmt_speed(s.rate) : "starting";
    if (ws.size() == 1) {
        const Worker &w = *ws[0];
        const std::string hw = sensors_of(w);
        out.push_back((w.hung ? TERM_BAD + w.named() + " HANGS" TERM_END : (g_stop ? std::string("Stopping") : speed) + "  " + (w.dead ? std::string("done") : held(s.part, s.left))) +
                      (hw.empty() ? "" : sep + hw) + sep + tail);
        return fit(std::move(out));
    }
    size_t bus = 0;
    for (auto &w : ws) bus = std::max(bus, bus_of(w->gi).size());
    for (auto &w : ws) {
        std::string l = pad(w->tag(), 8) + (bus ? TERM_DIM + pad(bus_of(w->gi), bus) + TERM_END "  " : "");
        const std::string hw = sensors_of(*w);
        if (w->dead) l += g_stop || g_found ? cell("done", 9) : TERM_BAD + cell("stopped", 9) + TERM_END;
        else if (w->hung) l += TERM_BAD + cell("HANGS", 9) + TERM_END;
        else l += cell(w->rate > 0 ? fmt_speed(w->rate) : "starting", 9) + "  " + held(w->runKeys ? (double)w->runDone / w->all() : -1, w->left()) + (hw.empty() ? "" : "  " + hw);
        out.push_back(l);
    }
    out.push_back(pad("Total", 8 + (bus ? bus + 2 : 0)) + cell(g_stop ? "stopping" : speed, 9) + sep + tail);
    return fit(std::move(out));
}

// short: a tab shows ~25 characters
static std::string title_of(const Sum &s) {
    return "bbsearch | " + (g_stop ? std::string("stopping") : s.rate > 0 ? fmt_speed(s.rate) : std::string("starting")) + (s.part < 0 ? "" : " | " + percent(s.part)) +
           (g_power < 100 ? " | power " + std::to_string(g_power.load()) + "%" : std::string()) + (s.hung.empty() ? "" : " | " + s.hung + " hangs");
}

// one device: its name, then what it is and its tests under it, dim
static void head_one(const Worker &w) {
    const Tech t = tech_of(w.gi);
    std::string l;
    for (const std::string &x : {t.pci.empty() ? t.pci : "PCI " + t.pci, t.units, t.arch, t.display, w.gi.cpu ? w.gi.detail : std::string()})
        if (!x.empty()) l += (l.empty() ? "" : " | ") + x;
    term_line(head(w.tag(), brief_name(w.gi) + (t.mem.empty() ? "" : ", " + t.mem)));
    term_line(head("", TERM_DIM + l + TERM_END));
    term_line(head("", TERM_DIM "self-test " TERM_OK "OK" TERM_DIM + (w.planted ? " (" + std::to_string(w.planted) + " planted keys found)" : std::string()) + " | BPRX " +
                       (w.bprxOk ? TERM_OK "OK" : "off") + TERM_END));
}

// several: a table, a row each as its tests end
struct Table {
    size_t pci = 3, name = 5, mem = 6, units = 5, arch = 4;
    void fit(const GpuInfo &g) {
        const Tech t = tech_of(g);
        auto up = [](size_t &n, const std::string &x) { n = std::max(n, x.size()); };
        up(pci, t.pci); up(name, brief_name(g)); up(mem, t.mem); up(units, t.units); up(arch, t.arch);
    }
    std::string row(const std::string &d, const std::string &n, const Tech &t) const {
        return pad(d, 8) + pad(t.pci, pci) + "  " + pad(n, name) + "  " + pad(t.mem, mem) + "  " + pad(t.units, units) + "  " + pad(t.arch, arch) + "  " + pad(t.display, 10) + "  ";
    }
    void top() const { term_line(TERM_DIM + row("Device", "Model", {"PCI", "Memory", "Units", "Arch", "Display"}) + "Test  BPRX" TERM_END); }
    void line(const Worker &w) const {
        Tech t = tech_of(w.gi);
        for (std::string *x : {&t.pci, &t.mem, &t.arch, &t.display}) if (x->empty()) *x = "-";
        t.display = t.display == "display" ? "yes" : t.display == "no display" ? "no" : t.display;
        term_line(row(w.tag(), brief_name(w.gi), t) + TERM_OK "OK" TERM_END "    " + (w.bprxOk ? TERM_OK "OK" TERM_END : TERM_DIM "off" TERM_END));
        if (w.gi.cpu) term_line(pad("", 8) + TERM_DIM + w.gi.detail + TERM_END);
    }
};

static std::string full_path(const std::string &p) {
#ifdef _WIN32
    char b[1024];
    return _fullpath(b, p.c_str(), sizeof b) ? std::string(b) : p;
#else
    char *r = realpath(p.c_str(), nullptr);
    const std::string s = r ? r : p;
    free(r);
    return s;
#endif
}

int run_pool(const Options &o) {
    const double began = now_s();
    term_start();
    struct End { ~End() { term_end(); } } end;             // however this returns
    g_brief = term_live();
    if (term_live()) std::thread(words_loop).detach();
    if (g_brief) { term_line("bbsearch " BBSEARCH_VERSION); if (!o.note.empty()) say(o.note); }
    else say_version(o);
    // before any device: where a find is kept, and that a find can be sealed
    std::string why;
    if (!dir_ready(o.outdir, why)) { say("--out: " + why + ". A found key is saved there: give a directory this user can write."); return 2; }
    if (!seal_selftest(o.transport_pub.empty() ? TRANSPORT_PUB : o.transport_pub, why)) { say("Finds cannot be sealed on this computer (" + why + "): not searching."); return 2; }
    // finds a stop or a crash left unsent: sent again (in the background: searching goes on meanwhile)
    std::thread resend;
    {
        auto pend = pending_finds(o);
        if (!pend.empty()) {
            say(std::to_string(pend.size()) + " find(s) in " + o.outdir + " the pool has not answered yet: sent again.");
            resend = std::thread([&o, pend]() mutable {
                for (auto &f : pend) {
                    try { send_find(o, f); }
                    catch (std::exception &e) { say("Sending " + f.path + " failed: " + e.what() + " (send the file to support@bumblebeam.org)."); }
                }
            });
        }
    }
    std::vector<std::unique_ptr<Worker>> ws;
    const auto picked = pick_cards(o);
    Table tab;
    for (auto &g : picked) tab.fit(g);
    if (wants_cpu(o)) for (auto &g : cpu_list(o.threads, why)) tab.fit(g);
    const bool table = picked.size() + (wants_cpu(o) ? 1 : 0) > 1;
    if (g_brief && table) tab.top();
    auto add = [&](const GpuInfo &g) {
        std::unique_ptr<Worker> w(new Worker());
        w->n = (int)ws.size();
        w->gi = g;
        w->who = who_of(o, g);
        if (!g_brief) say(describe(g));
        else term_set({pad(w->tag(), table ? 8 : 10) + (table ? pad(bus_of(g).empty() ? "-" : bus_of(g), tab.pci) + "  " : "") + brief_name(g) + TERM_DIM ", testing..." TERM_END});
        const bool good = open_tested(o, *w);
        term_set({});
        if (!good) { say(w->tag() + (g_brief ? " (" + brief_name(g) + ")" : std::string()) + ": left out."); return; }
        if (g_brief) { if (table) tab.line(*w); else head_one(*w); }
        ws.push_back(std::move(w));
    };
    for (auto &g : picked) add(g);
    if (wants_cpu(o)) for (auto &g : pick_cpu(o, (int)ws.size())) add(g);
    // from bbsearch.conf: what could search here too and does not, said once a start (a yes or no line ends it)
    if (!o.conf.empty() && !ws.empty()) {
        std::string w2;
        if (!wants_cpu(o) && !o.no_cpu && known_devices(o.outdir).cpu)
            say("The processor searched here before; now only the cards do. For both: cpu = yes and gpu = yes in bbsearch.conf (cpu = no: not said again).");
        else if (!wants_cards(o) && !o.no_gpu && has_cards() && !cards(w2).empty())
            say("There is a card here too that does not search: gpu = yes in bbsearch.conf for both (gpu = no: not said again).");
    }
    if (ws.empty()) { say(std::string("Nothing to search with.") + (wants_cpu(o) ? "" : std::string(" ") + TRY_CPU)); if (resend.joinable()) resend.join(); return 1; }
    if (g_brief && table) term_line("");
    // the pool's state, once, so the searcher sees what it joins
    {
        HttpResp r = http_request("GET", o.server + "/api/pool", "", 20);
        json p = json::parse(r.body, nullptr, false);
        if (r.status == 200 && p.is_object() && !val(p, "puzzle", 0)) say("Pool: no puzzle is open there now.");
        else if (r.status == 200 && p.is_object())
            if (g_brief) {
                term_line(head("Puzzle", "#" + std::to_string(val(p, "puzzle", 0)) + ", " + plain(plain(val(p, "prize_btc", json(0)).dump())) + " BTC. The pool: " + fmt_speed(val(p, "speed", 0.0)) + " from " + std::to_string(val(p, "active", 0)) + " searchers"));
                term_line(head("", TERM_DIM + plain(val(p, "address", std::string("?"))) + TERM_END));
                term_line(head("Prize", plain(plain(val(p, "finder_btc", json(0)).dump())) + " BTC to the finder" +
                    (val(p, "work_btc", 0.0) > 0 ? ", " + plain(plain(val(p, "work_btc", json(0)).dump())) + " BTC to the top " + std::to_string(val(p, "work_top", 50)) + " searchers by keys" : std::string())));
            } else say("Pool: puzzle #" + std::to_string(val(p, "puzzle", 0)) + " (" + plain(val(p, "address", std::string("?"))) + "), " +
                fmt_rate(val(p, "speed", 0.0)) + " from " + std::to_string(val(p, "active", 0)) + " searchers; a find pays " +
                plain(plain(val(p, "finder_btc", json(0)).dump())) + " BTC to the finder" +
                (val(p, "work_btc", 0.0) > 0 ? " and " + plain(plain(val(p, "work_btc", json(0)).dump())) + " BTC to the top " + std::to_string(val(p, "work_top", 50)) + " searchers by keys" : std::string()) +
                ", of " + plain(plain(val(p, "prize_btc", json(0)).dump())) + " BTC.");
        else say("Pool: no answer yet (" + (r.status ? "HTTP " + std::to_string(r.status) : r.error) + "); searching starts anyway.");
    }
    if (g_brief) {
        term_line(head("Payout", norm_addr(o.addr) + (o.worker.empty() ? "" : ", worker " + o.worker)));
        term_line(head("Files", full_path(o.outdir) + TERM_DIM + (o.conf.empty() ? " (finds)" : " (settings, finds)") + TERM_END));
        term_line(head("Keys", "1..5 power 10, 25, 50, 75, 100% (now " + std::to_string(g_power.load()) + "%), Ctrl-C stops"));
        term_line("");
    } else say("Searching for payout address " + norm_addr(o.addr) + (o.worker.empty() ? "" : " as worker " + o.worker) + " on " + searches_on(ws) + ". Found keys go to " + o.outdir + ". Ctrl-C stops (pieces in progress are finished first, however long they take).");
    if (!g_brief) say("Power " + std::to_string(g_power.load()) + "% (--power; keys 1..5 in a terminal: 10, 25, 50, 75, 100%).");
    // Ctrl-C again: the process ends ABANDON_S after it, wherever this run is then
    std::thread([] {
        no_signals_here();
        while (!g_abandon) sleep_ms(50);
        sleep_ms((int)(ABANDON_HARD_S * 1000));
        if (g_quit_hard) g_quit_hard(130);
        std::_Exit(130);
    }).detach();
    std::thread([] {
        no_signals_here();
        while (!g_abandon) sleep_ms(50);
        sleep_ms((int)(ABANDON_S * 1000));
        quit_abandoned();
    }).detach();
    g_can_abandon = true;
    Requests rq(o);
    // NVML: the state of a card that hangs, and (Linux) the driver's Xid errors as they come
    {
        std::vector<GpuInfo> gs;
        std::vector<std::string> names;
        for (auto &w : ws) { gs.push_back(w->gi); names.push_back(w->named()); }
        // one line a card and Xid every 10 s at most (a dying card may send bursts), the others counted in the next
        struct XidSeen { std::mutex m; std::vector<std::pair<std::pair<size_t, unsigned long long>, std::pair<double, int>>> v; };
        auto seen = std::make_shared<XidSeen>();
        nvml_start(gs, [names, seen](size_t i, unsigned long long xid) {
            int more = 0;
            {
                std::lock_guard<std::mutex> l(seen->m);
                auto it = std::find_if(seen->v.begin(), seen->v.end(), [&](const auto &x) { return x.first.first == i && x.first.second == xid; });
                if (it == seen->v.end()) seen->v.push_back({{i, xid}, {now_s(), 0}});
                else if (now_s() - it->second.first < 10) { it->second.second++; return; }
                else { more = it->second.second; it->second = {now_s(), 0}; }
            }
            const std::string m = xid_meaning(xid);
            say(names[i] + ": the driver reports Xid " + std::to_string(xid) + (m.empty() ? "" : " (" + m + ")") +
                (more ? " (and " + std::to_string(more) + " more of it since the last line)" : "") + ".");
        });
    }
    if (g_brief) for (auto &w : ws) w->sensor = nvml_sensor(w->gi);
    for (auto &w : ws) {
        Worker *p = w.get();
        p->th = std::thread([&o, &rq, p] {
            try { work(o, rq, *p); }
            catch (std::exception &e) { say(p->tag() + ": stopped by an error: " + e.what()); }
            p->dead = true;
        });
    }
    double lastLine = now_s(), lastStats = 0, lastDraw = 0, lastCredit = -1e18;
    uint64_t toldCredit = 0;        // the pieces credited that a line has said (a terminal)
    double lastTitle = 0;
    const double started = now_s();
    // --stats: the devices' state (kind: gpu or cpu; the processor has no PCI bus) as JSON every 2 s (a rig's monitor reads it: HiveOS h-stats.sh)
    auto write_stats = [&] {
        nlohmann::json gs = nlohmann::json::array();
        for (auto &w : ws)
            gs.push_back({{"kind", w->dev().find}, {"index", w->gi.index}, {"bus", w->gi.cpu ? json() : json(w->gi.pci_bus)}, {"name", w->gi.name}, {"rate", w->dead || w->hung ? 0.0 : (double)w->rate},
                          {"credited", (uint64_t)w->credited}, {"refused", (uint64_t)w->failed}, {"running", !w->dead}, {"hung", (bool)w->hung}});
        nlohmann::json j = {{"version", BBSEARCH_VERSION}, {"uptime", (int64_t)(now_s() - started)}, {"power", g_power.load()},
                            {"stopping", (bool)g_stop}, {"found", (bool)g_found}, {"unsaved", g_unsaved > 0}, {"gpus", gs}};
        write_replace(o.stats, j.dump() + "\n");
    };
    const double hangS = hang_limit_s();
    // what hangs a card: said once a run, with the first hang
    bool toldWhy = false;
    double lastPass = now_s(), abandonAt = 0;
    bool letGo = false;             // Ctrl-C again, and the searches had their time to return
    g_looping = true;
    while (true) {
        // the end: every device done; at a stop or a find, a hung one is not waited for
        bool all = true;
        if (g_abandon && !abandonAt) abandonAt = now_s();
        // Ctrl-C again: the time a search gets to return (its last launch may bring the key: only from a piece still its own)
        auto waited = [&](Worker &w) {
            if (!abandonAt) return false;
            const double b = w.beat, t = now_s() - abandonAt;
            return t > (b > 0 && abandonAt - b > ABANDON_QUIET_S ? ABANDON_HUNG_S : ABANDON_WAIT_S);
        };
        letGo = abandonAt > 0;
        for (auto &w : ws) if (!w->dead && !waited(*w) && !((g_stop || g_found) && w->hung && !w->finding && !w->returned)) all = false;
        if (all) break;
        sleep_ms(g_stop ? 50 : 250);
        // a pass after a long gap (the computer asleep, the program stopped): every search lost that time alike, so it
        // starts counting again. One time for the whole pass: a stop in the middle of it then counts as the next gap
        const double tp = now_s();
        if (tp - lastPass > std::min(10.0, hangS / 2)) {
            for (auto &w : ws) { std::lock_guard<std::mutex> l(w->m); if (w->beat > 0) w->beat = tp; }
        }
        lastPass = tp;
        // the watchdog: a search with no sign of life for hangS. The pieces it holds ahead go back at once (a hung card would
        // let them expire, each against the payout address), and it shows 0 until its search returns
        for (auto &w : ws) {
            // the finder is not watched while its find is sealed and sent (onFound: beat 0)
            if (w->dead || w->hung) continue;
            std::vector<std::string> back;
            double quiet = 0;
            {
                std::lock_guard<std::mutex> l(w->m);
                const double b = w->beat;
                if (!(b > 0) || (quiet = tp - b) < hangS) continue;
                w->hung = true;
                w->hungAt = b;
                // the piece it searches stays with it: if its launch comes back with the key, the find is taken only from a
                // piece not given back (it goes back at the end if the card still hangs then)
                back.insert(back.end(), w->held.begin(), w->held.end());
                back.insert(back.end(), w->heldNext.begin(), w->heldNext.end());
                w->held.clear();
                w->heldNext.clear();
                g_hung_any = true;
            }
            int n = 0;
            for (auto &id : back) n += Packs::of(id);
            release_ids(rq, *w, back);
            say(w->named() + ": no answer from it for " + std::to_string((int)quiet) + " s: it hangs. " +
                (back.empty() ? std::string("It") : n == 1 ? std::string("The piece it held ahead went back to the pool; it") : "The " + std::to_string(n) + " pieces it held ahead went back to the pool; it") +
                " counts as 0 until it answers again.");
            if (!toldWhy && !w->gi.cpu) {
                toldWhy = true;
                say(std::string("A card that hangs is most often its power (the PCIe power cables, the power supply), its riser, an overclock or undervolt, ") +
#ifdef _WIN32
                    "or the driver (Event Viewer, System log: nvlddmkm or amdkmdag errors). "
#else
                    "or the driver (dmesg: NVIDIA's Xid errors, amdgpu's resets). "
#endif
                    "Moving it to another riser and cable tells the card from its slot; gpus = in bbsearch.conf leaves it out. "
                    "It may also be bbsearch itself: if the card runs well elsewhere, send these lines to support@bumblebeam.org.");
            } else if (!toldWhy) {
                toldWhy = true;
                say("A processor that hangs: its power or cooling, an overclock or undervolt.");
            }
            // what the driver says of it (NVIDIA: NVML), on a thread of its own: it may block on a hung card too
            nvml_state(w->gi, 5, [name = w->named()](const std::string &st) { say(name + ": the driver's view: " + st + "."); });
        }
        if (now_s() - lastStats >= 2) {
            lastStats = now_s();
            if (!o.stats.empty()) write_stats();
        }
        const bool stopping = g_stop;
        const Sum sum = sum_of(ws);
        for (auto &w : ws) if (w->sensor) w->sensor->paused = (bool)w->hung;
        g_doing = sum.pieces;
        g_doing_left = sum.left;
        if (stopping) g_doing_stop = true;
        // the window's title: what a glance at the taskbar should tell
        if (now_s() - lastTitle >= 1) { lastTitle = now_s(); set_title(title_of(sum)); }
        if (term_front()) {
            // a terminal: the state live, a line only for what happened (credits at most once a minute), both through
            // the drawing thread: a terminal may take nothing, and this thread is the watchdog's
            if (now_s() - lastDraw >= 1) {
                lastDraw = now_s();
                const uint64_t n = sum.credited - toldCredit;
                const bool tell = n > 0 && now_s() - lastCredit >= 60 && !g_stop && !g_found;
                if (term_draw(live_lines(ws, sum, now_s() - began), !tell ? "" : stamped("+" + std::to_string(n) + (n == 1 ? " piece" : " pieces") +
                        " credited, total " + std::to_string(sum.credited) + " (" + fmt_count((double)sum.keys) + " keys)")) && tell) {
                    toldCredit = sum.credited;
                    lastCredit = now_s();
                }
            }
        } else if (now_s() - lastLine >= 30 && !g_stop && !g_found) {
            // a log, or a terminal while bbsearch is in the background
            lastLine = now_s();
            toldCredit = sum.credited;
            std::string per;
            for (auto &w : ws)
                if (!w->dead && (ws.size() > 1 || w->hung)) per += "  " + (w->hung ? w->named() + " HANGS" : w->tag() + " " + fmt_rate(w->rate));
            const int pw = g_power;
            say(fmt_rate(sum.rate) + (sum.part < 0 ? "" : ", pack " + percent(sum.part)) + ", " + std::to_string(sum.credited) + " pieces credited (" + fmt_count((double)sum.keys) + " keys)" + per +
                (pw < 100 ? "  power " + std::to_string(pw) + "%" : std::string("")));
        }
    }
    g_doing_stop = true;
    // a device that still hangs is not waited for: its thread is left (its context too: tearing that down would hang
    // as well), and the program quits at once below, without the destructors that would wait for it
    // the last --stats with every device (a hung one still a row of its own) before the stuck ones are let go
    if (!o.stats.empty()) write_stats();
    std::vector<Worker *> stuck;
    if (letGo) {
        // not waited for any longer: the pieces of each device whose search has not returned go back (never the one a find
        // is being sent from, nor one just searched to its end: its report is under way), then the time limit's end
        for (auto &w : ws) {
            std::vector<std::string> back;
            {
                std::lock_guard<std::mutex> l(w->m);
                if (w->dead) continue;
                if (!w->finding && !w->returned && !w->cur.empty() && w->cur.compare(0, 3, "bp-") != 0) { back.push_back(w->cur); w->cur.clear(); }
                if (!w->finding && !w->returned) w->letGo = true;
                back.insert(back.end(), w->held.begin(), w->held.end());
                back.insert(back.end(), w->heldNext.begin(), w->heldNext.end());
                w->held.clear();
                w->heldNext.clear();
            }
            release_ids(rq, *w, back);
        }
        // at most until that end; a device not known to hang may still return, and gives back what it holds itself
        auto under_way = [&] {
            for (auto &w : ws) if (!w->dead && (!w->hung || w->finding || w->returned || w->asking > 0)) return true;
            return g_releasing > 0 || g_unreported > 0 || g_asking > 0 || g_sending > 0 || g_unsaved > 0;
        };
        while (under_way()) sleep_ms(50);
        quit_abandoned();
    }
    for (auto &w : ws) {
        // stuck: still hung, its search not returned, no find from it under way (read under one lock with its piece, so
        // a find that has begun never has its piece given back)
        bool isStuck = false;
        std::string cur;
        {
            std::lock_guard<std::mutex> l(w->m);
            isStuck = w->hung && !w->dead && !w->finding && !w->returned;
            if (isStuck) cur = w->cur;
        }
        if (isStuck) {
            say(w->named() + " still hangs: bbsearch quits without waiting for it.");
            // the piece it searched when it hung goes back now
            if (!cur.empty() && cur.compare(0, 3, "bp-") != 0) release_ids(rq, *w, {cur});
            if (w->th.joinable()) w->th.detach();
            stuck.push_back(w.release());
        } else if (w->th.joinable()) w->th.join();
    }
    ws.erase(std::remove(ws.begin(), ws.end(), nullptr), ws.end());
    // a run a stuck device was asking for when it hung: its answer goes back (ask_ahead) before the requests end
    for (const double until = now_s() + 90; now_s() < until;) {   // a lease request's own limits: 30 s (curl), ~90 s (WinHTTP)
        bool asking = false;
        for (auto *w : stuck) if (w->asking > 0) asking = true;
        if (!asking) break;
        sleep_ms(100);
    }
    if (!o.stats.empty() && stuck.empty()) write_stats();
    if (term_live()) term_set({"Sending the last reports to the pool..."});
    else say("Sending what is left to send...");
    // after Ctrl-C a pool that is away for a moment does not cost a finished pack (Ctrl-C again ends the wait)
    rq.finish(g_finish && !g_hurry ? 120 : 30);
    if (resend.joinable()) resend.join();
    uint64_t pieces = 0, failed = 0, keys = 0;
    for (auto &w : ws) { pieces += w->credited; failed += w->failed; keys += w->credited_keys; }
    for (auto *w : stuck) { pieces += w->credited; failed += w->failed; keys += w->credited_keys; }
    set_title("bbsearch | done");
    say("Done: " + std::to_string(pieces) + (pieces == 1 ? " piece" : " pieces") + " credited (" + fmt_count((double)keys) + " keys)" + (failed ? ", " + std::to_string(failed) + " refused" : std::string("")) + " in " + fmt_clock(now_s() - began) + ".");
    if (g_abandon) quit_abandoned();
    g_can_abandon = false;
    const int code = g_exit ? g_exit.load() : (g_found || g_stop) ? 0 : 1;   // 1: every card dropped out (faults)
    // the process ends here without waiting for a device that still hangs: nothing is torn down (its thread may still
    // touch the requests, the options, its context)
    if (!stuck.empty()) {
        // a find still being sealed or sent (by a card that came back with it) is waited for: Ctrl-C again quits anyway
        if (g_sending || g_unsaved) say("Waiting for the find to reach the pool before quitting...");
        while (g_sending || g_unsaved) sleep_ms(200);
        term_end();                 // (the process ends without this function's return)
        g_stuck = true;
        if (g_quit_stuck) g_quit_stuck(code);
        fflush(stdout);
        std::_Exit(code);
    }
    return code;
}
