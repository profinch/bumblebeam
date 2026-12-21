# 3BMiner roadmap (from 2026-10-28)

The page: web/index.html -> `web/build.py [<dir>]` -> web/out/ and firmware/main/www/index.html.

## Done in the page
- Menu like the BumbleBeam pool header: Dashboard / Swarm / Settings / Firmware; the status pill sits on the right on phones.
- Dashboard: block odds (expected years, 1 in N per day, best diff vs network diff on a log bar), BTC price, block height + halving countdown, fees, next difficulty adjustment (mempool.bumblebeam.org, mempool.space when it does not answer, fetched by the browser), average hashrate since the page opened, shares/hour.
- Swarm: the browser scans the subnet (/probe, then /api/system/info), understands NMMiner and AxeOS (Bitaxe/NerdQaxe) answers, sortable table, totals, restart, remembers addresses in localStorage.
- Settings: Payout / Pool / Fallback pool / Wi-Fi / Device; host:port parsing; fields an older firmware lacks are switched off.
- Firmware: version, kernel, upload with a progress bar, engine check (/api/bench), restart.
- Display layouts moved out of the web UI into `web/display.html` -> `web/out/display.html`, a review page only: Miner / Network / Clock screens for 240x240, 320x170, 320x240 drawn from a live miner (`?h=<ip>`). The firmware never serves it; it is the spec for TFT builds.

## Done in the firmware
- 0.7.0: time zone, hashrate history `/api/history`, `/alive` with the board's own subnet search, the page with an ETag.
- 1.0: fallback pool, pool passwords, stratum over TLS (esp-tls, mbedTLS in software, the IDF common root bundle; ~11 KB heap,
  hashrate unchanged), device name, status LED with find board, the log at `/api/logs`, block height from the coinbase
  (BIP34), settings that survive firmware with more or fewer fields, refusal pages, rollback of an image that does not start.
- Later maybe: a pool's own certificate (self-signed) pinned in the settings.

## Display builds
- Done (2026-12-02): LILYGO T-Display-S3, four pages from the mockups (big number, all stats, block clock, price), KEY turns
  the page, BOOT steps the backlight, `/api/screen.bmp` and `POST /api/screen?page=`. Drawn on core 1, 1 Hz, no effect on the
  engine (it runs on core 0, the panel's DMA from internal RAM).
- Next: the same pages on the NMMiner 1.54" 240x240 (ST7789, SPI) and the CYD 2.8" 320x240 (ILI9341, classic ESP32): a
  panel driver each, the pages laid out for the size (`screens.c` takes the frame's size).
- The page: a live mirror of the screen and a page switch on the dashboard; the start page and auto-rotation in Settings.

## Camera board (ESP32-CAM)
- Camera tab is in the page (all of camera.html: view, still, stream, every sensor control, save, XCLK and registers). Since 0.7.0 the page is the firmware's page, /camera included; firmware/main/www/camera.html is gone.
- Done: microSD in 1-bit mode (GPIO4 stays the flash LED), snapshots to the card, format from the page.
- Optional: the upper 4 MB of the 8 MB PSRAM via himem for a pre-event video buffer (frames kept in 32 KB banks).
- microSD: video recording (MJPEG AVI, by schedule or on motion), a file list with download and delete on the Camera tab.
## Access modes and tokens (planned with the configurator, 2026-11-01)
Two modes in Settings, picked when the board is set up:
- **Home network** (default, today's behaviour): no password; LAN pages and programs only, pages from the internet refused
  (Origin/Referer, Host against DNS rebinding).
- **Internet**: the board is reachable from outside (a port forward, a tunnel or a relay). Every request that changes
  something, and every read that shows the wallet or Wi-Fi name, needs a token (`Authorization: Bearer <token>`); the page
  asks for it once and keeps it in the browser. The board speaks plain HTTP, so this mode is meant behind TLS (a proxy or a
  tunnel); the page says so when it is turned on.
- Token: 128 random bits made on the board, shown once, kept in NVS as a hash; a new one from Settings or the configurator
  (over USB too, for a board nobody can reach any more). Several named tokens later (the configurator, Home Assistant).
- The token work waits for the configurator below: it is where tokens are made, stored and handed to other programs.

## Configurator: one program for every board (planned 2026-11-01, widened 2026-12-01)
The goal: plug a board in by USB (or have it on the network), open one program, and everything is done from there: find it,
flash it, set it up, watch it. No set-up network, no esptool command lines, no page per board.

What it does
- **Find**: boards on USB (serial ports: the chip, its MAC, which firmware answers, the board id) and on the LAN (the Swarm
  protocol: /probe, /api/system/info, /alive; NMMiner, NerdMiner and AxeOS boards too, read-only).
- **Flash**: over USB (bootloader, partition table, image; esptool underneath, the CH340 quirk handled) and over the air
  (/update); the right image for the board id from the GitHub releases, checksums checked, the previous version kept.
  A board that is not 3BMiner yet (stock, NMMiner, NerdMiner) gets a full flash after a backup of its whole flash.
- **Set up**: Wi-Fi (the networks the board sees), pool and fallback pool, address, worker, device name, time zone, LED;
  over USB a newly flashed board is set up before it ever joins Wi-Fi (needs the serial set-up commands below).
- **Watch**: a fleet table (version, hashrate, shares, rejects, restarts, temperature, last seen), the log of any board
  (/api/logs, or the serial port), find-me, restart, update many at once.
- Later: access modes and tokens (above), a board's backups and restores, display and camera settings.

Platforms and form (to decide before starting)
- Windows, macOS, Linux; one code base. Two ways, both possible:
  - a **desktop app** (Tauri: Rust + the 3BMiner page's look from ui/, a small installer): USB, LAN scanning and
    flashing all work; the one that covers everything;
  - a **web app** on bumblebeam.org (Web Serial + esptool-js, Chrome/Edge only): flashing and set-up over USB with nothing
    to install; it cannot scan the LAN (an https page may not call http boards), so no fleet view.
  Likely both: the web one as the quick start (flash and set up a new board), the desktop one for the fleet.
- Android later (USB OTG serial works there); iOS has no USB serial.

Firmware side
- Serial set-up commands: JSON lines on the USB serial port (`{"get":"info"}`, `{"set":{...}}` with the same checks as
  POST /api/config, `{"wifi":"scan"}`, `{"restart":true}`), answered on the same port; the log keeps printing between them.
- Release images named and listed for the program (a manifest with board id, version, size, SHA-256).

## 3BMiner's own site and API (later; for now the pool serves it)
- Today the page asks the pool for the makers of nearby access points (`pool.bumblebeam.org/api/3bminer/oui`, only the first
  3 bytes of each MAC) and links to the pool's site from the footer.
- Later: a site of its own (e.g. 3bminer.bumblebeam.org): what 3BMiner is, the boards, downloads of the release images with
  their checksums, the web flasher and set-up (the configurator's web form, below), the docs; and its own API there
  (`/api/oui`, the release manifest the configurator and the boards read, later the relay for remote access), so the miner
  page no longer depends on the pool's server. On the bumblebeam server as another vhost and image, with its own CI like the
  pool's and the explorer's.

## Remote access (since 0.7.0 the board answers LAN and localhost pages only)
- Options, roughly from the least firmware work:
  - A Tailscale subnet router on an always-on box on the LAN: the boards' subnet appears on the tailnet, the board's own page
    works from anywhere as it is (same origin). No firmware change; the first thing to try.
  - WireGuard in the firmware (ports for ESP-IDF exist): the board dials a WireGuard server itself. Tailscale has no ESP32
    client, so not a tailnet member directly. Costs RAM and a key per board.
  - An access token: set in Settings, sent as a header; with it the board also answers pages from outside the LAN. The board
    speaks plain HTTP, so through a port forward the token travels in clear: only behind a TLS proxy or a tunnel.
  - A relay through the pool: the board keeps one outbound connection to pool.bumblebeam.org, which serves its dashboard behind
    a login (no port forward, works behind NAT); the biggest change, on both sides.
- Done in 1.0: a refusal page (421 for another host name, 403 for another site) saying the board answers on its own
  network only and how to reach it from elsewhere.
## Tests
- Host unit tests (plain C on the PC, or ESP-IDF's `linux` target with Unity) for the code that needs no hardware:
  `job.c` (hex2bin strictness, the merkle root and header words against a known mainnet block), `sha256.c` (`sha256d_h7`
  and `sha256_compress` against reference vectors and random headers), `addr.c` (bech32, bech32m, P2PKH, P2SH programs,
  bad checksums), `stratum.c` parsing (notify, set_difficulty, set_extranonce, subscribe answers, malformed and hostile
  messages from fixtures), `history.c` averages, the settings validation of `POST /api/config`, the OTA board marker scan.
- The page's helpers in node (fx, pd, sp, hm, rejMsg, rejCode, okIP, mapInfo for 3BMiner, NMMiner and AxeOS answers).
- Done: host tests `tests/run.sh` (addresses, coinbase parsing, request checks, hex, the genesis hash, the settings blob,
  BIP34 height, device names) and the board test `tools/boardtest.py <ip> [--find] [--bench] [--ota]` (every endpoint,
  CORS and cross-site refusals, settings validation, OTA images for another board refused, the engine check).
- CI (GitHub Actions): both board builds, the host tests, terser on the page; the board script stays manual (needs boards).

## Before the next boards (from the code review of 2026-12-01)
Changes at the right depth, left out of 1.0 so that its first run on hardware is the code that was reviewed and tested:
- **One mining engine interface** (init, hash a nonce range, bench, describe itself as JSON), one file per chip family picked by
  the target; today miner.c and mine*.S are the classic ESP32's (engine address, Xtensa kernels, 240 MHz, five waits) and the
  page's kernel rows, `/api/bench` and the "240,000 / cycles" tip assume it.
- **Cores named once**: `APP_CORE` (config.h, 2026-12-07: core 1, or 0 on a one-core chip) for the tasks that went to
  core 1; the miner's own pinning to core 0 and the camera's to core 1 are still spelled out.
- **Board facts in `firmware/boards/<id>/sdkconfig.defaults`**: Kconfig only declares the options (id, names, worker, LED,
  camera, SD and LED pins); today a board touches seven `default X if BOARD_Y` blocks. Camera pins too, for the next camera boards.
- **One JSON writer** that escapes strings properly, in place of hand-made format strings and the rule that refuses quotes and
  backslashes in every setting (then an SSID or pool password with a quote can be saved).
- **Access policy in the route table**: read / changes-by-GET / POST per route, checked and CORS-ed once in `guard()`, instead of
  each handler calling `web_get_allowed`/`web_post_allowed` itself.
- **Features from the firmware**: `identity.features` (camera, led, log, fallback, screen, temperature) instead of the page
  guessing from field names; `temps` filled by a board hook.
- Page: `BB.dropdown` and the tips from `ui/` in place of its own copies (with the ui/ components migration).
- RAM, to measure first with stack high-water marks on a board: the stratum task's 24 KB stack, four copies of the ~3.9 KB job,
  the 4 KB coinbase buffer on each miner stack, a 12 KB receive buffer; `/api/history?from=` and `/api/logs?since=` so the page
  fetches only what is new.

## New boards (ordered 2026-10-29, arrived 2026-12) and temperature
The full list with ids and specs: [docs/boards.md](docs/boards.md). Arrived beyond the first order: ESP32-DevKitC 38-pin (WROOM-32D),
ESP32-WROVER DevKit (done 2026-12-08: `wrover`, ~1012 KH/s), ESP32-P4 Mini Core board with ESP32-C6.
Arrived: Seeed XIAO ESP32-C6, ESP32-C3 SuperMini x2, CYD ESP32-2432S028R (classic ESP32, 2.8" 240x320 ILI9341), LILYGO
T-Display-S3 (ESP32-S3, 1.9" 170x320 ST7789) and the three above. Next:
- A board profile in `firmware/boards/` for each, built and flashed like the devkit; mining first, then the screen on the CYD and
  the T-Display-S3 (see Display builds).
- The S3, C3 and C6 have a different SHA peripheral from the classic ESP32. Done for the S3 (`hwsha.c`, 2026-12-02: ~335 KH/s,
  2026-12-07: ~361 KH/s at 663 cycles a nonce with the loop in Xtensa and PIE (`hwsha_s3.S`), bus-bound: H written 83
  cycles, block 1 141, the digest read 105 and written 83, block 2 with the next block-1 words 186, H[7] 18: ~620 is the
  floor of this order; the DMA mode measured slower, and a second core helping would share the same bus: its accesses
  slowed the first core's; the software hasher on core 1 ~44 KH/s in generated Xtensa, `sha_s3.S`); the C3 and C6 have the
  same engine design on RISC-V and one core. C3 done (`c3-supermini`, 2026-12-07): ~455 KH/s at ~350 cycles a nonce,
  `hwsha.c`'s loop in C; measured a SHA register store 7.95 cycles, a load 7.34 (they stall the core, nothing overlaps),
  a block ~66 cycles, so 40 accesses a nonce (~310 cycles) plus block 1's uncovered wait (~45) is the floor: RISC-V asm
  could win only the loop's few ALU cycles, and the DMA mode still needs the H writes and reads. The hasher just above
  the idle priority (at the idle priority: half the rate), no software side task. C6 done (`xiao-c6`, 2026-12-08): the same
  loop, ~166 KH/s at ~961 cycles a nonce: its SHA registers sit behind a 40 MHz bus, ~25-30 cycles an access (the C3's ~8),
  so the 39 accesses a nonce are the whole loop; the DMA mode (383 cycles a block, still 17 H accesses a nonce), a faster
  AHB divider (no effect) and the software hasher (7123 cycles a hash) measured and dropped, and so is weaving software SHA
  rounds between the engine's accesses: every SHA register load and store stalls the core for its whole ~28 cycles (a
  store followed by 20 ALU ops takes 48 cycles, followed by 8 RAM loads 44), so there is no idle time to fill.
  P4 done (`p4-mini`, 2026-12-09): the same loop on core 0, ~984 cycles a nonce (~366 KH/s; SHA registers ~24 cycles behind
  the 90 MHz APB) + `sha256.c` on core 1 (~51 KH/s) = ~418 KH/s. Measured and dropped there: the DMA mode (264-288 cycles a
  block, the GDMA cannot read the H registers), PIE (its 32-bit adds saturate), Zbb (not on the core), and two cores on the
  engine (core 1 writing block 1's TEXT words: ~956 cycles a nonce, but block 2's wait moves onto core 0's path and the
  software hasher is gone: ~376 KH/s live against ~418).
- State colours on the boards with an RGB WS2812 (`p4-mini` GPIO10, colours checked by eye 2026-12-09; `wrover` GPIO27,
  same driver, colours not checked): today one dim amber for share blinks and find-me. Idea: green blink on an accepted
  share, red while the pool is lost, blue while the set-up network is open, white or amber for find-me; brightness and
  on/off in Settings next to the LED switch.
- Temperature (done in the firmware, 2026-12-08: `chiptemp.c`, `temps.chip` and the 30 s log line on the C3 and C6, the
  T-Display-S3 gives its screen's reading; **the page does not show it yet**: next, a "Chip temp" row in the dashboard's
  device card, yellow from 70 C and red from 80 C like the S3's screen, hidden where `temps.chip` is null, and a column in
  the swarm table): the S3, C3 and C6 have a supported on-chip sensor (ESP-IDF `driver/temperature_sensor.h`, the die's
  temperature): read it and show it on the dashboard (`temps` in /api/system/info, null where there is none) and in
  the swarm table. The classic ESP32 (devkit, ESP32-CAM, CYD) has no supported sensor: optionally try the old
  undocumented reading on one test build (known to return 128 or noise on recent chips) and show it only if it looks
  sane; otherwise an external DS18B20 on a free pin.

## Head mode next (after 1.3.4, 2026-12-21)
- **Puzzle speed (1.3.5)**: RIPEMD-160 four keys at a time in the P4's SIMD instructions (PIE, 128-bit registers;
  ~1,900 -> ~600 cycles a key), the field product in RISC-V assembly (683 -> ~450-500 cycles); measured first on a
  WT0132P4-A1 with the bench build. Expected +20-35% on the P4 (heads and wt0132-p4), the assembly product on C3/C6 too.
- **Mining through a head**: a board in mining mode also listens for a head and sends its stratum lines over USB
  (`@3B` line types for a stratum session: open host:port, a line each way, closed); the head opens one TCP (or TLS)
  connection to the mining pool per board and relays the lines. Then a no-radio board (wt0132-p4) can mine too and
  Wi-Fi boards mine with the radio off. Today a board's link to the head runs in puzzle mode only, and the head carries
  only /api/pool/ requests to puzzle.bumblebeam.org (in any mode of its own: a mining head still serves its puzzle boards).
- **Flashing through a head**: the head puts a board on its hub in download mode and writes it (esp-serial-flasher over
  USB CDC), the image uploaded to the head's page: updates of no-radio boards without a computer, and first flashes.
