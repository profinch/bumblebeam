// The ESP32-S3's SHA engine loop (hwsha.c's hwsha_scan): one sha256d of an 80-byte header per nonce, the header's
// block 2 continued from the job's midstate, then the digest as one block from the IV; the next nonce's block-1 words go
// in while block 2 runs. uint32_t hwk_fast / hwk_safe(const uint32_t *tbl, uint32_t n, uint32_t end): the first nonce in
// n..end-1 whose H[7] (as read) has no bit under the mask, or end; n != end. tbl (16-byte aligned, from hwsha.c):
//   0..7 midstate (as H takes it), 8..10 header words 16..18, 11 unused, 12 the 0x80 pad word, 13..15 zero,
//   16 length 640, 17 length 256, 18 hit mask
// The engine's registers take 128-bit PIE loads and stores (EE.VLD/VST.128, split into four word accesses on the bus but
// one instruction each, and the reads are cheaper: 105 cycles for H[0..7] against 121 as eight l32i), so the midstate,
// the copy of the digest and block 1's first eight words are two accesses each. Measured at 240 MHz: 663 cycles a nonce
// against 691 for the C loop of single word accesses. A memw after each store: without them no faster (the bus is the
// limit) and the order of the stores is what keeps block 2 done before H[7] is read in hwk_fast (its block-1 stores take
// longer than the block); hwk_safe polls BUSY first (684 cycles). Tried and dropped: the copy as load, store, load, store
// (675), the block-1 scalar words before the vector ones (678), no memw between stores (667, no gain).
    .section .iram1.hwk, "ax"

#define SHA     0x6003B000
#define START   0x10
#define CONT    0x14
#define BUSY    0x18
#define H(i)    (0x40 + 4 * (i))
#define T(i)    (0x80 + 4 * (i))

// a2 tbl, a3 nonce, a4 end, a5 SHA, a6 1, a7 length 256, a8 length 640, a9 mask, a10 a11 scratch,
// a12 &H[0], a13 &H[4], a14 &TEXT[0], a15 &TEXT[4]; q0 q1 midstate, q2 header words 16..18 + the nonce, q3 pad word + zeros

    .macro BSWAP r, x       // the compiler's byte swap (SAR = 8)
    extui   \r, \x, 16, 16
    src     \r, \r, \x
    src     \r, \r, \r
    src     \r, \x, \r
    .endm

    // block 1's words 0..8 and 15 of the nonce in q2 (9..14 are zero in both blocks, written once by hwsha.c)
    .macro BLOCK1
    ee.vst.128.ip q2, a14, 0
    memw
    ee.vst.128.ip q3, a15, 0
    movi    a10, 0
    memw
    s32i    a10, a5, T(8)
    memw
    s32i    a8, a5, T(15)
    memw
    .endm

    .macro HWK name, safe
    .align 4
    .global \name
    .type \name, @function
\name:
    entry   a1, 32
    movi    a5, SHA
    movi    a6, 1
    l32i    a7, a2, 68
    l32i    a8, a2, 64
    l32i    a9, a2, 72
    addi    a12, a5, H(0)
    addi    a13, a5, H(4)
    addi    a14, a5, T(0)
    addi    a15, a5, T(4)
    ee.vld.128.ip q0, a2, 0
    addi    a10, a2, 16
    ee.vld.128.ip q1, a10, 0
    addi    a10, a2, 32
    ee.vld.128.ip q2, a10, 0
    addi    a10, a2, 48
    ee.vld.128.ip q3, a10, 0
    ssai    8
    BSWAP   a10, a3
    ee.movi.32.q q2, a10, 3
    BLOCK1
1:  ee.vst.128.ip q0, a12, 0        // the midstate, then block 1 from it
    memw
    ee.vst.128.ip q1, a13, 0
    memw
    s32i    a6, a5, CONT
    memw
    movi    a10, 0x80
    s32i    a10, a5, T(8)           // block 2's words 8 and 15 (TEXT is taken in at the start)
    memw
    s32i    a7, a5, T(15)
    addi    a3, a3, 1               // the next nonce, swapped into q2 while the stores drain
    BSWAP   a10, a3
    ee.movi.32.q q2, a10, 3
    memw
2:  l32i    a10, a5, BUSY
    bnez    a10, 2b
    ee.vld.128.ip q4, a12, 0        // the digest of block 1 into block 2's words 0..7
    ee.vld.128.ip q5, a13, 0
    ee.vst.128.ip q4, a14, 0
    memw
    ee.vst.128.ip q5, a15, 0
    memw
    s32i    a6, a5, START
    memw
    BLOCK1                          // the next nonce's block 1 while block 2 runs
    .if \safe
3:  l32i    a10, a5, BUSY
    bnez    a10, 3b
    .endif
    l32i    a10, a5, H(7)
    bnone   a10, a9, 4f
    bne     a3, a4, 1b
    mov     a2, a4
    retw
4:  addi    a2, a3, -1
    retw
    .size \name, . - \name
    .endm

    HWK hwk_fast, 0
    HWK hwk_safe, 1
