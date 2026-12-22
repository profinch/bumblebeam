# 3BMiner

Open firmware for ESP32 boards that mines Bitcoin solo (a lottery: an ESP32 will not find a block in
any human lifetime) and keeps whatever else the board was bought for, a camera for a start. ESP-IDF
5.3, no Arduino. Stratum over plain TCP or TLS, a fallback pool, settings and updates from its own web page. It speaks the NMMiner HTTP API, so NMMiner's monitor and swarm pages see it as one of
theirs.

Since 1.3.0 a board can also search keys for the open Bitcoin puzzle on
[puzzle.bumblebeam.org](https://puzzle.bumblebeam.org) instead of mining (puzzle mode, a switch in Settings; ~41,800
keys/s on the classic ESP32 since 1.3.1, about 40 times the expected BTC of mining on the same board): [docs/puzzle.md](docs/puzzle.md).

The SHA-256 engine of the classic ESP32 is driven by a cycle-scheduled Xtensa kernel on core 0 with
interrupts off; core 1 keeps Wi-Fi, the web server, the camera and a software hasher
(straight-line Xtensa from a midstate, `sha_s3.S`, run from flash) for its idle time.

| Board | Profile | What it does | Measured |
|---|---|---|---|
| ESP32-WROOM-32 devkit (ESP32-D0WD-V3) | [`firmware/boards/devkit`](firmware/boards/devkit) | miner (also the 38-pin DevKitC, which has no user LED) | ~968 KH/s engine + ~44 KH/s software (`sha_s3.S` from flash) = **~1012 KH/s**, ~247 cycles/nonce |
| AI-Thinker ESP32-CAM + ESP32-CAM-MB (OV2640, 8 MB PSRAM of which the ESP32 maps 4) | [`firmware/boards/esp32cam`](firmware/boards/esp32cam) | camera (everything Espressif's CameraWebServer does) and, when switched on, the miner | stream (quality 10 / 4) 50 / 33 fps at 400x296, 25 / 25 at 640x480, 12.5 / 5.6 at 1280x720, 3.5 / 3.0 at 1600x1200 (the sensor's limit there); mining ~968 KH/s engine + ~44 software = **~1012 KH/s**, ~946 while streaming VGA (measured on 1.0.1); microSD for photos |
| LILYGO T-Display-S3 (ESP32-S3R8, 16 MB flash, 8 MB PSRAM, 1.9" 170x320 screen) | [`firmware/boards/tdisplay-s3`](firmware/boards/tdisplay-s3) | miner with a screen: four pages (big number, all stats, block clock with halving, BTC price with a 24 h chart), in puzzle mode a fifth (the pool's speedometer), KEY turns the page, BOOT the backlight | ~361 KH/s engine (`hwsha_s3.S`, 663 cycles/nonce) + ~44 software (`sha_s3.S`) = **~405 KH/s**, the same with the screen on (a frame: 8 ms drawn, 12 ms sent) |
| ESP32-S3 board with no screen (ESP32-S3FH4R2: 4 MB flash, 2 MB PSRAM) | [`firmware/boards/s3-mini`](firmware/boards/s3-mini) | miner or searcher, ~407 KH/s or ~66,600 keys/s (the walk in IRAM: no screen to leave room for) |
| WeAct ESP32-S31 Core Board (ESP32-S31-WROOM-3-N16R16V: 2 RISC-V cores at 320 MHz, Wi-Fi 6, 16 MB flash, 16 MB PSRAM) | [`firmware/boards/weact-s31`](firmware/boards/weact-s31) | miner or searcher, ~321 KH/s or ~113,000 keys/s; built with ESP-IDF 6.1 |
| ESP32-C3 SuperMini (ESP32-C3, 4 MB flash) | [`firmware/boards/c3-supermini`](firmware/boards/c3-supermini) | miner | ~455 KH/s engine (`hwsha.c`, loop in C, ~350 cycles/nonce at 160 MHz), one core, no software side task: **~450 KH/s** live |
| Seeed Studio XIAO ESP32-C6 (ESP32-C6, 4 MB flash) | [`firmware/boards/xiao-c6`](firmware/boards/xiao-c6) | miner | the C3's loop, ~961 cycles/nonce (the C6's SHA registers sit behind a 40 MHz bus): **~165 KH/s** live |
| ESP32-WROVER-E devkit (ESP32-D0WD-V3, 16 MB flash, 8 MB PSRAM left off) | [`firmware/boards/wrover`](firmware/boards/wrover) | miner | ~968 KH/s engine + ~44 software (`sha_s3.S` from flash) = **~1012 KH/s** |
| ESP32-P4 Mini (ESP32-P4 v1.3, 32 MB flash, 32 MB PSRAM; Wi-Fi from its ESP32-C6 over SDIO, ESP-Hosted) | [`firmware/boards/p4-mini`](firmware/boards/p4-mini) | miner | ~366 KH/s engine (`hwsha.c` on core 0, ~984 cycles/nonce: the SHA registers sit behind the 90 MHz APB) + ~51 software (`sha256.c` on core 1) = **~418 KH/s** live |
| Wireless-Tag WT0132P4-A1 (ESP32-P4 v3.2 at 400 MHz, 16 MB flash, 32 MB PSRAM; **no radio**: behind a head only) | [`firmware/boards/wt0132-p4`](firmware/boards/wt0132-p4) | puzzle through a head | **~132K keys/s** (four on one P4 hub ~528K) |

Every board 3BMiner runs on or is being brought up on (ids, chips, memory, screens, images, measured hashrates):
[docs/boards.md](docs/boards.md).

For scale: NerdMiner v2 does ~350 KH/s on the same chip, NMMiner (closed, paid license on boards
other than its own) ~1.03 MH/s. Over 7.6 h side by side on one pool (fw 0.5.2 against NMMiner
v2.0.04): 3BMiner 982 KH/s on the device and 1002 KH/s by the pool's estimate against NMMiner's
1036 and 999, 3127 accepted shares to 3016, rejects 0.95% to 1.34%, no restarts on either.

## One source, one version, a build per board

As NerdMiner and NMMiner do it: every board gets its own image, all of them from this tree and under
one version number (`firmware/main/version.h`). A board profile is a `firmware/boards/<id>/sdkconfig.defaults` that
picks the board in `firmware/main/Kconfig.projbuild` (pins, PSRAM, which modules are built in, the default
for mining). Each image carries `3BMINER_BOARD=<id>;`, and the OTA upload refuses an image built for
another board.

```sh
. ~/esp/esp-idf/export.sh
tools/build.sh devkit        # -> dist/3bminer-devkit-<version>.bin
tools/build.sh esp32cam      # -> dist/3bminer-esp32cam-<version>.bin
tools/build.sh wrover        # -> dist/3bminer-wrover-<version>.bin
tools/build.sh tdisplay-s3   # -> dist/3bminer-tdisplay-s3-<version>.bin (ESP32-S3: the chip comes from the profile)
tools/build.sh c3-supermini  # -> dist/3bminer-c3-supermini-<version>.bin (ESP32-C3)
tools/build.sh xiao-c6       # -> dist/3bminer-xiao-c6-<version>.bin (ESP32-C6)
tools/build.sh p4-mini       # -> dist/3bminer-p4-mini-<version>.bin (ESP32-P4; esp_hosted and esp_wifi_remote from the registry)
tools/build.sh s3-mini       # -> dist/3bminer-s3-mini-<version>.bin (an ESP32-S3 with no screen)
tools/build.sh weact-s31    # -> dist/3bminer-weact-s31-<version>.bin (ESP32-S31; ESP-IDF 6.1.1 in ~/esp/esp-idf-v6.1.1, the file boards/weact-s31/idf)
tools/build.sh devkit --no-puzzle   # -> dist/3bminer-devkit-<version>-nopuzzle.bin (mining only, any board)
```

`build/<board>/` (`build/<board>-nopuzzle/`) holds each board's sdkconfig; `dist/` gets the app, the bootloader, the partition
table and `ota_data_initial.bin`. No Wi-Fi or payout defaults are compiled in, so an image can be handed to anyone.
Host tests (addresses, coinbase parsing, request checks, the header hash, the settings blob, BIP34 height): `tests/run.sh`.
A live board: `tools/boardtest.py <ip> [--find] [--bench] [--ota]` (changes nothing without the flags).

```
firmware/   the ESP-IDF project: main/ (C, the kernels, www/ = the built page), boards/<id>/, sdkconfig.defaults, partitions.csv
web/        the page: index.html (served by the board), display.html (screen layouts, a review page), build.py -> web/out/
tools/      build.sh, flash.py (the first flash over USB), boardtest.py (checks a live board), gen_mine2.py (kernel generator), compare.py + benchreport.py
            (runs against NMMiner), gzip_www.py (used by the build), serlog.py + esptool_ch340fix.py + ch340.py (serial on Windows)
tests/      host tests (gcc), run.sh
bench/      measured runs; docs/ notes
```

## First start

A board with no Wi-Fi saved, or one that has not reached its network for 2 minutes, opens its own set-up network
**3BMiner-xxxxxx** (open, no password: it exists only while a board is being set up) and keeps trying its own. Join it, open `http://192.168.4.1/`,
fill in Settings (Wi-Fi, pool, Bitcoin address) and save: the board restarts onto your network. The set-up network
closes once the board is back on its own and nobody is connected to it. Settings are checked before they are taken:
an empty network name, a password of under 8 characters or a Bitcoin address with a wrong checksum is refused.

## Flash

First time, over USB: `python tools/flash.py <board> [port] [--no-puzzle]` (Windows, macOS, Linux; needs
`pip install esptool`; it takes the files from `dist/`, or from its own folder when a release's files were downloaded
into one, and picks the chip and the bootloader's offset for the board). Step by step for people who do not build:
[docs/flash.md](docs/flash.md). By hand:

```sh
esptool.py --port <port> --baud 460800 write_flash 0x1000 dist/bootloader-<board>.bin 0x8000 dist/partition-table.bin \
    0xe000 dist/ota_data_initial.bin 0x10000 dist/3bminer-<board>-<version>.bin
```

The ESP32-S3 (`tdisplay-s3`, `s3-mini`), the ESP32-C3 (`c3-supermini`) and the ESP32-C6 (`xiao-c6`) take their bootloader at 0x0
instead of 0x1000 (`--chip esp32s3` / `--chip esp32c3` / `--chip esp32c6`, the rest the same); their USB-C port is the
chip's own USB, so no driver and no BOOT button are needed (a C3 that does not show up: hold BOOT while plugging it in;
the XIAO C6 seen on Windows: put it in download mode with BOOT held and RESET tapped, and power-cycle it after flashing,
since esptool's reset over USB left it in the ROM loader; behind a cheap USB 2.0 hub it kept dropping off the bus).
The ESP32-P4 (`p4-mini`) takes its bootloader at 0x2000 (`--chip esp32p4`, the rest the same) through the P4's own USB
port; its Wi-Fi is the ESP32-C6 on the board, which must run the ESP-Hosted slave firmware (it ships with it; 3BMiner
does not flash the C6).

Afterwards over Wi-Fi from the Firmware page or `curl -X POST --data-binary @dist/3bminer-<board>-<version>.bin http://<ip>/update`.
`partitions.csv` has two 1.875 MB app slots, so the previous version stays on the board. Only 3BMiner images for the
same board are taken (the page checks the file first, the board checks it again). Since 1.0 the bootloader goes back
to the previous image when a new one never gets its web server up (a new image is kept once its page answers, 5 s after
the start); that needs the 1.0 bootloader, written once over USB (boards updated over the air keep their old bootloader
and simply have no rollback). Settings stay across updates both ways (docs: `firmware/main/config.h`).

The CH340 on some ESP32-CAM-MB adapters works with the Windows driver for exactly one port
reconfiguration after the port is opened (error 31 "device not functioning" after that), which
breaks esptool and the Arduino IDE. [`tools/esptool_ch340fix.py`](tools/esptool_ch340fix.py) sets 115200 once and ignores
the later errors: `py -3 tools/esptool_ch340fix.py --port COM7 --baud 115200 <esptool command>`.

## HTTP API

| Path | What |
|---|---|
| `/`, `/swarm`, `/settings`, `/firmware` | the web UI (one page, built from `web/`); `/camera` on camera boards; `/favicon.svg` |
| `/probe`, `/alive`, `/api/system/info`, `/api/system/restart` | NMMiner-compatible; `info` adds the engine/software split, kernel cycles, reject reasons, reset reason and why the firmware restarted itself, board id; `/alive` lists the miners the board found on its subnet (background search) with `lastScanAgo` |
| `POST /api/swarm/add`, `/forget`, `/scan` | `{"ip":"a.b.c.d"}`: a miner the board keeps in its list (another subnet, say), drops, or a /24 it scans now (`a.b.c.0`) |
| `GET /api/history` | the board's hashrate, a value a minute for the last 24 h; `info` has the 1 h and 24 h averages and `stratum.solo` (the coinbase pays the configured address) |
| `GET/POST /api/config` | `ssid`, `pass` (written, never read back), `bssid` (lock to one access point), `pool`, `port`, `ppass`, `tls`, `wallet`, `worker`, `suggest` (start difficulty), `mining`, `tz`; the fallback pool `pool2`, `port2`, `ppass2`, `tls2`, `suggest2`, `wallet2`; device `name`, status `led` (0 blink on share, 1 off). A POST names only what it changes; the board checks all of it, saves and restarts |
| `GET /api/puzzle`, `GET /api/puzzle/history`, `GET /api/puzzle/find` | puzzle mode: the search's state (the slice's progress, never its range: after a find it would give the key away; check keys, keys/s per core, self-test, slices not credited by why, a find), its keys/s a minute for the last 24 h, and a find as the sealed `.bbfind` file; `/api/config` adds `work` (0 mine, 1 puzzle), `pzaddr`, `pzurl` ([docs/puzzle.md](docs/puzzle.md)) |
| `GET /api/wifi/scan` | the access points the board hears, strongest first (the settings' access point lock) |
| `POST /api/swarm/find` | find board: the LED blinks for a minute (again stops it) |
| `GET /api/logs` | the board's last ~60 log lines as text |
| `GET /api/screen.bmp`, `POST /api/screen?page=N` | screen boards: what the screen shows (320x170 BMP), and the page to show (0 big number, 1 all stats, 2 blocks, 3 price, 4 the pool's speedometer in puzzle mode); `info` has `temps.chip`, the die's temperature where the chip reads it |
| `POST /update` | raw image, written to the spare slot; refused without this board's marker |
| `/api/bench?k=&t=&n=&sw=&apply=` | engine check on the board: a fixed header, every hit re-checked in software (mining pauses for it; 409 when mining is off); `/api/swbench` the software hasher's cost |
| `/capture`, `/bmp`, `/status`, `/control?var=&val=`, `/xclk`, `/reg`, `/greg`, `/pll`, `/resolution`, `:81/stream` | camera boards: the CameraWebServer API, same names and parameters |
| `POST /api/camera/save` | keep the camera settings across restarts |
| `GET /api/sd`, `POST /api/sd/format`, `POST /api/sd/snap` | camera boards: the microSD card (1-bit SDMMC, FAT), a photo to `photos/` |


Who may use it from a browser: the board's own page, other miners' pages on the LAN (Swarm) and a preview on localhost.
A page from the internet can neither read the answers nor change anything (Origin and Referer checked, a header too long
to check counts as foreign), and the board answers only to an IP address or a LAN-only name in Host (DNS rebinding).
Programs (curl, Home Assistant) send no Origin and are not affected. There is no password yet: anything on the LAN can
change the settings; remote access and tokens are planned in [ROADMAP.md](ROADMAP.md).

## Layout

- `firmware/main/mine.S`, `firmware/main/mine2.S` the kernels; `mine2.S` is generated by `tools/gen_mine2.py` (START of
  block 1 after K header words, the hit test of nonce N-1 inside the engine wait of nonce N). Only K=6
  is built, waits 24/35/22/4/8 (`firmware/main/miner.c`, kernel 3); `hwmine` (kernel 0) stays as the reference.
- `firmware/main/miner.c` core-0 mining task, genesis self-test at boot, on-board bench, core-1 software task; on other chips
  one hashing task per core with a pluggable scan (software, or `hwsha.c` with its loop in `hwsha_s3.S`: the ESP32-S3's engine
  continued from a midstate; on the ESP32-C3 the same engine with its loop in C, block 1 timed by the cycle counter,
  one task just above the idle priority on its only core). The S3's software hasher is `sha_s3.S`, generated by
  `tools/gen_sha_s3.py` (which also checks
  it in a small Xtensa simulator against hashlib, run by `tests/run.sh`).
- `firmware/main/display.c`, `screens.c`, `gfx.c` screen boards: the panel (esp_lcd), the pages, a small renderer with
  anti-aliased bitmap fonts (`fonts.c`, made by `tools/genfont.py` from DejaVu); `mpool.c` the price, blocks and fees from
  the mempool explorers (mempool.bumblebeam.org first, mempool.space when it does not answer, one TLS connection kept).
- `firmware/main/stratum.c` stratum v1 over TCP or TLS (esp-tls, the IDF root bundle), the main and the fallback pool: keeps
  the last jobs so a share for a job replaced without `clean` still goes out, sorts rejects by the pool's error code.
- `firmware/main/config.c`, `cfgblob.c` the settings blob (fields only added at the end of `miner_cfg_t`);
  `led.c` the status LED and find board; `logbuf.c` the log kept for `/api/logs`.
- `firmware/main/camera.c` camera boards: esp32-camera, flash LED, the CameraWebServer API, settings in NVS.
- `firmware/main/web.c`, `firmware/main/www/` web server and the page (gzipped by the build, ~31 KB in the image).
- `web/` the web UI source (menu like the pool's, swarm scan, settings, firmware, camera, display previews);
  `web/build.py` minifies it into `firmware/main/www/index.html` (and stops when terser fails); `build.py <dir>` also copies it
  there for a preview: `python3 -m http.server 8765` in that folder, then `http://localhost:8765/?h=<board ip>` (the board
  answers LAN and localhost pages only, not a file opened from disk); plans in [`ROADMAP.md`](ROADMAP.md).
- `firmware/main/swarm.c` the background search for other miners; `firmware/main/main.c` the health checks (task watchdog, Wi-Fi, web).

## What the engine and the chip allow (measured)

- A block takes ~66–70 cycles and the engine reads its input as a stream (~1 word per cycle), so the
  next block can be written behind its read pointer. START after 6 words works, after 5 never does.
  LOAD needs ~6–8 cycles before TEXT is valid; BUSY lags right after START, so the kernel counts
  cycles instead of polling. The ESP32 engine cannot load a midstate: three blocks per nonce, and
  that, not the code, is the ceiling (~0.95–1.0 MH/s).
- Stores to the engine cost ~2 cycles from asm and ~7 from C (MEMW after volatile stores). A load
  feeding a `loopnez` right away stalls: the wait counts are loaded early.
- mbedtls uses the same engine and switches its clock off: `CONFIG_MBEDTLS_HARDWARE_SHA=n`.
- Code in IRAM on core 1 slows the core-0 kernel from 252 to ~370 cycles (shared SRAM banks); the
  software hasher runs from flash, where it costs the engine nothing.
- Flash writes switch the cache off on both cores while the camera's DMA interrupt keeps firing; core 0 then
  hung in the coprocessor-exception vector until the interrupt watchdog reset the board in the middle of
  an OTA. The camera is stopped for the upload.
- The camera's DMA buffers leave ~40 KB of internal RAM: the stratum task's 24 KB stack goes to PSRAM
  (it never touches flash), the mining tasks get 8 KB each.
- The camera driver's grab task runs at Wi-Fi's priority and, in latest-frame mode, copies every
  frame to PSRAM with the CPU even with nobody watching. On core 1 next to Wi-Fi that made the network
  take seconds per request; it is lowered under lwip and grabs only on demand.
- The ESP32-CAM here carries 8 MB of PSRAM, and the classic ESP32 maps only 4 MB of it ("Virtual address
  not enough for PSRAM" at boot): its external-memory window is 4 MB, a chip limit no driver or IDF
  update changes. The other 4 MB are reachable only through himem (`CONFIG_SPIRAM_BANKSWITCH_ENABLE`),
  as 32 KB banks switched into the window, not as heap and not for the camera, whose driver writes into
  directly mapped memory. The mapped 4 MB hold two 384 KB frame buffers and the stratum stack with over
  3 MB left; himem would only pay for something like a pre-event video buffer.
- The CH340 on the ESP32-CAM-MB: see Flash above; plain esptool and the Arduino IDE cannot talk to it.
- The stream's speed was the TCP send buffer, not the sensor or the miner: lwip's default 5.7 KB in flight gives ~290
  KB/s at a ~20 ms round trip, whatever the frame size. The camera profile uses 32 KB (64 KB measured the same) with
  Wi-Fi and lwip buffers allowed in PSRAM, which also left more internal RAM free. Switching mining off changed nothing
  measurable: the kernel is on core 0, the camera and the network on core 1.
- The software hasher was nerdSHA256plus, 20 KB of unrolled code run from flash through the 32 KB two-way cache: it took
  8,179 cycles a hash in one build and 44,000 in the next (other hot code landed on the same cache lines), and 17,850 on
  the ESP32-CAM, whose cache also serves PSRAM. Ours (`sha256d_h7` in `firmware/main/sha256.c`, 9.4 KB, under half the cache): rounds
  unrolled by 8 with the variables renamed instead of shifted, the job's constant part done once (midstate, rounds 0-2 of the
  second block, schedule words 16-17, the padding words as literals), the second hash stopped after round 61 for word 7:
  ~7,700-8,100 cycles on both boards in every build, ~31 KH/s. A fully unrolled one might save another 2-3 KH/s at 20 KB of
  code, back where the cache decides. Moving code to IRAM would cost the engine far more (above).
- The microSD slot runs in 1-bit SDMMC mode: in 4-bit mode its D1 is GPIO4, the flash LED.

Side-by-side runs against NMMiner: [bench/](bench/README.md) (`tools/compare.py`). `tools/serlog.py` logs a board's serial port on Windows,
also through the ESP32-CAM-MB's CH340 (`py -3 tools/serlog.py COM7 3600 cam.log [noreset]`).

Changes per version: [CHANGELOG.md](CHANGELOG.md); which image ran on which board, when and with what
result: [HISTORY.md](HISTORY.md).
