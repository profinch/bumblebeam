#include "hwsha.h"
#include "soc/hwcrypto_reg.h"
#include "esp_private/periph_ctrl.h"
#include "soc/periph_defs.h"
#include "esp_attr.h"
#include "esp_cpu.h"
#include "sdkconfig.h"
// The engine takes a block as bytes: TEXT word i is the little-endian load of bytes 4i..4i+3, i.e. a byte-swapped
// big-endian word value; H holds the state the same way. So a digest read from H goes into TEXT as it is (no swap).
// Words 9..14 are zero in both blocks of a nonce and are written once per call; each nonce writes the rest.
#define TEXT ((volatile uint32_t *)SHA_TEXT_BASE)
#define HREG ((volatile uint32_t *)SHA_H_BASE)
#define REG(a) (*(volatile uint32_t *)(a))
#define BS __builtin_bswap32
void hwsha_init(void) { periph_module_enable(PERIPH_SHA_MODULE); REG(SHA_MODE_REG) = 2; }   // 2 = SHA-256
static inline void prep(const uint32_t mid[8], const uint32_t w3[3], uint32_t hm[8], uint32_t t3[3]) {
    for (int i = 0; i < 8; i++) hm[i] = BS(mid[i]);
    for (int i = 0; i < 3; i++) t3[i] = BS(w3[i]);
    for (int i = 9; i < 15; i++) TEXT[i] = 0;
}
#if CONFIG_IDF_TARGET_ESP32S3
// The loop is hwsha_s3.S. Pipelined: the engine takes TEXT in when it starts, so the next block's words go in while it
// runs. Measured on the S3 at 240 MHz: a block takes ~110-125 cycles (141 from its START store to BUSY read clear), a
// register write ~10 (more while the engine runs: ten TEXT writes during a block make START to done 186 cycles, not 141),
// a read 15-18 and loads are not pipelined, nor overlapped with stores (the other core's accesses slow them too: one bus).
// The first block is polled: it starts only when the H writes before it have drained, so a fixed wait needs ~160 cycles
// from the CONTINUE and still misses now and then; nor can H0 be polled for the result (it changes before the other words
// are done: wrong hits). The second is not: the next block's TEXT writes take longer than it on the same bus, which keeps
// the order, so H[7] is read after the block is done (hwsha_safe polls it too; the self-test decides). Tried and dropped:
// the SHA DMA mode (GDMA descriptors in RAM, no TEXT writes: ~170 cycles of start latency per hash, 1035 a nonce), polling
// H0 (wrong), the loop in C with single word accesses (690).
extern uint32_t hwk_fast(const uint32_t *tbl, uint32_t n, uint32_t end), hwk_safe(const uint32_t *tbl, uint32_t n, uint32_t end);
volatile uint32_t hwsha_safe;
uint32_t IRAM_ATTR hwsha_scan(const uint32_t mid[8], const uint32_t w3[3], uint32_t n, uint32_t count, uint32_t top_mask, bool *hit) {
    if (!count) { *hit = false; return n; }
    uint32_t tbl[20] __attribute__((aligned(16)));   // hwsha_s3.S's layout; 16-byte aligned for its 128-bit loads
    prep(mid, w3, tbl, tbl + 8);
    tbl[11] = 0; tbl[12] = BS(0x80000000u); tbl[13] = tbl[14] = tbl[15] = 0; tbl[16] = BS(640); tbl[17] = BS(256);
    tbl[18] = BS(top_mask);   // against H[7] as read (little-endian bytes 28..31)
    const uint32_t end = n + count, r = (hwsha_safe ? hwk_safe : hwk_fast)(tbl, n, end);
    *hit = r != end; return r;
}
#else
// The C3 (RISC-V, one core, 160 MHz): the loop in C, each register access one lw or sw off one base register (the empty
// asm hides the base's value, else GCC builds every register's address in a register of its own and spills them), the H
// words and constants in registers. RV32IMC has no byte swap: the nonce goes into TEXT[3] as a byte-swapped counter, +1 in
// its top byte, swapped in full only when its low byte wraps. Measured on the C3 SuperMini: every SHA register access
// costs ~8 cycles and stalls the core (a store 7.95, a load 7.34, nothing overlaps), a block is ~66 cycles from its
// CONTINUE or START store, so the loop is bus-bound: 40 accesses a nonce (8 H, CONTINUE, 2 TEXT, 8+8 copy, START, 10 TEXT,
// H[7]) plus block 1's wait, which only TEXT[8] and TEXT[15] can cover (block 2's input is block 1's digest). Same
// pipeline as the S3's: TEXT is taken in when a block starts, so the next block 1's words go in while block 2 runs and
// cover it (80 cycles of stores against 66). Block 1 is waited for by the cycle counter, not polled: its H words are all
// right from 66 cycles after the CONTINUE store (64: wrong), HWSHA_W1 keeps one wait step (4 cycles) above that; an
// interrupt only makes the wait longer. The previous nonce's H[7] is tested, and the loop counted, while block 1 runs.
// hwsha_safe (the self-test failed without it) polls both blocks. 387 cycles a nonce (first C loop) -> 368 (rotated,
// copy loads one ahead) -> ~352 (block 1 timed): ~455 KH/s. Not tried: the SHA DMA mode (slower on the S3), a RISC-V asm
// loop (the C loop is the bus's floor but for a few ALU cycles).
#define HWSHA_W1 70
volatile uint32_t hwsha_safe;
#define OH(i) (0x40 + 4 * (i))
#define OT(i) (0x80 + 4 * (i))
#define OSTART (SHA_START_REG - DR_REG_SHA_BASE)
#define OCONT (SHA_CONTINUE_REG - DR_REG_SHA_BASE)
#define OBUSY (SHA_BUSY_REG - DR_REG_SHA_BASE)
_Static_assert(SHA_H_BASE - DR_REG_SHA_BASE == 0x40 && SHA_TEXT_BASE - DR_REG_SHA_BASE == 0x80, "SHA register layout");
#define B(off) b[(off) / 4]
static inline uint32_t bswap(uint32_t x) { return x << 24 | (x & 0xff00) << 8 | (x >> 8 & 0xff00) | x >> 24; }
#define ccount() ((uint32_t)esp_cpu_get_cycle_count())   // one csrr (mpccr on the C3, mcycle on the C6)
uint32_t IRAM_ATTR hwsha_scan(const uint32_t mid[8], const uint32_t w3[3], uint32_t n, uint32_t count, uint32_t top_mask, bool *hit) {
    if (!count) { *hit = false; return n; }
    volatile uint32_t *b = (volatile uint32_t *)DR_REG_SHA_BASE; __asm__ volatile("" : "+r"(b));
    const uint32_t h0 = bswap(mid[0]), h1 = bswap(mid[1]), h2 = bswap(mid[2]), h3 = bswap(mid[3]), h4 = bswap(mid[4]), h5 = bswap(mid[5]), h6 = bswap(mid[6]), h7 = bswap(mid[7]);
    const uint32_t t0 = bswap(w3[0]), t1 = bswap(w3[1]), t2 = bswap(w3[2]), p80 = 0x80, l640 = 0x80020000u, l256 = 0x00010000u;   // bswap(0x80000000), (640), (256)
    const uint32_t m = bswap(top_mask), safe = hwsha_safe;   // m against H[7] as read (little-endian bytes 28..31)
    for (int i = 9; i < 15; i++) B(OT(i)) = 0;
    uint32_t tn = bswap(n), c;
#define BLOCK1() do { B(OT(0)) = t0; B(OT(1)) = t1; B(OT(2)) = t2; B(OT(3)) = tn; B(OT(4)) = p80; B(OT(5)) = 0; B(OT(6)) = 0; B(OT(7)) = 0; B(OT(8)) = 0; B(OT(15)) = l640; } while (0)
    BLOCK1();
    if (!m) { *hit = true; return n; }   // every nonce hits
    uint32_t v = m;
    for (const uint32_t end = n + count;; n++) {
        B(OH(0)) = h0; B(OH(1)) = h1; B(OH(2)) = h2; B(OH(3)) = h3; B(OH(4)) = h4; B(OH(5)) = h5; B(OH(6)) = h6; B(OH(7)) = h7;
        B(OCONT) = 1; c = ccount(); B(OT(8)) = p80; B(OT(15)) = l256;
        if (!(v & m)) { *hit = true; return n - 1; }
        if (n == end) { *hit = false; return n; }
        tn = (n & 0xff) != 0xff ? tn + 0x01000000u : bswap(n + 1);   // the next nonce, while block 1 runs
        if (safe) while (B(OBUSY)) { } else while (ccount() - c < HWSHA_W1) { }
        // each load one ahead of its store (a store right after its own load waits for it)
        uint32_t x0 = B(OH(0)), x1 = B(OH(1)); B(OT(0)) = x0; x0 = B(OH(2)); B(OT(1)) = x1; x1 = B(OH(3)); B(OT(2)) = x0;
        x0 = B(OH(4)); B(OT(3)) = x1; x1 = B(OH(5)); B(OT(4)) = x0; x0 = B(OH(6)); B(OT(5)) = x1; x1 = B(OH(7)); B(OT(6)) = x0; B(OT(7)) = x1;
        B(OSTART) = 1;
        BLOCK1();
        if (safe) while (B(OBUSY)) { }
        v = B(OH(7));
    }
}
#endif
void hwsha_digest(const uint32_t mid[8], const uint32_t w3[3], uint32_t nonce, uint32_t out[8]) {
    uint32_t hm[8], t3[3]; prep(mid, w3, hm, t3);
    for (int i = 0; i < 8; i++) HREG[i] = hm[i];
    TEXT[0] = t3[0]; TEXT[1] = t3[1]; TEXT[2] = t3[2]; TEXT[3] = BS(nonce);
    TEXT[4] = BS(0x80000000u); TEXT[5] = 0; TEXT[6] = 0; TEXT[7] = 0; TEXT[8] = 0; TEXT[15] = BS(640);
    REG(SHA_CONTINUE_REG) = 1; while (REG(SHA_BUSY_REG)) { }
    for (int i = 0; i < 8; i++) TEXT[i] = HREG[i];
    TEXT[8] = BS(0x80000000u); TEXT[15] = BS(256);
    REG(SHA_START_REG) = 1; while (REG(SHA_BUSY_REG)) { }
    for (int i = 0; i < 8; i++) out[i] = BS(HREG[i]);
}
