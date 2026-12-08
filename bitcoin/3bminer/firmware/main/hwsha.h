#pragma once
// The SHA engine of the ESP32-S3 (and the same design on the C3, C6): its hash registers can be written, so a block can
// be continued from a midstate. One sha256d of an 80-byte header = the header's second block continued from the job's
// midstate, then the 32-byte digest as one block from the IV.
#include <stdint.h>
#include <stdbool.h>
extern volatile uint32_t hwsha_safe;   // 1 = wait for the second block too (set when the self-test fails without it)
void hwsha_init(void);   // clock on, SHA-256 mode; once, on the core that will hash
// nonces n, n+1, ... (count of them) of a header given as its midstate and words 16..18 (big-endian word values, like
// job_build_words): the first nonce whose digest word 7, as the hash number's top 32 bits, has no bit under top_mask
// (*hit = true), or n + count (*hit = false). top_mask is in hit_mask_for's form (byte-swapped, for a big-endian word 7)
uint32_t hwsha_scan(const uint32_t mid[8], const uint32_t w3[3], uint32_t n, uint32_t count, uint32_t top_mask, bool *hit);
// the whole digest of one nonce, as big-endian word values (the self-test's check against sha256.c)
void hwsha_digest(const uint32_t mid[8], const uint32_t w3[3], uint32_t nonce, uint32_t out[8]);
