// bbsearch: the native client of the BumbleBeam puzzle pool (https://puzzle.bumblebeam.org), on cards and processors.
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
#include "term.hpp"
#include "util.hpp"
#ifdef _WIN32
#include <windows.h>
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

#if defined(_WIN32)
#define GRID_DEFAULT "4"
#define GRID_HEADLESS_S "32"
#define NEEDS_LINE "Cards need only their driver (an AMD card: one with HIP, Adrenalin 24 or newer), the processor nothing"
#elif defined(__APPLE__)
#define GRID_DEFAULT "8"
#define GRID_HEADLESS_S "8"
#define NEEDS_LINE "Needs macOS 12 or newer on an Apple silicon Mac (M1 or later)"
#else
#define GRID_DEFAULT "8"
#define GRID_HEADLESS_S "32"
#define NEEDS_LINE "Needs libcurl; NVIDIA cards their driver, AMD cards ROCm's HIP runtime, the processor nothing more"
#endif

static void usage() {
    printf(
        "bbsearch " BBSEARCH_VERSION ": search the Bitcoin puzzle with the BumbleBeam pool on %s\n"
        "\n"
        "  bbsearch --addr <your Bitcoin address> [options]\n"
        "  bbsearch          (no options: the settings in bbsearch.conf next to the program; asked at the first start)\n"
        "\n"
        "  --addr ADDR     payout address: your work share (top 50) and, if this computer finds the key, the finder's bonus go there\n"
        "  --ref ADDR      the address of whoever invited you (optional)\n"
        "  --worker NAME   this machine's name on your page of the pool (its devices grouped under it): letters,\n"
        "                  digits, . _ - and spaces, at most 32 (default: none)\n"
        "\n"
        "  What searches (default: %s; see --list):\n"
        "  --cpu           the processor\n"
        "%s"
        "  --threads N     the processor's threads (default: every logical processor%s)\n"
        "%s"
        "\n"
        "  --power P       10, 25, 50, 75 or 100 (default): the share of the time they work, so their draw and\n"
        "                  heat; keys 1..5 change it while running (1 = 10%%, 2 = 25%%, 3 = 50%%, 4 = 75%%, 5 = 100%%)\n"
        "  --out DIR       where a found key is saved, and the devices' names in the pool (default: the current\n"
        "                  directory); a find the pool has not answered is sent again at the next start\n"
        "  --stats FILE    each device's speed and credited pieces as JSON every 2 s (for a rig's monitor, e.g. HiveOS)\n"
        "  --server URL    the pool (default https://puzzle.bumblebeam.org)\n"
        "  --verbose       every detail at the start on a terminal too (a log has them always); it may be given beside\n"
        "                  bbsearch.conf\n"
        "  --no-proofs     never take the pool's BPRX proof tasks (a block searched again for a check, no credit)\n"
        "  --list          list the cards and the processor, and exit\n"
        "  --selftest      test what searches (planted keys must be found exactly) and exit\n"
        "  --bench         self-test and measure the speed, then exit\n"
        "  --version\n"
        "\n"
        NEEDS_LINE ".\n"
        "The processor is far slower than a card: the pool gives it small slices. Ctrl-C stops once the pieces in progress\n"
        "are finished and reported, however long that takes; Ctrl-C again quits now and gives them back to the pool\n"
        "unfinished (no credit for them).\n",
        has_cards() ? GPU_KIND " GPUs and the processor" : "the processor (this build has no cards)",
        has_cards() ? "the cards" : "the processor",
        has_cards() ? "  --gpu           the cards; --cpu --gpu: both\n"
                      "  --gpus 0,2      these cards only (with --cpu: and the processor)\n" : "",
        has_cards() ? ", less one a card that searches too" : "",
        has_cards() ? "  --grid N        a card's thread blocks per multiprocessor, 1..64 (default: " GRID_HEADLESS_S " on a card without\n"
                      "                  a display, " GRID_DEFAULT " on one: lower keeps the desktop smoother)\n" : "");
}

static const char STOP_MSG[] = "\nStopping: the pieces in progress are finished first. Ctrl-C again quits now, without credit for them.\n";
static const char SHORT_MSG[] = "\nStopping: pieces in progress that are nearly done (90 s at most) are finished and reported if time allows, the others go back to the pool.\n";
static const char ABANDON_MSG[] = "\nQuitting now: the pieces not finished go back to the pool...\n";
static const char LEAVE_FIND_MSG[] = "\nQuitting now, with a find not at the pool yet...\n";
static const char *abandon_msg() { return g_unsaved || g_sending ? LEAVE_FIND_MSG : ABANDON_MSG; }
static const char SENDING_MSG[] = "\nA find is being sent to the pool: if this quits first, the next start sends it again. Ctrl-C again quits.\n";
static const char UNSAVED_MSG[] = "\nA find is in this program's memory only (no file took it): if this quits now it is LOST. Keep it running; Ctrl-C again quits anyway.\n";
static const char *stop_msg() { return g_unsaved ? UNSAVED_MSG : g_sending ? SENDING_MSG : g_finish ? STOP_MSG : SHORT_MSG; }

#ifdef _WIN32
static std::atomic<int> g_close_code{-1};      // the program has ended: a key closes the window with this code
// the console's input mode as it was found: it is the console's, not ours, and stays after us (a PowerShell or cmd whose
// Ctrl-C or mouse selection we had left off)
static HANDLE g_in = nullptr;
static DWORD g_in_mode = 0;
static void console_restore() { term_restore(); if (g_in) SetConsoleMode(g_in, g_in_mode); }
static BOOL WINAPI on_ctrl(DWORD ev) {
    const bool closing = ev == CTRL_CLOSE_EVENT || ev == CTRL_LOGOFF_EVENT || ev == CTRL_SHUTDOWN_EVENT;
    // a second Ctrl-C gives back what is not finished and ends within 2 s (run_pool), and more of them change nothing; one before
    // or after the search ends at once, without the drivers' DLLs' teardown: it could wait for a card that hangs (known to or not
    // yet); after the end ("Press a key") it is that key
    if (g_stop || g_close_code >= 0) {
        // (the flags before the words: output may block)
        if (g_close_code < 0 && g_can_abandon) {
            g_hurry = true;
            if (!g_abandon.exchange(true)) {
                if (term_live()) g_say_abandon = true;
                else { fputs(abandon_msg(), stdout); fflush(stdout); }
            }
            if (closing) Sleep(4500);
            return TRUE;
        }
        console_restore();
        TerminateProcess(GetCurrentProcess(), g_close_code >= 0 ? (UINT)g_close_code.load() : 130);
    }
    if (closing) g_hurry = true;
    else g_finish = true;
    g_stop = true;
    if (term_live()) g_say_stop = true;
    else { fputs(stop_msg(), stdout); fflush(stdout); }
    // a closed console window ends the process ~5 s after this returns: time for the releases and reports in flight
    // (the pieces held ahead go back at once, not searched first)
    if (closing) Sleep(4500);
    return TRUE;
}
#else
static void keys_restore();
static void on_sig(int sig) {
    // a second one gives back what is not finished and ends within 2 s (run_pool), and more of them change nothing; one
    // outside the search ends at once
    if (g_stop) {
        if (!g_can_abandon) { if (term_live() && write(1, "\n", 1) < 0) {} keys_restore(); _exit(130); }
        // a closed terminal's hang-up may come twice (the shell's and the system's), or after a Ctrl-C: up to 90 s then, no quit
        if (sig == SIGHUP) { g_finish = false; return; }
        g_hurry = true;
        if (g_abandon.exchange(true)) return;      // before the words: a full pipe blocks the write
        if (term_live()) { g_say_abandon = true; return; }
        const char *m = abandon_msg();
        if (write(1, m, strlen(m)) < 0) {}
        return;
    }
    if (sig == SIGINT) g_finish = true;
    // SIGTERM (a service manager, docker stop) may kill soon after: the pieces held ahead go back at once
    if (sig == SIGTERM) g_hurry = true;
    g_stop = true;
    if (term_live()) { g_say_stop = true; return; }
    const char *m = stop_msg();
    if (write(1, m, strlen(m)) < 0) {}
}
#endif

static const int POWER_STEPS[5] = {10, 25, 50, 75, 100};

// keys 1..5 set the power while running, when the input is a terminal (not under a service or a pipe)
#ifdef _WIN32
// the end of the process; with a device that still hangs (g_stuck) without the runtime's exit, which would wait for it
// (Windows: TerminateProcess, so the drivers' DLLs are not torn down around the hung context)
static void quit_now(int code) {
    console_restore();
    fflush(stdout);
    fflush(stderr);
    if (g_stuck) TerminateProcess(GetCurrentProcess(), (UINT)code);
    ExitProcess((UINT)code);
}
static std::atomic<bool> g_keys{false};
// the next key pressed in the console, as its character (0: one without); -1: no console. Not _getch: that turns the
// console's own Ctrl-C off while it waits, and a Ctrl+C typed then was only a character here (it stopped nothing)
static int read_key() {
    INPUT_RECORD r;
    DWORD n = 0;
    while (ReadConsoleInputW(GetStdHandle(STD_INPUT_HANDLE), &r, 1, &n) && n == 1) {
        if (r.EventType != KEY_EVENT || !r.Event.KeyEvent.bKeyDown) continue;
        const WORD vk = r.Event.KeyEvent.wVirtualKeyCode;
        if (vk == VK_SHIFT || vk == VK_CONTROL || vk == VK_MENU || vk == VK_CAPITAL || vk == VK_NUMLOCK || vk == VK_SCROLL || vk == VK_LWIN || vk == VK_RWIN) continue;
        return r.Event.KeyEvent.uChar.UnicodeChar;
    }
    return -1;
}
static bool isatty_in() { DWORD m; return GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &m) != 0; }
static void key_loop() {
    while (true) {
        const int c = read_key();
        if (c < 0) return;
        if (g_close_code >= 0) quit_now(g_close_code);
        if (c == 3) { on_ctrl(CTRL_C_EVENT); continue; }    // Ctrl+C where the console does not make a signal of it
        if (c >= '1' && c <= '5') {
            g_power = POWER_STEPS[c - '1'];
            say("Power " + std::to_string(g_power.load()) + "%.");
        }
    }
}
static void keys_start() {
    if (!isatty_in()) return;
    g_keys = true;
    std::thread(key_loop).detach();
}
static void close_on_key(int code) {
    if (!isatty_in()) return;
    g_close_code = code;
    if (g_keys) { while (true) Sleep(1000); }     // the key thread reads the key and ends the process
    read_key();
}
#else
static struct termios g_tio;
static bool g_tio_set = false;
static void keys_restore() { if (g_tio_set) tcsetattr(0, TCSANOW, &g_tio); }
// the end of the process with a device that still hangs (g_stuck): the terminal set back, then _exit (exit's handlers
// and destructors could wait for the hung device)
static void quit_now(int code) {
    keys_restore();
    fflush(stdout);
    fflush(stderr);
    _exit(code);
}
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
            say("Power " + std::to_string(g_power.load()) + "%.");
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
        else if (a == "--cpu") o.cpu = true;
        else if (a == "--gpu") o.gpu = true;
        else if (a == "--threads") o.threads = int_arg("--threads", val("--threads"), 1, 4096);
        else if (a == "--grid") o.grid = int_arg("--grid", val("--grid"), 1, 64);
        else if (a == "--gpus") {
            std::string s = val("--gpus");
            o.gpus.clear();
            if (s == "all") o.gpu = true;
            else {
                size_t p = 0;
                while (p < s.size()) {
                    size_t q = s.find(',', p);
                    if (q == std::string::npos) q = s.size();
                    o.gpus.push_back(int_arg("--gpus", s.substr(p, q - p), 0, 63));
                    p = q + 1;
                }
            }
        }
        else if (a == "--verbose") o.verbose = true;
        else if (a == "--no-proofs") o.no_proofs = true;
        else if (a == "--list") o.list = true;
        else if (a == "--selftest") o.selftest_only = true;
        else if (a == "--bench") o.bench = true;
        else if (a == "--version") { printf("bbsearch %s\n", BBSEARCH_VERSION); return 0; }
        else if (a == "-h" || a == "--help") { usage(); return 0; }
        else throw ArgError("unknown option " + a + " (see --help)");
    }
    return -1;
}

// ---------------------------------------------------------------- started without options: bbsearch.conf

// "key = value" lines next to the program (# comments): the options without their "--"; cpu and gpu take yes or no
static const char CONF_NAME[] = "bbsearch.conf";
static const char *CONF_KEYS[] = {"addr", "ref", "worker", "cpu", "gpu", "gpus", "threads", "grid", "power", "out", "server", "stats"};

static std::vector<std::string> conf_args(const std::string &path, std::string text, Options &o) {
    if (text.compare(0, 3, "\xef\xbb\xbf") == 0) text.erase(0, 3);   // a BOM (Notepad)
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
        const size_t eq = l.find('=');
        const std::string k = trim(l.substr(0, eq));
        std::string v = eq == std::string::npos ? "" : trim(l.substr(eq + 1));
        // a remark after the value, as the files written up to 0.3.4 have on their commented lines: " (..." or " #..."
        // (a path may hold either)
        if (k != "out" && k != "stats")
            for (size_t i = 0; i < v.size(); i++)
                if ((v[i] == '(' || v[i] == '#') && (i == 0 || v[i - 1] == ' ' || v[i - 1] == '\t')) { v = trim(v.substr(0, i)); break; }
        bool known = false;
        for (const char *c : CONF_KEYS) known = known || k == c;
        if (!known || eq == std::string::npos) {
            std::string list;
            for (const char *c : CONF_KEYS) list += (list.empty() ? "" : ", ") + std::string(c);
            throw ArgError(path + " line " + std::to_string(line) + ": \"" + l + "\" is not one of: " + list + " (as key = value)");
        }
        if (v.empty()) continue;
        if (k == "gpus" && v == "all") continue;   // the default: not a choice of the cards over the processor
        if (k == "cpu" || k == "gpu") {
            const bool yes = v == "yes" || v == "on" || v == "true" || v == "1";
            if (!yes && v != "no" && v != "off" && v != "false" && v != "0") throw ArgError(path + " line " + std::to_string(line) + ": " + k + " = yes or no");
            (k == "cpu" ? o.cpu : o.gpu) = yes;
            (k == "cpu" ? o.no_cpu : o.no_gpu) = !yes;
            continue;
        }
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

// a card opens (its kernels load on it with this driver): one the system lists may be too old
static bool card_usable(std::string &why) {
    for (auto &g : cards(why)) {
        std::string w;
        auto c = new_card();
        if (card_fails()) w = "cannot use it: a test";
        else if (c && c->open(g, 0, w)) return true;
        why = g.name + ": " + w;
    }
    return false;
}

// first start without options: the address and the power asked (and the processor offered where no card is usable), kept
// in bbsearch.conf
static bool first_setup(const std::string &path) {
    printf("bbsearch %s: the BumbleBeam puzzle pool's searcher (https://puzzle.bumblebeam.org)\n\n"
           "First start: a few questions. The answers are kept in\n  %s\n(edit that file to change them, or delete it to be asked again).\n\n",
           BBSEARCH_VERSION, path.c_str());
    std::string addr, why;
    while (true) {
        printf("Your Bitcoin address (your work share as one of the top 50, and the finder's bonus if this computer finds the key):\n> ");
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
    bool cpu = false, noCpu = false;
    std::string whyNot;
    if (has_cards()) { printf("\nLooking for a card...\n"); fflush(stdout); }
    if (has_cards() && !card_usable(whyNot)) {
        for (char &ch : whyNot) if (ch == '\n' || ch == '\r') ch = ' ';   // one comment line in bbsearch.conf (a Metal log has many)
        printf("\nNo usable " GPU_KIND " GPU here (%s).\nSearch on the processor instead? It is far slower than a card. (Enter: yes, n: no)\n> ", whyNot.c_str());
        fflush(stdout);
        std::string a;
        if (!read_line(a)) return false;
        cpu = a.empty() || (a[0] != 'n' && a[0] != 'N');
        noCpu = !cpu;
    }
    const std::string text =
        "# bbsearch settings, written at the first start. Edit them here (one \"key = value\" a line), or delete this\n"
        "# file to be asked again. The options are those of bbsearch --help without their \"--\".\n"
        "addr = " + addr + "\n"
        "power = " + std::to_string(power) + "\n"
        "# the address of whoever invited you:\n"
        "# ref = \n"
        "# this machine's name on your page of the pool:\n"
        "# worker = \n"
        "# what searches: cpu the processor, gpu the cards, both lines for both. Without either line the cards; but the\n"
        "# processor alone where only it searched here before, both with a threads line, the processor in a build without cards:\n"
        + (cpu ? "cpu = yes\n" : noCpu ? "cpu = no\n" : "# cpu = yes\n") +
        (cpu ? "# the card did not open at the first start (" + whyNot + "); gpu = yes tries it again:\ngpu = no\n" : "# gpu = yes\n") +
        "# how many threads of the processor search (default all):\n"
        "# threads = 8\n"
        "# which cards, see bbsearch --list (default all):\n"
        "# gpus = 0,1\n"
        "# a card's blocks per multiprocessor, lower keeps the desktop smoother:\n"
        "# grid = 4\n"
        "# where a found key is saved (default next to the program):\n"
        "# out = C:\\finds\n";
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
    // Ctrl-C a signal (a program before us may have left it off); the mode is set back at every end (console_restore)
    if (GetConsoleMode(in, &m)) {
        g_in_mode = m | ENABLE_EXTENDED_FLAGS;
        g_in = in;
        atexit(console_restore);
        SetConsoleMode(in, (m & ~ENABLE_QUICK_EDIT_MODE) | ENABLE_EXTENDED_FLAGS | ENABLE_PROCESSED_INPUT);
    }
    // no sleep while searching (the display may still turn off); for this thread, which lives as long as the search
    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
}
#endif

// What searches, from bbsearch.conf: its cpu and gpu lines, and for a file from before them (0.3.4 had two programs,
// bbsearch for the cards and bbsearch-cpu, and one file for both) what searched in this directory
static void conf_devices(Options &o) {
    if (o.no_cpu && (o.no_gpu || !has_cards()))
        throw ArgError(o.conf + (has_cards() ? ": cpu = no and gpu = no: nothing to search with" : ": cpu = no, but this build searches on the processor only"));
    if (!has_cards()) { o.gpus.clear(); o.gpu = false; return; }   // gpu and gpus lines of a file shared with another computer
    if (o.no_gpu) { o.cpu = true; o.gpus.clear(); return; }
    if (o.cpu || o.gpu || o.no_cpu) return;
    const Known k = known_devices(o.outdir);
    if (k.cpu && !k.cards) {
        o.note = "Only the processor searched here before, so it goes on alone (cpu = yes in bbsearch.conf says so, gpu = yes adds the cards).";
        o.cpu = o.no_gpu = true;
        o.gpus.clear();
    } else if (o.threads) {
        o.note = "bbsearch.conf sets threads, so the processor searches too (cpu = yes says so, cpu = no turns it off).";
        o.cpu = o.gpu = true;
    }
}

static int run(int argc, char **argv) {
    Options o;
#ifdef BB_TEST
    // test builds only: a local stack for a start without options (the first-start questions tested end to end)
    if (const char *e = getenv("BB_TEST_SERVER")) o.server = e;
    if (const char *e = getenv("BB_TEST_TRANSPORT_PUB")) o.transport_pub = e;
#endif
    std::vector<std::string> args(argv + 1, argv + argc);
    if (args.size() == 1 && args[0] == "--verbose") { o.verbose = true; args.clear(); }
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
        args = conf_args(path, text, o);
        o.conf = path;
    }
    const int r = parse_args(args, o);
    if (r >= 0) return r;
    if (!o.conf.empty()) conf_devices(o);
    if (o.threads && !o.cpu && has_cards() && !o.list && o.conf.empty()) throw ArgError("--threads is the processor's: give --cpu too (and --gpu for the cards as well)");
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
    if (o.list) return run_list(o);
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
    if (!http_init("bbsearch/" BBSEARCH_VERSION, why)) { fprintf(stderr, "No HTTPS: %s\n", why.c_str()); return 2; }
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

// run_pool's end with a device that still hangs: as main's end below, then the process ends at once
static void quit_stuck(int code) {
#ifdef _WIN32
    if (own_console() && isatty_in()) {
        printf("\nbbsearch has ended (code %d). Press a key to close this window.\n", code);
        fflush(stdout);
        close_on_key(code);
    }
#endif
    quit_now(code);
}

// after a second Ctrl-C: at once, no key waited for (g_stuck: without the drivers' teardown, a card may hang)
static void quit_at_once(int code) {
    g_stuck = true;
    quit_now(code);
}

// the same when the last words themselves block: no output, no lock
static void quit_hard(int code) {
#ifdef _WIN32
    console_restore();
    TerminateProcess(GetCurrentProcess(), (UINT)code);
#else
    keys_restore();
    _exit(code);
#endif
}

int main(int argc, char **argv) {
    g_stop_msg = stop_msg;
    g_abandon_msg = abandon_msg;
    g_quit_stuck = quit_stuck;
    g_quit_at_once = quit_at_once;
    g_quit_hard = quit_hard;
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
