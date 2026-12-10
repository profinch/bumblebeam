# BumbleBeam · Bitcoin

The Bitcoin direction of [BumbleBeam](../README.md).

| Part | What it is | Status |
|---|---|---|
| [`bbsearch/`](bbsearch) | bbsearch: the puzzle pool's native client for NVIDIA cards, one program for Windows and Linux and a HiveOS custom miner, and for Apple silicon Macs (Metal); ~2.2 G keys/s on an RTX 3090, ~0.39 on an M5 Pro, power 10-100%, every hit re-derived on the host, finds sealed for the pool. Releases tagged `bbsearch-v*` | see its [CHANGELOG](bbsearch/CHANGELOG.md) |
| [`puzzle/`](puzzle) | [puzzle.bumblebeam.org](https://puzzle.bumblebeam.org): the Bitcoin puzzle live from our own node (all 160, the radar of solves, spends and exposed keys, the odds calculator), lessons that solve small puzzles in the browser, and a pool that searches the easiest open puzzle (#71) on WebGPU in visitors' browsers: pieces of 2^33 keys with hidden check keys, a find sealed for the server and claimed through MARA Slipstream, `/proof` and `/verify`. Public benchmark, JSON API, MCP server | live |
| [`3bminer/`](3bminer) | 3BMiner: open firmware for ESP32 boards that mines Bitcoin solo on the chip's SHA-256 engine (~1 MH/s on an ESP32-WROOM-32, NMMiner-compatible API) and keeps the board's own job, such as the ESP32-CAM's camera. One source, a build per board (seven: ESP32, S3, C3, C6, P4); releases tagged `3bminer-v*` | 1.2.0, see its [CHANGELOG](3bminer/CHANGELOG.md) |
