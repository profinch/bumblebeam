# Puzzle mode

The board's second kind of work: instead of mining it searches private keys for the open puzzle on
[puzzle.bumblebeam.org](https://puzzle.bumblebeam.org), in slices of 2^24 keys (the pool's unit for slow devices,
`POOL_SLICES`, `bitcoin/puzzle/FLOWS.md` section 10). Settings `work` = 0 (mine) or 1 (puzzle): the Active/Off
switches on the Mining and Puzzle cards of Settings set it (both off = the board does neither), saved with the rest.
One kind of work at a time (below: why not both). While the pool hands out no slices the board waits and asks again
every 10 minutes ("no slices on the pool now").

A build without puzzle mode: `tools/build.sh <board> --no-puzzle` (`CONFIG_PUZZLE=n`) -> `dist/3bminer-<board>-<version>-nopuzzle.bin`,
mining only: no Puzzle card in Settings, `work: 1` refused, ~44 KB smaller.

## Code

| File | What |
|---|---|
| `firmware/main/pz_field.c` | secp256k1's field on eight 32-bit limbs, always reduced (< p): product scanning with a 96-bit accumulator, `fe_sqr` with the cross products once, the fold `2^256 = 0x1000003D1`, inversion by libsecp256k1's addition chain |
| `firmware/main/pz_engine.c` | the walk: a centre point `P = cG` and the keys `c`, `c ± i` (i = 1..K, K = 128) from one batch inversion of the x differences against a table of `iG`; the batch's last element moves `P` on by `(2K+1)G`. Compressed public key -> SHA-256 (`sha256_compress`, one block) -> RIPEMD-160 (one block) -> a 64 Kbit bitmap of the targets' first 16 bits -> full compare. `kG` for each block's start in Jacobian coordinates |
| `firmware/main/puzzle.c` | the pool protocol as bbsearch speaks it (`bitcoin/bbsearch/host/pool.cpp`): lease `{ addr, slots: 256, who, size: 'slice' }`, a ping every 20 s (the pool counts a lease in its speed only if pinged within 30 s, and takes it back after 5 silent minutes), report `{ lease, keys: [check keys], rate, gpu }`; the lease's first target must be its puzzle's (`pz_puzzles.h`, from `tools/gen_pz_puzzles.py`). Two workers (core 0 and core 1, priority 1) take 2^18-key blocks of the slice. A key of the puzzle: sealed at once for `/api/pool/found` (ECDH P-256 + HKDF-SHA256 + AES-256-GCM, the site's `seal.js` format) and kept in NVS only sealed, as the site's `.bbfind` file (`puzzle/find`, with `check` sealed for `/api/pool/found/check`): the key is in RAM only for the sealing, so reading the flash over USB gives nothing that opens it. Sent every 15 s until the pool takes it (its sealed answer; `puzzle/find_ok`). The file is served at `GET /api/puzzle/find` (the Search card's find row) to send from puzzle.bumblebeam.org/send or mail to support. A restart from the page gives the slice in progress back first |
| `tests/pz/check.py` | the engine on the host against a plain Python secp256k1: single keys, then walks with targets on the edges of every group shape |

`/api/puzzle` is the search's state, `/api/puzzle/history` its keys/s a minute (24 h). A board in puzzle mode is a
*searcher*: `/api/system/info` gets a `searcher` block (`pool`, `puzzle`, `state`, `keysRate`, `slices`, `slicesEver`,
`keys`, `keysEver`, `found`) next to the NMMiner-shaped `miner` block (kept, at 0, so other monitors still list the
board), and `/probe` a `ks` (keys/s). The Swarm has two tabs, Miners and Searchers (hashrate and keys/s never in one sum); `/api/config` has `work`, `pzaddr` (payout, empty = the mining wallet) and
`pzurl` (empty = puzzle.bumblebeam.org; a test server, with `pzpub` its transport key: kept in NVS, used only while `pzurl`
is set).

## Speed (ESP32-WROOM-32 devkit, 240 MHz, 1.3.0)

| | |
|---|---|
| both cores | ~19,000-20,300 keys/s |
| per core | ~9,500-10,300 keys/s (~24,000 cycles a key) |
| a slice (2^24) | ~14 min |
| self-test (2 walks of 1,500 keys + 2 `kG`) | 248 ms |
| heap free while searching | ~105 KB (64 KB at the lowest, with TLS) |

Measured on the classic ESP32 only; the other chips run the same C code. Not yet tried: the field product in assembly (`MULL`/`MULUH` pairs, no carry flag on Xtensa), the SHA engine for the
SHA-256 block (core 0, ~70 cycles a block against ~4,000 in software), K = 256.

## Mining and the puzzle together? No

Expected BTC a second, at today's numbers (difficulty 145.09 T, block 3.125 BTC + fees ~ 3.15; puzzle #71, 2^70 keys,
6 BTC to the finder):

| | rate | BTC a unit | BTC a second |
|---|---|---|---|
| mining, both cores (engine ~957 KH/s + software ~44) | 1.0 MH/s | 3.15 / (145.09e12 x 2^32) = 5.1e-24 a hash | 5.1e-18 |
| puzzle, both cores | 20,000 keys/s | 6 / 2^70 = 5.1e-21 a key | 1.0e-16 |
| core 0 mining + core 1 puzzle | 957 KH/s + 10,000 keys/s | | 4.9e-18 + 5.1e-17 = 5.6e-17 |

A key is worth ~1,000 hashes; a core does ~100 times fewer keys than the engine does hashes, so a core is worth ~10
times more on the puzzle. Splitting the cores gives about half of the puzzle alone (the engine's core is the one with
nothing else to do, so the puzzle loses its better half), and the engine kernel runs with interrupts off in chunks
while core 1 code in IRAM slows it (measured for the software hasher). The power is the same either way. So: a switch.

The odds stay tiny either way: one board alone would find #71's key in ~0.9 billion years on average (half the range at ~20,000 keys/s) (a block:
~20 billion). The pool's other searchers search other slices, so the chance adds up across the pool.
