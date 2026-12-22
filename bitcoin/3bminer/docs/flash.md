# Flashing 3BMiner yourself

USB is only needed the first time. After that, the board updates itself over Wi-Fi from its Firmware page.

## 1. Pick your board

| Board name for the script | Board | Notes |
|---|---|---|
| `devkit` | ESP32 DevKit: WROOM-32 / 32D / 32E, DOIT DevKit V1, ESP-32S, the 38-pin DevKitC | the cheapest good choice, Wi-Fi of its own |
| `esp32cam` | AI-Thinker ESP32-CAM | flash it through the ESP32-CAM-MB USB board |
| `wrover` | ESP32-WROVER-E devkit | |
| `tdisplay-s3` | LILYGO T-Display-S3 | screen pages (mining and puzzle) |
| `weact-s31` | WeAct ESP32-S31 Core Board (Wi-Fi 6, 16 MB flash, 16 MB PSRAM) | ~112,500 keys/s in puzzle mode, flashed through the Full-Speed USB-C port, bootloader at 0x2000 |
| `s3-mini` | ESP32-S3 board with no screen (ESP32-S3FH4R2: 4 MB flash, 2 MB PSRAM) | the fastest S3 in puzzle mode |
| `c3-supermini` | ESP32-C3 SuperMini | |
| `xiao-c6` | Seeed XIAO ESP32-C6 | |
| `p4-mini` | ESP32-P4 Mini with an ESP32-C6 for Wi-Fi | the fastest at puzzle search; the C6 keeps its factory ESP-Hosted firmware |
| `wt0132-p4` | Wireless-Tag WT0132P4-A1 (ESP32-P4 v3.x, no radio) | behind a head only: flashed over USB, its settings as an NVS image at 0x9000 |

Any other board with a classic ESP32 (two cores, 240 MHz, Wi-Fi) runs the `devkit` image.

## 2. Get the files

From the [releases](https://github.com/profinch/bumblebeam/releases) (tags `3bminer-v*`), put these into one folder:

- `flash.py`
- `3bminer-<board>-<version>.bin`, or `3bminer-<board>-<version>-nopuzzle.bin` for mining only
- `bootloader-<board>.bin`
- `partition-table.bin`
- `ota_data_initial.bin`

To build them yourself instead (ESP-IDF 5.3; the P4 boards 5.5.7 and the S31 6.1.1, each named in its board folder's `idf` file), run `tools/build.sh <board>`. The files land in `dist/`, and
`tools/flash.py` finds them there.

## 3. Install esptool

You need Python 3, then:

```
pip install esptool
```

On Windows, install Python from python.org and tick "Add python.exe to PATH".

## 4. Plug in the board and flash

Use a USB cable that carries data. Many cheap cables only charge.

```
python flash.py <board> [port]
```

```
python flash.py devkit                     # esptool looks for the port itself
python flash.py tdisplay-s3 COM5           # Windows
python flash.py c3-supermini /dev/ttyACM0  # Linux
python flash.py devkit /dev/cu.usbserial-0001 --no-puzzle   # macOS, mining-only image
```

Options:
- `--erase` wipes the whole flash first. This forgets Wi-Fi and settings.
- `--dir <folder>` reads the files from another folder.

Finding the port:

| System | Where to look |
|---|---|
| Windows | Device Manager → Ports (COM & LPT): `COM3`, `COM5`, … |
| Linux | `ls /dev/ttyUSB* /dev/ttyACM*`. If you get "permission denied", add yourself to the `dialout` group, then log out and back in |
| macOS | `ls /dev/cu.*` |

A board with a CH340 or CP2102 USB chip (most ESP32 DevKits, the ESP32-CAM-MB) may need its driver on Windows and
macOS. Search for "CH340 driver" or "CP210x driver".

**No-radio boards (`wt0132-p4`).** It has no Wi-Fi and no page, so its payout address and name go in with the flash:
`python flash.py wt0132-p4 COM7 --wallet <your address> --worker <name>` (also `pip install esp-idf-nvs-partition-gen`).
Then plug its **FUSB** port into a head's USB hub (`docs/head.md`). To update it later, over USB:
`python flash.py wt0132-p4 COM7 --update` (everything written again but its settings, which stay). From 1.3.6 on it is
also updated where it sits, through the head: the *update* button in the head's Head card.

## 5. First start

1. The board opens its own Wi-Fi network, **3BMiner-xxxxxx**. It is open and only exists during set-up.
2. Join it from a phone or a computer and open `http://192.168.4.1/`.
3. In Settings, enter your Wi-Fi, the pool and your Bitcoin address, then save.
4. The board restarts onto your network. Its page is then at the address your router gave it (see the router's list of devices; the name is `3BMiner-xxxxxx`).

Mining or puzzle search: the switch in Settings → Puzzle. Puzzle search runs for
[puzzle.bumblebeam.org](https://puzzle.bumblebeam.org); a find's payout goes to the payout address set there (the
mining address if none).

## Updates

On the board's Firmware page, choose the new `3bminer-<board>-<version>.bin` and upload it. Settings stay. The board
only takes images built for itself.

From a terminal instead:

```
curl -X POST --data-binary @3bminer-<board>-<version>.bin http://<board-ip>/update
```

## When it does not work

- **"Failed to connect" / "No serial data received"**: hold **BOOT**, tap **RESET/EN**, release BOOT, then run the
  script again.
  - ESP32-C3: hold BOOT while plugging it in.
  - ESP32-CAM: keep it on the MB board, whose button does this.
- **The XIAO C6 on Windows stays in the loader after flashing**: unplug it and plug it back in. Avoid cheap USB 2.0
  hubs, where it kept dropping off the bus.
- **No port shows up**: try another cable (data, not charge-only), another USB port, or the driver above.
- **The board keeps restarting after a flash over an old firmware**: run the script again with `--erase`.
