#include "pool.hpp"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <condition_variable>
#include <deque>
#include <future>
#include <memory>
#include <mutex>
#include <thread>
#include "nlohmann/json.hpp"
#include "gpu.hpp"
#include "net.hpp"
#include "seal.hpp"
#include "secp.hpp"
#include "util.hpp"

#include "puzzles.inc"

using json = nlohmann::json;

// the public half of the pool server's transport key (web/engine/seal.js TRANSPORT_PUB)
static const char *TRANSPORT_PUB =
    "042ecd9a89e7c560fe99cb8115556137f1269e7b9f2749f2a17bbd7785614cb9dd26903eea456bea0c4c76b3166ac3bb16299f78511049fe4acbe875294a1c176e";

std::atomic<bool> g_stop{false};
std::atomic<int> g_sending{0};
static std::atomic<bool> g_found{false};      // a key of the puzzle: every card stops at once
static std::atomic<int> g_exit{0};            // the exit code: 3 once the pool refused this client for good
static std::atomic<int64_t> g_skew{0};        // the pool's clock minus ours, s (0 while within 30 s)
static std::mutex g_out;

// the pool's time now: its deadlines (a lease's expires) are in its clock, and a computer's clock may be hours off
static int64_t srv_now() { return unix_now() + g_skew; }

static void say(const std::string &s) {
    std::lock_guard<std::mutex> l(g_out);
    time_t t = time(nullptr);
    struct tm lt;
#ifdef _WIN32
    localtime_s(&lt, &t);
#else
    localtime_r(&t, &lt);
#endif
    char b[16];
    strftime(b, sizeof b, "%H:%M:%S", &lt);
    printf("%s  %s\n", b, s.c_str());
    fflush(stdout);
}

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

static Answer api_post(const Options &o, const std::string &path, const json &body, int timeout_s = 30) {
    Answer a;
    HttpResp r = http_request("POST", o.server + path, body.dump(), timeout_s);
    a.status = r.status;
    if (!r.status) { a.error = r.error.empty() ? "no answer" : r.error; return a; }
    a.body = json::parse(r.body, nullptr, false);
    if (a.body.is_discarded()) a.body = json();
    if (a.status == 200) a.api = a.body.is_object();
    else a.api = a.body.is_object() && a.body.contains("error") && a.body["error"].is_string();
    if (a.status != 200) a.error = a.api ? a.body["error"].get<std::string>() : "HTTP " + std::to_string(a.status) + " (not the pool's answer)";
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
    std::vector<H160> targets;
    int64_t expires = 0, hold = 1800;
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
        L.expires = j.value("expires", (int64_t)0);
        L.hold = j.value("hold", (int64_t)1800);
    } catch (std::exception &e) {
        why = std::string("bad lease: ") + e.what();
        return false;
    }
    return true;
}

struct LeaseResult {
    bool ok = false, fatal = false;
    double wait = 30;               // before asking again
    Lease L;
    std::string msg;
};

static LeaseResult lease_once(const Options &o, const std::string &who) {
    LeaseResult r;
    json body = {{"addr", o.addr}, {"slots", 65536}, {"who", who}};
    if (!o.ref.empty()) body["ref"] = o.ref;
    if (!o.worker.empty()) body["worker"] = o.worker;
    Answer a = api_post(o, "/api/pool/lease", body);
    if (a.ok()) {
        // an object without a lease is not a lease answer (a proxy's {}): asked again, as no answer is
        if (!a.body.contains("lease") || !a.body["lease"].is_string()) { r.msg = "an answer that is not a piece (a proxy in the way?)"; return r; }
        std::string why;
        if (!parse_lease(a.body, r.L, why)) { r.fatal = true; r.msg = why + ". Stopped: please tell support@bumblebeam.org."; return r; }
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
    std::atomic<bool> fault{false}, dead{false};
    std::atomic<int> pingEvery{5};  // s: doubled up to 60 while pings get no answer
    std::mutex m;
    std::string gone;              // a lease the server said is no longer ours (a ping's refusal)
    std::string cur;               // the lease being searched, and its end as the last ping moved it
    int64_t curExpires = 0, curHold = 0;
    std::thread th;
    std::string tag() const { return "GPU " + std::to_string(gi.index); }
};

class Requests {
public:
    explicit Requests(const Options &o) : o(o) {
        for (int i = 0; i < 4; i++) ths.emplace_back([this] { loop(); });
    }
    void push(Job j) {
        { std::lock_guard<std::mutex> l(m); q.push_back(std::move(j)); }
        cv.notify_one();
    }
    // waits until every report is answered (or `secs` passed); then the threads end
    void finish(double secs) {
        const double until = now_s() + secs;
        while (now_s() < until) {
            { std::lock_guard<std::mutex> l(m); if (q.empty() && busy == 0) break; }
            sleep_ms(200);
        }
        { std::lock_guard<std::mutex> l(m); quit = true; }
        cv.notify_all();
        for (auto &t : ths) t.join();
        std::lock_guard<std::mutex> l(m);
        size_t left = 0;
        for (auto &j : q) if (j.kind == Job::REPORT) left++;
        if (left) say(std::to_string(left) + " report(s) not answered before exit: those pieces go back to the pool.");
    }
private:
    void loop() {
        std::unique_lock<std::mutex> l(m);
        while (true) {
            if (quit) return;
            // the first job due: reports and releases before pings
            auto it = q.end();
            double soonest = 1e18, t = now_s();
            for (auto i = q.begin(); i != q.end(); ++i) {
                if (i->next_at <= t) { if (it == q.end() || (it->kind == Job::PING && i->kind != Job::PING)) it = i; }
                else soonest = std::min(soonest, i->next_at);
            }
            if (it == q.end()) {
                if (soonest < 1e18) cv.wait_for(l, std::chrono::milliseconds((int)std::max(50.0, (soonest - t) * 1000)));
                else cv.wait(l);
                continue;
            }
            Job j = std::move(*it);
            q.erase(it);
            busy++;
            l.unlock();
            bool again = run(j);
            l.lock();
            busy--;
            if (again) q.push_back(std::move(j));
        }
    }
    // true: send again later
    bool run(Job &j) {
        Worker *w = j.w;
        if (j.kind == Job::PING) {
            Answer a = api_post(o, "/api/pool/ping", j.body, 15);
            if (a.ok()) {
                w->pingEvery = 5;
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
                w->pingEvery = std::min(60, w->pingEvery * 2);
            }
            return false;
        }
        if (j.kind == Job::RELEASE) {
            Answer a = api_post(o, "/api/pool/release", j.body, 15);
            if (!a.api && ++j.tries < 3) { j.next_at = now_s() + 5; return true; }
            return false;
        }
        Answer a = api_post(o, "/api/pool/report", j.body);
        if (a.ok() || (a.refused() && a.status == 409 && a.error.size() >= 8 && a.error.compare(a.error.size() - 8, 8, " is done") == 0)) {
            w->credited++;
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
        w->failed++;
        say(w->tag() + ": report refused: " + a.error);
        if (a.status == 422 && a.refused()) {
            say(w->tag() + ": the pool's hidden checks found keys missing in a piece: this card may skip keys. It is tested again before it searches on.");
            w->fault = true;
        }
        return false;
    }
    const Options &o;
    std::mutex m;
    std::condition_variable cv;
    std::deque<Job> q;
    std::vector<std::thread> ths;
    int busy = 0;
    bool quit = false;
};

// ---------------------------------------------------------------- a find

// A find as kept on disk (the file is written before anything is sent): what /api/pool/found needs, again
struct Find {
    std::string path, lease, payout, salt, commitment;
    U256 key;
    int puzzle = 0;
};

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

// The find sealed for the pool alone, as the site's own .bbfind (web/keep.js, v 2): the file can be mailed, or posted
// from any device on puzzle.bumblebeam.org/send; only the pool's server opens it. Written next to the key's file
static void write_bbfind(const Options &o, const Find &f) {
    if (f.path.empty() || f.path.size() < 4 || f.path.compare(f.path.size() - 4, 4, ".txt") != 0) return;
    const std::string path = f.path.substr(0, f.path.size() - 4) + ".bbfind";
    if (file_exists(path)) return;
    const std::string pub = o.transport_pub.empty() ? TRANSPORT_PUB : o.transport_pub;
    json body = {{"lease", f.lease}, {"key", f.key.hex()}, {"salt", f.salt}, {"payout", f.payout}, {"commitment", f.commitment}};
    json chk = {{"commitment", f.commitment}, {"salt", f.salt}};
    Sealed a, c;
    std::string why;
    if (!seal_request("/api/pool/found", body.dump(), pub, a, why) || !seal_request("/api/pool/found/check", chk.dump(), pub, c, why)) {
        say("Cannot write the sealed find: " + why);
        return;
    }
    json bb = {{"v", 2}, {"path", "/api/pool/found"}, {"sealed", json::parse(a.body)}, {"commitment", f.commitment}, {"puzzle", f.puzzle},
               {"check", {{"path", "/api/pool/found/check"}, {"sealed", json::parse(c.body)}}}};
    if (write_private(path, bb.dump(2) + "\n", why))
        say("  Sealed copy: " + path + " (only the pool opens it: safe to mail to support@bumblebeam.org or post on puzzle.bumblebeam.org/send).");
    else say("Cannot write the sealed find: " + why);
}

// sends a find until the pool's own sealed answer says it has it, or the pool refuses it; the answer is kept next to
// the file (path.answer.json: a find with one is not sent again at the next start). Never gives up by itself
static void send_find(const Options &o, const Find &f) {
    g_sending++;
    const bool file = !f.path.empty();
    const std::string pub = o.transport_pub.empty() ? TRANSPORT_PUB : o.transport_pub;
    json body = {{"lease", f.lease}, {"key", f.key.hex()}, {"salt", f.salt}, {"payout", f.payout}, {"commitment", f.commitment}};
    const std::string plain = body.dump();
    std::string why;
    for (int tries = 0;; tries++) {
        Sealed s;
        if (!seal_request("/api/pool/found", plain, pub, s, why)) {
            say("Cannot seal the find: " + why + ". The key is in " + f.path + "; tell support@bumblebeam.org.");
            break;
        }
        HttpResp r = http_request("POST", o.server + "/api/pool/found", s.body, 60);
        std::string err;
        if (r.status == 200) {
            // only the pool opens a sealed request and seals its answer: one that does not open came from something
            // in the way (a portal, a proxy), and the find is sent again
            std::string ans;
            json a;
            if (seal_open(s, r.body, ans, why)) a = json::parse(ans, nullptr, false);
            if (a.is_object() && a.value("ok", false) == true) {
                note_date(r.date);
                std::string status = a.contains("find") && a["find"].is_object() ? a["find"].value("status", "") : "";
                say("The pool has the find" + (status.empty() ? std::string(".") : " (" + status + ")."));
                if (a.contains("find")) say("Its answer: " + a["find"].dump());
                std::string w2;
                if (file && !write_private(f.path + ".answer.json", ans + "\n", w2)) say("(" + w2 + ")");
                say("Follow it on https://puzzle.bumblebeam.org/proof ." + (file ? " The key stays in " + f.path + "." : std::string()));
                break;
            }
            err = a.is_object() ? "the pool's answer without ok: " + a.dump().substr(0, 200) : "an answer that is not the pool's (" + why + ")";
        } else {
            json e = json::parse(r.body, nullptr, false);
            const bool api = e.is_object() && e.contains("error") && e["error"].is_string();
            err = r.status ? (api ? e["error"].get<std::string>() : "HTTP " + std::to_string(r.status)) : r.error;
            if (api && r.status >= 400 && r.status < 500 && r.status != 403 && r.status != 408 && r.status != 429) {
                say("The pool refused the find: " + err + ". The key is in " + f.path + "; tell support@bumblebeam.org.");
                std::string w2;
                if (file) write_private(f.path + ".answer.json", json({{"refused", r.status}, {"error", err}}).dump() + "\n", w2);
                g_exit = 4;
                break;
            }
        }
        say("The find did not get through (" + err + "): sent again in 15 s. Keep this running (if it stops, the next start sends it).");
        sleep_ms(15000);
    }
    g_sending--;
}

// a key of the puzzle: kept on disk at once, then sent sealed. Every card stops (the puzzle is over for this pool)
static void found_key(const Options &o, Worker &w, const Lease &L, const U256 &key) {
    g_found = true;
    Find f;
    f.lease = L.id;
    f.key = key;
    f.puzzle = L.puzzle;
    f.payout = norm_addr(o.addr);
    uint8_t salt[32], kb[32];
    os_random(salt, 32);
    key.to_be(kb);
    std::vector<uint8_t> pre(kb, kb + 32);
    pre.insert(pre.end(), f.payout.begin(), f.payout.end());
    pre.insert(pre.end(), salt, salt + 32);
    uint8_t c[32];
    sha256(pre.data(), pre.size(), c);
    f.commitment = hex(c, 32);
    f.salt = hex(salt, 32);

    char name[128];
    snprintf(name, sizeof name, "bbsearch-FOUND-puzzle%d-%lld-gpu%d.txt", L.puzzle, (long long)unix_now(), w.gi.index);
    std::string text =
        "BumbleBeam puzzle pool: the key of puzzle #" + std::to_string(L.puzzle) + "\n"
        "found " + timestamp_utc() + " by bbsearch on " + w.gi.name + "\n\n"
        "address     " + L.address + "\n"
        "key (hex)   0x" + key.hex64() + "\n"
        "key (WIF)   " + wif_compressed(key) + "\n\n"
        "lease       " + f.lease + "\n"
        "payout      " + f.payout + "\n"
        "salt        " + f.salt + "\n"
        "commitment  " + f.commitment + "   (sha256 of key | payout | salt)\n\n"
        "Tell nobody and post it nowhere. Never send a transaction with this key through a public node or wallet:\n"
        "anyone watching the mempool reads the key from it and takes the prize. bbsearch sends it sealed to the pool,\n"
        "which claims the prize through a private relay and pays the finder's share to the payout address above.\n"
        "If bbsearch stops before the pool has it, its next start (with the same --out) sends it again.\n"
        "Questions: support@bumblebeam.org\n";
    // --out first, then the home directory and the current one: the key goes to the screen only if no file takes it
    const std::vector<std::string> dirs = find_dirs(o);
    std::string why, whys;
    bool saved = false;
    for (auto &d : dirs) {
        f.path = d + "/" + name;
        if ((saved = write_private(f.path, text, why))) break;
        whys += (whys.empty() ? "" : "; ") + why;
    }
    say("################################################################################");
    say("  " + w.tag() + " FOUND THE KEY OF PUZZLE #" + std::to_string(L.puzzle) + " (" + L.address + ")");
    if (saved) say("  Saved to " + f.path + " (keep it private).");
    else {
        say("  Could not save it (" + whys + "). The key, written down NOW and shown to nobody:");
        say("  0x" + key.hex64());
        f.path.clear();
    }
    if (saved) write_bbfind(o, f);
    say("  Sending it sealed to the pool: the prize is claimed through a private relay.");
    say("################################################################################");
    send_find(o, f);
}

// finds the pool has not answered yet (a stop or a crash while sending), in every place a find is written: sent again
static std::vector<Find> pending_finds(const Options &o) {
    std::vector<Find> out;
    std::vector<std::string> seen;
    for (auto &d : find_dirs(o)) {
        for (auto &n : list_dir(d)) {
            if (n.compare(0, 15, "bbsearch-FOUND-") != 0 || n.size() < 4 || n.compare(n.size() - 4, 4, ".txt") != 0) continue;
            if (std::find(seen.begin(), seen.end(), n) != seen.end()) continue;    // the same directory by two names
            seen.push_back(n);
            Find f;
            f.path = d + "/" + n;
            if (file_exists(f.path + ".answer.json")) continue;
            std::string t;
            if (!read_file(f.path, t)) {
                say("A find the pool may not have, that this user cannot read: " + f.path + ". Run bbsearch as the user that wrote it, or send the file to support@bumblebeam.org.");
                continue;
            }
            f.lease = field_of(t, "lease");
            f.payout = field_of(t, "payout");
            f.salt = field_of(t, "salt");
            f.commitment = field_of(t, "commitment");
            const std::string k = field_of(t, "key (hex)");
            sscanf(n.c_str(), "bbsearch-FOUND-puzzle%d", &f.puzzle);
            std::vector<uint8_t> b1, b2;
            if (!ascii_ok(f.lease, 64) || !ascii_ok(f.payout, 100) || !unhex(f.salt, b1) || b1.size() != 32 ||
                !unhex(f.commitment, b2) || b2.size() != 32 || !U256::parse_hex(k, f.key)) {
                say("A find file that cannot be read back: " + f.path + " (send it to support@bumblebeam.org).");
                continue;
            }
            out.push_back(f);
        }
    }
    return out;
}

// ---------------------------------------------------------------- one GPU

static bool card_test(Worker &w) {
    std::string rep;
    const bool ok = w.gpu->selftest(rep);
    say(w.tag() + ": self-test " + (ok ? "passed: " : "FAILED: ") + rep);
    return ok;
}

static void work(const Options &o, Requests &rq, Worker &w) {
    std::vector<double> faults;     // times of hard faults (3 in 30 minutes: the card stops)
    std::future<LeaseResult> next;
    bool haveNext = false;
    int lost = 0;                   // pieces in a row that ran out or were taken back: a growing pause
    auto give_back = [&](const Lease &L) {
        Job j{Job::RELEASE};
        j.w = &w; j.lease = L.id; j.body = {{"lease", L.id}};
        rq.push(std::move(j));
    };
    auto fault = [&](const std::string &why) {
        say(w.tag() + ": " + why);
        const double t = now_s();
        faults.push_back(t);
        faults.erase(std::remove_if(faults.begin(), faults.end(), [&](double x) { return t - x > 1800; }), faults.end());
        if (faults.size() >= 3) { say(w.tag() + ": wrong results 3 times in 30 minutes: this card stops (a driver update or undoing an overclock may help)."); return false; }
        if (!card_test(w)) { say(w.tag() + ": stops."); return false; }
        return true;
    };
    auto halted = [] { return g_stop || g_found; };

    while (!halted()) {
        if (w.fault.exchange(false) && !fault("a piece failed the pool's checks")) break;
        Lease L;
        LeaseResult r;
        if (haveNext) { r = next.get(); haveNext = false; }
        else r = lease_once(o, w.who);
        while (!r.ok && !halted()) {
            if (r.fatal) { say(w.tag() + ": no piece: " + r.msg); g_exit = 3; g_stop = true; break; }
            say(w.tag() + ": no piece: " + r.msg + ". Trying again in " + std::to_string((int)r.wait) + " s.");
            if (!wait_s(r.wait)) break;
            r = lease_once(o, w.who);
        }
        if (!r.ok) break;
        L = r.L;
        if (halted()) { give_back(L); break; }
        {
            std::lock_guard<std::mutex> l(w.m);
            w.gone.clear();
            w.cur = L.id;
            w.curExpires = L.expires;
            w.curHold = L.hold;
        }

        const double t0 = now_s();
        double lastPing = t0, lastDone = 0;
        bool gone = false, late = false, told = false;
        auto progress = [&](const Progress &p) {
            if (g_found) return false;
            { std::lock_guard<std::mutex> l(w.m); if (w.gone == L.id) { gone = true; return false; } }
            const double left = p.rate > 0 ? (p.total - p.done) / p.rate : 1e9;
            // a stop finishes the piece in progress (a piece given back after it was searched counts against the
            // payout address's limit), unless that takes long
            if (g_stop) {
                if (left > 90) return false;
                if (!told) { told = true; say(w.tag() + ": finishing the piece in progress (" + fmt_dur(left) + " left)."); }
            }
            // the next piece asked for shortly before this one ends, so the card goes straight on
            if (!haveNext && !g_stop && left < 8) { next = std::async(std::launch::async, lease_once, std::cref(o), w.who); haveNext = true; }
            const double t = now_s();
            lastDone = (double)p.done;
            if (w.pace.empty()) w.rate = p.rate;            // the first seconds: the piece's own pace
            w.note_keys(t, w.keysBefore + (double)p.done);
            if (t - lastPing >= w.pingEvery) {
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
        auto onFound = [&](const Found &f) { if (f.target == 0) { mine = true; found_key(o, w, L, f.key); } };
        std::vector<Found> found;
        bool stopped = false;
        try {
            found = w.gpu->search(L.from, L.count, L.targets, progress, &stopped, onFound);
        } catch (std::exception &e) {
            if (g_found) { if (!mine) give_back(L); break; }
            give_back(L);
            if (!fault(std::string("piece failed: ") + e.what())) break;
            continue;
        }
        const double secs = now_s() - t0;
        w.keysBefore += stopped ? lastDone : (double)L.count;
        if (g_found) { if (!mine) give_back(L); break; }     // the finder's piece is the find's: never given back
        if (stopped) {
            if (gone) say(w.tag() + ": the piece is no longer ours (the pool did not hear from us for a while): the next one.");
            else if (late) say(w.tag() + ": the piece ran past its lease: given back" +
                               (lost ? std::string(" (again: is this computer's clock right? the pool's could not be read)") : std::string(".")));
            if (!gone) give_back(L);
            if (gone || late) {
                // never a quick round of pieces taken and lost (each counts against the payout address)
                const double pause = std::min(300.0, 10.0 * (1 << std::min(5, lost++)));
                say(w.tag() + ": waiting " + std::to_string((int)pause) + " s before the next piece.");
                w.rate = 0;
                w.pace.clear();
                if (!wait_s(pause)) break;
            }
            continue;
        }
        lost = 0;
        json keys = json::array();
        for (auto &f : found) keys.push_back(f.key.hex());
        Job j{Job::REPORT};
        j.w = &w; j.lease = L.id; j.keys = L.count;
        j.body = {{"lease", L.id}, {"keys", keys}, {"rate", (double)(int64_t)(L.count / std::max(secs, 1e-3))}, {"gpu", w.gi.name}};
        { std::lock_guard<std::mutex> l(w.m); j.deadline = w.curExpires + 600 + w.curHold; }
        rq.push(std::move(j));
    }
    // a piece asked for ahead and never searched: given back (it was never pinged, so it costs nothing)
    if (haveNext) { LeaseResult n = next.get(); if (n.ok) give_back(n.L); }
}

// ---------------------------------------------------------------- the card's lasting name in the pool (`who`)

// one per card, kept in --out (bbsearch-state.json): the pool's checks follow a card across restarts as a browser's
static std::string who_of(const Options &o, const GpuInfo &g) {
    const std::string path = o.outdir + "/bbsearch-state.json";
    static std::mutex mu;
    std::lock_guard<std::mutex> l(mu);
    std::string t;
    json st = read_file(path, t) ? json::parse(t, nullptr, false) : json::object();
    if (!st.is_object()) st = json::object();
    if (!st.contains("who") || !st["who"].is_object()) st["who"] = json::object();
    char id[320];
    snprintf(id, sizeof id, "%s@%04x:%02x:%02x", g.name.c_str(), g.pci_domain, g.pci_bus, g.pci_device);
    auto &w = st["who"];
    if (w.contains(id) && w[id].is_string() && w[id].get<std::string>().size() == 32) return w[id].get<std::string>();
    uint8_t r[16];
    os_random(r, 16);
    w[id] = hex(r, 16);
    if (!write_replace(path, st.dump(1) + "\n")) say("Cannot write " + path + ": the card gets a new name in the pool at every start.");
    return w[id].get<std::string>();
}

// ---------------------------------------------------------------- entry points

static std::vector<GpuInfo> pick(const Options &o) {
    std::string why;
    auto all = gpu_list(why);
    if (all.empty()) { say("No usable " GPU_KIND " GPU: " + why); return all; }
    if (o.gpus.empty()) return all;
    std::vector<GpuInfo> out;
    for (int i : o.gpus) {
        auto it = std::find_if(all.begin(), all.end(), [&](const GpuInfo &g) { return g.index == i; });
        if (it == all.end()) say("There is no GPU " + std::to_string(i) + ": skipped.");
        else out.push_back(*it);
    }
    return out;
}

static std::string describe(const GpuInfo &g) {
    char b[256];
#ifdef __APPLE__
    snprintf(b, sizeof b, "GPU %d: %s, %d cores, Apple GPU family %d, %.1f GB usable", g.index, g.name.c_str(), g.sms, g.major, g.mem / 1073741824.0);
#else
    snprintf(b, sizeof b, "GPU %d: %s, %d SMs, compute %d.%d, %.1f GB", g.index, g.name.c_str(), g.sms, g.major, g.minor, g.mem / 1073741824.0);
#endif
    return std::string(b) + (g.watchdog ? ", display" : ", no display");
}

int run_list() {
    std::string why;
    auto all = gpu_list(why);
    if (all.empty()) { printf("No usable " GPU_KIND " GPU: %s\n", why.c_str()); return 1; }
    for (auto &g : all) printf("%s\n", describe(g).c_str());
    return 0;
}

static bool open_gpu(const Options &o, Worker &w, bool allowBlackwell = true) {
    std::string why;
    w.gpu.reset();                      // the old context goes before the new one is made
    w.gpu.reset(new Gpu());
    w.gpu->allow_blackwell = allowBlackwell;
    const double t0 = now_s();
    if (!w.gpu->open(w.gi, o.grid, why)) { say(w.tag() + ": cannot use it: " + why); return false; }
    if (now_s() - t0 > 3) say(w.tag() + ": kernels compiled for this card in " + fmt_dur(now_s() - t0) + " (once: the driver keeps them).");
    if (w.gpu->blackwell) say(w.tag() + ": the kernels tuned for Blackwell.");
    if (!w.gpu->bw_note.empty()) say(w.tag() + ": " + w.gpu->bw_note + ".");
    return true;
}

// open and self-test a card; a Blackwell module that fails its self-test (the driver's compile of it gone wrong) gives
// way to the common one, tested afresh
static bool open_tested(const Options &o, Worker &w) {
    if (!open_gpu(o, w)) return false;
    if (card_test(w)) return true;
    if (!w.gpu->blackwell) return false;
    say(w.tag() + ": trying the common kernels instead of Blackwell's.");
    return open_gpu(o, w, false) && card_test(w);
}

int run_selftest(const Options &o, bool bench) {
    auto gl = pick(o);
    if (gl.empty()) return 1;
    int bad = 0;
    for (auto &g : gl) {
        Worker w;
        w.gi = g;
        say(describe(g));
        if (!open_tested(o, w)) { bad++; continue; }
        if (!bench) continue;
        U256 from;
        uint8_t rnd[16];
        os_random(rnd, 16);
        memcpy(&from.v[0], rnd, 8);
        from.v[1] = (rnd[8] & 0x3f) | 0x40;      // a random place in #71's range
        std::vector<H160> t(256);
        for (auto &h : t) os_random(h.data(), 20);
        // as the pool runs it: pieces of 2^33 keys, each one a search of its own (its start set up anew)
        bool st = false;
        const uint64_t piece = 1ULL << 33;
        // below full power two whole work-and-rest cycles at least, so the rate is the cycle's average
        int pieces = 0;
        const double t0 = now_s();
        try {
            while (!g_stop && (pieces < 4 || (g_power < 100 && now_s() - t0 < 2 * POWER_CYCLE_S))) {
                w.gpu->search(from.add(pieces * piece), piece, t, [&](const Progress &) { return !g_stop; }, &st);
                pieces++;
            }
        } catch (std::exception &e) { say(w.tag() + ": " + e.what()); bad++; continue; }
        const double dt = now_s() - t0;
        if (!pieces) continue;
        say(w.tag() + ": " + fmt_rate(pieces * piece / dt) + " (" + std::to_string(pieces) + " pool pieces of 2^33 keys, " + fmt_dur(dt / pieces) +
            " each" + (g_power < 100 ? ", power " + std::to_string(g_power.load()) + "%" : std::string("")) + ")");
    }
    return bad ? 1 : 0;
}

int run_pool(const Options &o) {
    // before any card: where a find is kept, and that a find can be sealed
    std::string why;
    if (!dir_ready(o.outdir, why)) { say("--out: " + why + ". A found key is saved there: give a directory this user can write."); return 2; }
    if (!seal_selftest(o.transport_pub.empty() ? TRANSPORT_PUB : o.transport_pub, why)) { say("Finds cannot be sealed on this computer (" + why + "): not searching."); return 2; }
    // finds a stop or a crash left unsent: sent again (in the background: searching goes on meanwhile)
    std::thread resend;
    {
        auto pend = pending_finds(o);
        if (!pend.empty()) {
            say(std::to_string(pend.size()) + " find(s) in " + o.outdir + " the pool has not answered yet: sent again.");
            resend = std::thread([&o, pend] {
                for (auto &f : pend) {
                    try { write_bbfind(o, f); send_find(o, f); }
                    catch (std::exception &e) { say("Sending " + f.path + " failed: " + e.what() + " (send the file to support@bumblebeam.org)."); }
                }
            });
        }
    }
    auto gl = pick(o);
    if (gl.empty()) { if (resend.joinable()) resend.join(); return 1; }
    std::vector<std::unique_ptr<Worker>> ws;
    for (auto &g : gl) {
        std::unique_ptr<Worker> w(new Worker());
        w->n = (int)ws.size();
        w->gi = g;
        w->who = who_of(o, g);
        say(describe(g));
        if (!open_tested(o, *w)) { say(w->tag() + ": left out."); continue; }
        ws.push_back(std::move(w));
    }
    if (ws.empty()) { say("No card passed its self-test: nothing to search with."); if (resend.joinable()) resend.join(); return 1; }
    // the pool's state, once, so the searcher sees what it joins
    {
        HttpResp r = http_request("GET", o.server + "/api/pool", "", 20);
        json p = json::parse(r.body, nullptr, false);
        if (r.status == 200 && p.is_object())
            say("Pool: puzzle #" + std::to_string(p.value("puzzle", 0)) + " (" + p.value("address", std::string("?")) + "), " +
                fmt_rate(p.value("speed", 0.0)) + " from " + std::to_string(p.value("active", 0)) + " searchers; a finder gets " +
                std::to_string(p.value("finder_btc", 0)) + " of " + p.value("prize_btc", json(0)).dump() + " BTC.");
        else say("Pool: no answer yet (" + (r.status ? "HTTP " + std::to_string(r.status) : r.error) + "); searching starts anyway.");
    }
    say("Searching for payout address " + norm_addr(o.addr) + (o.worker.empty() ? "" : " as worker " + o.worker) + " on " + std::to_string(ws.size()) + " card(s). Found keys go to " + o.outdir + ". Ctrl-C stops (pieces in progress are finished first).");
    say("Power " + std::to_string(g_power.load()) + "% (--power; keys 1..5 in a terminal: 10, 25, 50, 75, 100%).");
    Requests rq(o);
    for (auto &w : ws) {
        Worker *p = w.get();
        p->th = std::thread([&o, &rq, p] {
            try { work(o, rq, *p); }
            catch (std::exception &e) { say(p->tag() + ": stopped by an error: " + e.what()); }
            p->dead = true;
        });
    }
    double lastLine = now_s(), lastStats = 0;
    const double started = now_s();
    // --stats: the cards' state as JSON every 2 s (a rig's monitor reads it: HiveOS h-stats.sh)
    auto write_stats = [&] {
        nlohmann::json gs = nlohmann::json::array();
        for (auto &w : ws)
            gs.push_back({{"index", w->gi.index}, {"bus", w->gi.pci_bus}, {"name", w->gi.name}, {"rate", w->dead ? 0.0 : (double)w->rate},
                          {"credited", (uint64_t)w->credited}, {"refused", (uint64_t)w->failed}, {"running", !w->dead}});
        nlohmann::json j = {{"version", BBSEARCH_VERSION}, {"uptime", (int64_t)(now_s() - started)}, {"power", g_power.load()},
                            {"stopping", (bool)g_stop}, {"found", (bool)g_found}, {"gpus", gs}};
        write_replace(o.stats, j.dump() + "\n");
    };
    while (true) {
        bool all = true;
        for (auto &w : ws) if (!w->dead) all = false;
        if (all) break;
        sleep_ms(250);
        if (now_s() - lastStats >= 2) {
            lastStats = now_s();
            if (!o.stats.empty()) write_stats();
            // the window's title: what a glance at the taskbar should tell
            double total = 0;
            uint64_t pieces = 0;
            for (auto &w : ws) if (!w->dead) { total += w->rate; pieces += w->credited; }
            set_title("bbsearch - " + (total > 0 ? fmt_rate(total) : std::string("starting")) + " - power " + std::to_string(g_power.load()) +
                      "% - " + std::to_string(pieces) + " pieces" + (g_stop ? " - stopping" : ""));
        }
        if (now_s() - lastLine >= 30 && !g_stop && !g_found) {
            lastLine = now_s();
            double total = 0;
            uint64_t pieces = 0, keys = 0;
            std::string per;
            for (auto &w : ws) {
                if (w->dead) continue;
                total += w->rate;
                pieces += w->credited;
                keys += w->credited_keys;
                if (ws.size() > 1) per += "  " + w->tag() + " " + fmt_rate(w->rate);
            }
            const int pw = g_power;
            say(fmt_rate(total) + ", " + std::to_string(pieces) + " pieces credited (" + fmt_count((double)keys) + " keys)" + per +
                (pw < 100 ? "  power " + std::to_string(pw) + "%" : std::string("")));
        }
    }
    for (auto &w : ws) if (w->th.joinable()) w->th.join();
    if (!o.stats.empty()) write_stats();
    say("Sending what is left to send...");
    rq.finish(30);
    if (resend.joinable()) resend.join();
    uint64_t pieces = 0, failed = 0;
    for (auto &w : ws) { pieces += w->credited; failed += w->failed; }
    say("Done: " + std::to_string(pieces) + " pieces credited" + (failed ? ", " + std::to_string(failed) + " refused" : std::string("")) + ".");
    if (g_exit) return g_exit;
    if (g_found || g_stop) return 0;
    return 1;                        // every card dropped out (faults)
}
