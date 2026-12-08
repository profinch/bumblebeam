# 3BMiner history

Every image that ran on a board, when, how it got there and what it measured. What changed in each version is in
[CHANGELOG.md](CHANGELOG.md). The code of 0.2.0-0.5.6 (still called esp32miner, before this repository) is in git as dated
commits with tags `3bminer-v0.2.0` ... `3bminer-v0.5.6`, joined to main in a merge (`git log --full-history -- 3bminer`, or
the tags on GitHub); their images are not kept. From 0.6.0 on `tools/build.sh` puts the images in `dist/`.

## Versions

| Version | Date (UTC) | Image | Kernel, cycles/nonce | Hashrate (devkit) | Notes |
|---|---|---|---|---|---|
| 0.2.0 | 2026-10-27 | 873,888 B | 270 | 885 + 30 = 915 KH/s | first release as esp32miner; 8 h next to NMMiner: 0.84-0.88 of it, rejects 1.4% |
| 0.3.0 | 2026-10-27 | 876,848 B | 270 | 915 KH/s | share path fixed (exact mask, 20 ms poll, old jobs, reject reasons) |
| 0.3.1-0.3.2 | 2026-10-27 | | 270-283 | | on-board bench, per-stage waits, reset reason (dev builds) |
| 0.4.0 | 2026-10-27 | 878,736 B | 260 | 925 + 30 = 955 KH/s | per-stage waits 30/36/23/6/7 |
| 0.4.1-0.4.4 | 2026-10-27 | | | | kernel variants, socket limit, interrupt watchdog, bench bail-out (dev builds) |
| 0.5.0 | 2026-10-27 | 880,976 B | 253 | 951 + 29 = 980 KH/s | kernel hwmine_k6 (START after 6 words, deferred hit test) |
| 0.5.2 | 2026-10-27 | 881,440 B | 252 | 952 + 29 = 981 KH/s | 7.6 h next to NMMiner: device 982 vs 1036 KH/s, pool 1002 vs 999, rejects 0.95% vs 1.34% |
| 0.5.3 | 2026-10-28 | 881,504 B | 251 | 981 KH/s | rejects sorted by stratum code |
| 0.5.4-0.5.6 | 2026-10-28 | 883,840-884,976 B | 251 | 981 KH/s | network difficulty, gzipped pool-style page, the pool's logo and favicon |
| 0.6.0 | 2026-10-28 | devkit 886,384 B, esp32cam 1,036,976 B | 251 | devkit 981 KH/s; ESP32-CAM 981 idle, 946 streaming VGA | renamed 3BMiner, BumbleBeam repo, builds per board, ESP32-CAM; 5.4 h three-way run below |
| 0.7.0 | 2026-10-28 | see the flash log | 251 | 951 + 31 = 983 KH/s on both boards | developed as 0.6.1: history, solo detection, NTP and time zone, web-next as the page, code audit, best ever in NVS, camera stream 32 KB TCP buffer, microSD, audit 2 (LAN-only access, health checks, background swarm search), own SHA-256d software hasher |
| 0.8.0 | 2026-10-28 | devkit 883,472 B, esp32cam 1,091,952 B | 246-247 | 970 + 31 = ~1002 KH/s on both boards | engine waits 24/35/22/4/8, Scan network run by the board, Forget on the board, KH/s up to 10 MH/s |
| 0.9.0 | 2026-10-29 | devkit 884,640 B, esp32cam 1,093,152 B | 246-248 | 971 + 32 = ~1003 KH/s on both boards | best difficulty on high-difficulty pools (candidates down to 0.001), share wait on the dashboard, connectedAgo/shareAgo, page reloads after a restart |
| 0.10.0 | 2026-10-29 | devkit 887,312 B, esp32cam 1,095,808 B | 246-248 | ~1003 KH/s on both boards | hashrate by accepted shares, uptimeEver across restarts, dashboard and swarm polish (two-line values, tips), Firmware page in two columns with Supported boards, mining switch |
| 0.10.1 | 2026-10-29 | devkit 888,544 B, esp32cam 1,097,056 B | 246-249 | ~1002 KH/s on both boards | dashboard, settings, swarm and firmware page polish (copy buttons, stratum+tcp:// addresses, by-shares line kept in place) |
| 1.0.1 | 2026-12-01 | devkit 992,592 B, esp32cam 1,192,656 B | 246-249 | ~1003 KH/s (devkit; TLS to the pool: unchanged) | the audit's fixes, settings blob, fallback pool, TLS, LED, log; 1.0.0 was a test build of the same day; ESP32-CAM on 1.0.1 since 2026-12-02 |

## Boards

| Board | Address | Flash backup |
|---|---|---|
| ESP32-WROOM-32 devkit (CP2102, COM6) | 192.168.0.21 | NerdMiner V1.8.3 image, `backup-full-4MB.bin` |
| AI-Thinker ESP32-CAM on ESP32-CAM-MB (CH340, COM7) | 192.168.0.22 | CameraWebServer (arduino-esp32 3.3.6), `original-full-4MB.bin` |

## Flash log

| When (UTC) | Board | Image | How |
|---|---|---|---|
| 2026-10-27 | devkit | 0.2.0 .. 0.5.2 | USB first, then OTA for each step |
| 2026-10-28 07:38 | devkit | 0.5.3 | OTA |
| 2026-10-28 08:18-08:20 | devkit | 0.5.4, 0.5.5, 0.5.6 | OTA (0.5.6 runs since) |
| 2026-10-28 10:58 | ESP32-CAM | 0.6.0 (esp32miner name, camera only) | USB, after the full backup |
| 2026-10-28 11:12-11:43 | ESP32-CAM | 0.6.0 (3BMiner) builds | USB and OTA while fixing OTA and internal RAM |
| 2026-10-28 11:43 | ESP32-CAM | 0.6.0, mining switched on | USB, then `POST /api/config {"mining":true}` |
| 2026-10-28 11:58 | devkit | 0.6.0 (3BMiner, from c2a1804) | OTA from 0.5.6; 981 KH/s, 251 cycles/nonce |
| 2026-10-28 17:29 | devkit | 0.6.1 (audit, web-next as the page), 894,752 B | OTA from 0.6.0; 981 KH/s, bench 251.7 cycles/nonce 0 bad in 1M, shares accepted, all pages without JS errors |
| 2026-10-28 17:47 | ESP32-CAM | 0.6.1 (audit, web-next) | OTA from 0.6.0; 5 NVS writes during a VGA stream: stream kept running, no restart |
| 2026-10-28 18:0x | ESP32-CAM | 0.6.1 builds | two OTA uploads with the camera running hung (camera stopped, image not written, no restart), the retries with the camera already stopped went through; since then a failed OTA restarts a camera board and OTA erases as it writes, later uploads with the camera running all passed |
| 2026-10-28 18:20-18:33 | ESP32-CAM | 0.6.1, TCP send buffer 32 KB / 64 KB | OTA; stream 1280x720 q4 3.9 -> 6.3 fps, 400x296 q4 21 -> 42 fps (first noted as UXGA and VGA: framesize 13 and 8 are HD and CIF); mining off measured no faster; 64 KB same as 32 KB |
| 2026-10-28 18:39-18:43 | ESP32-CAM | 0.6.1 with microSD | OTA; SanDisk 8 GB (SA08G) formatted FAT from the page in 5 s, photos written |
| 2026-10-28 18:44-19:23 | devkit, ESP32-CAM | 0.6.1 final page (loader fix) | OTA; both mining, best ever kept across the updates |
| 2026-10-28 19:30-21:54 | devkit, ESP32-CAM | 0.6.1 builds: audit 2, swarm search, own hasher | OTA; the camera "hangs" were it joining the other access point (empty AP lock); hasher 5-9 -> 31 KH/s |
| 2026-10-28 21:59 | devkit, ESP32-CAM | 0.7.0, devkit 881,792 B, esp32cam 1,090,272 B | OTA; 983 KH/s on both, shares accepted |
| 2026-10-28 22:15-22:24 | devkit, ESP32-CAM | 0.7.1 (dev), engine waits 24/35/22/4/8 | OTA; devkit 1003 KH/s (971 + 32), 246 cycles/nonce |
| 2026-10-28 23:14 | devkit, ESP32-CAM | 0.8.0 (dev; 0.7.1 renamed), board-side subnet scan | OTA; 192.168.0.0 scanned by the camera in 31 s, NMMiner found on the first pass |
| 2026-10-29 07:53-07:57 | devkit, ESP32-CAM | 0.8.0 + unreleased (difficulty-0.001 candidates, share wait on the dashboard), on public-pool.io:21496 | OTA; pool difficulty 1, best difficulty moving (0.05-0.08 in 2 min), 246-248 cycles/nonce, 1003 KH/s |
| 2026-10-29 09:00 | devkit, ESP32-CAM | 0.9.0 | OTA; then pool.nerdminers.org (ckpool) for the next run: it answers 3BMiner's subscribe with "Only allowed user agents may subscribe" and closes (a user-agent allow-list set by its operator; NMMiner got in), so the run went to solobtc.nmminer.com instead; workers now devkit / devcam / nmminer |
| 2026-10-29 17:09-17:11 | devkit, ESP32-CAM | 0.10.0 | OTA after the 2026-10-29 solobtc run; uptimeEver 72,054 s (all-time), 248 cycles/nonce; then pool.solomining.de:3333 (public-pool fork): our boards in, NMMiner dropped at subscribe like on public-pool.io (it went back to solobtc); a run started like that was stopped |
| 2026-10-29 18:55-19:39 | devkit, ESP32-CAM | 0.10.1 | OTA (last build 19:39), on solobtc; copy buttons tested on the board's own plain-http page (not a secure context, the execCommand fallback copied the host and the address) |
| 2026-12-01 12:00 | devkit | 1.0.0 test build | USB (the 1.0 bootloader with rollback, partition table, otadata, app; the 0.10.1 settings kept) |
| 2026-12-01 12:05-12:31 | devkit | 1.0.0, then 1.0.1 test builds | OTA; one rollback to 1.0.0 seen and fixed (settings saved before the new image was kept) |
| 2026-12-02 17:48 | ESP32-CAM | 1.0.1 (after 27.6 h of the devkit on it: no restart, 0.75% stale rejects, heap flat) | USB (the 1.0 bootloader with rollback, partition table, otadata, app; the 0.10.1 settings kept); boardtest 34/34, first share in 43 s, camera answers |
| 2026-12-02 19:20 | T-Display-S3 | 1.0.1 + the S3 board profile (software hasher on both cores) | USB (erased; the maker's factory demo kept as a local flash copy; Wi-Fi and pool settings written as an NVS image); boardtest 34/34, ~23 + 22 KH/s, 10,276 cycles a software hash |
| 2026-12-02 20:03-20:53 | T-Display-S3 | 1.0.1 + the S3 engine (hwsha.c) and the screen | OTA; engine 270 -> 324 (pipelined) -> 335 KH/s (first block polled, the second covered by the next block's writes; fixed waits tried and dropped: the H writes drain late), + 33 software = 368 KH/s with the screen on; one rollback seen working (a build whose web server stack was cut by an edit never answered and went back) |
| 2026-12-07 10:50-11:30 | T-Display-S3 | 1.0.1 + the S3 engine loop as single register accesses, the software hasher in IRAM | OTA (probe builds, two rolled back by themselves: an interrupt watchdog in a probe); engine 719 -> 690 cycles a nonce = 347 KH/s, software 7,080 -> 6,850 cycles a hash = 33.5 KH/s, ~380 KH/s with the screen on; 16M nonces of 8-bit hits against the software hasher: 65,958 each, 0 missed, 0 wrong; boardtest 34/34; DMA mode (1035 cycles) and polling H0 (wrong hits) dropped |
| 2026-12-07 11:55-13:35 | T-Display-S3 | 1.0.1 + the S3 engine loop in Xtensa with PIE (hwsha_s3.S), the software hasher as generated Xtensa (sha_s3.S) | OTA (probe builds; three rolled back by themselves: the first sha_s3.S wrote into its frame's top 32 bytes, the window spill area of its callers, which crashed after a return, fixed by a larger frame; one task watchdog reset in a validation probe); engine 690 -> 663 cycles a nonce = 361 KH/s, software ~6,900 -> ~5,400 cycles a hash = 44 KH/s, ~405-406 KH/s with the screen on (frames 7 ms drawn, 12 ms sent); 16M nonces of 8-bit hits against the software hasher: 64,970 each, 0 missed, 0 wrong; sha256d_h7 against job_hash over 1M nonces: 0 differ; boardtest 34/34; 15 min live: shares accepted, 0 rejected, candDropped 0; dropped: the loop in Xtensa without PIE (694), copy orders and no-memw variants (667-678) |
| 2026-12-07 14:30-15:40 | C3 SuperMini | 1.0.1 + the C3 board profile and engine (hwsha.c, loop in C) | USB (flash blank but a factory test pattern, kept as a local flash copy; bootloader, partition table, otadata, app and an NVS image with Wi-Fi and pool settings, then probe builds over USB); first run: self-test OK at 387 cycles a nonce but ~205 KH/s live (the hasher at the idle priority took turns with the idle task) -> one priority up: ~413; measured a SHA register store 7.95 cycles, a load 7.34, a block ~66 from its CONTINUE store (64 wrong); loop rotated and copy loads one ahead 368, block 1 timed by the cycle counter (70) ~350 = ~455 KH/s, ~451-454 live; 16M nonces of 8-bit hits against the host reference: 65,571 each, sum and order hash the same, 0 wrong (355.5 cycles a nonce with Wi-Fi up); boardtest 38/38; 16 min live: 102 shares accepted, 0 rejected, candDropped 0, the page answering in 15-20 ms; the final build (same loop) again: boardtest 38/38, 19 min live, 123 accepted, 0 rejected, ~453 KH/s, avg1hKhs 448 with the boot in it, heap flat; polling block 1 kept as the safe mode |
| 2026-12-07 16:10-17:20 | C3 SuperMini | 1.0.1 + the radio capped at 8.5 dBm, OTA idle timeout and mining paused during uploads, 4096-nonce chunks | found off the network (auth expired over and over at 20 dBm, also after a reset); USB once (otadata, app), then connected in 0.5 s at -43 dBm; OTA: 6 uploads in a row over Wi-Fi, ~8.6 s each, each booting on the other slot; a stalled upload ended with 408 after 15 s, mining on; an image reset before it confirmed itself rolled back to the previous one; an upload in a new image's first seconds gets 503; boardtest --ota 36/36; 22 min live: 185 accepted, 0 rejected, ~452 KH/s; the final image by OTA: 22 min, 203 accepted, 1 rejected (Job not found: a share sent 2.0 s before the new block's clean notify, answered 2.9 s later; the ESP32-CAM got one in the same minute), 453 KH/s, RSSI -47..-60 |
| 2026-12-07 22:40-23:58 | devkit, ESP32-CAM, C3 SuperMini | 1.0.1 + the OTA audit (955d007): kept once on the network, 503 for a second upload, 64 KB pre-erase, 32 RX buffers on the camera board | OTA only, mining on: per board 3 baseline uploads (HEAD fbab51a: devkit 22 s, ESP32-CAM 40 s, C3 7.6 s), then 2 rounds of 13 checks (uploads in a row, two at once, killed midway, stalled, another board's image, random bytes, bytes behind an image header, cut and damaged images) and the page in headless Chromium: all passed; uploads devkit 11-12 s, ESP32-CAM 16.5 s, C3 4.6 s, back in 4-7 s, confirmed 2-6 s later; the camera board's two-at-once case stalled into a 408 with 16 RX buffers, passed 4 of 4 with 32; the T-Display-S3 was busy and only built |
| 2026-12-08 12:25-13:25 | XIAO ESP32-C6 | 1.0.1 + the xiao-c6 board profile (the C3's engine loop, RF switch, chip temperature) | USB once, in download mode (the maker's Arduino demo kept as a local flash copy; bootloader, partition table, NVS with Wi-Fi and pool settings, otadata, a probe build), behind a cheap USB 2.0 hub the board kept dropping off the bus, straight into the laptop it flashed at once; esptool's reset over USB left it in the ROM loader, a replug started it. Then OTA only, on a guest network: probe builds measured a SHA register store 27-30 cycles, a load 28 (the C3: ~8), block 1 done 72 cycles after CONTINUE, START to idle 66; the DMA mode right but 383 cycles a block, the AHB divider at 2 no effect, the software hasher 7123 cycles a hash; the loop ~961 cycles a nonce, ~166 KH/s, ~165 live; 16M nonces of 8-bit hits against the host reference: 64,920 each, same order, 0 wrong; boardtest 38/38; 3 uploads in a row ~8 s each, kept ~11 s later; a stalled upload 408 after 15 s, mining on; the rate the same with the USB port held open or not; 15 min live: 114 accepted, 3 rejected (Job not found around two new blocks), RSSI -55..-72 at 20 dBm, chip 32-34 C ; the green LED on GPIO15 seen blinking by eye on accepted shares and on find-me |
| 2026-12-08 14:00-14:10 | XIAO ESP32-C6 | 1.0.1 + a probe build: can software SHA rounds fill the engine loop's bus time? | OTA; per iteration: a SHA register store 28 cycles, 20 ALU ops 22, a store and 20 ALU ops 48, a store and 40 ALU ops 68, 8 RAM loads 18, a store and 8 RAM loads 44, a store and 4 RAM stores 32, a SHA load and 20 ALU ops 48: every register access stalls the core for its whole cost, nothing overlaps, so weaving software rounds in would only add their own cycles; dropped, the loop unchanged (~965 cycles a nonce, ~165 KH/s before and after); the final image back by OTA |


## Comparisons

| Run | Window (UTC) | Miners | Result |
|---|---|---|---|
| run7-v0.6.0-three-miners-partial | 2026-10-28 12:00-17:25, 5.4 h (stopped early for the 0.6.1 test) | NMMiner v2.0.04, devkit 0.6.0, ESP32-CAM 0.6.0 | device 1036 / 981.5 / 980.8 KH/s, pool 1029 / 1005 / 996 KH/s, accepted 2057 / 1966 / 1972, rejects 1.34% / 1.16% / 1.45%, no restarts;  |
| run8-v0.8.0-solobtc (not counted: NMMiner gone after 2.7 h) | 2026-10-28 23:23 - 10-29 07:22, 8 h | NMMiner v2.0.04, devkit 0.8.0, ESP32-CAM 0.8.0 | device 1036 / 1002.9 / 1002.6 KH/s (engine 970.9 + software 31.9 on both boards), pool 1037 / 992 / 1014 KH/s, rejects 1.06% / 1.03% / 1.00%, no restarts, heap flat; NMMiner off the network from 02:04 (2.7 h in), over its 2.7 h: pool 1054 / 956 / 1016, accepted 1121 / 1090 / 1133;  |
| 2026-10-29-solobtc-0.9.0 | 2026-10-29 09:08-17:08, 8 h, 481 samples each | NMMiner v2.0.04, devkit 0.9.0, ESP32-CAM 0.9.0 | device 1035.2 / 1002.5 / 1002.6 KH/s (engine 970.7-970.8 + software 31.7-31.8), pool 989 / 1021 / 1014 KH/s, accepted 3301 / 3033 / 3013, rejects 1.14% / 0.23% / 0.46%, best 31.78 / 10.53 / 6.39, no restarts, all answering all run (NMMiner at 192.168.0.23), heap flat; the pool's vardiff gave our boards 0.0039 at times (fewer, heavier shares); `bench/2026-10-29-solobtc-0.9.0` |
