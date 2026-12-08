#include "hwsha.h"
#include "soc/hwcrypto_reg.h"
#include "esp_private/periph_ctrl.h"
#include "soc/periph_defs.h"
#include "esp_attr.h"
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
