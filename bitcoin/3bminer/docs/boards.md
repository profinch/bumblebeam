# Boards

Every board 3BMiner runs on or is meant to run on, under one name each. The id is the folder in
`firmware/boards/` and the `boardId` in `/api/system/info`. Planned ids are reserved here until the profile lands.

| Id | Name | Chip | Memory | Screen | USB | Status |
|---|---|---|---|---|---|---|
| `devkit` | ESP32-DevKitC (ESP32-WROOM-32) | ESP32 (Xtensa LX6, 2 cores, 240 MHz) | 4 MB flash | none | CP2102 | mining, profile done |
| `esp32cam` | AI-Thinker ESP32-CAM (+ ESP32-CAM-MB) | ESP32-D0WD-V3 | 4 MB flash, 4 MB PSRAM (8 MB chip) | OV2640 camera | CH340 on the MB | mining + camera, profile done |
| `devkit32d` | ESP32-DevKitC 38-pin (ESP32-WROOM-32D) + GPIO expansion board | ESP32 | 4 MB flash | none | CP2102, USB-C | arrived 2026-12; runs the `devkit` image as it is (~1013 KH/s); the chip is a D0WD-V3 rev v3.1, so the module is really a WROOM-32E; no user LED |
| `wrover` | ESP32-WROVER-E devkit | ESP32-D0WD-V3 rev v3.1 (Xtensa LX6, 2 cores, 240 MHz) | 16 MB flash, 8 MB PSRAM (4 MB mapped; left off) | none | CH343, USB-C | arrived 2026-12; mining, profile done (`devkit` engine, software hasher from flash) |
| `cyd` | ESP32-2432S028R "Cheap Yellow Display" | ESP32-WROOM-32 | 4 MB flash | 2.8" 240x320 ILI9341, resistive touch (XPT2046) | CH340, micro-USB | arrived 2026-12; `devkit` engine + screen |
| `tdisplay-s3` | LILYGO T-Display-S3 | ESP32-S3R8 (Xtensa LX7, 2 cores) | 16 MB flash, 8 MB PSRAM (octal) | 1.9" 170x320 ST7789, 8-bit parallel | native USB-C | arrived 2026-12; new SHA kernel (S3 engine), screen |
| `s3-mini` | ESP32-S3 mini board with no screen (ESP32-S3FH4R2) | ESP32-S3 rev v0.2 (Xtensa LX7, 2 cores, 240 MHz) | 4 MB flash, 2 MB PSRAM (quad, both in the package) | none | native USB-C | arrived 2026-12; mining and puzzle, profile done |
| `c3-supermini` | ESP32-C3 SuperMini (x2) | ESP32-C3 (RISC-V, 1 core, 160 MHz) | 4 MB flash | none | native USB-C | arrived 2026-12; mining, profile done (S3-style SHA engine, loop in C, one core) |
| `xiao-c6` | Seeed Studio XIAO ESP32-C6 | ESP32-C6FH4 rev v0.2 (RISC-V, 1 core, 160 MHz + LP core) | 4 MB flash (in the chip) | none | native USB-C | arrived 2026-12; mining, profile done (the C3's loop; the SHA registers behind a 40 MHz bus) |
| `p4-mini` | ESP32-P4 Mini (sold as P4-MINI-B-M-EXT-N32) with an ESP32-C6 module for Wi-Fi | ESP32-P4 rev v1.3 (RISC-V, 2 cores, 360 MHz: the most for v1.x chips) + ESP32-C6 (ESP-Hosted slave over SDIO) | 32 MB flash (quad; the image says 16 MB), 32 MB hex PSRAM (200 MHz) | DSI port (no panel) | native USB-C (the P4's USB Serial/JTAG) | arrived 2026-12; mining, profile done (the C3's loop on core 0, the SHA registers behind the 90 MHz APB; software hasher on core 1) |
| `wt0132-p4` | Wireless-Tag WT0132P4-A1-N16R32 core board | ESP32-P4 rev v3.2 (RISC-V, 2 cores, 400 MHz), **no radio** | 16 MB flash, 32 MB hex PSRAM (200 MHz) | two MIPI FPC connectors | FUSB (the P4's USB Serial/JTAG) and HUSB (USB host) | arrived 2026-12; puzzle search behind a head only |

## Running 3BMiner

Each board has its own image, named after its id; a board refuses an image built for another one (OTA and the page check
the `3BMINER_BOARD=<id>;` marker).

| Id | Image | What is on the board | Hashrate (engine + software) |
|---|---|---|---|
| `devkit` | `3bminer-devkit-<version>.bin` | ESP32-DevKitC type (sold as DOIT DevKit V1): 4 MB flash, CP2102 USB serial, BOOT and EN buttons, LED on GPIO2; the 38-pin DevKitC (`devkit32d`) runs this image too, without a user LED | ~1012 KH/s |
| `esp32cam` | `3bminer-esp32cam-<version>.bin` | OV2640 camera, 4 MB flash, 4 MB PSRAM, microSD (up to 4 GB, 1-bit), flash LED on GPIO4, red LED on GPIO33, no USB (flashed through the ESP32-CAM-MB) | ~1012 KH/s, ~946 KH/s while streaming VGA (1.0.1) |
| `wrover` | `3bminer-wrover-<version>.bin` | ESP32-WROVER-E devkit: ESP32-D0WD-V3 rev v3.1, 16 MB flash, 8 MB PSRAM (left off: ~7 KH/s slower with it, nothing on the board needs it), one RGB WS2812 on GPIO27 (the status LED, dim amber; confirmed by eye; colours not checked yet, the same driver and GRB order as the P4's), BOOT (GPIO0) and EN, CH343 USB serial with its own activity LED, red power LED | ~968 KH/s engine + ~44 software = ~1012 KH/s |
| `c3-supermini` | `3bminer-c3-supermini-<version>.bin` | ESP32-C3 SuperMini: ESP32-C3 (RISC-V, 1 core, 160 MHz), 4 MB flash, LED on GPIO8 (active low), BOOT on GPIO9, native USB-C (USB Serial/JTAG) | ~455 KH/s (SHA engine via `hwsha.c`, loop in C, ~350 cycles/nonce), ~450 KH/s live; one core, no software side task; the radio capped at 8.5 dBm (at 20 dBm it stops getting through the AP's authentication) |
| `xiao-c6` | `3bminer-xiao-c6-<version>.bin` | Seeed Studio XIAO ESP32-C6: ESP32-C6FH4 (RISC-V, 1 core at 160 MHz, LP core unused), 4 MB flash in the chip, Wi-Fi 6, green user LED on GPIO15 (active low; share blinks and find-me seen on the board), RF switch power on GPIO3 (driven low) and antenna select on GPIO14 (low = the ceramic antenna on the board, high = the U.FL socket), BOOT on GPIO9, native USB-C (USB Serial/JTAG) | ~166 KH/s (SHA engine via `hwsha.c`, the C3's loop, ~961 cycles/nonce: a register access costs ~25-30 cycles there, ~8 on the C3), ~165 KH/s live; one core, no software side task (7123 cycles a software hash); the radio at the chip's full 20 dBm; chip temperature in `temps.chip` |
| `tdisplay-s3` | `3bminer-tdisplay-s3-<version>.bin` | LILYGO T-Display-S3: ESP32-S3R8, 16 MB flash, 8 MB octal PSRAM, 1.9" ST7789 (backlight GPIO38, used for find-me), BOOT and KEY buttons, native USB-C | ~405 KH/s (S3 engine ~361 + software ~44), the screen on: four pages, KEY turns, BOOT dims |
| `s3-mini` | `3bminer-s3-mini-<version>.bin` | A small ESP32-S3 board with no screen: ESP32-S3FH4R2 rev v0.2 (4 MB quad flash and 2 MB quad PSRAM in the package), native USB-C (USB Serial/JTAG), BOOT and RESET; status LED as a WS2812 on GPIO48 (the usual pin on these boards; not yet confirmed by eye) | mining 362 engine + 45 software = ~407 KH/s (the S3's SHA bus, as the T-Display); puzzle ~66,600 keys/s: with no screen the walk's C runs from IRAM, the classic ESP32's assembly add/sub and RIPEMD-160 and a core-1 copy of the hot code (Kconfig `PZ_S3_IRAM`); the chip reads ~88 C while searching |
| `p4-mini` | `3bminer-p4-mini-<version>.bin` | ESP32-P4 Mini: ESP32-P4 rev v1.3 (two RISC-V cores at 360 MHz, LP core unused), 32 MB flash, 32 MB PSRAM, no radio of its own: an ESP32-C6 on the board runs the ESP-Hosted slave (2.12.0 as shipped, left as it is) and is reached over 4-bit SDIO (CLK GPIO18, CMD 19, D0-D3 14-17, its reset on GPIO54, the wiring of Espressif's Function EV board), Wi-Fi through `esp_wifi_remote`; one RGB WS2812 on GPIO10 (the status LED, dim amber; red, green, blue and white checked by eye, GRB byte order; find-me seen blinking), BOOT and RESET, native USB-C (USB Serial/JTAG), MIPI DSI and CSI connectors | ~366 KH/s engine (`hwsha.c` on core 0, ~984 cycles/nonce: a SHA register access costs ~24 cycles there) + ~51 software (`sha256.c` on core 1, ~7,000 cycles a hash) = ~418 KH/s live; the radio at 20 dBm; chip temperature in `temps.chip` |
| `wt0132-p4` | `3bminer-wt0132-p4-<version>.bin` | Wireless-Tag WT0132P4-A1: ESP32-P4 rev v3.2 at 400 MHz (its own build: IDF 5.5 builds for v3.x unless told otherwise), 16 MB flash, 32 MB PSRAM, no radio and no co-processor: Kconfig `BOARD_NO_RADIO` (wifi.c a stub, no ESP-Hosted, no USB host: `boards/wt0132-p4/idf_component.yml`), always puzzle mode, no web server or Swarm (nobody to serve), its pool only through a head on its FUSB port; settings and updates over USB (no page: the settings go in with the first flash as an NVS image, legacy keys `wallet`, `worker`, `pool`, `port`, `tz` in namespace `miner`); WS2812 on GPIO51 | ~132 K keys/s in puzzle search through a head (2026-12-21) |

Notes
- Names follow the maker's own spelling (LILYGO T-Display-S3, Seeed Studio XIAO ESP32-C6, ESP32-2432S028R); generic boards are
  named by the Espressif reference board they copy (DevKitC) and their module.
- Memory marked "check" is read over USB on arrival (`esptool flash_id`, the PSRAM line in the boot log) and written here.
- Temperature: S3, C3, C6 and P4 have the on-chip sensor (`driver/temperature_sensor.h`); the classic ESP32 boards have none.
  Read on the T-Display-S3 by its screen code, on the C3, C6 and P4 by `chiptemp.c` (`temps.chip` in `/api/system/info`, the
  30 s log line).
