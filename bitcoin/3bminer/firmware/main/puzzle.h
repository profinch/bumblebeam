#pragma once
// Puzzle mode: the board searches keys for puzzle.bumblebeam.org instead of mining (settings: work = 1). It asks the
// pool for slices (2^24 keys, the pool's unit for slow devices), walks each on both cores (pz_engine.c), reports the
// pool's hidden check keys it found, and sends a key of the puzzle sealed to /api/pool/found, kept in NVS until the
// pool's sealed answer says it has it
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
typedef struct {
    volatile int state;                // PZ_* below
    char msg[96];                      // what the board is doing or waiting for, in words
    int puzzle;                        // the puzzle being searched (0 before the first lease)
    uint32_t slice_no;                 // slices handed out since the start (the page tells a new one by it); the range is never shown: after a find it would give the key away
    uint32_t count;                    // its keys
    volatile uint32_t done;            // keys of it walked
    double rate;                       // keys/s, both cores, last minute
    double rate_core[2];
    uint32_t slices, slices_failed;    // credited / not credited since start (slices_failed: the three below added up)
    uint32_t slices_missed;            // refused for check keys missing (422): the engine missed keys
    uint32_t slices_late;              // refused otherwise, its report not taken before the deadline, or the lease gone (late, expired, taken back)
    uint32_t slices_back;              // given back by the board: no memory for its report, or searched by an engine just found missing keys
    uint32_t rechecks;                 // engine checks after a 422 since start (each passed: a failed one stops the search)
    uint64_t keys;                     // keys of credited slices since start
    uint32_t slices_ever; uint64_t keys_ever;   // across restarts (NVS)
    uint32_t checks;                   // check keys found in the current slice
    int64_t started_us, lease_us;
    bool selftest_ok; uint32_t selftest_ms;
    bool found;                        // a key of the puzzle: searching stopped, the find is being sent / was taken
    char find_status[64];
    char last_error[96];
    int64_t last_error_t;
    int64_t slice_ok_us;               // when the pool last credited a slice (0 = none since start)
    double pool_speed; int pool_active; int64_t pool_us;   // the whole pool (GET /api/pool every 30 s, screen boards only); pool_us 0 = not read yet
} pz_stats_t;
enum { PZ_OFF, PZ_SELFTEST, PZ_WAIT_NET, PZ_LEASE, PZ_SEARCH, PZ_REPORT, PZ_WAIT, PZ_FOUND, PZ_STOPPED };
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif
#if CONFIG_PUZZLE
extern pz_stats_t g_pz;
void puzzle_start(void);
void puzzle_before_restart(int ms);   // a slice being searched goes back to the pool (waits up to ms); a find not yet kept: until it is
void puzzle_keep_find(void);           // returns once no found key is left only in RAM
const char *puzzle_state_name(int s);
size_t puzzle_json(char *b, size_t n);           // the /api/puzzle answer (up to ~1 KB)
char *puzzle_find_file(void);                     // the kept sealed find (.bbfind JSON, malloc'd) or NULL
size_t puzzle_history_json(char *b, size_t n);   // {"step":60,"ks":[oldest .. newest]}: keys/s a minute, up to 24 h
bool puzzle_pub_ok(const char *hex);        // a test server's transport key: 04 and 128 lowercase hex, or empty
bool puzzle_set_test_pub(const char *hex);
uint32_t puzzle_seconds_ever(void);       // running seconds in puzzle mode across restarts
bool puzzle_running(void);
const char *puzzle_server(void);   // the puzzle pool's URL (https://puzzle.bumblebeam.org)
bool puzzle_send_pending(void);             // a find its pool has not taken yet: sent by itself (any work); true if there is one
size_t puzzle_searcher_json(char *b, size_t n);   // the "searcher" block of /api/system/info (the Swarm reads it)
#else   // a build without puzzle mode (Kconfig PUZZLE off): nothing runs, nothing is offered
static inline void puzzle_start(void) {}
static inline void puzzle_before_restart(int ms) { (void)ms; }
static inline void puzzle_keep_find(void) {}
static inline uint32_t puzzle_seconds_ever(void) { return 0; }
static inline bool puzzle_running(void) { return false; }
static inline const char *puzzle_server(void) { return ""; }
static inline bool puzzle_send_pending(void) { return false; }
#endif
