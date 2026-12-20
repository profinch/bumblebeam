// bbsearch: the native GPU client of the BumbleBeam puzzle pool (https://puzzle.bumblebeam.org).
#include <signal.h>
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <atomic>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
#include "gpu.hpp"
#include "net.hpp"
#include "pool.hpp"
#include "secp.hpp"
#include "util.hpp"
#ifdef _WIN32
#include <windows.h>
#include <conio.h>
#include <io.h>
#else
#include <errno.h>
#include <termios.h>
#include <unistd.h>
#endif
#ifdef __APPLE__
#include <IOKit/pwr_mgt/IOPMLib.h>
#endif

#ifndef BBSEARCH_VERSION
#define BBSEARCH_VERSION "dev"
#endif

#if defined(BB_CPU)
#define PROG "bbsearch-cpu"
#define SEARCHES_ON "processors"
#define NEEDS_LINE "Needs nothing else: x86-64 (SSE2, AVX2, SHA extensions used when present) or ARM64"
#elif defined(_WIN32)
#define GRID_DEFAULT "4"
#define GRID_HEADLESS_S "32"
#define NEEDS_LINE "Needs only the NVIDIA driver"
#elif defined(__APPLE__)
#define GRID_DEFAULT "8"
#define GRID_HEADLESS_S "8"
#define NEEDS_LINE "Needs macOS 12 or newer on an Apple silicon Mac (M1 or later)"
#else
#define GRID_DEFAULT "8"
#define GRID_HEADLESS_S "32"
#define NEEDS_LINE "Needs only the NVIDIA driver and libcurl"
#endif
#ifndef PROG
#define PROG "bbsearch"
#define SEARCHES_ON GPU_KIND " GPUs"
#endif

#ifdef BB_CPU
static void usage() {
    printf(
        "bbsearch-cpu " BBSEARCH_VERSION ": search the Bitcoin puzzle with the BumbleBeam pool on this computer's processor\n"
        "\n"
        "  bbsearch-cpu --addr <your Bitcoin address> [options]\n"
        "  bbsearch-cpu      (no options: the settings in bbsearch.conf next to the program; asked at the first start)\n"
        "\n"
        "  --addr ADDR     payout address: your work share (top 50) and, if this computer finds the key, the finder's bonus go there\n"
        "  --ref ADDR      the address of whoever invited you (optional)\n"
        "  --worker NAME   this machine's name on your page of the pool: letters, digits, . _ - and spaces, at most 32\n"
        "  --threads N     how many threads search (default: one a logical processor; see --list)\n"
        "  --power P       10, 25, 50, 75 or 100 (default): the share of the time the threads work, so the draw and\n"
        "                  heat; keys 1..5 change it while running (1 = 10%%, 2 = 25%%, 3 = 50%%, 4 = 75%%, 5 = 100%%)\n"
        "  --out DIR       where a found key is saved, and this processor's name in the pool (default: the current\n"
        "                  directory); a find the pool has not answered is sent again at the next start\n"
        "  --stats FILE    the speed and credited work as JSON every 2 s (for a rig's monitor)\n"
        "  --server URL    the pool (default https://puzzle.bumblebeam.org)\n"
        "  --list          show the processor, its threads and the hash code it uses, and exit\n"
        "  --selftest      test the search (planted keys must be found exactly) and exit\n"
        "  --bench         self-test and measure the speed, then exit\n"
        "  --version\n"
        "\n"
        NEEDS_LINE ".\nA slow processor gets slices (small pieces), a fast one whole pieces, as the pool decides.\n"
        "Ctrl-C stops once the work in progress is finished and reported; Ctrl-C again quits at once.\n");
}
#else
static void usage() {
    printf(
        "bbsearch " BBSEARCH_VERSION ": search the Bitcoin puzzle with the BumbleBeam pool on " GPU_KIND " GPUs\n"
        "\n"
        "  bbsearch --addr <your Bitcoin address> [options]\n"
        "  bbsearch          (no options: the settings in bbsearch.conf next to the program; asked at the first start)\n"
        "\n"
        "  --addr ADDR     payout address: your work share (top 50) and, if one of your cards finds the key, the finder's bonus go there\n"
        "  --ref ADDR      the address of whoever invited you (optional)\n"
        "  --worker NAME   this machine's name on your page of the pool (its cards grouped under it): letters,\n"
        "                  digits, . _ - and spaces, at most 32 (default: none)\n"
        "  --gpus 0,2      which cards (default: all; see --list)\n"
        "  --power P       10, 25, 50, 75 or 100 (default): the share of the time the cards work, so their draw and\n"
        "                  heat; keys 1..5 change it while running (1 = 10%%, 2 = 25%%, 3 = 50%%, 4 = 75%%, 5 = 100%%)\n"
        "  --grid N        thread blocks per multiprocessor, 1..64 (default: " GRID_HEADLESS_S " on a card without\n"
        "                  a display, " GRID_DEFAULT " on one: lower keeps the desktop smoother)\n"
        "  --out DIR       where a found key is saved, and the cards' names in the pool (default: the current\n"
        "                  directory); a find the pool has not answered is sent again at the next start\n"
        "  --stats FILE    the cards' speeds and credited pieces as JSON every 2 s (for a rig's monitor, e.g. HiveOS)\n"
        "  --server URL    the pool (default https://puzzle.bumblebeam.org)\n"
        "  --list          list the cards and exit\n"
        "  --selftest      test every card (planted keys must be found exactly) and exit\n"
        "  --bench         self-test and measure every card's speed, then exit\n"
        "  --version\n"
        "\n"
        NEEDS_LINE ". Ctrl-C stops once the pieces in progress are finished and reported;\n"
        "Ctrl-C again quits at once.\n");
}
#endif

static const char STOP_MSG[] = "\nStopping: the pieces in progress are finished and reported first (Ctrl-C again quits at once)...\n";
static const char SENDING_MSG[] = "\nA find is being sent to the pool: if this quits first, the next start sends it again. Ctrl-C again quits.\n";
static const char UNSAVED_MSG[] = "\nA find is in this program's memory only (no file took it): if this quits now it is LOST. Keep it running; Ctrl-C again quits anyway.\n";
static const char *stop_msg() { return g_unsaved ? UNSAVED_MSG : g_sending ? SENDING_MSG : STOP_MSG; }

#ifdef _WIN32
static BOOL WINAPI on_ctrl(DWORD ev) {
    if (g_stop) ExitProcess(130);
    g_stop = true;
    fputs(stop_msg(), stdout);
    fflush(stdout);
    // a closed console window ends the process ~5 s after this returns: time for the releases and reports in flight
    // (the pieces held ahead go back at once, not searched first)
    if (ev == CTRL_CLOSE_EVENT || ev == CTRL_LOGOFF_EVENT || ev == CTRL_SHUTDOWN_EVENT) { g_hurry = true; Sleep(4500); }
    return TRUE;
}
#else
static void keys_restore();
static void on_sig(int sig) {
    if (g_stop) { keys_restore(); _exit(130); }
    // SIGTERM (a service manager, docker stop) may kill soon after: the pieces held ahead go back at once
    if (sig == SIGTERM) g_hurry = true;
    g_stop = true;
    const char *m = stop_msg();
    if (write(1, m, strlen(m)) < 0) {}
}
#endif

static const int POWER_STEPS[5] = {10, 25, 50, 75, 100};

// keys 1..5 set the power while running, when the input is a terminal (not under a service or a pipe)
#ifdef _WIN32
static std::atomic<int> g_close_code{-1};      // the program has ended: a key closes the window with this code
static std::atomic<bool> g_keys{false};
static void key_loop() {
    while (true) {
        int c = _getch();
        if (g_close_code >= 0) ExitProcess(g_close_code);
        if (c >= '1' && c <= '5') {
            g_power = POWER_STEPS[c - '1'];
            printf("Power %d%%\n", g_power.load());
            fflush(stdout);
        }
    }
}
static void keys_start() {
    if (!_isatty(_fileno(stdin))) return;
    g_keys = true;
    std::thread(key_loop).detach();
}
static void close_on_key(int code) {
    if (!_isatty(_fileno(stdin))) return;
    g_close_code = code;
    if (g_keys) { while (true) Sleep(1000); }     // the key thread reads the key and ends the process
    _getch();
}
static bool isatty_in() { return _isatty(_fileno(stdin)) != 0; }
#else
static struct termios g_tio;
static bool g_tio_set = false;
static void keys_restore() { if (g_tio_set) tcsetattr(0, TCSANOW, &g_tio); }
static void key_loop() {
    char c;
    while (true) {
        const ssize_t n = read(0, &c, 1);
        if (n == 0) return;                                    // end of input
        if (n < 0) {                                           // put in the background (SIGTTIN ignored: EIO), or a signal
            if (errno != EIO && errno != EINTR) return;
            usleep(500000);
            continue;
        }
        if (c >= '1' && c <= '5') {
            g_power = POWER_STEPS[c - '1'];
            printf("Power %d%%\n", g_power.load());
            fflush(stdout);
        }
    }
}
static void keys_start() {
    // a terminal of the foreground job only: a background job reading the terminal would be stopped (SIGTTIN)
    if (!isatty(0) || tcgetpgrp(0) != getpgrp()) return;
    if (tcgetattr(0, &g_tio) == 0) {
        struct termios t = g_tio;
        t.c_lflag &= ~(ICANON | ECHO);     // a key at a time, not echoed; Ctrl-C still a signal (ISIG kept)
        t.c_cc[VMIN] = 1;
        t.c_cc[VTIME] = 0;
        if (tcsetattr(0, TCSANOW, &t) == 0) { g_tio_set = true; atexit(keys_restore); }
    }
    signal(SIGTTIN, SIG_IGN);              // after Ctrl-Z and bg a read fails (EIO) instead of stopping the program
    std::thread(key_loop).detach();
}
static bool isatty_in() { return isatty(0) != 0; }
#endif

struct ArgError : std::runtime_error { using std::runtime_error::runtime_error; };

static int int_arg(const std::string &name, const std::string &v, int lo, int hi) {
    char *e = nullptr;
    long x = strtol(v.c_str(), &e, 10);
    if (v.empty() || *e || x < lo || x > hi) throw ArgError(name + ": a number from " + std::to_string(lo) + " to " + std::to_string(hi));
    return (int)x;
}

// --worker: the pool keeps letters, digits, . _ - and spaces, at most 32 (api/pool.js), and drops any other name, so a
// wrong one is refused here, where it can be fixed
static std::string worker_arg(const std::string &v) {
    std::string w = trim(v);
    bool ok = !w.empty() && w.size() <= 32;
    for (char c : w) ok = ok && (isalnum((unsigned char)c) || c == '.' || c == '_' || c == '-' || c == ' ');
    if (!ok) throw ArgError("--worker: letters, digits, . _ - and spaces, 1 to 32 of them");
    return w;
}

static int power_arg(const std::string &v) {
    const int p = int_arg("--power", v, 10, 100);
    for (int q : POWER_STEPS) if (q == p) return p;
    throw ArgError("--power: 10, 25, 50, 75 or 100");
}

// the options; -1 to go on, else the exit code (--help, --version)
static int parse_args(const std::vector<std::string> &args, Options &o) {
    for (size_t i = 0; i < args.size(); i++) {
        const std::string &a = args[i];
        auto val = [&](const char *name) -> std::string {
            if (i + 1 >= args.size()) throw ArgError(std::string(name) + " needs a value");
            return args[++i];
        };
        if (a == "--addr") o.addr = val("--addr");
        else if (a == "--ref") o.ref = val("--ref");
        else if (a == "--worker") o.worker = worker_arg(val("--worker"));
        else if (a == "--server") o.server = val("--server");
        else if (a == "--out") o.outdir = val("--out");
        else if (a == "--stats") o.stats = val("--stats");
#ifdef BB_TEST
        else if (a == "--transport-pub") o.transport_pub = val("--transport-pub");   // test builds only: a local stack's key
#endif
        else if (a == "--power") o.power = power_arg(val("--power"));
#ifdef BB_CPU
        else if (a == "--threads") g_cpu_threads = int_arg("--threads", val("--threads"), 1, 4096);
#else
        else if (a == "--grid") o.grid = int_arg("--grid", val("--grid"), 1, 64);
        else if (a == "--gpus") {
            std::string s = val("--gpus");
            o.gpus.clear();
            if (s != "all") {
                size_t p = 0;
                while (p < s.size()) {
                    size_t q = s.find(',', p);
                    if (q == std::string::npos) q = s.size();
                    o.gpus.push_back(int_arg("--gpus", s.substr(p, q - p), 0, 63));
                    p = q + 1;
                }
            }
        }
#endif
        else if (a == "--list") o.list = true;
        else if (a == "--selftest") o.selftest_only = true;
        else if (a == "--bench") o.bench = true;
        else if (a == "--version") { printf(PROG " %s\n", BBSEARCH_VERSION); return 0; }
        else if (a == "-h" || a == "--help") { usage(); return 0; }
        else throw ArgError("unknown option " + a + " (see --help)");
    }
    return -1;
}

// ---------------------------------------------------------------- started without options: bbsearch.conf

// "key = value" lines next to the program (# comments): the options without their "--"
static const char CONF_NAME[] = "bbsearch.conf";
#ifdef BB_CPU
static const char *CONF_KEYS[] = {"addr", "ref", "worker", "power", "threads", "out", "server", "stats"};
static const char *CONF_OTHER[] = {"gpus", "grid"};          // the card build's: skipped (one bbsearch.conf for both)
#else
static const char *CONF_KEYS[] = {"addr", "ref", "worker", "power", "gpus", "grid", "out", "server", "stats"};
static const char *CONF_OTHER[] = {"threads"};               // the processor build's: skipped
#endif


static std::vector<std::string> conf_args(const std::string &path, const std::string &text) {
    std::vector<std::string> args;
    size_t p = 0;
    int line = 0;
    while (p <= text.size()) {
        size_t q = text.find('\n', p);
        if (q == std::string::npos) q = text.size();
        std::string l = trim(text.substr(p, q - p));
        p = q + 1;
        line++;
        if (l.empty() || l[0] == '#') continue;
        if (l.size() >= 3 && (unsigned char)l[0] == 0xef && (unsigned char)l[1] == 0xbb && (unsigned char)l[2] == 0xbf) l = trim(l.substr(3));   // a BOM (Notepad)
        const size_t eq = l.find('=');
        const std::string k = trim(l.substr(0, eq)), v = eq == std::string::npos ? "" : trim(l.substr(eq + 1));
        bool known = false, other = false;
        for (const char *c : CONF_KEYS) known = known || k == c;
        for (const char *c : CONF_OTHER) other = other || k == c;
        if (other && eq != std::string::npos) continue;
        if (!known || eq == std::string::npos) {
            std::string list;
            for (const char *c : CONF_KEYS) list += (list.empty() ? "" : ", ") + std::string(c);
            throw ArgError(path + " line " + std::to_string(line) + ": \"" + l + "\" is not one of: " + list + " (as key = value)");
        }
        if (v.empty()) continue;
        args.push_back("--" + k);
        args.push_back(v);
    }
    return args;
}

static bool read_line(std::string &out) {
    char b[512];
    if (!fgets(b, sizeof b, stdin)) return false;
    out = trim(b);
    return true;
}

// first start without options: the address and the power asked, kept in bbsearch.conf
static bool first_setup(const std::string &path) {
    printf(PROG " %s: the BumbleBeam puzzle pool's searcher for " SEARCHES_ON " (https://puzzle.bumblebeam.org)\n\n"
           "First start: two questions. The answers are kept in\n  %s\n(edit that file to change them, or delete it to be asked again).\n\n",
           BBSEARCH_VERSION, path.c_str());
    std::string addr, why;
    while (true) {
        printf("Your Bitcoin address (your work share as one of the top 50, and the finder's bonus if " FINDER " finds the key):\n> ");
        fflush(stdout);
        if (!read_line(addr)) return false;
        if (addr.empty()) continue;
        if (btc_address_ok(addr, why)) break;
        printf("That is not a Bitcoin address: %s. Paste it again.\n\n", why.c_str());
    }
    int power = 100;
    while (true) {
        printf("\nPower: 1 = 10%%, 2 = 25%%, 3 = 50%%, 4 = 75%%, 5 = 100%% (Enter: 100%%; keys 1..5 change it while it runs)\n> ");
        fflush(stdout);
        std::string a;
        if (!read_line(a)) return false;
        if (a.empty()) break;
        if (a.size() == 1 && a[0] >= '1' && a[0] <= '5') { power = POWER_STEPS[a[0] - '1']; break; }
    }
    const std::string text =
        "# bbsearch settings, written at the first start. Edit them here (one \"key = value\" a line), or delete this\n"
        "# file to be asked again. The options are those of bbsearch --help without their \"--\".\n"
        "addr = " + addr + "\n"
        "power = " + std::to_string(power) + "\n"
        "# ref = the address of whoever invited you\n"
        "# worker = this machine's name on your page of the pool\n"
#ifdef BB_CPU
        "# threads = 8         (how many threads search; default one a logical processor)\n"
#else
        "# gpus = 0,1          (which cards: see bbsearch --list; default all)\n"
        "# grid = 4            (blocks per multiprocessor: lower keeps the desktop smoother)\n"
#endif
        "# out = C:\\finds      (where a found key is saved; default next to the program)\n";
    if (!write_replace(path, text)) { printf("Cannot write %s: run it from a folder you can write to.\n", path.c_str()); return false; }
    printf("\nSaved. Starting.\n\n");
    return true;
}

// ---------------------------------------------------------------- the window (Windows)

#ifdef _WIN32
// the console is this program's own (started from Explorer, not from a command prompt): it closes when we end, so we
// wait for a key first, or an error would vanish unread
static bool own_console() {
    DWORD ids[2];
    return GetConsoleProcessList(ids, 2) == 1;
}
static void win_setup() {
    // QuickEdit: a click in the window starts a selection and freezes every write to it, and with them the cards'
    // threads (their log lines): a piece would expire. Off (the address was asked before, pasting still worked)
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    DWORD m;
    if (GetConsoleMode(in, &m)) SetConsoleMode(in, (m & ~ENABLE_QUICK_EDIT_MODE) | ENABLE_EXTENDED_FLAGS);
    // no sleep while searching (the display may still turn off); for this thread, which lives as long as the search
    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
}
#endif

static int run(int argc, char **argv) {
    Options o;
#ifdef BB_TEST
    // test builds only: a local stack for a start without options (the first-start questions tested end to end)
    if (const char *e = getenv("BB_TEST_SERVER")) o.server = e;
    if (const char *e = getenv("BB_TEST_TRANSPORT_PUB")) o.transport_pub = e;
#endif
    std::vector<std::string> args(argv + 1, argv + argc);
    if (args.empty()) {
        // started without options (a double click): the settings file next to the program, asked for the first time
#ifdef _WIN32
        const std::string path = exe_dir() + "\\" + CONF_NAME;
#else
        const std::string path = exe_dir() + "/" + CONF_NAME;
#endif
        std::string text;
        if (!read_file(path, text)) {
            if (!isatty_in()) { usage(); fprintf(stderr, "\n--addr is required (or a %s next to the program).\n", CONF_NAME); return 2; }
            if (!first_setup(path)) return 2;
            if (!read_file(path, text)) return 2;
        }
        o.outdir = exe_dir();
        args = conf_args(path, text);
        printf("Settings from %s\n", path.c_str());
    }
    const int r = parse_args(args, o);
    if (r >= 0) return r;
    while (!o.server.empty() && o.server.back() == '/') o.server.pop_back();
#ifdef _WIN32
    SetConsoleCtrlHandler(on_ctrl, TRUE);
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_sig;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, nullptr);
    sigaction(SIGTERM, &sa, nullptr);
    // a hang-up stops as Ctrl-C does, unless it is ignored already (nohup): then it stays ignored
    struct sigaction old;
    if (sigaction(SIGHUP, nullptr, &old) == 0 && old.sa_handler != SIG_IGN) sigaction(SIGHUP, &sa, nullptr);
    signal(SIGPIPE, SIG_IGN);
#endif
    g_power = o.power;
    if (o.list) return run_list();
    if (o.selftest_only || o.bench) return run_selftest(o, o.bench);
    if (o.addr.empty()) { usage(); fprintf(stderr, "\n--addr is required: your Bitcoin address for your rewards.\n"); return 2; }
    // a typo in the payout address is refused here, not found out after a find
    std::string why;
    for (const std::string *a : {&o.addr, &o.ref}) {
        if (a->empty() && a == &o.ref) continue;
        if (!btc_address_ok(*a, why)) {
            fprintf(stderr, "%s (%s) is not a Bitcoin address: %s\n", a == &o.addr ? "--addr" : "--ref", a->c_str(), why.c_str());
            return 2;
        }
    }
    if (!http_init("bbsearch/" BBSEARCH_VERSION UA_TAG, why)) { fprintf(stderr, "No HTTPS: %s\n", why.c_str()); return 2; }
#ifdef BB_TEST
    if (!o.transport_pub.empty()) printf("TEST BUILD: finds are sealed for %s\n", o.transport_pub.c_str());
#endif
#ifdef _WIN32
    win_setup();
#endif
#ifdef __APPLE__
    // no idle sleep while searching (the display may still turn off); released when the process ends
    IOPMAssertionID noSleep;
    IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionLevelOn,
                                CFSTR("bbsearch is searching the Bitcoin puzzle"), &noSleep);
#endif
    keys_start();
    return run_pool(o);
}

int main(int argc, char **argv) {
    int code;
    try { code = run(argc, argv); }
    catch (ArgError &e) { fprintf(stderr, "%s\n", e.what()); code = 2; }
#ifdef _WIN32
    if (own_console() && isatty_in()) {
        printf("\nbbsearch has ended (code %d). Press a key to close this window.\n", code);
        fflush(stdout);
        close_on_key(code);
    }
#endif
    return code;
}
