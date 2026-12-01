# Web UI / firmware roadmap (from 2026-10-28)

The page: web/index.html -> `web/build.py [<dir>]` -> web/out/ and firmware/main/www/index.html.

## Done in the preview (browser side, no firmware change)
- Menu like the BumbleBeam pool header: Dashboard / Swarm / Settings / Firmware; the status pill sits on the right on phones.
- Dashboard: block odds (expected years, 1 in N per day, best diff vs network diff on a log bar), BTC price, block height + halving countdown, fees, next difficulty adjustment (mempool.bumblebeam.org, mempool.space when it does not answer, fetched by the browser), average hashrate since the page opened, shares/hour.
- Swarm: the browser scans the subnet (/probe, then /api/system/info), understands NMMiner and AxeOS (Bitaxe/NerdQaxe) answers, sortable table, totals, restart, remembers addresses in localStorage.
- Settings: Payout / Pool / Wi-Fi / Device; host:port parsing; fields the firmware lacks are marked "next fw".
- Firmware: version, kernel, upload with a progress bar, engine check (/api/bench), restart.
- Display layouts moved out of the web UI into `web/display.html` -> `web/out/display.html`, a review page only: Miner / Network / Clock screens for 240x240, 320x170, 320x240 drawn from a live miner (`?h=<ip>`). The firmware never serves it; it is the spec for TFT builds.

## Needs firmware
- Stratum over TLS (`stratum+tls://`, `stratum+ssl://`): today plain TCP only, the settings refuse a TLS address. esp-tls with
  mbedTLS in software (its hardware SHA stays off: the SHA engine is the miner's), certificate check against the IDF bundle;
  measure the cost on the engine and the heap (a TLS session takes ~40 KB) before turning it on.
- Fallback pool, pool password, device hostname, status LED (find-me blink on GPIO2). (Time zone: done in 0.7.0.)
- /alive with an on-device subnet scan (as NMMiner) so Swarm works without a browser scan.
- (Done in 0.7.0: hashrate history on the device, a value a minute for 24 h, `/api/history`.)
- Logs page: ring buffer of recent log lines at /api/logs.
- Block height from the coinbase (BIP34) so it shows without internet access from the browser.
- Serve favicon/page with ETag (the page is ~24 KB gzip ).

## Display builds (later)
- Boards: NMMiner 1.54" 240x240 ST7789, LILYGO T-Display S3 (ESP32-S3: its SHA engine can take a midstate - a separate kernel, likely much faster), ESP32-2432S028 "CYD" 2.8" 320x240 (classic ESP32).
- Draw on core 1 only; measure the effect on the engine first (SPI DMA / bus contention), refresh ~1 Hz.

## Camera board (ESP32-CAM)
- Camera tab is in the page (all of camera.html: view, still, stream, every sensor control, save, XCLK and registers). Since 0.7.0 the page is the firmware's page, /camera included; firmware/main/www/camera.html is gone.
- Optional: the upper 4 MB of the 8 MB PSRAM via himem for a pre-event video buffer (frames kept in 32 KB banks);
  SD card snapshots (the slot shares GPIO4 with the flash LED, GPIO2/12-15 with the card).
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

## Configurator (a separate program, planned 2026-11-01)
A desktop/CLI program that finds every supported board and sets it up:
- Finds boards on the LAN (the Swarm protocol: /probe, /api/system/info, /alive; NMMiner and AxeOS too) and over USB (serial
  ports: chip, MAC, which firmware answers).
- Flashes over USB (bootloader, partitions, image; esptool underneath, the CH340 fix built in) and over the air (/update),
  the right image per board id, with checksums from the releases.
- Sets Wi-Fi, pool, address, worker over USB (no set-up network needed) or the API; access mode and tokens (above).
- Fleet view: versions, hashrate, rejects, restarts across all boards; updates many at once.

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
- A proper refusal: instead of the bare "cross-site request refused", a short page in the site's style saying the board is
  reachable from its own network only and how to get remote access (the chosen option above).
## Tests (cover what can be covered; today the checks are manual: the boot self-test, /api/bench, /api/swbench, curl runs)
- Host unit tests (plain C on the PC, or ESP-IDF's `linux` target with Unity) for the code that needs no hardware:
  `job.c` (hex2bin strictness, the merkle root and header words against a known mainnet block), `sha256.c` (`sha256d_h7`
  and `sha256_compress` against reference vectors and random headers), `addr.c` (bech32, bech32m, P2PKH, P2SH programs,
  bad checksums), `stratum.c` parsing (notify, set_difficulty, set_extranonce, subscribe answers, malformed and hostile
  messages from fixtures), `history.c` averages, the settings validation of `POST /api/config`, the OTA board marker scan.
- The page's helpers in node (fx, pd, sp, hm, vv, rejMsg, rejCode, okIP, mapInfo for 3BMiner, NMMiner and AxeOS answers).
- A board test script (`tools/boardtest.py <ip>`): every endpoint, CORS and the cross-site refusals, settings
  validation, an OTA image for another board refused, the engine check and the software hasher correct, the Swarm scan.
- CI (GitHub Actions): both board builds, the host tests, terser on the page; the board script stays manual (needs boards).

## New boards (ordered 2026-10-29, arrived 2026-12) and temperature
The full list with ids and specs: [docs/boards.md](docs/boards.md). Arrived beyond the first order: ESP32-DevKitC 38-pin (WROOM-32D),
ESP32-WROVER DevKit, ESP32-P4 Mini Core board with ESP32-C6.
Ordered: Seeed XIAO ESP32-C6, ESP32-C3 SuperMini (two listings, one with an expansion board), CYD ESP32-2432S028R
(classic ESP32, 2.8" 240x320 ILI9341), LILYGO T-Display-S3 (ESP32-S3, 1.9" 170x320 ST7789). When they arrive:
- A board profile in `firmware/boards/` for each, built and flashed like the devkit; mining first, then the screen on the CYD and
  the T-Display-S3 (see Display builds).
- The S3, C3 and C6 have a different SHA peripheral from the classic ESP32 (no hwmine kernel as is) and the C3/C6 are
  RISC-V: measure the engine there, the software hasher may be the main path.
- Temperature: the S3, C3 and C6 have a supported on-chip sensor (ESP-IDF `driver/temperature_sensor.h`, the die's
  temperature): read it and show it on the dashboard (`temps` in /api/system/info, null where there is none) and in
  the swarm table. The classic ESP32 (devkit, ESP32-CAM, CYD) has no supported sensor: optionally try the old
  undocumented reading on one test build (known to return 128 or noise on recent chips) and show it only if it looks
  sane; otherwise an external DS18B20 on a free pin.
