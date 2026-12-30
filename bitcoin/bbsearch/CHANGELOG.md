# bbsearch: changes

bbsearch is the native client of the BumbleBeam puzzle pool (puzzle.bumblebeam.org) for NVIDIA and AMD cards (one
program for Linux and Windows), Apple silicon Macs and processors, tags `bbsearch-vX.Y.Z`. How it works and how it is built: [README.md](README.md).

## 0.4.2 (2026-12-30)

What it shows:
- **On a terminal the state is live**: one line at the bottom, redrawn every second, with the speed, how much of the
  pack in progress is done and the time left, the pieces credited and the uptime (several devices: a line each and
  the total). The line every 30 s that said `0 pieces credited` for minutes is gone there; what scrolls is what happened:
  credits (at most a line a minute), the power, errors. An NVIDIA card's temperature and power are in its live line (NVML,
  every 2 s; red while heat slows it).
- **The start is a header** on a terminal: a card's PCI address, units and tests dim under its name, several devices as a
  table, then the puzzle, the prize, the payout address, where the finds and settings are, the keys. `NO_COLOR` turns the
  colours off.
- **The window's title is short** (Windows): `bbsearch | 745 M/s | 49%`, the power only below 100%, a card that hangs
  named, `stopping`, `done`. It stayed at `0 pieces - stopping` after the end.
- **Ctrl-C** says once what it does and, on a terminal, the time left. `Done` says the keys and the time too.
- In the background (`bbsearch &`, Ctrl-Z and `bg`) a terminal gets the log's lines, nothing is redrawn over what runs in
  front. A terminal that takes no output for a while (Ctrl-S, a dead ssh link, text selected in a Windows console) no longer
  holds up the watchdog and `--stats` with the live lines.
- **Text can be selected in Windows Terminal** while bbsearch runs: it took the mouse for itself (Shift was needed).
- The pool's words reach a terminal or a log as plain text (control characters as `?`).
- A log (a file, a pipe, a service, HiveOS) keeps its lines, now with the progress: `745.0 M keys/s, pack 49%, 32 pieces
  credited (275 G keys)`. Counts of keys are written 275 G, not 2.75e+11.
  Test: `tests/term-e2e.js`.

## 0.4.1 (2026-12-29)

A card that hangs, and which card is which:
- **A watchdog for a card that hangs** (its launch never ends: the card, its power or riser, its driver). A search (or
  the self-test after a piece went wrong) with no sign of life for 2 minutes is said to hang: the pieces it holds ahead
  go back to the pool at once (they used to stay with the hung card until they expired, each against the payout
  address; the one it searches stays, so a find from it is still taken, and goes back if it still hangs at the end), the card
  counts as 0 (the 30-s line says `HANGS`, `--stats` has `hung` and rate 0, so HiveOS shows 0 for it instead of its
  last speed), and once it answers it searches on. A sign of life is keys searched (the processor's threads too). A stop
  no longer waits forever for a hung card: the program ends without it (a find still being sent is waited for; the
  terminal set back; on Windows its own window still waits for a key). Not a hang: the computer asleep or the program
  stopped, and a find being sealed and sent however long the pool takes (the finder's piece is never given back, and a
  card marked hung that comes back with the key is waited for). The first hang says what usually hangs a card, where its errors are logged, and that it may be bbsearch
  itself (then: support@bumblebeam.org).
- **What the driver sees of a hung NVIDIA card** (NVML, nvidia-smi's library, loaded at run time from the driver, on
  Windows from System32 only, on a thread of its own so a card in a bad state cannot hold the start; asked only when a
  card hangs, with a 5 s limit): temperature, power, clocks, load,
  PCIe link, what slows it, the last Xid (Linux), and what that points to (lost from the bus or no longer listed, the
  Xid's meaning, a power brake, heat); no answer from NVML in 5 s is said too. On Linux the driver's Xid errors are
  said as they come, with their usual meaning (the same one of a card at most once in 10 s, the rest counted).
- **Each card's PCI address** (as nvidia-smi writes it, `06:00.0`) in the list of cards at the start and `--list`, and
  in the watchdog's lines (`GPU 3 (PCI 06:00.0)`; the other lines keep their form): bbsearch numbers cards in the
  driver's order (NVIDIA's: the fastest first), which in a rig of mixed cards is not nvidia-smi's order. The README says
  how to make the numbers follow the bus (`CUDA_DEVICE_ORDER=PCI_BUS_ID`).
- **Ctrl-C typed in a Windows console stops bbsearch** (cmd, PowerShell): it did nothing. The thread that reads the keys
  1..5 had the console hand over keys raw, so a typed Ctrl+C reached it as a character and was dropped. The console's
  input mode is set back at the end (it was left raw and without mouse selection), and a second Ctrl-C ends it even
  with a card that hangs.
- **Ctrl-C finishes the piece in progress however long it takes** (one with more than 90 s left used to go back, its work
  lost) and says the time left. **Ctrl-C again quits now and gives back what is not finished** (no credit for it): it used
  to leave the piece with the pool until that noticed. It ends after ~2 s at most even with a card or a pool that does not answer;
  finished pieces are still reported if the pool answers. SIGTERM, a closed window and a hang-up keep the 90 s.
  Test: `tests/stop-e2e.js`.
- **Packs** (the pool gives a fast card many pieces in a row as one lease): their pieces are counted and shown as pieces
  (credited, refused, given back, `--stats`); a pack counted as one. Their BPRX fingerprints (~10 s for a pack) are made
  on threads of their own, so pings go on, and a report never waits more than 2 minutes for them, nor at a second Ctrl-C:
  it goes without, credited all the same. After Ctrl-C the last reports have 2 minutes to reach the pool (30 s before).
- Mac: when the system takes the GPU for its screen ("Impacting Interactivity"), the piece is searched again;
  it was given back, and at the start the self-test could fail on it.
- An answer of the pool with a field of a wrong type no longer ends the program (nor the pool's state while no puzzle is
  open there). A closed terminal, whose hang-up may come twice, no longer drops the piece in progress.
- HiveOS: a restart waits up to 6 minutes (2 before) for the previous run to finish its pieces, then stops it (not while
  it holds a found key that no disk took: `unsaved` in `--stats`): two never
  search on the same cards.
- A card asks for a BPRX proof task again (after a plain request) when the pool refused the one that asked (a fast card told to slow down at its start
  waited 10 minutes for its next asking).
- **Fewer pings**: a piece being searched is pinged every 20 s, not 5 (the first still after 5 s); the pool may
  set it (`ping_s` in its lease and ping answers, 5 to 60). While pings get no answer: after that long, then doubled up
  to 60 s (a piece's first ping still after 5 s). Test: `tests/ping-e2e.js` (no card needed).
- Tests: `tests/hang-e2e.js` (no card needed: a test build's `BB_TEST_HANG` / `BB_TEST_HANG_LATE` block a search,
  `BB_TEST_HANG_S` sets the watchdog's limit; a hang after the next run was asked for, the program paused, a find while
  the pool does not answer, a card marked hung that comes back with the key; with `CARD=1` on an NVIDIA card also the driver's state, and `BB_TEST_NVML=hang` for an
  NVML that blocks).

## 0.4.0 (2026-12-24)

AMD cards, and BPRX fingerprints:
- **AMD Radeon cards** search beside NVIDIA's in the same program (Linux and Windows): RDNA2 (RX 6000), RDNA3 (RX 7000,
  the 780M), RDNA 3.5 and RDNA4 (RX 9000). They need AMD's HIP runtime: ROCm 6 or 7 on Linux (`libamdhip64.so`), the
  Radeon driver on Windows (Adrenalin 24 or newer brings `amdhip64`); without it the program goes on with the NVIDIA
  cards and the processor and says the AMD runtime is missing. The same kernels as NVIDIA's, built for AMD with
  hipcc (no PTX: the field's carry chains in plain C there). Measured: RX 7900 XTX 2.78 G keys/s (an RTX 3090 does
  2.2-2.3), RX 9070 XT 2.07 (Linux, ROCm 7.2); on Windows a Radeon PRO V620 (RDNA2, half of one in an Azure VM, its
  driver's `amdhip64_6.dll`) 0.79. Every AMD card runs the same self-test as an NVIDIA card first. GCN and CDNA cards (Vega,
  Instinct) are not supported.
- **BPRX fingerprints** (the pool's proof of what was searched, while it runs it in shadow mode): a piece's lease may
  ask for them; the card or the processor then counts, per chunk of 2^16 keys, the keys whose hash160 begins with the
  lease's 12-bit prefix, and the report carries one Merkle node per block. It costs no measurable speed. Credit never
  depends on it, and a device that fails the BPRX known answer at its start sends none. On a Mac the GPU counts them
  too (Metal, the same atomics in its walk), at no cost in speed: an M5 Pro 392-410 M keys/s with BPRX counted
  against 360-380 for the build before it, run alternately (why it came out faster was not found).
- **BPRX proof tasks**: a card may be given, in place of a piece, a block searched before to search again; its report
  carries the paths the pool asks for, and is not credited (it is a check of someone else's work). Only for payout
  addresses with work credited, only on single pieces, never on the processor; `--no-proofs` declines them.
- `--bench` counts BPRX as the pool's leases ask for it (the speed shown includes it). `BB_BPRX_CROSS=bits` with
  `--bench` makes every device count the same range and compares them.
- A card's launch length is learnt only from searches of at least one full pass (a short search left the next piece
  one long launch), on a Mac too.

## 0.3.5 (2026-12-22)

One program for the cards and the processor, in place of `bbsearch` and `bbsearch-cpu`:
- `--cpu` searches on the processor, `--cpu --gpu` on it and the cards together, `--cpu --gpus 0,2` on it and these
  cards; without either the cards search, as before. `--threads` sets the processor's threads (default every logical
  processor, less one a card that searches too). In `bbsearch.conf`: `cpu = yes`, `gpu = yes`, `threads = 8`.
- The processor search on ARM64 is ~2.8 times faster on a Raspberry Pi 500 (5.4 -> 15.2 M keys/s), ~1.5 times on a Mac
  with an M5 Pro (88 -> 130 M keys/s, from the SHA-2 instructions; its field stays the 52-bit one): the field runs four
  values at once in NEON with a fifth beside them in the 64-bit multiplier, where that is the fastest (timed at the
  start; `BBSEARCH_FIELD=52`, `neon` or `mix` forces one), and SHA-256 uses the ARMv8 SHA-2 instructions where the
  processor has them (a Pi 5, a Graviton, Apple silicon; not a Pi 4), nine keys a pass where that is the faster (the
  ninth's RIPEMD-160 in the general registers; a Pi 5 gains, an Apple M1 does not); `BBSEARCH_HASH=sha2-wide`, `sha2`
  or `plain` forces one. New test: `make cpu-walk-test`.
- `bbsearch-cpu` is no longer released: use `bbsearch --cpu`. Its `bbsearch.conf` goes on working in the same folder:
  where only the processor searched, it alone does, with a card in the machine too (`gpu = yes` adds the cards); a
  `threads` line of a file both programs shared has both search. The processor keeps its name in the pool, which still
  lists it as `bbsearch-cpu <version>`, model CPU, a device of its own beside the cards.
- Where no card is usable (none, too old, or its driver is) the first start offers the processor; any other start for
  the cards ends as before, now saying how to use the processor.
- `bbsearch.conf`: `cpu = no` and `gpu = no` keep one of them off; a remark after a value (`threads = 8  (...)`) is no
  longer taken as part of it, and a file saved with a byte order mark (Notepad) is read. `gpus = all` is the default,
  not a choice of the cards: a folder where only the processor searched keeps it. A build without cards (Linux ARM64)
  skips the `gpu` and `gpus` lines of a file copied from a rig. Where the first start chose the processor because the
  card did not open, it writes `gpu = no` too (`gpu = yes` tries the card again), so later starts do not advise it.
- Linux on ARM64 is now `bbsearch-<version>-linux-arm64.tar.gz` (the program `bbsearch`): the processor only, no option
  needed.
- The first line printed is the version, and the settings file if one was read. `--list` shows the processor too, on a
  line after the cards' (with the threads it keeps beside them); its exit code still says whether there is a card (with `--cpu`: a usable processor).
- `--stats` has each device's `kind` (`gpu` or `cpu`; the processor's `bus` is null). On HiveOS the processor's speed is
  in the rig's total, the rows are the cards'.
- The cards' search is the same as 0.3.4 (same kernels), and so is the processor's on x86. The host code is now built at
  -O3 (0.3.4: -O2), the Windows program with mingw-w64 GCC 14 (0.3.4: GCC 10), as `bbsearch-cpu` was.

## 0.3.4 (2026-12-21)

Farms are no longer held back by the pool's limit on requests from one IP:
- A card asks for its pieces in runs: as many as it searches in ~20 s (at most 16; one while its speed is not known
  yet, and the pool gives at most what the card proved). Each piece is still a lease of its own, searched, reported and
  given back alone; only the requests are fewer. A rig of fast cards behind one IP used to stop near 170 G keys/s
  (20 leases a second, then `HTTP 429 (not the pool's answer)` and a 30 s wait per card); now a card makes about one
  lease request every 20 s.
- Reports of all cards finishing within ~3 s go in one request (up to 16). A stop (Ctrl-C) searches the pieces a card
  holds to the end too (about 20 s), so none is given back: each one given back unsearched counts against the payout
  address's limit. They are given back only if they would take more than 90 s, and at once on a closed window or
  SIGTERM. When the puzzle is solved, the pieces held of it are given back at once.
- Needs the pool's runs (puzzle.bumblebeam.org has them).
- The search itself is the same as 0.3.3 (same kernels, same speed).

A processor build, `bbsearch-cpu` (`make cpu-linux` / `cpu-windows` / `cpu-mac` / `cpu-linux-arm64`):
- Searches on the CPU, no card needed — for a laptop with no usable GPU, a server, or an ARM board. It takes the pool's
  slices (whole pieces once it proves it is fast) and credits the same payout address. Its User-Agent says
  `bbsearch/<version> (cpu)` and its reports carry no card name.
- The same search as the kernels (windows of 2B+1 keys around a centre, one batch inversion a window), every logical
  processor a thread (`--threads`). The best field and hash code the processor has, chosen at run time: a BMI2/ADX 4x64
  secp256k1 field and SHA-256 with the x86 SHA extensions (four messages interleaved) on recent x86, a portable 52-bit
  field and SSE2/NEON hashes elsewhere. RIPEMD-160 runs eight lanes at a time (AVX2 or SSE2/NEON).
- ~104 M keys/s on a Ryzen 9 5900X (12 cores, 24 threads; ~8.5 M with one thread alone), ~89 M on an Apple M5 Pro (15
  threads; ~7 M with one thread alone). `--bench` searches against 256 targets, as a lease. `BBSEARCH_FIELD=52` forces
  the portable field, `BBSEARCH_HASH=...` a given hash build. New tests: `make cpu-test`, `make cpu-test-adx`, `tests/cpu-slices-e2e.js`.
- When it finds the puzzle's key, every thread stops at once while the find is sealed and sent.
- Released for Windows, Linux x86-64 and ARM64 (built on Ubuntu 20.04: glibc 2.25+) and macOS on Apple silicon:
  `bbsearch-cpu-<version>-*`. The pool shows it as `bbsearch-cpu <version>`, model CPU; `--version` says
  `bbsearch-cpu <version>`. Both programs can share one `bbsearch.conf`: each skips the other's keys (`gpus`, `grid` /
  `threads`).

## 0.3.3 (2026-12-18)

Found keys are stored sealed, as in the browser and on the 3BMiner:
- A find is sealed for the pool the moment it is found: `bbsearch-FOUND-*.bbfind`, the site's own sealed format (send
  it from any device on puzzle.bumblebeam.org/send, or mail it to support). The key is never shown on screen or written
  to a log. When no file can be written, the find stays in memory, bbsearch says not to stop it, tries to write the
  file again before every send and goes on sending.
- A restart sends every `.bbfind` the pool has not answered, as it is (the same sealed bytes), and reads its state with
  the file's sealed check.
- The pool can ask for a minimum version: an older bbsearch then gets no piece and stops with exit code 3 and the
  version to update to. Its finds are still taken.
- The search itself is the same as 0.3.2 (same kernels, same speed).

## 0.3.2 (2026-12-14)

Your page of the pool (`/pool/<address>`) now shows what the native client does, not only a browser's search:
- `--worker NAME` (or `worker = ...` in `bbsearch.conf`): the machine's name, sent with every piece asked for. The
  page's new Devices table groups the cards under it, each with its speed now, keys and pieces of the last 24 hours
  and its last piece. Letters, digits, `. _ -` and spaces, at most 32; without it the cards are listed by name.
- HiveOS: the worker name is the rig's own (the part after the dot of `%WAL%.%WORKER_NAME%`, else the rig's name),
  unless the extra config gives `--worker` (without spaces there). The address's page is public, as the name on it.
- The search itself is the same as 0.3.1 (same kernels, same speed).

## 0.3.1 (2026-12-13)

Faster on every NVIDIA card, most on Blackwell (RTX 50xx); measured in the bench, pool pieces of 2^33 keys:

| Card | 0.3.0 | 0.3.1 |
|---|---|---|
| RTX 3090 | 2.21 G keys/s | 2.28 (+3%) |
| RTX 5090 | 7.13 G keys/s | 7.62 (+7%) |

- A dedicated field square (`fe_sqr`): the 28 cross products once, doubled, then the diagonal, ~94 multiply-adds
  where a multiplication takes ~136. `tests/field_test.cu` checks it against the multiplication.
- Blackwell's own module, `kernel-blackwell.fatbin` (CUDA 12.8, PTX compute_100), with plain adds in the hashes where
  the older cards keep the IMAD trick (on a 5090 plain adds are 2% faster, on a 3090 2% slower). A compute 10.0+ card
  with a 12.8+ driver loads it (the log says "the kernels tuned for Blackwell"); any other card, driver or a failed
  load takes the same module as before (with the new square), so older cards and drivers (from 450.80) still work. A
  Blackwell module that fails its self-test gives way to the common one, and the log says why a Blackwell card runs
  the common kernels (a driver older than 12.8, a failed load).

## 0.3.0 (2026-12-10)

macOS on Apple silicon (M1 or later, macOS 12+): `bbsearch-<version>-macos-arm64.tar.gz`.
- The same program on the Mac's GPU: the search in Metal (`kernel/search.metal`), compiled by the system at each start
  (~2 s), the pool's protocol, power, self-test, finds and their seal as on the other systems. An M5 Pro does
  ~0.39 G keys/s, where the site's page in Chrome does ~0.23.
- The chain check after every search: each GPU thread's last centre computed afresh and compared; a thread off its
  keys fails the search as a wrong hit does (the piece goes back, the GPU is tested again).
- Nothing to install: Metal, CryptoKit (the seal: P-256 ECDH, AES-256-GCM) and the system's libcurl. The Mac does not
  idle-sleep while it searches.
- Not signed yet: `xattr -d com.apple.quarantine bbsearch` once after unpacking.
- The field and SHA-256 for Metal are generated as straight-line code over named variables, every carry folded twice
  without a branch (`tools/gen_field_metal.py`, `tools/gen_hash.py --metal`): Apple's compiler got the array form wrong
  inside the big kernels, kept SHA-256's message ring in memory, and a rare branch of the field taken by one lane made a
  quad of every eight lanes compute wrong (a first build missed keys in the pool's pieces: caught by its hidden check keys).
  `tests/field_test.mm` checks the field on a Mac's GPU.
- The self-test and the power setting moved to `host/gpu_common.cpp`, shared by both back ends; Linux and Windows are
  unchanged (checked on an RTX 3090: the self-test and the bench pass).

## 0.2.3 (2026-12-10)

- The speed shown (the status line every 30 s, the window's title, `--stats` and so Hive's dashboard) is the keys
  searched over the last 2 minutes, rests and the gaps between pieces included. It was the current piece's own pace:
  below full power a piece of ~12 s mostly runs inside a work span, so an RTX 3060 Laptop at 50% showed ~680 M keys/s
  while it did ~330 (its pieces credited fell to 59% as they should; at 50% it also runs cooler and faster while it
  works).

## 0.2.2 (2026-12-10)

The first open release: the source moves here (Apache-2.0, as the rest of the repository), built and released by CI.

Power
- `--power 10|25|50|75|100`, and keys 1..5 while it runs in a terminal (Hive's `miner` screen too). Below 100 the card
  works in a 60 s cycle: that share of it at full speed, then a rest. The driver keeps the clocks up ~15 s after the
  last kernel, so pauses of a second saved nothing (an RTX 3090 at 10%: 161 W); with the cycle it draws 79 W at 10%,
  ~120 W at 25%, 257 W at 100%. The speed falls with the share exactly. Ctrl-C ends a rest.

Speed and cards
- Cards without a display (rigs, headless servers) take 32 blocks per multiprocessor: ~2% faster than 8 on an idle
  3090. A card with a display keeps 8 on Linux, 4 on Windows (the desktop stays smooth). `--grid` still overrides.
- The kernels are built with CUDA 11.8 (`tools/fatbin.sh`, in docker): they load on any driver from 450.80, where
  CUDA 12.0's needed 525 and rigs often run 470 or 510. Same speed: an idle RTX 3090 does 2.2-2.3 G keys/s at 260 W.
- `--bench` runs pool pieces of 2^33 keys, each set up anew as the pool runs them (and at least two whole cycles below
  full power), so its figure is the pool's.

Starting it
- Without options (a double click on Windows) it reads `bbsearch.conf` next to the program. At the first start it asks
  the payout address and the power and writes them there; finds are kept next to the program.
- The payout address (and `--ref`) is checked at every start: base58 (1..., 3...) or bc1 (bech32, bech32m) with its
  checksum. A typo is refused before any search.
- Windows: a window of its own waits for a key before it closes, so an error stays readable; its title shows the speed,
  the power and the pieces; QuickEdit is off (a click in the window froze its output and with it the cards' threads);
  the computer does not sleep while it searches.

Rigs
- HiveOS: a custom miner package, `bbsearch-<version>.tar.gz` (`tools/hiveos.sh`). In a flight sheet: a BTC wallet
  with the payout address, Miner Custom, the archive's URL, wallet template `%WAL%`, extra config e.g. `--power 50`.
  Hive's dashboard shows each card's speed, temperature and fan, and the pieces credited and refused. Finds stay in
  `/home/user/bbsearch`; a restart waits for the previous run to finish its pieces.
- `--stats FILE`: the cards' speeds and pieces as JSON every 2 s, for a rig's monitor.
- `--list` says whether a card drives a display.

## 0.2.1 (2026-12-09)

The second audit's findings (2026-12-09: one medium, six low), and the sealed find.
- Next to a find's `.txt` (the key in the clear) a `.bbfind` is written: the same find sealed for the pool alone, in the
  site's format. It can be mailed or posted on puzzle.bumblebeam.org/send from any device.
- Under `nohup` a closed SSH session no longer stops it (a hang-up stays ignored); without `nohup` it stops as Ctrl-C.
- An address with a character outside printable ASCII is refused at start (exit 2) instead of crashing mid-run.
- Finds saved in a fallback place (home folder, current folder) are sent again at the next start too; a find file that
  cannot be read is named.
- A refused find exits with 4; a piece late twice in a row suggests checking the clock.

## 0.2.0 (2026-12-09)

The first audit's findings (2026-12-08: four high, eight medium).
- A find is written the moment its hit is checked on the host, then sent sealed until the pool's own sealed answer
  (`ok: true`) comes; one the pool has not answered is sent again at the next start.
- Deadlines are read in the pool's clock (the API's Date header): a computer whose clock is hours off still finishes
  its pieces in time.
- Ctrl-C finishes and reports the pieces in progress (given-back pieces count against the payout address); Ctrl-C again
  quits at once. Exit codes: 0 stopped or found, 1 no usable card, 2 bad setup, 3 refused by the pool.
- Each card keeps its name in the pool (`bbsearch-state.json` in `--out`), as a browser keeps its own.
- A wrong hit or more hits than the buffer holds stops the card's search with an error instead of passing silently.
- SASS for Pascal and Volta too (GTX 10xx, Titan V); grid 8 by default on Linux.
- The Linux release is built on Ubuntu 20.04 (`tools/release-linux.sh`): glibc 2.25 or newer, libcrypto inside,
  libcurl opened at run time.

## 0.1.1 (2026-12-08)

- About 10% faster: the hash additions run on the FMA pipe (the ALU pipe is the limit), the field's second reduction
  pass only on its rare branch. RTX 3090 2.14-2.20 G keys/s cool.
- `tests/field_test.py`: the field operations checked exactly at their edge values.

## 0.1.0 (2026-12-08)

- The first native client: the pool's protocol as the site's search page speaks it (lease, search the piece against
  its targets, report the check keys, ping, release), a CUDA kernel loaded through the driver API (only the NVIDIA
  driver needed, no toolkit), every GPU hit re-derived on the host, a find sealed for the pool (ECDH P-256, AES-GCM).
- Linux (libcurl, OpenSSL) and Windows (WinHTTP, CNG, cross-built with mingw-w64).
