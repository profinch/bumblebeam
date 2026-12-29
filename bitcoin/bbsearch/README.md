# bbsearch

The native client of the BumbleBeam puzzle pool ([puzzle.bumblebeam.org](https://puzzle.bumblebeam.org)): one program
that searches the pool's pieces of the Bitcoin puzzle on every NVIDIA and AMD card of the machine (Windows, Linux,
HiveOS rigs),
on an Apple silicon Mac's own GPU (Metal), and on the processor (`--cpu`), alone or beside the cards; changes in
[CHANGELOG.md](CHANGELOG.md).

**The processor.** With `--cpu` it takes the small slices the pool cuts for slow devices (whole pieces once it proves it
is fast) and uses the best field and hash code the processor has: a BMI2/ADX 4x64 secp256k1 field and SHA-256 with the
x86 SHA extensions on a recent x86; on ARM64 a field of four values at once in NEON, a fifth beside them in the 64-bit
multiplier, and SHA-256 with the ARMv8 SHA-2 instructions (a Raspberry Pi 5: ~15.2 M keys/s; an Azure Cobalt 200
server, 8 cores: ~46 M keys/s; a Pi 4 has no SHA-2 instructions); a portable 52-bit field and SSE2/NEON hashes elsewhere, all chosen at run time. It needs no driver, so it
runs on a laptop with no usable card, a server or an ARM board. On a Ryzen 9 5900X it does ~104 M keys/s across 24
threads, on a Mac with an M5 Pro ~130 M across 15 (~11 M with one thread alone): a small part of what a card does. With
`--cpu --gpu` both search in one program, each as a device of its own in the pool; one logical processor a card is left
free for the threads that feed the cards. On an RTX 3090 with a 5900X both keep nearly their own speed.

It speaks the protocol of the site's search page ([`../puzzle/web/pool.js`](../puzzle/web/pool.js)): lease a piece,
search it against its 256 targets (the puzzle's hash160, the pool's hidden check keys, decoys), report the check keys,
ping, release. A key of the puzzle is written to a private file at once and sent sealed for the pool alone
([`../puzzle/web/engine/seal.js`](../puzzle/web/engine/seal.js) format); the server claims the prize through a private
relay and pays the finder's bonus to the payout address and the work shares to the top 50 searchers. Where the browser page does ~1.7 G keys/s on an RTX 3090
(WebGPU), bbsearch does 2.2-2.3 and runs where a browser cannot: rigs, servers, several cards at once. On a Mac with an
M5 Pro it does ~0.39 G keys/s where the page in Chrome does ~0.23.

## Download and run

The [latest `bbsearch-v*` release](https://github.com/profinch/bumblebeam/releases?q=bbsearch) has
`bbsearch-<version>-windows-x86_64.zip`, `bbsearch-<version>-linux-x86_64.tar.gz` and the HiveOS package
`bbsearch-<version>.tar.gz`, `bbsearch-<version>-macos-arm64.tar.gz`, with `SHA256SUMS`. An NVIDIA card needs only its
driver (450.80 or newer; GTX 10xx and later, compute 6.1+); an AMD card (RDNA2 and later: RX 6000, 7000, 9000) needs
AMD's HIP runtime: on Windows the Radeon driver brings it (Adrenalin 24 or newer), on Linux ROCm 6 or 7
(`libamdhip64.so`). On Linux libcurl too (any desktop and HiveOS have it). A Mac needs nothing: macOS 12 or newer on
Apple silicon (M1 or later).
Linux on ARM64 (a Raspberry Pi 4/5, a server) has `bbsearch-<version>-linux-arm64.tar.gz`, which searches on the
processor only and does so without `--cpu`.

- **Windows**: unpack and double-click `bbsearch.exe`. The first start asks your Bitcoin address (where the finder's
  share is paid) and the power (and, where no card is usable, whether to search on the processor), and keeps them in
  `bbsearch.conf` next to it; later starts go straight on. Not signed
  yet: SmartScreen may warn, choose More info › Run anyway.
- **Linux**: `./bbsearch --addr <your Bitcoin address>`, or `./bbsearch` alone to be asked as on Windows. Any x86-64
  distribution with glibc 2.25 or newer (Ubuntu 18.04+, Debian 10+, RHEL 8+).
- **macOS** (Apple silicon): unpack, then in Terminal, in that folder, `xattr -d com.apple.quarantine bbsearch` (it is
  not signed yet: without this macOS refuses a downloaded program) and `./bbsearch`. The first start asks the address
  and the power as on Windows and keeps them in `bbsearch.conf` next to it. The Mac does not idle-sleep while it
  searches (the display may still turn off). Each start compiles the GPU kernels first (~2 s).
- **HiveOS**: a custom miner. Flight sheet: a BTC wallet with your address; Miner: Custom; Installation URL: the
  `bbsearch-<version>.tar.gz` asset's URL; Wallet and worker template `%WAL%.%WORKER_NAME%` (or `%WAL%`: the rig's name
  is taken all the same; the rig's name is then shown on your address's page of the pool, which anyone can open: `--worker` in the extra config sets another); Pool URL empty; Extra config e.g.
  `--power 50` or `--gpus 0,1`. Hive's dashboard shows each card's speed, temperature and fan, and the pieces credited
  and refused (as accepted / rejected). Finds stay in `/home/user/bbsearch`.

The address is checked with its checksum (1..., 3..., bc1q..., bc1p...) before anything is searched. Every card starts
with a self-test: keys planted across its threads must all be found and nothing else.

| Option | |
|---|---|
| `--addr ADDR` | payout address: your work share (top 50) and, if one of your cards finds the key, the finder's bonus go there |
| `--ref ADDR` | the address of whoever invited you (optional) |
| `--worker NAME` | this machine's name on your page of the pool, its cards grouped under it (letters, digits, `. _ -` and spaces, at most 32; default none). Shown on the address's page, which is public. On HiveOS the rig's name by default (no spaces there: the extra config is split on them); `--worker` in the extra config gives another |
| `--power P` | 10, 25, 50, 75 or 100 (default); keys 1..5 change it while it runs |
| `--cpu`, `--gpu` | what searches: the processor, the cards, or with both options both (default the cards) |
| `--gpus 0,2` | these cards only (default all; `--list` shows them with their PCI address); with `--cpu` the processor too. The numbers follow the driver's order (NVIDIA's: the fastest first), not nvidia-smi's: in a rig of mixed cards they differ. `CUDA_DEVICE_ORDER=PCI_BUS_ID` in the environment (on Windows `set CUDA_DEVICE_ORDER=PCI_BUS_ID` before bbsearch in the .bat) numbers NVIDIA's cards by their bus, as nvidia-smi does |
| `--threads N` | the processor's threads (default one a logical processor, less one a card that searches too) |
| `--grid N` | thread blocks per multiprocessor, 1..64 (default 32 on a card without a display, 8 with one on Linux, 4 on Windows); on a Mac threadgroups per GPU core (default 8; 4 if the desktop stutters, ~20% slower) |
| `--out DIR` | where finds and the cards' names in the pool are kept (default the current directory; next to the program when started without options) |
| `--stats FILE` | each device's speed and pieces as JSON every 2 s, for a rig's monitor (`kind`: `gpu` or `cpu`; `index` counts within a kind, so the processor's is 0 as the first card's; `bus` a card's PCI bus; `hung` true while it hangs, its `rate` then 0; `unsaved` true while a found key is in memory only) |
| `--verbose` | the start with every detail on a terminal too (also alone, beside bbsearch.conf) |
| `--no-proofs` | never take the pool's BPRX proof tasks (a block searched again as a check, no credit; only while the pool runs BPRX) |
| `--list`, `--selftest`, `--bench` | the cards, a line each, then the processor's (exit code 1 without a card, with `--cpu` without a usable processor); the self-test of what searches; self-test and speed (cards in pool pieces of 2^33 keys, the processor in runs of 2^26) |

`bbsearch.conf` takes the same options as `key = value` lines without the `--` (addr, ref, worker, cpu, gpu, gpus,
threads, grid, power, out, server, stats); `cpu` and `gpu` take `yes` or `no`, and what follows a value after a space and `(` or `#` is a remark. A
file with neither line, as 0.3.4's `bbsearch-cpu` left it, goes on as before: where only the processor searched it alone
does, and a `threads` line of a file both programs shared has both search. Where no card is usable a start for the cards
ends with exit code 1 (a service can start it again once the driver is up), unless the processor searches too.
The first line a run prints is its
version (and the settings file, if one was read).

**Power.** Below 100 the cards work in a 60 s cycle: that share of it at full speed, then a rest. The driver keeps the
clocks up for ~15 s after the last kernel, so short pauses save almost nothing; with the cycle an RTX 3090 at a 260 W
limit draws 79 W at 10%, ~120 W at 25% and 257 W at 100%, and the speed falls with the share exactly.

**What it shows.** On a terminal a short start, then lines for what happens (credits, power, errors) and under them a live
line: speed, the part of the pack in progress done, its time left, the pieces credited, the uptime; with several
devices a line each and the total. In a file, a pipe or a service: every detail of the start, then a line every 30 s.
`--verbose` shows the start's details on a terminal too.

**Stopping.** Ctrl-C finishes and reports the pieces in progress, however long they take (at
full power, whatever `--power` says; it says the time left), and the pieces each card holds ahead (it asks for ~20 s of
them at a time: they are searched to the end, or given back if they would take more than 90 s); a piece given back
unsearched counts against the payout address's daily limit. Ctrl-C again quits now: what is not finished goes back to the pool (no credit for it; it counts against that limit too), finished
pieces are still reported if the pool answers, and the program ends after ~2 s at most whether or not a card or the pool
does (exit code 130). A closed window or SIGTERM gives the held pieces back at
once, and it, as a hang-up, finishes only a piece in progress that takes at most 90 s more. On Windows a window of its own waits for a key before it
closes, its title shows the speed, how much of the pack is done and a power below 100%, a click in it does not pause the search (QuickEdit off), and the
computer does not sleep while it searches. Under `nohup` a closed SSH session does not stop it.

**A card that hangs.** A card whose search (or its self-test after a piece went wrong) gives no sign of life for 2
minutes (a launch is ~0.15 s; at a low power a rest takes up to 60 s) hangs: the card or its driver no longer answers.
bbsearch says so (`GPU 3 (PCI 06:00.0): no answer from it for 120 s: it hangs`), gives the pieces it holds ahead back
to the pool at once (a hung card would let them expire, each against the payout address; the one it searches stays with
it, as the pool takes a find only from a piece not given back, and goes back if the card still hangs at the end), and
counts it as 0 (in the 30-s line
`HANGS`, in `--stats` `hung`, so HiveOS shows 0 for it) until it answers again; the other cards search on. A stop does
not wait for a card that still hangs: the program ends without it (a find still being sent is waited for). Time the
computer sleeps (or the program is stopped) is no hang, and neither is a find being sealed and sent, however long the
pool takes. A sign of life is keys searched (the processor's threads too). The self-test at the start is not watched (a
card that hangs there holds the start).

For an NVIDIA card it then says what the driver sees of it (NVML, what nvidia-smi reads, loaded on a thread of its own
at the start so a card in a bad state cannot hold the search; asked only then, with a 5 s limit): temperature, power and its limit, clocks, the performance state, load, fan, the PCIe link, what slows it
(power or temperature limit, a hardware slowdown, a power brake) and on Linux the last Xid error, then what that points
to: a card the driver lost or no longer lists (fell off the bus: riser, PCIe power, power supply), the Xid's usual
meaning, a power brake, heat. If NVML gives no answer in 5 s it says so (the driver may be stuck on it). On Linux a
thread waits for the driver's Xid errors and says each as it comes (`GPU 3 (PCI 06:00.0): the driver reports Xid 79
(the card fell off the bus ...)`; the same Xid of a card at most once in 10 s, the rest counted); Windows' driver keeps
them in its System log.

A card that hangs while the same cards elsewhere do not is most often its power (PCIe power cables, the power supply),
its riser, an overclock or undervolt, or the driver (Windows: Event Viewer, System log, `nvlddmkm`; Linux: `dmesg`,
NVIDIA's `Xid`): moving it to another riser and cable tells the card from its slot, and `gpus =` leaves it out
meanwhile. Mining may run on such a card where this search does not (every multiprocessor here is busy with integer
arithmetic all the time), but it may also be bbsearch itself: if the card runs well elsewhere, send the lines it printed
to support@bumblebeam.org.

**A find.** The moment a hit is checked on the host, the key is sealed for the pool alone and kept only so: a
`bbsearch-FOUND-*.bbfind` file (readable by the owner only), the same sealed find as the site's own `.bbfind`, safe to
mail or to post on [puzzle.bumblebeam.org/send](https://puzzle.bumblebeam.org/send) from any device. The key is never
written in the clear, shown or logged; only the pool's server opens the file (the pool claims the prize through a
private relay and pays the finder's bonus and the top 50's work shares). The file is written to `--out`, else the home directory, else the current
one; if none takes it, the find is in the program's memory only: it says so, keeps trying to write the file before
each send, and must not be stopped until the pool has the find. It is then sent until the pool's own sealed answer
comes (the same sealed bytes each time), noted in `<file>.answer.json`; a `.bbfind` without one is sent again at the
next start, as it is. A `.txt` left by bbsearch 0.3.2 or older (the key in the clear) is still read and sent; once the
pool has it, delete that file.

The pool may refuse versions below a minimum (`/api/pool` `bbsearch_min`): such a version gets no piece and stops with
exit code 3 and the version to update to. A find is taken from any version.

Exit codes: 0 stopped or found, 1 nothing usable to search with, 2 bad setup (an option, `--out`, sealing), 3 the pool refused this
client (an old version, a bad address), 4 the pool refused a find.

## How it works

| Part | What |
|---|---|
| `kernel/search.cu` | `init` (each thread's first centre) and `walk`: windows of 2B+1 keys (B = 960) around a centre, one batch inversion per window gives Q + iG and Q - iG, SHA-256 + RIPEMD-160 per key, a 16-bit bitmap and a binary search over the targets |
| `kernel/field.cuh` | the secp256k1 field in 8 x 32-bit limbs, products in PTX carry chains (on AMD, `BB_AMD`: the same in plain C on 64-bit sums, which hipcc makes `v_mad_u64_u32` and add-with-carry chains) |
| `kernel/hash.cuh` | generated by `tools/gen_hash.py`: fully unrolled, one call site in the kernel |
| `host/gpu.cpp` | the card back end for NVIDIA and AMD: one code path over a driver table per card, NVIDIA's CUDA driver (`cudrv.cpp`) or AMD's HIP runtime (`hipdrv.cpp`, no HIP headers), both loaded at run time; the kernels linked in, `fatbin.cpp` (NVIDIA) and `fatbin_hip.cpp` (AMD's code objects, one per gfx target) |
| `host/bprx.cpp` | BPRX: the leaves (`sha256("BPRX/leaf" ‖ origin ‖ var N ‖ var j ‖ u32 n ‖ x)`), Merkle nodes and paths from the devices' per-chunk counts (the kernels count candidates with atomics in `check()`, Metal's in `walk`; the processor in a shared atomic array) |
| `host/` | the CLI, the pool client, its own secp256k1 / SHA-256 / RIPEMD-160 (every GPU hit is re-derived before it counts), the drivers' APIs loaded at run time (no toolkit needed), HTTPS (libcurl / WinHTTP; the system's libcurl on a Mac) and the seal (OpenSSL / CNG / CryptoKit on a Mac, `seal_ck.swift`) |
| `kernel/search.metal` | the Mac's kernels, the same search in Metal Shading Language: `kernel/field.metal.h` (generated by `tools/gen_field_metal.py`: straight-line code over named limbs) and `kernel/hash.metal.h` (`tools/gen_hash.py --metal`, SHA-256 unrolled over named words) |
| `host/gpu_metal.mm` | the Metal back end (in place of `gpu.cpp` and the CUDA driver): the kernels' source linked in as text and compiled by the system at each start, so no Metal toolchain is needed to build or run it |
| `host/gpu.hpp` | `Gpu`, the interface of a device that searches, its back ends below, and `Traits`: what differs between a card and the processor for the pool client (slices or whole pieces, the User-Agent, names) |
| `host/gpu_cpu.cpp` | the processor back end, in every build: one device, every logical processor a thread, the same windows of 2B+1 = 1025 keys around a centre with one batch inversion, hashing eight keys at a time (nine with ARM64's SHA-2 instructions) |
| `host/cpu/` | the processor's own field and hashes: `field_adx.hpp` (4x64, MULX + two ADCX/ADOX carry chains, x86 with BMI2+ADX), `field52.hpp` (5x52 lazy field, the portable fallback), `field_neon.hpp` (10x26, four values at once in NEON, ARM64; generated by `tools/gen_field_neon.py`), `hash*.cpp` (one eight-lane hash160 built three ways — plain SSE2/NEON, AVX2, and SHA-256 four-at-a-time with the SHA extensions — and `hash_arm.cpp`: the ARMv8 SHA-2 instructions with RIPEMD-160 in NEON, `hash_neon.hpp` generated by `tools/gen_hash_neon.py`; the best is picked at run time) |
| `hiveos/` | the HiveOS custom miner scripts (`h-config.sh` from the flight sheet, `h-run.sh`, `h-stats.sh` from `--stats`) |

The kernel is bound by the ALU pipe (~82% busy on an RTX 3090 in Nsight Compute; the FMA pipe ~30%), so the hash
additions run as IMAD x*1+y on the FMA pipe (up to Hopper; Blackwell's module keeps plain adds, faster there) and the
field's add/sub/normalise take their second pass only on a rare branch. The tables of i*G and 2^k*G sit in constant
memory; each thread keeps the ~30 KB prefix products of its window in local memory (~4 GB on an RTX 3090, per resident
thread, whatever the grid).

Measured (v0.2.2, pool pieces of 2^33 keys): RTX 3090 2.19-2.29 G keys/s at a 260 W limit (350 W adds ~3%; it draws
~280 W), RTX 3060 Laptop ~0.70 G keys/s. On a card without a display 32 blocks per multiprocessor are ~2% faster than 8,
but one pass of the kernel lasts ~0.6 s, too long for a desktop. v0.3.1 (a dedicated square, Blackwell's own module):
RTX 3090 2.28 (0.3.0: 2.21), RTX 5090 7.62 G keys/s in the bench (0.3.0: 7.13; ~7.4 sustained at a 400 W limit). On the
5090 BATCH 960, MINB 2 and grid 32 stay the best of those tried, and the driver's own compile of the PTX beats CUDA
12.8's sm_120 SASS by ~4%: so Blackwell gets PTX only.

**On a Mac.** The same search on the Apple GPU: 8 x 32-bit limbs with the carries in 64-bit sums (no carry flag),
windows of 2B+1 = 1025 keys, the prefix products in a buffer of their own (16 KB a thread), threadgroups of 256. Apple's
GPUs and Metal compiler need the field and the hashes written one way only:
- no local arrays: the field written with arrays and unrolled loops came out wrong inside the big kernels (a product
  was 0 while the same code alone was exact), and SHA-256's 16-word ring stayed in memory. Both are generated as
  straight-line code over named variables, as the site's WGSL is;
- no rare branches: when one lane took a rare branch of the field (a second carry, the normalisation), a quad of every
  eight lanes of its SIMD group computed wrong, and their chain of centres broke for good (~16 threads every few iterations; the
  self-test's few keys missed it, the pool's hidden check keys did not). Every carry is folded twice, masked.

After every search the chain check (`verify` in `search.metal`) computes each thread's last centre afresh and compares:
a thread off its keys is a fault of the whole search (the piece is given back, the card tested again), as a wrong hit
is. The kernel is bound by the ALUs: on an M5 Pro (16 GPU cores) the hashes take ~55% of the time, the curve the rest;
B (256..1024) and the threadgroup (128..1024 threads) change the speed by under 3%, the grid more: 8 threadgroups a
core 0.39 G keys/s, 4 ~20% less. Measured (v0.3.0, pieces of 2^33): M5 Pro ~0.39 G keys/s.

**On AMD cards.** The same kernels built by hipcc (wave32, RDNA2 and later), loaded through AMD's HIP runtime. On AMD
the curve is ~73% of a key's cost (the hashes dominate on NVIDIA), and the walk is bound by instructions at 196 VGPRs /
7 waves a SIMD: the hashes use one `v_bfi_b32` per select and `SHA_K` as immediates (+3%), the field the masked-fold
add/sub and a dedicated square. Measured (pieces of 2^33, BPRX counted): RX 7900 XTX 2.77-2.79 G keys/s, RX 9070 XT
~2.07 (Linux, ROCm 7.2); Windows Server 2022 with a Radeon PRO V620 (RDNA2; half of the card, an Azure NGads V620 VM,
the driver's `amdhip64_6.dll`) 0.79, its self-tests, the BPRX cross-check and `tests/bprx-e2e.js` passing. What was tried and why it stays so: [docs/amd-hip.md](docs/amd-hip.md).

Deadlines are kept in the pool's clock (the Date header of its answers), so a computer whose clock is off still
finishes in time. Each card keeps its name in the pool (`bbsearch-state.json` in `--out`, by PCI address), as a
browser keeps its own.

## Build

| Step | |
|---|---|
| `tools/fatbin.sh` | the kernels: CUDA 11.8 in docker, SASS for sm_61..sm_90 and PTX compute_75 for newer cards; they load on any driver from 450.80 (CUDA 12's kernels would need 525, and rigs often run 470 or 510). Then Blackwell's own module with CUDA 12.8 (`kernel-blackwell.fatbin`, PTX compute_100, plain adds in the hashes): a compute 10.0+ card with a 12.8+ driver loads it first and falls back to the other if it fails; `make fatbin-none` builds without it |
| `tools/hipco.sh` | AMD's kernels: ROCm 7.2's hipcc in docker, a bundle of code objects for RDNA2 (gfx1030/1031/1032/1034), RDNA3 (gfx1100/1101/1102/1103), RDNA 3.5 (gfx1150/1151) and RDNA4 (gfx1200/1201); `make hipco-none` builds without them |
| `tools/release-linux.sh` | the Linux binary, built on Ubuntu 20.04 in docker: libcrypto and libstdc++ linked in, libcurl opened at run time; `tools/check-linux.sh` then checks no glibc symbol is newer than 2.25 (RHEL 8, Debian 10) and no other library is needed |
| (every build) | the processor's back end is always in; on x86 its AVX2 and SHA-extension hash objects are compiled with their own flags and linked in, the best chosen at run time |
| `make windows` | the Windows binary, cross-built with mingw-w64 (posix threads), static: WinHTTP, CNG and the system's DLLs only |
| `make mac` | the macOS binary (`bbsearch-mac`, arm64, macOS 12+), on a Mac with Xcode's command line tools: Metal, CryptoKit and the system's libcurl, nothing else; no CUDA, no Metal toolchain |
| `make linux-nogpu` / `linux-arm64` | `bbsearch-nogpu` / `bbsearch-arm64`: Linux without the CUDA back end (`gpu_none.cpp`), the processor only; no fatbins needed. The ARM64 one is released |
| `tools/hiveos.sh` | the HiveOS package from the Linux binary and `hiveos/` |

CI ([`bbsearch.yml`](../../.github/workflows/bbsearch.yml)) does the same on every change; a tag `bbsearch-vX.Y.Z`
publishes the release, its notes taken from the CHANGELOG. The kernels are linked into the program (`host/fatbin.cpp`)
and loaded through the driver, so `make` needs no CUDA toolkit once `kernel/build/kernel.fatbin` and
`kernel/build/kernel-blackwell.fatbin` exist.

## Tests

- `bbsearch --selftest` on each card (planted keys at the edges of threads, iterations and the range's end, one in
  every block; on a Mac also the chain check of every thread) and `tests/field_test.py` (the field operations exact at
  their edge values, on a CUDA machine with `tests/field_test.cu`, which also checks the dedicated square against the
  product; on a Mac with `tests/field_test.mm`, which does the same for the Metal squaring).
- BPRX: `make bprx-test` (leaves, nodes and paths against the spec's test vector, #26 chunks 0..3, counted by the
  host's reference arithmetic); every device's start runs the same known answer through its own search (a device that
  fails sends no fingerprints); `BB_BPRX_CROSS=30 bbsearch --bench --gpu --cpu` has the cards and the processor count
  the same 2^30 keys and compares (RTX 3090, RX 7900 XTX and an M5 Pro's GPU each against the processor: identical); `make
  field-test-hip` (the field on an AMD card against exact integers, `tests/field_test.py`).
- End to end against the puzzle site's local stack ([`../puzzle/tests/`](../puzzle/tests), puzzle #20 in pieces of
  2^14): leases, 30 pieces credited by the server's checks, the find sealed and taken, on Linux and Windows builds, at
  full and reduced power, and started without options through its first-start questions. `make test-linux` /
  `test-windows` build `bbsearch-test` with `--transport-pub` (and `BB_TEST_SERVER`, `BB_TEST_TRANSPORT_PUB` for a
  start without options) to seal for a local stack's key; release builds take neither. The Mac build likewise
  (`make test-mac`): 30 pieces credited and the find taken (v0.3.0, M5 Pro); on the live pool 11 pieces of 2^33 in a
  row credited by its hidden checks.
- `tests/find-e2e.js` (`node tests/find-e2e.js` after `make test-linux`, on a card): a find against that stack kept
  only sealed (no form of the key in the output or a file), the `.bbfind` opened by the server, posted again as /send
  does, sent from the file after a kill while the pool was down for finds, and a 0.3.2 `.txt` sent.
- Faults through a proxy in front of that stack: an unsealed 200 on /found, HTML or `{}` for a lease, the clock 3 h
  off, Ctrl-C while a find is sent (sent again at the next start), Ctrl-C mid-piece, pings refused, reports 422/500,
  the server gone.
- `make cpu-test` (the processor field against a bitwise reference and the host's points, every hash build it runs
  against the host's SHA-256/RIPEMD-160, with speed lines) and `make cpu-test-adx` (the BMI2/ADX field alone, weak
  values included); `make cpu-walk-test`: the processor's search itself with every key of its ranges planted
  (`BBSEARCH_FIELD=52|neon|mix` and `BBSEARCH_HASH=plain|sha2|sha2-wide|...` choose the code under test).
  `tests/cpu-slices-e2e.js` (after `make test-linux` or `test-linux-nogpu`, on a Mac `make test-mac`):
  `bbsearch --cpu` against the local stack takes slices, searches them to the end, and the pool credits its payout
  address by the hidden check keys; then it finds the key, and the find is taken.
- `tests/answers-e2e.js` (a test build, no card needed): answers with fields missing or of a wrong type (a report's, a
  lease's, a find's) are asked again and never end the program; a hang-up that comes twice still finishes the piece.
- `tests/term-e2e.js` (a test build, no card needed, python3): what a terminal shows, in a pseudo-terminal: the live lines,
  the short start, Ctrl-C, narrow and resized windows; and a log's lines without a terminal.
- `tests/stop-e2e.js` (a test build, no card needed): Ctrl-C finishes a long piece and it is credited, SIGTERM gives it
  back; Ctrl-C again gives it back and ends within ~2 s, also with a silent pool, a hung device or an output nobody reads;
  pressed more often it does the same.
- `tests/hang-e2e.js` (a test build, no card needed): a device that stops answering (`BB_TEST_HANG=n:s` blocks its n-th
  search, `BB_TEST_HANG_S` sets the watchdog's limit): said to hang, 0 and `hung` in `--stats`, its pieces given back
  ahead at once, the one searched kept and credited once it answers (none left open on the pool); Ctrl-C while it hangs
  quits at once and gives that one back. On Windows with `WINRUN=winrun.exe` (`tests/winrun.c`: a console of its own and
  the console's Ctrl-C; one typed in cmd and in PowerShell is checked by hand). On an AMD card `CARD=1 NVML=0`.
  A hang inside a search after its next run was asked for (`BB_TEST_HANG_LATE`): that run goes back too; the program
  paused 8 s (SIGSTOP): no false hang; a find while the pool does not answer `/found`: no hang, its piece kept; a device
  marked hung that comes back with the key: the pool takes the find.
  `CARD=1` on an NVIDIA card: the driver's state of it (NVML), and an NVML that blocks (`BB_TEST_NVML=hang`) said after 5 s.
- `tests/ping-e2e.js` (a test build, no card needed): a piece's first ping after 5 s, then every `ping_s` of the pool's
  answers (5..60; 20 without it), and doubled up to 60 s while pings get no answer.
- `tests/conf-e2e.js` (a test build; no pool): what searches by the options, `bbsearch.conf` and the cards (none, one that
  does not open, a good one), and `--list`'s exit code.
- `tests/both-e2e.js` (on a card or a Mac): `--cpu --gpus 0` in one program, both credited and listed by the pool as two
  devices, no request carrying both kinds' reports.
- The HiveOS scripts in Ubuntu 20.04 with a stand-in gpu-stats. Not yet run on a real HiveOS rig: reports welcome.
