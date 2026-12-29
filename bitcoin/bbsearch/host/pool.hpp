// The pool protocol of puzzle.bumblebeam.org as the site's own search page speaks it (web/pool.js): a lease gives a
// piece (from, to) and its targets (the puzzle's hash160 first, then the pool's hidden check keys and decoys); the
// piece is searched to its end and reported with the check keys found; pings keep a long piece alive; a piece not
// searched to its end is released. A key of the puzzle is sealed for the pool at once, kept on disk only sealed (a
// .bbfind, as the site keeps it) and sent to /api/pool/found.
#pragma once
#include <atomic>
#include <string>
#include <vector>

struct Options {
    std::string server = "https://puzzle.bumblebeam.org";
    std::string addr, ref;            // payout address, the inviter's address (optional)
    bool cpu = false, gpu = false;    // --cpu, --gpu: the processor, the cards; neither: the cards (a build without them: the processor)
    bool no_cpu = false, no_gpu = false;   // cpu = no, gpu = no in bbsearch.conf
    std::vector<int> gpus;            // which cards; empty: all
    int threads = 0;                  // the processor's threads; 0: every logical processor (one kept free a card that searches too)
    std::string conf;                 // the settings file these came from, if any
    std::string note;                 // said after the version: what an old settings file was taken to mean
    int grid = 0;                     // blocks per SM (0: default)
    int power = 100;                  // percent: 10, 25, 50, 75 or 100 (keys 1..5 change it while running)
    std::string outdir = ".";
    std::string stats;                // a file the devices' state is written to every 2 s (JSON), for a rig's monitor
    std::string worker;               // this machine's name on the searcher's page (its cards grouped under it); empty: none
    std::string transport_pub;        // test builds only (BB_TEST): another server key than the pool's
    bool selftest_only = false, bench = false, list = false;
    bool verbose = false;             // --verbose: the start's details on a terminal too (a log has them always)
    bool no_proofs = false;           // --no-proofs: no BPRX proof tasks asked for
};

extern std::atomic<bool> g_stop;      // Ctrl-C: the pieces in progress are finished, then the program ends
extern std::atomic<bool> g_hurry;     // a stop with little time (a closed window, SIGTERM): the pieces held go back at once
extern std::atomic<bool> g_finish;    // Ctrl-C: the piece in progress is finished however long it takes (another stop: up to 90 s)
extern std::atomic<bool> g_abandon;   // Ctrl-C again: what is not finished goes back to the pool, the end within ABANDON_S
// set by main: what a first and a second Ctrl-C say. Said by the signal handler itself, but while the live lines are on
// (term.hpp) by run_pool's thread, once the handler asks for it here
extern const char *(*g_stop_msg)();
extern const char *(*g_abandon_msg)();
extern std::atomic<bool> g_say_stop, g_say_abandon;
void say(const std::string &s);         // a line of the log, with the time
extern std::atomic<bool> g_can_abandon;  // run_pool is there to do that (else a second Ctrl-C ends the process itself)
extern std::atomic<int> g_sending;    // finds being sent
extern std::atomic<int> g_unsaved;    // finds in memory only (not sealed or not saved yet): a quit loses them
extern std::atomic<bool> g_hung_any;  // the watchdog found a device hung (a second Ctrl-C then ends without tearing down)
extern std::atomic<bool> g_stuck;    // a device still hangs at the end: the process ends without waiting for it
// set by main: the end of the process with a device that still hangs (the window's key on Windows, the terminal set
// back), called by run_pool in place of returning, so nothing the hung thread may still touch is torn down
extern void (*g_quit_stuck)(int code);
// set by main: the end of the process at once, the terminal set back, nothing torn down (after g_abandon)
extern void (*g_quit_at_once)(int code);
// the same without a word or a lock: output that blocks (a full pipe, a paused terminal) cannot hold it
extern void (*g_quit_hard)(int code);
int run_pool(const Options &o);
int run_selftest(const Options &o, bool bench);
int run_list(const Options &o);
// what has a name in the pool in this directory (bbsearch-state.json), so searched here before
struct Known { bool cpu = false, cards = false; };
Known known_devices(const std::string &outdir);
