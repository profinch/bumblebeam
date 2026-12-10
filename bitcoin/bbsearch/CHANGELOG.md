# bbsearch: changes

bbsearch is the native client of the BumbleBeam puzzle pool (puzzle.bumblebeam.org) for NVIDIA cards: one program for
Linux and Windows, tags `bbsearch-vX.Y.Z`. How it works and how it is built: [README.md](README.md).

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
