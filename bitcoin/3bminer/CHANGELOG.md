# 3BMiner changelog

What changed per version. Which image ran where and what it measured: [HISTORY.md](HISTORY.md).

## Next (unreleased)
- Head: an error from a board's camera settings other than "no camera" (a value out of range, say) now answers 400,
  not 200 (`/api/head/camera/control` compared one character too many).

## 1.4.0 (2026-12-24)
- **BPRX fingerprints** (bitcoin/puzzle/BPRX-CLIENTS.md): when a slice's lease carries `bprx` (a pool in BPRX shadow
  mode), the engine also counts, for each chunk of 2^16 keys, the keys whose hash160 starts with the lease's 12-bit
  prefix and XORs their hash160s (one masked compare a key, the counts 22 bytes a chunk: 6 KB a slice, in PSRAM where
  there is some), and the report carries the slice's Merkle node over the chunks' leaves (`"bprx":{"nodes":[..]}`).
  Credit does not depend on it; a lease without `bprx` (today's pool), or one this board does not take, is searched
  and reported exactly as before. Checked on the host against the protocol's test vector (pz_bprx.c, tests/pz).
- **Camera on the `wt0132-p4`, through the head**: an SC2336 module (1920x1080, MIPI-CSI) in the board's CSI connector
  gives JPEG snapshots at `GET /api/head/camera?port=N[&size=half|quarter][&q=80]` on the head (a board whose hello says
  `"cam":true`). The board finds the sensor at start (and again when the head asks for it, at most every 10 s)
  (esp_video 2.6 with esp_cam_sensor's SC2336 driver; GPIO7/8 SCCB), and only when asked streams it through the ISP
  with Espressif's auto exposure and white balance, encodes a frame with the P4's JPEG engine (the PPA scales it for
  half and quarter) and sends it over the link as base64 lines with its length and CRC-32 (`@3B C`, `CH`/`CD`/`CE`/`CX`,
  docs/head.md); the stream and its buffers go 5 s after the last snapshot. Measured: 1920x1080 at quality 80 is
  ~205 KB, ~1.5 s for the first snapshot (the exposure settles 0.8 s), ~0.5-0.7 s for the next ones; half ~59 KB /
  ~0.3 s, quarter ~18 KB / ~0.15 s. Search speed unchanged with the camera idle (150.1 K keys/s); back-to-back
  snapshots for 75 s cost it 8% (138 K). A board without a camera logs that once and runs as before.
- **Live video from that camera**: `GET :81/api/head/stream?port=N[&size=full|half|quarter][&q=70][&fps=5]` on the
  head (port 80 redirects there), MJPEG for a browser, on the board's camera page. The head asks the board
  for a stream (`@3B S`, repeated every 2 s; the board stops 5 s after the last one, so a viewer or head that goes
  leaves nothing running), takes each whole frame as it comes (a damaged one is dropped) and serves it from its own
  server on port 81, each stream in a task of its own: the page, the API and the boards' pool traffic go on beside
  it. One viewer a port; a snapshot meanwhile is the stream's next frame. Default half size at up to 5 fps
  (~1.4 Mbit/s); the link carries at most ~3.2 fps at full size, ~7.5 half, ~10 quarter.
- **The Head card reworked**: each board's row keeps its status (port, board, firmware, keys/s, requests, failed,
  last) and opens on a click to its details (USB, Wi-Fi, last log line) and all its actions: *Log*, *Update*, *Wi-Fi
  10 min*, *Reattach USB*, and *Camera* for a board whose camera was found (no button otherwise). *Camera* opens that
  board's camera page (`/cameras?port=N`): live view, snapshot and settings.
- **Camera settings** (`GET /api/head/camera/control?port=N[&var=..&val=..]`, `@3B K`): the controls the camera's
  devices report (sensor flips, exposure, AE target; ISP brightness, contrast, saturation, hue), auto exposure on or
  off, and the stream's size, fps and quality; saved in the board's NVS on *Save*, put into the camera each time it
  starts. The board looks for its camera at start and after that only on demand: a snapshot, a stream or the settings
  asked while none is known make it look first (at most every 10 s), and it says "nocam" only if there is still none;
  one pulled out is let go on its next use (the stream will not start or a frame does not come). No look while idle (a MIPI-CSI cable is plugged in with the
  power off, and a driver bring-up with a sensor reset around the clock was work for nothing).
- **Board reset from the head**: `POST /api/head/reset?port=N` and *Reset board* in the board's row: esptool's hard
  reset over the modem lines (USB Serial/JTAG, CP210x, CH34x/CH343), into the app, never the download mode. And the
  head watches for silence: a board it has not heard for 90 s gets a reattach (`@3B X`), 60 s later a reset, then at
  most one reset every 10 min to 1 h for that port; never during an update, log dump or camera use, never while the
  head's Wi-Fi is down (no hellos then, nothing to answer), and only a device of a kind (vid:pid) that answered the hello on that
  port (kept in the head's NVS over its restarts). Found on a
  `wt0132-p4` that took the head's lines but sent nothing, not even its log, through a hub power cycle.
- The `wt0132-p4` camera's reset is GPIO0 (esp_video pulses it and leaves it high): after a chip reset the pad came up
  low and the sensor stayed silent until the next software restart that happened to find it high.
- The link's bulk data from a board on USB Serial/JTAG (the snapshot) goes into the FIFO 64 bytes at a time with the
  sending task asleep until the host takes each packet (the FIFO-empty interrupt), so the search keeps its core. The
  console's own write spins byte by byte and drops what it cannot place within 50 ms: through it a stream of snapshots
  cost the search a third and ~1 in 10 came in damaged.
- **The seal's random numbers on a board with a radio, behind a head**: with its Wi-Fi off there (`pzlink` 2) the chip's
  RNG is not true random, and its noise source may not be switched on beside the ADC (the T-Display S3's battery) or,
  on the ESP32, I2S (the ESP32-CAM's camera). The board now keeps 32 bytes the RNG gave just before each radio-off, and a
  seal's ephemeral key, IV and a find's salt come from HMAC-SHA256 keyed by them and the RNG's bytes at the draw, the key
  moved on after each draw. With Mbed TLS 4 (the S31) the ephemeral key is imported from these bytes, not left to PSA.
- Head: a device left on the bus that no board slot holds is offered again 5 s after, then no sooner than 30 s after the
  last offer, the wait doubling up to 10 min, counted afresh once it has been held a minute or leaves the bus
  (one that never opens wrote a warning every 30 s: ~2,900 lines a day into the log ring); a device queued twice in one
  look is opened once; a board log fetch cut at 30 s says so (it said "the board went quiet"). A device that cannot be a
  board by its descriptors (no Espressif USB, CP210x or CH34x/CH343 and no CDC serial interface: a memory stick, a
  keyboard, an FTDI chip) gets one log line and is left alone until it leaves the bus; never decided by failed opens.
- The `s3-mini`'s log through the head came back empty: with its hot code in IRAM it has ~2 KB of internal RAM free,
  too little for the 3 KB stack of the task that sends the log. On a board whose stacks may live in PSRAM (`s3-mini`,
  `tdisplay-s3`, `esp32cam`) that task is now made once, at the first fetch, with its stack in PSRAM; a board that
  still finds no memory says so in the log it sends, and the head names an empty answer.
- `tdisplay-s3`: internal RAM with Wi-Fi up went from ~4 KB free (a 6 KB task could no longer start; a restart after an
  update could fail with "low memory") to ~110 KB: Wi-Fi's and lwIP's allocations prefer PSRAM, their static data and the
  big cold buffers (stratum's receive buffer and notify, the puzzle's targets and check keys) live there. The hashers'
  tables, scratch and stacks stay internal: the same keys/s. The same on the `s3-mini` (~11 KB free, dips to ~4 KB, ->
  ~113 KB) and the `esp32cam` (its static data only: on its own Wi-Fi 1.3.7 restarted "out of memory" right after it got
  an address, and an early build of this version no longer got through the AP's authentication; now ~52 KB free, camera and stream as before).

## 1.3.7 (2026-12-22)
- **New board `s3-mini`**: a small ESP32-S3 board with no screen (ESP32-S3FH4R2: 4 MB flash, 2 MB PSRAM in the chip,
  WS2812 on GPIO48). Mining ~407 KH/s (as the T-Display), puzzle **~66,600 keys/s** against the T-Display's ~48,600: with
  no screen the S3 has the internal RAM for the walk's C in IRAM, the x differences kept, the classic ESP32's assembly
  add/sub and RIPEMD-160 and a core-1 copy of the hot code (Kconfig `PZ_S3_IRAM`, on for an S3 without a screen; the
  T-Display is unchanged). Measured on the board: 59,600 (C in IRAM) -> 65,500 (assembly) -> 66,600 (core-1 copy);
  K = 256 gained nothing.
- **New board `weact-s31`**: the WeAct ESP32-S31 Core Board (module ESP32-S31-WROOM-3-N16R16V: two RISC-V cores at
  320 MHz, Wi-Fi 6, 16 MB flash, 16 MB octal PSRAM for TLS and big allocations; WS2812 on IO42). Built with
  ESP-IDF 6.1.1 (its `idf` file), the first board on 6.x: cJSON comes from the component registry, the drivers are named
  one by one, and the puzzle's seal (ECDH P-256, HKDF-SHA256, AES-256-GCM) goes through PSA with Mbed TLS 4 (the 5.x
  boards keep the Mbed TLS 3 calls). Mining ~321 KH/s (250 engine + 71 software), puzzle **~112,500 keys/s** at ~40 C.
  The compiler's default for the chip already has the B extension (Zbb); K = 512 gained under 1%, so K stays 128.
- The bench build (`PZ_BENCH=1`) checks the seal's pieces against published vectors (RFC 4231, the GCM spec's cases
  13 and 14, a tampered tag refused) and, with Mbed TLS 4, opens a whole seal with a key pair made on the board.
- The seal of a find checks its HMACs and refuses to go out when one fails (their result was not checked before), and
  its shared secret and keys are wiped after use; all boards.
- The no-radio `wt0132-p4` image is lean: no network stack, HTTP client, TLS, stratum or miner linked in (its requests
  go over the head link only): 475 KB against 780 KB, so a push through the head is shorter. Search speed is unchanged
  (~150,000 keys/s); other boards' images are unchanged. On a chip with no radio the seal's IV and the find's salt come
  from the SAR ADC noise source, turned on around each draw, one draw at a time (the hardware RNG has no entropy there
  otherwise).
- **Board logs over the head**: a board keeps its log ring over a restart (a watchdog, a crash, an update), the lines
  from before it under a `restarted (<reason>)` mark; on the P4 boards it is ~350 lines (32 KB) in PSRAM. The head
  fetches it over USB (`@3B L`): `GET /api/head/log?port=N` (LAN pages only), and a *log* button next to each board on
  the Head card. The `wt0132-p4`, with no radio, and a board with its Wi-Fi off behind the head have no other way out.
  A power cut clears the ring.
- The head logs why a board's request to the pool failed: the step (connect, send, headers), the error and how long it
  took, or why it was not sent (too old, no Wi-Fi); a slow answer (over 5 s) is logged too. A request that comes while
  the head's Wi-Fi is still coming up waits for it, instead of failing: no failed pings after the head starts.
- The head copes with a hub that drops: a board whose endpoint is dead is taken for gone and opened again (also when
  the bus keeps it but sends no new-device event: offered again within 5-30 s), the USB client keeps 64 events (16 lost
  one while all four boards left at once) and the bus addresses are logged when they change. A board logs what the bus
  did while the head was silent; the head can make it leave the bus and come back (`POST /api/head/wifi?port=N&x=1`,
  `@3B X`; never by itself).
- Head card: Searcher, Board and Firmware columns, the total speed and the number of boards in its title, hints on
  Requests and Failed, log lines without the ESP-IDF prefix; a hub that drops for a second keeps the rows.
- docs/head.md: a supply dip restarts the P4 head (ESP-Hosted loses its SDIO link): feed it from a real 5 V supply.

## 1.3.6 (2026-12-21)
- **Updates through the head**: a board on its hub takes a new firmware image over the USB link (`@3B U/B/E`, answered
  by `@3B O`), so the no-radio `wt0132-p4`, or a board with its Wi-Fi off behind the head, is updated where it sits.
  The P4 head's Head card has an *update* button next to each board (`POST /api/head/update?port=N`); `tools/head.py`
  has `update <port> <file>`. The board writes the image to its spare slot as it comes, refuses one built for another
  board, a lost line (each piece carries its offset) and one that fails ESP-IDF's image check, then restarts into it,
  with the usual rollback; a push the head abandons is dropped (at once, or after 30 s quiet), never left hanging. A
  `wt0132-p4` keeps a new image only once a head has said hello to it (it goes back otherwise). Boards on 1.3.5 or
  older need this one update the old way (USB or Wi-Fi) first.
- A Wi-Fi upload and one through the head cannot both take the spare slot.

## 1.3.5 (2026-12-21)
- Puzzle search ~14% faster on the ESP32-P4 revision v3.x (the Wireless-Tag WT0132P4-A1, `wt0132-p4`): the rotate-heavy
  RIPEMD-160 and SHA-256 and the field compile with the RISC-V **Zbb** bit-manipulation extension (one-instruction
  rotates, `andn`, byte swap; with Zba address generation). On a v3.2: **131,800 -> 150,100 keys/s**, RIPEMD-160 2,059 -> 1,364 cycles. Kconfig
  `PZ_RISCV_ZBB`. Only v3.x has Zbb: the P4 Mini (`p4-mini`, v1.3) takes an illegal-instruction trap on it and the
  image rolls back, so it is off there and that board is unchanged (confirmed on hardware).
- Tried and dropped, both measured on the hardware (notes in `docs/puzzle.md`): RIPEMD-160 four-at-a-time in the P4's
  PIE vector unit (no 32-bit modular add: `esp.vadd.u32` and `esp.vsl.32` saturate), and the field product/square in
  hand-written RISC-V assembly (slower than the C: the Comba accumulator stalls on the multiply's latency, which GCC
  hides by interleaving).

## 1.3.4 (2026-12-21)
- **Head mode on the ESP32-P4 Mini** (`docs/head.md`): boards in puzzle mode plugged into the P4's USB hub (the EXT
  board's CH334) reach puzzle.bumblebeam.org through it, over their USB serial port: `@3B` lines among the log carry
  their requests and the answers (`link.c`, the board's side; `head.c`, the P4's). The P4 keeps one HTTPS connection to
  the pool for all its boards and searches itself meanwhile (~114K keys/s). USB Serial/JTAG boards (C3, C6, S3, P4),
  CH343 (WROVER) and CP210x (devkits) open; boards behind a CH340 (the ESP32-CAM on its MB) do not. The head's page
  has a Head card (each board: name, keys/s, requests, last answer, its log line, its Wi-Fi). `tools/head.py`: the
  same head on a computer.
- **Wi-Fi off behind a head** (setting *Pool through*, `pzlink` 2, the new default; 1: through the head, Wi-Fi kept;
  0: Wi-Fi first): a board turns its radio off once its head has answered for 30 s, and on again when the head goes
  (no hello for 30 s), when the head asks (the Head card's *Wi-Fi 10 min* button, for the board's page and its
  updates; `wifi` in head.py), or when its requests through the head fail for 60 s (then 10 minutes on its own Wi-Fi,
  the head tried again after). A board always starts with Wi-Fi on, a new image keeps it until it is kept, and an
  upload is never cut. Boards updated from 1.3.3 get pzlink 2.
- The P4 survives a board or the whole hub losing power mid-transfer (it restarted before): ESP-IDF 5.5.7 with
  esp-usb's USB Host library (`fsls_only`, the gone-hub fix) and a patched `usb_host_cdc_acm` (`vendor/README.md`).
- **New board `wt0132-p4`**: Wireless-Tag WT0132P4-A1 (ESP32-P4 v3.2 at 400 MHz, 16 MB flash, 32 MB PSRAM) has no
  radio: it works only behind a head, ~132K keys/s each (four on one P4 hub: ~528K, ~642K with the head). Kconfig
  `BOARD_NO_RADIO`: no Wi-Fi, web server or Swarm, always puzzle mode; the Head card shows *no radio*. Its payout
  address and name go in with the first flash: `python flash.py wt0132-p4 <port> --wallet <address> --worker <name>`
  (needs `pip install esp-idf-nvs-partition-gen`); updates over USB with `python flash.py wt0132-p4 <port> --update` (its settings stay).
- Puzzle texts for the new payout split (the finder's bonus, the top 50's work share) in the settings.

## 1.3.3 (2026-12-14)
- Puzzle mode: each slice asked for carries the board's name (`worker`): the device name from the settings, else the
  mining worker name (the board profile's, e.g. `devkit`, unless changed). The searcher's page of puzzle.bumblebeam.org
  lists the address's devices grouped under it. The host name a board takes without a device name (`3BMiner-` and the
  MAC's tail) is never sent; characters the pool does not take become `-`. (Added to the 1.3.3 images on the same day.)
- Puzzle mode on the devkit and WROVER much faster (the ESP32-CAM a little: no room for the core-1 copy): devkit ~45,600 -> ~66,500 keys/s (+45%),
  a 2^24 slice in ~4.3 min. A speed patch by Maxnflaxl: core 1 walks in a second copy of the hot code in its own 16 KB
  block of IRAM (`pz_core1.c`, `linker.lf`: the two cores fetching from the same block stalled each other); RIPEMD-160
  in assembly (`pz_rmd32`, one copy a core: ~1,750 cycles against ~2,270 in C, a loss in 1.3.1 while both cores shared
  one copy); the field's add and sub in assembly; the SHA engine's TEXT words 9..15 written once, the key's words
  straight from the limbs, the DPORT reads and the lock inline, the first BUSY poll when the block is about done; the
  field product two instructions shorter (S3 too); every walk: a point's y parity from a compare instead of a
  subtraction and the x differences kept for the way back (twice the scratch: 2K + 2 field elements a core; not on
  the S3, `PZ_KEEP_DD`: the T-Display was left with ~1.5 KB of internal RAM for ~1% more). A bench
  build (`PZ_BENCH=1 tools/build.sh devkit`: the walk timed with no pool, after a guard walk over known keys; its own
  build dir and a `-bench` image). P4 ~112,300 -> ~113,500 keys/s.
- Audit of the patch: the core-1 copy is Kconfig `PZ_CORE1_COPY` (on for the devkit and WROVER, off on the ESP32-CAM:
  its IRAM has no room for ~17 KB more; there RIPEMD-160 stays in C); the SHA engine held with interrupts masked (on
  revision 3 builds IDF's `DPORT_INTERRUPT_DISABLE` is empty) and its first BUSY poll counted from START, so the wait
  is never cut short; the self-test walks both copies of the code (it ran only on core 1's before).
- Puzzle mode: slices not credited counted by why (since the start): *missed keys* (the pool's 422, check keys it
  hid in the slice not reported: the only refusal that says the engine missed keys), *late* (refused otherwise, the
  report not taken before the slice's deadline, the lease gone) and *given back* by the board (no memory for its
  report, or searched just after the engine was found missing keys); the engine checks after a 422, and why the SHA
  engine is off (`unavailable` at the start, `missed keys`). `/api/puzzle`: `slicesMissed`, `slicesLate`,
  `slicesBack`, `rechecks`, `shaOff` (`slicesFailed` stays, their sum). The page: the Engine card shows missed keys
  (red above 0), the SHA engine and the self-test's rechecks, the Search card late / given back.
- The whole pool's line on the puzzle page says what it counts: *devices searching* (each board and browser tab) and
  *addresses ever*; on the T-Display the counter is labelled DEVICES.

## 1.3.2 (2026-12-13)
- Puzzle mode faster: P4 Mini ~94,700 -> ~112,300 keys/s, ESP32 devkit ~41,800 -> ~45,800 (sustained, slice ends included); mining unchanged (P4 366 + 51 = ~417 KH/s, kernel 988 cycles).
  The SHA engine takes two keys' blocks for one hold (S3, C3, C6, P4: the second key's words go in while the first block
  runs, their byte order worked out between the register stores); the batch's inversion by safegcd (libsecp256k1's
  `modinv32_var`, checked by one product, the addition chain behind it; ~5 times fewer cycles); RISC-V add/sub in
  assembly (`pz_rv.S`) and the reduction inlined into the product; two field subtractions a key fewer in the walk;
  K = 512 on the P4 (one inversion for 1025 keys, ~96 KB of internal RAM for tables and scratch, ~310 KB still free).
- Puzzle mode: the next slice is asked for ahead ~30 s before a slice's end (its targets in PSRAM,
  or in internal RAM while 48 KB stay free besides; a failed early ask only means the usual ask after the slice), the
  workers go on to it at once, and the finished slice is reported while the next one is searched (a failed report is
  tried again from the search loop until the slice's deadline). The slice's last 2^20 keys go in 2^16-key blocks so
  both cores end it together. On the P4 the minute with a slice's end lost ~6-8% before, ~2% now.
- Puzzle mode, audit fixes for the slice ahead: the self-test (after a refused slice) keeps its hits to itself and no
  longer clears the workers' stop or check keys, and runs only once the workers are idle (a counter of blocks in
  hand, also waited for before a slice's targets are set and before the SHA engine is reset); a slice given up hands
  out no more blocks. Before, a slice report could go out with no check keys (a sure 422) and blocks of a released
  slice could count in the next one. The report is built the moment the slice ends. Only a 422 gives back the slice
  in progress and the next one (others, e.g. a lease the pool let expire, count as failed slices: each give-back
  counts in the pool's limit). The slice asked for ahead is given back on a find, on a restart and when the self-test
  fails, and asked for only with room to read the answer, ~30 s before the slice's end at the present speed. On a
  restart the leases go back before a pending report is tried. A report the pool has surely taken back (no answer
  about its slice for 6 minutes) is dropped instead of holding the cores idle; a report with no memory to build
  gives its slice back. The P4's self-test (K = 512) crosses a group's end again.
- Puzzle mode, final audit fixes: a restart asked for between two slices gives back the slice ahead and tries the
  report (before, a fresh lease could be taken and left behind); a 422 met while the cores wait for the last report
  also gives back the slice they just finished (searched by the same engine); the finished slice and the one ahead are
  pinged during that wait; the slice ahead goes back with one try on a find, so the find is not held up; the self-test
  checks both sides of a group (P - Q and P + Q).
- T-Display-S3: in puzzle mode the first page is the search's instead of the idle miner's (0.0 KH/s): the board's
  keys/s big (K/s), the puzzle, slices credited (and refused, in red), the slice's progress as a bar, uptime, the keys
  of credited slices and the time since the last credit; the header's dot is the puzzle's state (green searching,
  yellow waiting, red stopped). Mining mode's page is unchanged.
- T-Display-S3, puzzle mode: the second page shows the puzzle pool's host and the puzzle instead of the idle miner's
  "not connected", and LIFETIME counts puzzle time too (it counted mining time only). In the 1.3.2 release's
  T-Display-S3 image (rebuilt after the tag).
- `tests/pz/check.py` also checks the safegcd inverse alone against Python (`tests/pz/inv_host.c`).

## 1.3.1 (not released alone: in 1.3.2)
- T-Display-S3: in puzzle mode a fifth screen page, the whole pool's speed as a speedometer in the look of
  puzzle.bumblebeam.org's gauge (log scale 1M..100T keys/s, one colour, the accent), with this board's keys/s, the
  searchers now, the slice's progress (or the find) and the puzzle in the corners. It is there only while the board
  searches keys, or while a find is still being sent to its pool (KEY steps through 5 pages then, 4 otherwise). The
  board reads the pool's /api/pool every 30 s for it, screen boards only.
- T-Display-S3, P4 Mini and ESP32-CAM: TLS in PSRAM (`CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC`). In puzzle mode the T-Display-S3 had too little
  internal RAM left for a handshake beside the puzzle's tables and the screen's buffers: every request to the pool failed
  ("lease: no answer from the pool").
- Puzzle mode about twice as fast: the walk's SHA-256 block on the chip's SHA engine (both cores take turns, checked
  against the software at start), the field product and its reduction in Xtensa assembly (`pz_xt.S`, generated and
  simulated by `tools/gen_pz_xt.py`: 16-bit digit sums instead of carries) and with SLTU carries on RISC-V, RIPEMD-160
  unrolled, core 1 on its own copy of the iG table (the cores stalled each other on the shared one), K = 256 on the P4.
  Measured: ESP32 devkit ~19,700 -> ~41,800 keys/s, P4 Mini ~47,800 -> ~96,000, T-Display-S3 ~24,100 -> ~42,500
  (the field in IRAM, the rest from flash: IRAM is internal RAM there), C3 SuperMini ~9,060 -> ~16,900, ESP32-CAM
  ~41,600; mining unchanged. The SHA-256 block in assembly stays in flash as the fallback.
- T-Display-S3 and P4 Mini: AES in software (`CONFIG_MBEDTLS_HARDWARE_AES=n`). The AES unit's DMA wanted an internal
  buffer as long as a TLS record; a puzzle report with ~200 check keys (~14 KB) could not get one ("esp-aes: Failed to
  allocate memory", the slice never reported).
- A restart asked for (an update, Settings) with no internal RAM left for the restart task is done by the main loop.
- No restart of any kind (asked for, an update, Wi-Fi down, the web server not answering) while a found key is not yet
  sealed into NVS: it waits, under the task watchdog, until the find is kept.
- A slice the pool refuses for missing check keys gets the SHA engine checked again; a second one in the same boot
  turns the engine off until the next start (the puzzle's SHA-256 in software), so a fault its check does not catch
  cannot go on missing keys. A late or unknown lease does not count.
- The pool's speed for the screen is read every 30 s even when a read fails (a test server without /api/pool was
  asked every few seconds, each a TLS handshake that held up the pings).

## 1.3.0 (2026-12-11)
Puzzle mode, Settings in a sub-menu, the Swarm in two tabs.

Puzzle mode (Kconfig `PUZZLE`, on by default; [docs/puzzle.md](docs/puzzle.md))
- The board can search private keys for the open puzzle on puzzle.bumblebeam.org instead of mining: slices of 2^24
  keys from the pool on both cores (~19,500 keys/s on the classic ESP32, a slice in ~14 min), the pool's check keys
  reported. A find is sealed for the pool at once (the site's format) and kept on the board only sealed, as a `.bbfind`
  file: never in the log, nothing in the flash opens it. The board sends it until the pool takes it; the page offers
  the file (`GET /api/puzzle/find`) to send from puzzle.bumblebeam.org/send or mail to support. One kind of work at a time: on this chip a core
  is worth ~10 times more on the puzzle than on mining, so splitting the cores gives about half of the puzzle alone.
- Settings `work`, `pzaddr` (the puzzle's payout, empty = the mining address), `pzurl` (a test server); `/api/puzzle`,
  `/api/puzzle/history`; a `searcher` block in `/api/system/info`, `ks` in `/probe`. A restart from the page gives the
  slice in progress back to the pool first. While the pool hands out no slices the board asks again every 10 minutes.
- Two images for every board: `3bminer-<board>-1.3.0.bin` with puzzle mode and `3bminer-<board>-1.3.0-nopuzzle.bin`
  without it (`tools/build.sh <board> --no-puzzle`, `CONFIG_PUZZLE=n`): mining only, no Puzzle card, `work: 1` refused.

Page
- Settings in a sub-menu: Mining, Puzzle, Wi-Fi, Device (one line on every screen, right-aligned buttons of one width on
  wider ones). The work is an Active/Off switch on the Mining and Puzzle cards (both off = the old "mining off"); the
  running work's icon in green.
- The Dashboard in puzzle mode: keys/s with the board's own 24 h chart, the slice's bar (moves on between answers at
  the board's speed), check keys, the puzzle and its prize from the pool, the chance, against mining, the whole pool's
  speed with a small speedometer (the site's scale), searching now and ever, uptime like the miner's.
- The Swarm in two tabs, Miners and Searchers, each with its own count, totals and table (hashrate and keys/s are never
  added up); a searcher's row shows keys/s, slices, keys, uptime and heap.
- Hashrate keeps its width, so Avg 24h, Engine/Software and Cycles/nonce stay in place on every board; no dashes for
  values that are not there yet; messages without semicolons.

## 1.2.0 (2026-12-09)
A new chip: the ESP32-P4, on the ESP32-P4 Mini (`p4-mini`), the first board without a radio of its own. One version for
every board: the others change only in how the board names itself (the same name as before, checked on the devkit).

Boards
- `p4-mini`: ESP32-P4 rev v1.3 at 360 MHz, 32 MB flash, 32 MB PSRAM, WS2812 on GPIO10. Wi-Fi is the ESP32-C6 on the
  board, running the ESP-Hosted slave it ships with, over 4-bit SDIO; the firmware talks to it through `esp_hosted`
  (2.12, the slave's version) and `esp_wifi_remote` from the component registry, linked into this board only. The SHA
  engine runs the C3's loop (`hwsha.c`) on core 0, ~984 cycles a nonce (~366 KH/s: a SHA register access costs ~24
  cycles behind the 90 MHz APB), `sha256.c` hashes on core 1 (~51 KH/s): ~418 KH/s. 16M nonces against the host
  reference: 0 wrong. Measured and not taken: the SHA DMA mode, the PIE vector unit (its 32-bit adds saturate) and Zbb
  rotates (not on this core).
- esp_hosted's buffer pool goes to PSRAM: it starts before the scheduler, when only ~107 KB of internal RAM is in the heap,
  and took so much of it that the idle task's stack landed where a stack may not be (an assert at start) or the main
  task's in LP RAM (the self-test's software side ~15x slower).

Firmware
- The board's name (3BMiner-xxxxxx) comes from the radio's station MAC read after `esp_wifi_init`, not from
  `esp_read_mac`: the same on every other board, and on the P4 the co-processor's MAC (the P4 has no Wi-Fi MAC).

## 1.1.0 (2026-12-08)
The first 1.x release: 1.0.0 and 1.0.1 were test builds on our own boards only, so their changes are all here. It starts
from a full audit of the firmware, the page and the build (2026-11-01), then brings five new boards on three new chips
(ESP32-S3, ESP32-C3, ESP32-C6), a faster software hasher for the classic ESP32 (~1003 -> ~1012 KH/s), the T-Display-S3's
screen and an audited firmware upload. The settings move to a new format, images carry no Wi-Fi defaults, OTA and the
bootloader change (the new bootloader once over USB) and the source tree is laid out anew.

Layout
- `firmware/` (the ESP-IDF project: main/, boards/, sdkconfig.defaults, partitions), `web/` (was web-next/: index.html,
  display.html, build.py -> web/out/), `tests/`, `docs/`, ROADMAP.md at the top; builds in build/<board>/.

Security
- The "page from the LAN" check read only the first two numbers of the Origin's host, so a site named like 10.1.evil.com
  passed it. An address now has to be a whole IPv4 address.
- A header too long for its buffer counted as missing: an Origin of 80+ characters passed every POST (any site could upload
  firmware or change the wallet), a host cut at 63 characters read as a bare LAN name. Too long now means refused, a cut
  host is refused, an IPv6 Origin (`http://[...]`) is refused.
- DNS rebinding: a site that points its own name at the board counted as the board's own page. Every handler (the board's,
  the camera's, the stream on :81) answers only when Host is an IP address or a LAN-only name (bare name, .local, .lan,
  .home.arpa, .internal); anything else, or a Host too long to check, gets 421.
- GETs that do something (Wi-Fi scan, software hasher check, a still that lights the flash, as the engine check and camera
  controls already did) refuse other sites; a browser without Sec-Fetch-Site is judged by its Referer.
- Refusals are a short page (421 for another host name, 403 for another site) saying the board answers on its own network
  only and how to reach it from elsewhere.
- JSON nested deeper than a few levels is refused before parsing, from the page (/api/config) and from the pool: cJSON
  recurses per level and a line of a thousand '[' overflowed the stack (a boot loop when the pool sends it).
- OTA takes only 3BMiner images for this board (an image without the marker was accepted: any ESP32 app, then USB only);
  an upload has 3 minutes (a client trickling bytes held the server for good); the camera is freed only after the stream
  has let go of its frame (else the upload is refused), no more use-after-free.
- Rollback: the bootloader goes back to the previous image when a new one never gets its web server up
  (CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE; needs this bootloader once over USB). A new image is kept once its page answers
  (the first check 5 s after the start) and before any restart asked for from the page.
- Images carry no Wi-Fi or payout defaults (secrets.h is gone; images built before 1.0 have the Wi-Fi password in them).
- Swarm add/scan take LAN addresses only (no scans of internet addresses). A request body is read for at most 10 s.
- Camera: framesize is range-checked (a large value read past the driver's table and crashed the board), quality and
  gain ceiling too.

Settings
- Set-up network: with no Wi-Fi saved, or 2 minutes without its network, the board opens 3BMiner-xxxxxx (open, page at
  http://192.168.4.1/) and keeps trying its own; no more restart loops that only USB could end.
- Stored as one NVS blob that says how many bytes of settings it holds: a power cut or a full NVS leaves the old settings or
  the new ones, never a mix, and a firmware takes what the blob has and keeps its defaults for the rest. New settings are
  only ever added at the end, so an update keeps a board's Wi-Fi, address and pool, in both directions (host-tested; tried
  on a board 1.0.0 -> 1.0.1 -> 1.0.0). Settings saved by 0.x are read from their old keys until the next save.
- Checked before they are taken: empty Wi-Fi name, a password under 8 characters, a malformed BSSID, an empty pool, a port
  outside 1..65535, a Bitcoin address with a wrong checksum or length (bech32/bech32m/base58check), a bad device name.
- Pool password (`ppass`, sent with mining.authorize, "x" when empty).
- Fallback pool (`pool2`, `port2`, `ppass2`, `suggest2`, `wallet2`): after 3 attempts in a row that bring no work from the
  main pool (no connection, or a session without a job) the board mines on the fallback, checks the main one every 10
  minutes and goes back when it answers. A connection gives up after 10 s, so a dead main pool reaches the fallback in ~45 s.
- Stratum over TLS (`tls`, `tls2`; `stratum+tls://` or `stratum+ssl://` in the page): the pool's certificate is checked
  against ESP-IDF's common root bundle (Let's Encrypt and the big CAs) and its name. Tried on pool.solomining.de:4333: 1.9 s
  handshake (ECDHE-ECDSA, AES-128-GCM), ~11 KB of heap while connected, the hashrate unchanged.
- Device name (`name`): the board's host name on the network and in the Swarm (small letters, digits, dashes); empty means
  3BMiner-<last 3 bytes of its MAC>, which every board is now called (the camera board was 3BMiner-Cam-...) and which the
  set-up network keeps.
- Status LED (`led`; GPIO2 on the devkit, the red LED on GPIO33 on the ESP32-CAM): a short blink on every accepted share,
  or off. Find board: `POST /api/swarm/find` (NMMiner's endpoint, was a no-op) blinks it fast for a minute, again stops it.

Mining
- A hash that is a whole block is always submitted: before, a clean notify arriving between the find and the submit (or
  a template refresh sent as clean) threw it away as stale. Shares for a job replaced by a clean notify on the same
  previous block still go out.
- A block hash below the pool's difficulty counts too (pool difficulty above the network's: testnet, regtest).
- Engine and software hasher split extranonce2 by its lowest bit: with a 1-byte extranonce2 they hashed the same headers
  and every software share came back a duplicate. Starting points come from the hardware RNG.
- The engine now also hashes nonce 0xFFFFFFFF.
- A notify that does not parse (bad hex, too long, a job id with quotes) is refused with the reason, and when it was
  clean the miners stop instead of hashing a previous block; new extranonces (set_extranonce) pause them until the next job.
- A send that fails ends the connection (a half-sent line broke every later one); lost submits are counted (`submitLost`).
- Solo detection reads the coinbase's outputs: solo when 95%+ of the reward goes to the configured address (it used to
  find the address bytes anywhere in the coinbase, an OP_RETURN would do).
- Pool difficulty, best difficulties and the hash counters are read without tearing across cores.
- set_difficulty: each session starts from the stratum default 1; the session's first set_difficulty and any higher one are
  taken at once, a later lower one from the next job (shares for the job in hand at the lower one were refused as "low
  difficulty" by pools that still scored that job at the old one); an accepted share counts at the difficulty it was sent at.
- Block height from the job's coinbase (BIP34).
- The classic ESP32's software hasher (core 1) is now `sha_s3.S`, the S3's straight-line Xtensa (base instructions only),
  run from flash through the cache: on the WROVER ~5,500 cycles a hash and ~43.7 KH/s live against ~7,700-8,700 and
  ~31.7 for `sha256d_h7` in C, the engine unchanged (968.5 against 971 KH/s): ~1012 KH/s in all against ~1003. Measured
  and dropped: the same code in IRAM, where the engine kernel runs on core 0: core 1 fetching from the same memory cut the
  engine to ~664 KH/s (back to 966 with the software side off). `tools/gen_sha_s3.py` emits the section by target.
  Engine check (16M nonces of 8-bit hits against the host reference, 4 runs each with the software side on): the C hasher
  1, 0, 1, 1 engine errors, this one 1, 0, 3, 2 (missed or false hits, ~0.003% of hits; false ones never reach the pool),
  and 0 with the software side off; 247.4 bench cycles a nonce against 246.7.

Firmware upload (OTA)
- OTA: an upload whose sender has gone quiet ends after 15 s without a byte (it held the server's only task, and every
  page with it, for the full 180 s: the board looked dead but kept its uptime). The hashing tasks pause while an image is
  written. A new image that has not confirmed itself yet (its first ~10 s) answers an upload with 503 and "try again in
  15 s" instead of "ota begin failed". Checked on the C3: 6 uploads in a row over Wi-Fi, ~8.6 s each, each booting the new
  image on the other slot; a stalled upload answered 408 after 15 s and mining went on; an image reset before it confirmed
  itself was rolled back by the bootloader.
- OTA rollback: a new image is kept only once it is on the network and its page answers (it was kept as soon as its page
  answered over loopback, with no network at all). One that cannot reach the saved network restarts after 5 min and the
  bootloader takes the previous image back (with the set-up network open it used to wait there for good). The main task
  is under the task watchdog from its first line: an image that hangs while starting restarts and is rolled back instead
  of hanging unconfirmed.
- OTA: a second upload sent together with the first (the server takes them one at a time) came in once the first had
  been written, in the 0.6 s before the restart, and started erasing the slot just written: now 503 "restarting". The
  image's length is erased up front in 64 KB blocks instead of 4 KB sectors as it arrives, which was most of an upload on
  the classic ESP32: devkit 22 -> 12 s, ESP32-CAM 40 -> 16.5 s, C3 7.6 -> 4.6 s. A file that is not an ESP image at all
  gets 400 "not a firmware image" (was "ota write failed"); the upload buffer is taken after the camera has given its
  RAM back; the log says how long the erase and the upload took.
- ESP32-CAM: 32 Wi-Fi RX buffers (were 16; PSRAM, taken as needed). A second upload queued behind the first held up to
  its 16 KB receive window of them unread, and the first one stalled until its 15 s timeout.
- Page: an upload whose answer is lost after the whole image went out (the board restarting) waits for the board and
  reloads instead of saying "upload failed"; a connection cut midway says the board keeps its firmware.
- Checked over Wi-Fi with mining on, on the devkit, the ESP32-CAM and the C3 SuperMini: uploads in a row, two at once,
  one killed midway, one stalled (408 after 15 s), another board's image (409), random bytes (400), random bytes behind
  an image header (409), a cut image and one with a damaged tail (500, the slot untouched); each board back on the other
  slot, its image confirmed and mining. The devkit also through the page (headless Chromium). The T-Display-S3 builds.

Page
- Design: the shared BumbleBeam design library (ui/ at the repository root) with Bitcoin's orange accent instead of its own
  palette (web/build.py inlines only the tokens the page uses); the header as the BumbleBeam sites' (the shared logo,
  BumbleBeam 3BMiner, a BTC price chip, two rows when the menu does not fit) and their page width.
- Network data (price, height, fees, the next difficulty adjustment) from mempool.bumblebeam.org, mempool.space when it does
  not answer; the last block from the board's job when neither does.
- Settings: pool password, fallback pool, TLS addresses, device name and LED (switched off for a board whose firmware lacks
  them; a TLS address is refused for one older than 1.0.1); leaving the tab with changes not saved asks first (Drop changes
  / Cancel) and then reads the board's settings again.
- Firmware tab: the board's log (the last ~60 lines, refreshed every 5 s, Copy) and Find board; the Supported boards table
  moved to docs/boards.md.
- Dashboard: the pool card says "(TLS)" and "(fallback)" and links to the pool's site; the Uptime card shows the total
  running time across restarts, then the last reset in words.
- Values shown as the device sends them (docs/device-values.md): no "AxeOS" or "rev" of its own in Swarm; the board name,
  the reset reason in words and the pool's error code and message come from the firmware (read from the raw values of
  firmware before 1.0). Versions as the device gives them; the firmware gives its own with a "v", like NMMiner.
- XSS: another device's numbers (Swarm totals) and the explorer's prices went into the page as markup; every number from
  outside is made a number now. Swarm row buttons carry the address as data, not inside script text.
- Only the maker part (first 3 bytes) of nearby access points' addresses goes to the pool for the vendor lookup.
- Firmware upload: the file is checked in the browser first (a 3BMiner image for this board), 5 minutes timeout.
- Out-of-order answers no longer overwrite newer ones; an element is written only when its text changes (the dashboard
  rewrote ~40 every 3 s); clocks tick only on their tab and not while it is hidden; CSS and script minified by the build.

API
- `/api/system/info`: `identity.setupAp`, `identity.boardName` (e.g. ESP32-WROOM-32), `identity.findLeft`,
  `miner.resetReasonText`, `stratum.submitLost`, `stratum.lastRejectCode` (number or null), `stratum.lastRejectMsg`,
  `stratum.fallback`, `stratum.tls`, `stratum.height` (the block being mined); `fwVersion` / `/probe` `ver` with a "v".
- `miner.blkhits` counts for real (was always 0): blocks found and sent to the pool, all time, kept in NVS like the best
  share. No reset: a found block stays found. The dashboard shows it under the best share once it is above 0.
- `GET /api/logs`: the last ~60 log lines as text (what the USB serial console shows; no colour codes any more).
- `/api/config`: the settings above.

New boards
- LILYGO T-Display-S3 (`tdisplay-s3`, ESP32-S3R8): the first board on another chip, ~405 KH/s. The classic ESP32's engine
  kernels are built for that chip only; elsewhere each core runs one hashing task with a pluggable scan: the software
  hasher, or on the S3 its SHA engine (`hwsha.c`): the header's second block continued from the job's midstate written
  into the engine, then the digest from the IV, pipelined (the engine takes its input in at the start), the loop in
  Xtensa (`hwsha_s3.S`) with 128-bit PIE loads and stores for the midstate, the digest copy and block 1's first words
  (663 cycles a nonce against 690 for the C loop of single accesses, 719 for the first one), ~361 KH/s, plus ~44 software
  on core 1 (`sha_s3.S`, straight-line Xtensa generated by `tools/gen_sha_s3.py`: 5,218 instructions, ~5,400 cycles a hash
  against ~6,900 for `sha256d_h7` in C; the SHA DMA mode was tried and is slower: ~170 cycles of start latency a hash). A boot self-test checks the engine against the software hash (a digest, the genesis nonce, every
  8-bit hit over 64K nonces): a second try polls both blocks, a failing engine is left for the software hasher.
  The 8 MB octal PSRAM holds the big allocations, the log goes out over the chip's own USB, TLS uses the S3's AES and
  big-number units (not its SHA, which mines). `/api/bench` answers 501 there.
- ESP32-C3 SuperMini (`c3-supermini`, ESP32-C3, 4 MB flash, worker `c3`): the S3's engine design on RISC-V with one core.
  `hwsha.c` drives it with the S3's pipeline (block 2 covered by the next block-1 writes, the same boot self-test and
  safe-mode fallback), its loop in C: every register access one `lw`/`sw` off one base register, the midstate and
  constants in registers, the nonce kept byte-swapped (RV32IMC has no byte swap). Measured on the board: every SHA
  register access costs ~8 cycles and stalls the core, a block ~66 cycles, so the loop is bus-bound (40 accesses a nonce
  plus block 1's wait). Block 1 is waited for by the cycle counter (70 cycles from its CONTINUE store; 66 is the first
  always right), the previous nonce's hit test and the loop count run while it does, and the digest copy loads one word
  ahead of its store: 387 -> ~350 cycles a nonce, ~455 KH/s at 160 MHz, ~450 KH/s live. One hashing task just above the
  idle priority (at the idle priority it took turns with the idle task: half the rate), giving the idle task a tick a
  second, so Wi-Fi, stratum and the page take the core whenever they have work; no software side task (on one core it
  would only take turns with the engine). Tasks that went to core 1 go to `APP_CORE` (core 1, or 0 on a one-core chip).
  USB Serial/JTAG console, LED on GPIO8 (active low), TLS on the C3's AES and big-number units. Checked: 16M nonces of
  8-bit hits against the host reference, 65,571 each, 0 missed, 0 wrong; boardtest 38/38.
- C3 SuperMini Wi-Fi: the radio capped at 8.5 dBm (`CONFIG_BOARD_WIFI_MAX_TX_QDBM`, 34 for this board, the chip's
  default elsewhere). At the full 20 dBm the board was found off the network 52 min after its start, every attempt
  ending in auth expired (reason 2), and a reset did not help (a minute of the same); capped, it connects in 0.5 s at
  -43 dBm. The OTA uploads that timed out or came back empty were this link going away mid-upload.
- C3: the hashing chunk is 4096 nonces (was 16384, 36 ms at 450 KH/s): a new job reaches the hasher within ~9 ms. The rare
  "Job not found" rejects (code 21) are the pool's, not ours: the one seen in the C3's 22 min after the fix was a share
  sent 2.0 s before the new block's clean notify, on the newest job the board had (oldJobSubmits 0), answered 2.9 s later
  once solobtc had moved to the new block; the ESP32-CAM got one in the same minute. Same pool, same window: C3 1 in 204,
  devkit 1 in 862, ESP32-CAM 3 in 893; NMMiner's own firmware had 1.0-1.4% there (HISTORY).
- Seeed Studio XIAO ESP32-C6 (`xiao-c6`, ESP32-C6FH4, 4 MB flash in the chip, worker `c6`): the C3's engine loop in
  `hwsha.c` (the C6's SHA registers are the same at the same offsets; IDF 5.3 names them `SHA_H_MEM`/`SHA_M_MEM`). Measured
  on the board: a SHA register access costs ~25-30 cycles there (a store in a row of stores 27-30, a load 28, against ~8
  on the C3: the registers sit behind a 40 MHz bus), block 1 is done 72 cycles after its CONTINUE store, so the loop's 39
  accesses are the whole of it: ~961 cycles a nonce, ~166 KH/s at 160 MHz, ~165 KH/s live. Measured and dropped: the SHA
  DMA mode (a block from RAM by GDMA is right but takes 383 cycles from the out-link store to idle, and a nonce still
  needs 17 H accesses), the AHB divider at 2 (no effect), the software hasher (7123 cycles a hash, 22.5 KH/s). Block 1's
  wait is 76 cycles on the C6 (`HWSHA_W1`; 66..90 all right at the same speed: the stores cover it). One hashing task
  above the idle priority, no software side task, as on the C3. The board's RF switch is set before Wi-Fi starts
  (`CONFIG_BOARD_RF_SWITCH_EN_GPIO` 3 driven low powers it, `CONFIG_BOARD_RF_ANT_GPIO` 14 low picks the ceramic antenna
  on the board; Seeed: without it the radio is weak or dead); the radio at the chip's full 20 dBm (the C3 SuperMini's
  cap is not needed). User LED on GPIO15 (active low, share blinks and find-me), USB Serial/JTAG console, TLS on the
  C6's AES and big-number units. Checked: 16M nonces of 8-bit hits against the host reference, 64,920 each, the hit
  nonces in the same order (FNV-1a the same), 0 wrong, in 101.8 s with Wi-Fi up; boardtest 38/38; 15 min live: 114
  shares accepted, 3 rejected ("Job not found", each within a minute of a new block: the pool's, as on the C3); 3 OTA uploads in a row over Wi-Fi (~8 s each, kept ~11 s later), a stalled upload answered 408 after 15 s with
  mining going on; held the USB port open or not, the rate is the same (the C3's halving does not show here).
- The chip's temperature on the boards without a screen whose chip has the sensor (C3, C6; `chiptemp.c`): `temps.chip` in
  `/api/system/info` (was null there) and the 30 s log line, which also gives the RSSI. The Wi-Fi log gives the radio's
  transmit power on every board, not only where it is capped.
- ESP32-WROVER-E devkit (`wrover`, ESP32-D0WD-V3 rev v3.1, 16 MB flash, worker `wrover`): the `devkit` engine and timings
  (24/35/22/4/8 hold on this chip too: one less on any wait breaks the 16M check), ~1012 KH/s. Its 8 MB PSRAM is left off:
  with it the flash cache is shared and the board mined ~1005 KH/s (the C hasher: ~995 against ~1003), and nothing here
  needs it. The status LED is one WS2812 pixel on GPIO27 (`CONFIG_BOARD_LED_WS2812`: 24 bits through the RMT, dim amber;
  the pin read from the maker's test firmware and confirmed by eye); GPIO2 has no LED on this board.
- ESP32-DevKitC 38-pin (`devkit32d`) runs the `devkit` image as it is: ~968 + ~44 = ~1013 KH/s at home on Wi-Fi. Its chip
  is an ESP32-D0WD-V3 rev v3.1, so the module is a WROOM-32E whatever the listing says; it has no user LED (every free
  GPIO was lit in turn and none showed).

The T-Display-S3's screen
- The screen (T-Display-S3, `display.c`, `screens.c`, `gfx.c`): four pages after the mockups chosen on 2026-12-02 - the big
  number, all stats in a grid, a block clock (the next block, the last three, the time, the halving) and the BTC price with
  its 24 h change and chart, sats per dollar and market cap. KEY turns the page, BOOT steps the backlight (full, dim, off),
  both kept across restarts; find-me blinks the backlight. Drawn on core 1 once a second into a frame in PSRAM (8 ms) and
  sent over the 8-bit bus by DMA (12 ms): the hashrate is the same with the screen on. Anti-aliased DejaVu bitmap fonts
  (`tools/genfont.py`). The network data (`mpool.c`) comes from mempool.bumblebeam.org, mempool.space when it does not
  answer, over one kept TLS connection. `GET /api/screen.bmp` is a screenshot, `POST /api/screen?page=N` turns the page,
  `temps.chip` in the info is the die's temperature.
- The screen's header (every page with it): right to left the pool's dot (green the main pool, yellow the fallback, red
  none), the time, the battery (GPIO4 through the board's 1:2 divider; a bolt on USB), Wi-Fi, the TLS lock and the chip's
  temperature, all on one centre line. Page 1 gains the newest block and the network's difficulty under the hashrate.
  Page 2 is now the board: the pool, rings for the chip's temperature, Wi-Fi, power and free memory, then uptime, lifetime
  (across restarts), IP and the firmware as the API names it. The bottom cards are one height on both pages. BOOT held
  2 s turns the screen by 180 degrees (the buttons then on the right), as does Settings - Device - Screen on the page
  (shown only where `GET /api/screen` answers); kept across restarts.
- Page 1: the hashrate midway between the header and one line under it, HASHRATE 1H AVG (the board's count) or, from 50
  shares, BY SHARES 1H AVG (the pool's view). Page 3 is the chain as on mempool.space: the block being searched for on
  the left (its height, the fee to get in from the mempool's first projected block, when), the last three found on the
  right with their median fees (`/v1/blocks` now); the difficulty period as a bar with the blocks and days left, the next
  halving; cards height, difficulty, price.
- Page 4, the price, for a coin picked in Settings - Device - Price on the screen (`POST /api/screen?coin=N`, the list in
  `GET /api/screen`, kept across restarts): BTC from the mempool explorers as before, ETH, SOL, BNB, XRP, DOGE, LTC, TON,
  XMR and BEAM from CoinGecko's free API (price, change, market cap and price in BTC every 2 min, the hourly chart every
  30 min). Prices under a dollar keep four significant digits. Cards the same height as the other pages, MCAP
  first: for bitcoin TX FEE (a ~140 vB transfer at the fastest fee) and BLOCK (in place of the miner's rate), for the
  others (their chain is not bitcoin's) 24H LOW and 24H HIGH from the hourly chart.

Fixes
- `/api/bench` on the S3 and C3 says what it is for (the classic ESP32's kernel timings) instead of "software hasher only".
- The KH/s in the engine self-test log and `/api/swbench` use the chip's clock (160 MHz on the C3) instead of 240.
- `wifi.c` copies the SSID and password with `memcpy` (the RISC-V compiler's truncation warning on `strncpy`).
- `tools/build.sh` passes the chip from the board's profile (`CONFIG_IDF_TARGET`); the classic ESP32 options moved into
  the devkit and esp32cam profiles.
- The Wi-Fi log names why a connection dropped (`disconnected (reason N)`: 201 = the network was not found).

Tools and tests
- `tools/boardtest.py <ip> [--find] [--bench] [--ota]`: checks a live board (endpoints, who may read and change, bad settings
  refused, images for another board refused); changes nothing without the flags, settings checks only on 1.0 and later.
- Host tests (`tests/run.sh`): also the settings blob both ways, BIP34 height, device names, the JSON-safe string filter.
- `tools/ch340.py`: the CH340 workaround shared by serlog.py and esptool_ch340fix.py.

## 0.10.1 (2026-10-29)
- Dashboard, hashrate by shares: the tip on "by shares" only, the figures white (yellow when work is lost), the window grey;
  its line is always kept and fades in and out, so nothing moves; on phones it sits right of the hashrate on two lines.
  The side figures on desktop are centred on the hashrate block.
- Dashboard tables (Pool, Rejects, Device): 10 px from the card's edges, each value runs up to its own label. Copy
  buttons by the pool (copies the host) and the worker (copies the Bitcoin address), a green check for 2 s; the address
  always shows as 5…5, a long worker name gives way. The pool's tip gives the full stratum+tcp:// address.
- Settings: the pool address is written as the pool gives it, stratum+tcp://host:port; a stratum+tls:// address is
  refused with a clear message (TLS is not supported yet). Access point lock: the maker first, in yellow, then the MAC;
  online in teal, offline in grey.
- Swarm: an offline miner's row leaves Board to Firmware empty, and its Miner cell when no name is known; IP addresses
  underlined like the footer links.
- Firmware: the restart message beside the Restart button; Supported boards: DOIT DevKit V1 type for the devkit, the
  ESP32-CAM row from Ai-Thinker's spec (4 MB PSRAM, microSD up to 4 GB).
- Footer: Bitcoin links to bitcoin.org. More terms in yellow in tips. Phones: a little room above the header.
- Swarm: Scan network shows the address the board is at again (`/alive` gives `scanAt` while it scans; the page asks
  twice a second), as the browser scan did; offline miners always at the end of the table, whatever it is sorted by;
  Seen keeps its time in a 3-character box, so "offline" stands at one place for 30s and 9h.
- Phones: the swarm's small cards fit (their figures scale with the screen), the scan and custom-address messages
  get the full width and two lines; settings fields never grow past the screen (a long access point name
  is cut with …). Fields darken what is behind them instead of an opaque fill: over the page gradient an opaque
  field read lighter than its card at the top of the window and darker at the bottom; disabled ones (next fw) dimmed
  by their colours, not by opacity. The page gradient on its own fixed layer, as on the pool site.
- Benchmarks: run folders named by start day, pool and firmware version (2026-10-29-solobtc-0.9.0); each has
  run.json, summary.md (a table GitHub shows) and report.html in the dashboard's look with the hashrate over the run,
  made by the new tools/benchreport.py (compare.py calls it); our miners shown by their board (3BMiner ESP32-WROOM-32, 3BMiner ESP32-CAM),
  in the data nmminer, devkit and devcam.

## 0.10.0 (2026-10-29)
- Hashrate by shares: the board works out its hashrate the way a pool does, from the accepted shares of the last hour
  (difficulty x 2^32 / seconds), on any pool and without the pool's API (`miner.shareKhs1h`, `shares1h`,
  `sharesWindow`). The dashboard shows it under the hashrate from 50 shares on, with its ± (1/√shares), yellow when it
  is clearly below the board's own figure (lost work: rejected or stale shares, a wrong hash). Not averaged with the
  board's figure: that one counts every hash, this one is a random estimate.
- `uptimeEver` is the running time across restarts (the all-time seconds saved every 10 minutes), as NMMiner reports
  it; it was the same as `uptimeSeconds`.
- Swarm table: Best shows the session's best with the all-time best under it in grey, Uptime the current uptime with
  the total running time under it (where the miner reports one, e.g. NMMiner's 367 days).
- Lowest free heap since the start (`minFreeHeap`) as a grey second line in the swarm table's Heap column (NMMiner
  reports it too).
- Tips: on the Shares, Pool difficulty, Best difficulty (was Best diff), Block chance and Block height headers, on every
  row of the Rejects card, and short ones on the swarm table's two-line values (since start / ever, free now / lowest).
- Firmware page in two columns (Installed and Board clock; Update, Engine check and Power) and a Supported boards
  table across it: the boards this firmware has run on, maker, what is on board, image name, hashrate; this one marked.
- Dashboard on phones: the hashrate on its own line, Avg / Engine / Cycles in one row under it.

## 0.9.0 (2026-10-29)
- Pools that set a high difficulty (public-pool.io gives 1 whatever is suggested: a share every ~71 min at 1 MH/s):
  hashes are now checked down to difficulty 0.001 whatever the pool asks, so the best difficulty keeps moving (~1 candidate
  in 4 s, no measurable cost); only those reaching the pool's difficulty are submitted. Before, a board on such a pool
  showed best 0 until its first share.
- `/api/system/info` `stratum`: `connectedAgo` (seconds since the pool connection, -1 when not connected) and `shareAgo`
  (seconds since the last accepted share, -1 = none yet).
- Dashboard: Pool difficulty red with "high" when a share takes over 5 minutes on average at the board's hashrate;
  Shares says "waiting for the first share" (or "not connected to the pool", "the pool refused the worker") instead of
  a bare 0, and on such a pool the time since the last share against the average, with a bar; Best diff adds "a share
  needs N" while the best is below the pool's difficulty.
- Dashboard: the share wait is one bar, the time so far inside it on the left and the average on the right; "high"
  carries the explanation as a tip. After Save & restart, Restart or a firmware install the page waits for the miner to
  go away and answer again, then reloads itself (90 s at most).
- tools/compare.py: a sample on every whole minute (481 over 8 h; it drifted to 461), several addresses per device (the
  one that answered last first: NMMiner moves between the two networks), ckpool's per-user API (pool.nerdminers.org).

## 0.8.0 (2026-10-28)
- Hashrates in KH/s up to 10 MH/s: a board's total read 1.00 MH/s next to its 971 / 32 KH/s parts (two decimals of 1.003).
- Swarm: Scan network asks the board to scan the subnet (`POST /api/swarm/scan {"ip":"a.b.c.0"}`, `/alive` says
  `"scanning"`): 8 connects at a time, 0.8 s each, ~31 s for a /24, the found miners in its list. The browser scan missed
  miners: an aborted fetch leaves Chrome's connection attempt to an empty address alive until the OS gives up (~21 s), 254
  of them fill its socket pool, and the probes behind wait past their timeout. Boards without it are scanned from the
  browser as before. The board's own background pass uses the same parallel scan; `LWIP_MAX_SOCKETS` 20 -> 32.
- Engine waits 24/35/22/4/8 instead of 25/36/23/6/8: 246.75 cycles a nonce instead of 251.77 (+2%, ~972 KH/s from the
  engine), as few engine errors over ~100M nonces each (2 against 4); 23 for the first wait gives 10-16 errors in 16M.
  On the ESP32-CAM the same (5 against 11 errors in 64M); a running stream adds ~10-20 errors per 16M with either timing.
- Swarm, browser scan (boards without the scan above): probe timeout 3 s instead of 1.5, 32 addresses at a time. The board's
  own search waits 0.8 s for a connect (a peer on Wi-Fi power save answers ARP late).
- Swarm: Forget asks first, and the board drops the miner too (`POST /api/swarm/forget`); before, it came back from the
  board's list on the next page load.
- Loading screen: "Trying again every 3 seconds." on a line of its own; the hint speaks of a preview, not a file.
- The web server's health check restarts after 5 misses in a row (2.5 minutes) instead of 4, and waits while a long request holds it (engine check, card format): back-to-back engine
  checks no longer read as a hung server and restart the board.

## 0.7.0 (2026-10-28)
Developed as 0.6.1 (the images flashed during the day report that number).
- Hashrate history on the board: a sample a minute for 24 h (`GET /api/history`), averages for the last hour and day
  in `/api/system/info` (`avg1hKhs`, `avg24hKhs`, `historyMinutes`), the software hash counter (`swHashes`), and an
  all-time average across restarts (`avgAllKhs`, `allSeconds`; totals saved to NVS every 10 minutes).
- Solo or shared pool from the job itself: `stratum.solo` is true when the coinbase pays the configured address
  (bech32, bech32m, P2PKH and P2SH addresses), no list of pool names.
- The board's clock from NTP (pool.ntp.org) once Wi-Fi is up, as `identity.time` (Unix seconds, 0 until set).
- `/api/system/info` also gives the build time, ESP-IDF version and running slot (`identity.build`, `idf`, `slot`) and the live kernel and engine waits (`miner.kernel`, `miner.timing`).
- `GET /api/wifi/scan`: the access points in reach (SSID, BSSID, RSSI, channel), for picking the AP lock.
- Two time servers, pool.ntp.org and time.google.com as the fallback; `identity.ntp` names the one that answered.
- The clock's last NTP sync and its server in `/api/system/info` (`identity.ntpSync`, `identity.ntp`, with `identity.tz`).
- A time zone setting (`tz` in `/api/config`, a POSIX TZ string such as `GMT0BST,M3.5.0/1,M10.5.0`), applied to the board's clock.
- The new web UI (web-next) is the board's page: Dashboard, Swarm, Settings, Firmware and, on camera boards, Camera at
  `/`, `/swarm`, `/settings`, `/firmware`, `/camera`; minified, 23 KB gzipped. The old camera page is gone.
- Audit, robustness: pool messages checked before use (missing or non-string fields, extranonce1 over 16 bytes,
  extranonce2 size outside 1..8, coinbase or branch hex that is odd or does not fit, difficulty that is not a positive
  number) instead of crashing or mining a cut coinbase; `client.reconnect` reconnects (to the configured pool);
  send timeout and TCP keepalive on the pool socket; `stratum.authorized` in `/api/system/info`.
- Audit, settings: `POST /api/config` reads the whole body, checks every value (lengths, port 1..65535, no quotes,
  backslashes or control characters in strings that end up in JSON and stratum lines) and changes nothing when one
  is wrong, answering 400 with the reason.
- Audit, cross-site writes: POSTs that change the board (settings, restart, firmware, camera save) are refused with
  403 when the browser says they come from a site outside the LAN; the board's own page, other miners' pages on the
  LAN and a local preview file still work.
- Audit, OTA: the upload size is checked against the slot, only the image's size is erased, a stalled upload gives
  up after 10 timeouts; the camera's stream server is waited for before the camera stops.
- Audit, flash and RAM: the all-time totals are written to NVS from the main task instead of the timer task; Wi-Fi no
  longer keeps its own copy of the settings in NVS (`CONFIG_ESP_WIFI_NVS_ENABLED=n`, they come from the settings at
  every start); IPv6 off; only kernels 0 and 3 are built (k8, k7, k5, k4 removed, 1.3 KB of IRAM); `/api/bench?k=`
  takes 0 or 3.
- The best share ever (`bestDiffEver`) is kept in NVS: it survives restarts and firmware updates.
- ESP32-CAM stream speed: the limit was the 5.7 KB TCP send buffer (~290 KB/s at any frame size); 32 KB, with Wi-Fi and
  lwip buffers in PSRAM: 1280x720 quality 4 3.9 -> 6.3 fps, 400x296 quality 4 21 -> 42 fps, quality 10 40 -> 49 fps,
  internal RAM free 76 -> 104 KB. Mining on or off made no measurable difference (they share no core).
- ESP32-CAM microSD (1-bit SDMMC, the flash LED keeps GPIO4): `GET /api/sd` (card, size, free), `POST /api/sd/format`,
  `POST /api/sd/snap` (a photo to `photos/<date>_<time>.jpg`); a Memory card panel on the Camera tab.
- A failed OTA restarts a camera board (the camera did not always come back in place); OTA erases as it writes.
- Settings: Mining on/off; Wi-Fi fields in the order network name, password, device name, the AP lock on its own row.
  Swarm: this board is listed from the first answer, the saved miners come back without a scan.
- The loading screen (the bee and the honeycomb) sits a little above the middle of the screen.
- Audit 2, security: the board's JSON answers (wallet, Wi-Fi name) may be read only by a page on the LAN or localhost
  (CORS names that origin instead of `*`); a POST from "null" (a sandboxed frame or a file) is refused like one from the
  internet; GETs that change something (`/control`, `/xclk`, `/reg`, `/pll`, `/resolution`, `/api/bench`) are refused when
  the browser marks them cross-site from a page outside the LAN. Programs (curl, VLC, Home Assistant) are not affected.
  The preview is served from localhost now (`python3 -m http.server` in its folder).
- Audit 2, health: the main loop runs under the task watchdog (60 s); a board whose Wi-Fi stays down 5 minutes or whose
  web server does not answer itself 4 times in a row (5 since 0.8.0) restarts and reports why (`miner.restartWhy`, shown after "last
  reset" on the dashboard).
- The board looks for other miners itself, like NMMiner: its own /24 in the background (one address at a time, a pass
  every 30 minutes, the known ones every 2 minutes, paused during an OTA or a camera stream), the list in NVS, served
  by `/alive` (NMMiner's format plus `lastScanAgo`); `POST /api/swarm/add` keeps a miner added by hand. The Swarm page
  takes the list from there, "last scan" is the latest of the board's pass and a browser scan, and opening the Swarm
  no longer scans the network.
- The software hasher is our own SHA-256d instead of the unrolled nerdSHA256plus: rounds unrolled by 8 with renamed
  variables, the job's constant part once, the second hash stopped at word 7; 9.4 KB of code, ~31 KH/s on both boards in
  every build (nerdSHA ran 5 to 29 KH/s depending on where the linker put other code, 9 on the ESP32-CAM), ~983 KH/s in
  all; its hits use the engine's pool-difficulty mask. nerdsha.c is gone.
- The page is served with an ETag (the image's SHA-256) and `no-cache`: 304 when unchanged, a new firmware's page at once.
- Fixed: Settings saved before the board's Wi-Fi scan answered stored an empty AP lock (with two APs of one name the
  camera then joined the other one and seemed gone); a save before the settings were read, or without a Wi-Fi name, is
  refused; the stream's 5 s refresh no longer resets the controls; a hidden tab polls nothing and drops the stream.
- Dashboard: the pool difficulty card says "network 140.58 T" and, on the next line, "next adjustment +6.2%" (with a tip
  on what the adjustment is); the block chance card "expected time"; the Device card names the board as ESP32-WROOM-32.
- Swarm: Board is the hardware (ESP32-WROOM-32, ESP32-CAM), Firmware whose firmware and version (3BMiner v0.7.0,
  NMMiner v2.0.04); versions shown with a v on the page.
- The AP lock list names MikroTik access points "MikroTik" (the pool's `/api/3bminer/oui` maps its "Routerboard.com"
  registration).

## 0.6.0 (2026-10-28)
- Renamed from esp32miner, moved into the BumbleBeam repository. One source tree, one version, a build per board
  (`boards/<id>`, `tools/build.sh <id>`, `dist/3bminer-<board>-<version>.bin`); images name their board and OTA refuses
  an image for another board.
- AI-Thinker ESP32-CAM: the CameraWebServer API (`/capture`, `/bmp`, `/status`, `/control`, `/xclk`, `/reg`, `/greg`,
  `/pll`, `/resolution`, MJPEG `:81/stream`), the flash LED, settings kept in NVS, a camera page in the pool's style.
  Frame buffers and large allocations in PSRAM; the camera's grab task under lwip's priority, grabbing on demand.
- `mining` on/off in the settings (off by default on the camera board); stratum user agent `3BMiner/<version>`.
- Web pages are gzipped by the build instead of being kept in git.
- ESP32-CAM: OTA works (the camera is stopped while the image is written; it crashed the board before), mining runs
  next to the camera: ~981 KH/s idle, ~946 KH/s while streaming 640x480 at 24 fps (stratum stack in PSRAM, 8 KB
  mining stacks, internal RAM and its use in `/api/system/info` as `freeInternal`).

## 0.5.6 (2026-10-28)
- The pool's logo and favicon byte for byte; network difficulty from nbits; CORS on config, update and restart.
- Rejects sorted by the pool's error code (21 = job not found, i.e. stale).

## 0.5.2 (2026-10-27)
- Kernel with START after 6 header words and the hit test of the previous nonce inside the engine wait: 252
  cycles/nonce, ~952 KH/s engine (+2.9%). Socket limit 16 (httpd ran out of sockets), interrupt watchdog on, the
  on-board bench bails out on broken timings, `/api/swbench`.

## 0.4.0 (2026-10-27)
- Per-stage engine waits instead of one, tuned with `/api/bench` on the board: 260 cycles/nonce, ~925 KH/s (+4.5%).

## 0.3.0 (2026-10-27)
- Exact hit mask (128x fewer candidates), 20 ms stratum poll, shares for previous non-clean jobs, reject reasons and
  the reset reason in the API.

## 0.2.0 (2026-10-27)
- First release: asm kernel at 270 cycles/nonce (~885 KH/s), software hasher on core 1, stratum v1, NMMiner API, OTA.
