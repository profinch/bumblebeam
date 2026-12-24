# Head mode

Boards in puzzle mode can reach puzzle.bumblebeam.org through a *head* instead of their own Wi-Fi: the ESP32-P4 Mini
with the USB hub on its EXT board, or a computer (`tools/head.py`). The boards plug into the hub. Their search,
leases, pings, reports and seals stay their own; the head only carries their HTTP requests to the pool and the answers
back. A find goes over USB sealed to the pool, the same as it goes over Wi-Fi.

## The link (`firmware/main/link.c`, every board, 1.3.4)

It runs on the board's console port, the one its log goes out on: USB Serial/JTAG (C3, C6, S3, P4) or UART0 behind a
USB-UART bridge (CP2102, CH343) at 115200. Lines starting with `@3B ` among the log:

| Direction | Line | What |
|---|---|---|
| head -> board | `@3B H <unix time> <head name>` | hello, every 10 s: the link counts as up for 30 s; a board without a clock takes the time |
| board -> head | `@3B I {"board":..,"name":..,"ver":..,"wifi":..,"ip":..,"off":..,"hold":..[,"radio":false][,"cam":true]}` | who answered the hello; its Wi-Fi: connected, its address, the radio off for the head, seconds left of an asked-for Wi-Fi; `"radio":false` only from a board with no radio at all (`wt0132-p4`); `"cam":true` from a board whose camera answered at start (1.4.0) |
| board -> head | `@3B P <n> <path> <JSON body>` | POST `<path>` on the pool (the head carries `/api/pool/...` only) |
| head -> board | `@3B R <n> <HTTP status> <body>` | the answer on one line (newlines become spaces), status 0 = none |
| head -> board | `@3B W <seconds>` | Wi-Fi on for that long (at most an hour, 0 ends it): the Head card's *Wi-Fi 10 min* |
| head -> board | `@3B U <bytes>` | a firmware image of that size follows (1.3.6): the board opens its spare slot (an update left half-done is dropped first) |
| head -> board | `@3B B <offset> <base64>` | the piece of the image at that offset, 12 KB a line |
| head -> board | `@3B E` | the image is complete: the board checks it, switches slots and restarts |
| head -> board | `@3B A` | the head gave up: the board drops the update (it also does after 30 s with no piece) |
| head -> board | `@3B L` | send the log ring (1.3.7): the lines kept over restarts, a `restarted (<reason>)` mark where one happened |
| board -> head | `@3B L <line>` | one line of the ring (at most ~250 characters, control characters blanked) |
| board -> head | `@3B LE <lines>` | the end of the ring, and how many lines it had |
| head -> board | `@3B X` | leave the USB bus for 0.5 s and come back (1.3.7; a test of the head's reopen path, never sent by itself) |
| head -> board | `@3B C <n> [div] [quality]` | a camera snapshot (1.4.0, a board with a CSI camera: `firmware/main/camcsi.c`): scaled down by div (1, 2 or 4) on the board's PPA, JPEG quality 1-100 (80) |
| board -> head | `@3B CH <n> <bytes> <crc32> <w> <h>` | the snapshot's header: its length, CRC-32 (hex, zlib's) and size; then `@3B CD <n> <base64>` lines of 3 KB in order and `@3B CE <n>` |
| board -> head | `@3B CX <n> <why>` | no snapshot: `nocam` (no camera found, even after a look on this request, or a board without one), `busy` (one under way, or an update), or the step that failed |
| head -> board | `@3B S <n> <div> <quality> <fps>` | a stream (1.4.0): frames as `CH`/`CD`/`CE <n>` one after another, at most fps a second, for 5 s from the last such line (the head repeats it every 2 s while its viewer watches); fps 0 stops it |
| head -> board | `@3B K <n> [<var> <val>\|save\|reset\|get]` | the camera's settings (1.4.0): changed, saved in the board's NVS, back to the defaults, or read |
| board -> head | `@3B KR <n> <JSON>` | the answer: the controls the camera's devices report (var, name, type, min, max, step, default, value) and the stream's size, fps and quality |
| board -> head | `@3B O <U\|B\|E> <ok or why>` | its answer to U and E, and to a B only when it stops on it. U: `busy` (a Wi-Fi upload under way, or the restart after one), `pending` (its own image not kept yet), `range`, `beginfail`; B: `syntax`, `gap` (a line lost), `b64`, `size`, `notimage`, `writefail`, `timeout` (no piece for 30 s); E: `noupd`, `marker` (built for another board), `short`, `endfail` (the image check failed), `bootfail` |

The board reads its USB Serial/JTAG FIFO directly, without the driver (with the driver installed, the log would block
whenever nobody reads the port, for example on a charger). On a UART board it installs the UART driver for the receive
side only. A line goes out in one `fwrite`, so no log line lands inside it.

Setting `pzlink` (`/api/config`, Settings > Puzzle > Pool through): 2 (default) uses a head whenever one is there and
turns the radio off meanwhile; 1 uses the head the same way and keeps Wi-Fi on; 0 uses it only while the board has no
Wi-Fi. So a board on 1.3.4 plugged into a head's hub moves to USB within ~10 s (the next hello) and back to its Wi-Fi
within 30 s of being unplugged. Behind a head a board is faster (its TLS handshakes run on the head). Boards updated
from an older firmware get 2 too (the field is new in their saved settings).

**Wi-Fi off behind a head (`pzlink` 2).** The radio goes off once the head has been up for 30 s and a request has come
back through it within the last 25 s. It comes on again when the head goes (no hello for 30 s), when the head asks for
it (`@3B W`), or when the setting changes. When requests through the head have failed for 60 s on end (`pzlink` 1 too),
the board carries them over its own Wi-Fi for 10 minutes and then tries the head again, so a head whose pool is away
neither stalls the search nor flaps the radio. Not turned off: a new image not yet kept (it must reach Wi-Fi first), a
board with no network saved (it keeps its set-up network), a board in the middle of an upload, and the P4 head itself.
A board always starts with Wi-Fi on. While the radio is off the head's hello keeps the board's clock (no NTP then).
The chip's RNG is not true random with the radio off, so a find's seal then draws from HMAC-SHA256 keyed by 32 bytes the
RNG gave just before the radio went off (from 1.4.0).
While it is off the board's page is not reachable: the head's Head card shows each board's Wi-Fi (off, or its address
as a link) with a *Wi-Fi 10 min* button (`POST /api/head/wifi?port=N[&s=600]` on the head), which is also the way to
update it. Tested 2026-12-19 with four boards: all off ~40 s after start, 0 failed requests, back on for exactly the
asked time, updated over Wi-Fi so asked for, off again after; three hub power cuts did not flap them (the link gap is
shorter than 30 s). With a head up,
the board neither waits for Wi-Fi nor restarts for the lack of it. Updates still need Wi-Fi: a new image is kept only
once it is on Wi-Fi (or the board has no network saved), never on the strength of a head, so an image with broken Wi-Fi
still goes back to the previous one. The link is in puzzle mode only: a board in mining mode does not listen for a head
(a find left from puzzle mode goes out over Wi-Fi). `/api/puzzle` has a `link` block (up, use, head, posts, failed).

**Updates through the head (1.3.6).** A board on 1.3.6 or later takes a new image over the link itself, so a board with
no radio (`wt0132-p4`) or with its Wi-Fi off is updated where it sits: the Head card's *update* button next to each
board (`POST /api/head/update?port=N`, the image as the body) on the P4, `update <port> <file>` in head.py. The board
writes it to its spare slot as it comes (the search goes on meanwhile), refuses an image not built for its board (the
`3BMINER_BOARD=` marker), a line lost on the way (each piece carries its offset) and an image that fails ESP-IDF's image
check (its SHA-256), then restarts into it; an image that does not start goes back to the previous one as with any
update. A new image is kept as before: on Wi-Fi within 5 min (so a board whose own network is out of reach cannot keep
one pushed through the head), and on a `wt0132-p4` once a head has said hello to it, else it goes back. Through the
P4 head a `wt0132-p4` image of 780 KB took ~21 s (2026-12-21, USB Serial/JTAG; the lean 1.3.7 image is 475 KB, `docs/boards.md`); behind a CP210x or CH34x at 115200 the
line is the limit, ~2 min a MB. Boards on 1.3.5 or older lack the receiver: they need one more update the old way (USB, or
Wi-Fi) first.

## The head on the P4 (`firmware/main/head.c`, Kconfig `PZ_HEAD`)

- The EXT board's right switch to the right ("hub"): the P4's USB 2.0 OTG port goes to its CH334 4-port hub.
- **Full Speed only.** The CH334 is a High Speed hub and the boards are Full Speed (USB 1.1). The USB host library has
  no transaction translator, so at High Speed every board behind the hub is refused. With `fsls_only` in
  `usb_host_install()` (esp-usb's USB Host library, below) the root port runs Full Speed only, also after every
  recovery, and the hub passes the boards on. 12 Mbit/s is plenty.
- **16 host channels**, one for each open pipe. USB Serial/JTAG boards are opened at their data interface (1) without
  the notification pipe (3 channels each). CH343 is opened as CDC-ACM (4). CP210x is opened by USB address with its
  UART switched on by two vendor requests (3), so two devkits on one hub both open. Four boards and the hub fit. A second hub
  behind the first will run out of channels.

**Which boards go on the hub.** Boards with USB Serial/JTAG (C3 SuperMini, XIAO C6, T-Display-S3) and boards with a
CP2102 or CH343 bridge (the devkits, the WROVER). **Boards behind a CH340 do not go on the hub**: the ESP32-CAM on its
ESP32-CAM-MB, and any devkit sold with a CH340. The CH34x driver opens only the first such device on the bus, not one
at a given USB address, so a second CH340 board would be left out. Such boards stay on their own Wi-Fi.
A device that cannot be a board by its descriptors (none of those chips and no CDC serial interface: a memory stick, a
keyboard, an FTDI chip) gets one log line and is left alone until it leaves the bus (from 1.4.0).
- Every 10 s the head sends a hello to each board, only while the head itself is on Wi-Fi: a head that lost its network
  stops saying hello, and within 30 s the boards use their own Wi-Fi. A request older than 25 s (the board gives up
  after 30 s) is answered 0 without being sent, so a slow pool does not leave the relay working through dead requests.
  The board's answer to the hello is shown only if it is a JSON object that parses.
- Each board's `@3B P` request goes to the relay task (one at a time,
  the P4's own pool URL: `pzurl` or puzzle.bumblebeam.org), and the answer is written back. All of them share one kept
  HTTPS connection. A TLS handshake for each request cost the P4 ~18% of a core with four boards (~100K instead of
  ~114K keys/s). A connection idle for 30 s is replaced, and a request that fails on a kept connection before its
  answer is tried once on a new one.
- `/api/head`: per hub port the USB id, the kind, the board's answer to the hello, its requests and failures, its last
  request and status, its keys/s from its last ping, and its last log line.
- The P4 searches while it is the head. Measured 2026-12-14 on IDF 5.5, 7-minute averages: ~114.6K keys/s without
  head mode, ~112.5K as the head of four boards.
- The boards are faster behind a head: their TLS handshakes (a new one for every ping, lease and report) run on the P4.
  WROVER and DevKitC-38 went from ~65.9K to ~68.7K keys/s, the C3 SuperMinis from ~20.5K to ~22.2K.
- A head that goes away: within 30 s the boards with Wi-Fi go back to it. Seen with the P4 on a build without head
  mode: four boards back on Wi-Fi, no slice lost.
- **A board or the whole hub losing power does not restart the head.** A gone board's port is closed from the head's
  own task (retried every second), not in the CDC driver's callback, and `usb_host_cdc_acm` is carried in
  `firmware/vendor` with its close and open made non-fatal (`firmware/vendor/README.md`; upstream's `ESP_ERROR_CHECK`
  aborted the P4, esp-usb PR #533 rewrites that path). Tested 2026-12-19 with four boards: one board unplugged 5x,
  the hub's power cut 3x and 5x (`POST /api/head/cycle`): no restart, the four boards back within ~1 s each time.
- **Power: a supply dip does restart the head.** Plugging a board with Wi-Fi (a WROVER, 1.3.4) into the hub of a P4
  fed from a computer's USB port restarted the P4 (2026-12-21): the plug-in dropped the whole hub, the board's Wi-Fi
  start ~1.5 s later dipped the supply again, the P4's SDIO link to its C6 timed out (`sdmmc_io ... 0x107`,
  `H_SDIO_DRV: Unrecoverable host sdio state`) and ESP-Hosted restarted the P4 (`SW_CPU_RESET`, no restart reason
  of ours). Back in ~5 s, the boards with it. Not a firmware fault: without the restart the head's Wi-Fi would stay
  dead. Feed the P4 and its hub from a 5 V supply of 2-3 A, not a computer's port (0.5-0.9 A), or give boards with
  Wi-Fi their own power; the no-radio `wt0132-p4` boards on the same hub did not do it.
- `POST /api/head/reset?port=N` (1.4.0): the board on hub port N reset into its app, with the modem lines as esptool's
  hard reset (RTS on with DTR off for 0.2 s, then both off, so IO0 is not held low and it boots its firmware, not the
  download mode). USB Serial/JTAG boards (S3, C3, C6, P4) get the CDC SET_CONTROL_LINE_STATE request on interface 0
  and reset in the peripheral's own logic, so a hung firmware is reset too; a CP210x gets SET_MHS, CH34x/CH343 the CDC
  driver's call (their auto-reset transistors pull EN). Refused while an update is pushed to it. The board's row has
  *Reset board*.
- Silence watch (1.4.0): a port that is open but whose board has sent nothing for 90 s (since it was opened, or since
  it last sent anything) gets, once each and logged: `@3B X` (a reattach); 60 s later, still nothing since, a reset;
  then at most one reset every 10 min for that port, the wait doubling to 1 h, back to 10 min after an hour heard.
  Silence counts only while the head sends its hellos (its Wi-Fi up): with none a board has nothing to answer. Never
  during an update, a log dump or a camera fetch or stream, and only for a device that answered the hello on that hub
  port, now or before: its vid:pid is kept in the head's NVS, so a board gone mute is still known after a restart of
  the head. That is the kind of device, not the one (every chip's USB Serial/JTAG is 303a:1001): another ESP32 with
  other firmware on such a port would be treated as a board. Behind a second hub two devices on the same port number
  share that record, and their slots may swap after a hub restart (the USB host names only the port). Seen 2026-12-23: a `wt0132-p4` that still took the
  head's lines (a reattach worked) but sent nothing at all, not even its log, through a hub power cycle.
- `POST /api/head/cycle`: the hub's power off for 1 s and on (a restart of the hub, and the test for the paths above).
- `POST /api/head/wifi?port=N[&s=600]`: the board on hub port N turns its Wi-Fi on for s seconds (10 min by default);
  with `&x=1` it leaves the USB bus and comes back instead (`@3B X`).
- `GET /api/head/log?port=N`: the log ring of the board on hub port N, as text (LAN pages only; at most 48 KB, the
  fetch ends 3 s after the last line or after 30 s in all). The Head card's *log* button opens it.
- `GET /api/head/camera?port=N[&size=full|half|quarter][&q=80]`: a JPEG snapshot from the camera of the board on hub
  port N (1.4.0; a `wt0132-p4` with an SC2336 module in its CSI connector), `X-Snapshot: <w>x<h>, <ms>` in the
  headers. LAN pages only, one at a time; ends 4 s after the board last sent anything or after 20 s in all. Errors as
  JSON: 404 no board / no camera on it, 503 busy, 504 no answer (a board from before 1.4.0 knows no `C`), 502 a frame
  that came in damaged (length or CRC). The board's *Camera* page has it. During a stream the snapshot is the stream's next frame (its size and quality).
- `GET :81/api/head/stream?port=N[&size=full|half|quarter][&q=70][&fps=5]`: live MJPEG (`multipart/x-mixed-replace`,
  each part with `X-Frame: <n> <w>x<h>`) from that camera, viewable in a browser; `/api/head/stream` on port 80
  redirects there. Its own server on port 81 and each stream in a task of its own (an async request), so a stream
  holds neither the page and API nor the boards' relay. One viewer a port (a second one: 503); the stream ends when
  the viewer goes, the board 5 s later at the latest. Defaults: half size (960x540), quality 70, at most 5 fps
  (~35 KB a frame, ~1.4 Mbit/s). Measured with `fps=30`: full ~3.2 fps (~3.3 Mbit/s, the USB link's limit),
  half ~7.5 fps, quarter ~10 fps. Without `size`, `q` or `fps` the board's saved settings apply (below), and a
  change to them reaches a running stream within 2 s.
- `GET /api/head/camera/control?port=N[&var=<name>&val=<n>]`: that camera's settings as JSON. The controls are the
  ones its devices report (`VIDIOC_QUERY_EXT_CTRL` on the CSI device for the sensor: flips, exposure, AE target; on
  the ISP device: brightness, contrast, saturation, hue), integers and switches only, plus `auto_exposure` (Espressif's
  AE/AGC; off for a manual exposure) and the stream's `size` (1, 2, 4), `fps` and `quality`. `var=save` keeps them in
  the board's NVS (they come back at its next start), `var=reset` goes back to the defaults. The board puts them into
  the devices each time its camera starts. 404 without a camera, 400 for a value out of range.
- The board looks for its camera at start, and after that only when asked: a snapshot, a stream or the settings
  asked while it knows none make it look first (at most every 10 s), then answer `nocam` only if there is still none.
  One pulled out is let go on its next use, when the stream will not start or a frame does not come (two missed chip-id
  reads). Nothing is looked for while idle: a MIPI-CSI cable is plugged in with the power off. Its hello's `"cam"`
  follows. The page shows *Camera* only for a board whose hello says `"cam":true`, so a camera found by a look on
  request is one asked for through the API (`/api/head/camera`, `/api/head/camera/control`); a restart finds it too.
- The page (Dashboard, Head card): a row a board with its status (port, board, firmware, keys/s, requests, failed,
  last); a click opens it: USB, Wi-Fi and the last log line, and its actions: *Log*, *Update*, *Wi-Fi 10 min* (a board
  with a radio, off for the head), *Reattach USB*, and *Camera* only for a board whose camera was found. *Camera*
  opens `/cameras?port=N`: that board's live view, a snapshot, and its settings; a camera that goes away ends the
  view with a word.

The P4 builds with **ESP-IDF 5.5.7** (external hubs came in 5.5): `firmware/boards/p4-mini/idf` names it, and
`tools/build.sh p4-mini` uses `~/esp/esp-idf-v5.5.7`, builds from a copy of `firmware/` in `build/p4-mini-src` and keeps
that board's component lock in its folder. The other boards stay on 5.3.2. The USB Host library is esp-usb's
`espressif/usb` (^1.7.0) in place of the one bundled with 5.5 (allowed from 5.5.3): it has `fsls_only` (with 5.5.7's
USB-DWC HAL) and the fix for a hub gone mid-transfer (an assert in `ext_hub.c` `device_release()` on 5.5.6's bundled
copy restarted the P4). 5.5 points:
- The P4 Mini is chip revision v1.3: `CONFIG_ESP32P4_SELECTS_REV_LESS_V3` (5.5 builds for v3.x otherwise).
- At -O2, GCC inlines 5.5's IRAM clock switch (`esp_clk_cpu_freq_set_config_isolated`) into `esp_clk_init`, which
  runs from flash. The board then dies at start ("Cache error" right after the PSRAM test). `firmware/CMakeLists.txt`
  builds that one file with `-fno-inline`.
- 5.5's bootloader is 16 bytes too big at the full log level (warnings only). The board runs fine with the 5.3.2
  bootloader too.

## The head on a computer

`python tools/head.py COM6 [COM7 ...] [--url https://puzzle.bumblebeam.org] [--quiet]` (pyserial). The ports are opened
with DTR and RTS low, so a devkit is not reset. The board's log is printed along with each request it makes. A board on
`pzlink` 2 turns its Wi-Fi off behind it too: type `wifi [seconds] [port]` and Enter (600 s and all ports by default,
`wifi 0` ends it) to have it on for the board's page and its updates. `update <port> <image.bin>` sends a board on
1.3.6 or later a new image over the link.

## Test

`tools/usbscan` is a separate IDF 5.5.6 image (still the manual HCFG.FSLSSupp write) that lists what sits on the P4's hub and prints the boards' logs. It was
step 1 and is kept for checking a new hub or board.
