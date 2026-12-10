# BumbleBeam

An open-source ecosystem around [Beam](https://github.com/BeamMW/beam) (BEAM) and Bitcoin (BTC):
pools, explorers, wallets, miners, games and tools. Everything here is public and Apache-2.0, and every live
site runs from images CI builds out of this repository.

| Site | What it is | Code |
|---|---|---|
| [puzzle.bumblebeam.org](https://puzzle.bumblebeam.org) | The Bitcoin puzzle (the 1000 BTC puzzle of 2015) live from our own Bitcoin node, and an open pool that searches the easiest open puzzle (#71 now) in visitors' browsers on WebGPU: no install, the finder gets 6 of its 7.1 BTC, every served file checkable against this repository on [/verify](https://puzzle.bumblebeam.org/verify) | [`bitcoin/puzzle`](bitcoin/puzzle) |
| [pool.bumblebeam.org](https://pool.bumblebeam.org) | Beam mining pool: PPLNS and solo, 0.5% fee, every share checked by our own BeamHash III oracle | [`beam/pool`](beam/pool) |
| [explorer.bumblebeam.org](https://explorer.bumblebeam.org) | Beam block explorer on our own node, with a JSON API and an MCP server for agents | [`beam/explorer`](beam/explorer) |
| [bumblebeam.org/research/beam-hf6](https://bumblebeam.org/research/beam-hf6/) | The pre-HF6 bulletproof bug in Beam and a scan of the whole chain for traces of it (none found) | [`beam/research/bpscan`](beam/research/bpscan) |

| Direction | What is in it |
|---|---|
| [`beam/`](beam) | The pool (stratum + app, PPLNS and solo), the BeamHash III oracle and its test vectors, the explorer with its JSON API and MCP server, BumbleBeam Wallet (Chrome extension for Beam and Ethereum with the BEAM ⇄ WBEAM bridge), the CPU miner and the desktop apps, research (bpscan, payouts in the coinbase, header dumps, BeamHash III) |
| [`bitcoin/`](bitcoin) | [Puzzle](bitcoin/puzzle): the puzzle site and its WebGPU pool (secp256k1, SHA-256 and RIPEMD-160 in WGSL compute shaders), API and MCP server. [bbsearch](bitcoin/bbsearch): the puzzle pool's native client for NVIDIA cards (Windows, Linux, HiveOS rigs) and Apple silicon Macs (Metal). [3BMiner](bitcoin/3bminer): open ESP32 firmware that mines Bitcoin solo on the chip's SHA-256 engine, one source for seven boards (ESP32, S3, C3, C6, P4) |
| [`rig/`](rig) | [thermo](rig/thermo): every temperature, fan and voltage of a mining box, GPU fan curves, alerts |
| [`hive/`](hive) | Planned, shared by all directions: accounts, a ledger of what each miner put in, payouts, a lottery and a game |

## Layout

```
beam/       the Beam direction: oracle, vectors, pool, explorer (+ api), wallet, miner, research
bitcoin/    the Bitcoin direction: puzzle, bbsearch, 3bminer
rig/        tools for the mining box, any coin: thermo
hive/       shared services across directions (planned)
ui/         the one design library for every site: tokens, components, charts, showcase
deploy/     the Docker compose file, the images' build contexts, the wallet's WebSocket door on Cloudflare (wsb)
skills/     agent skills for the explorer, pool and puzzle APIs
brand/      the logo, banners and their generators
docs/       ecosystem-wide todo
```

Each product keeps its own README, CHANGELOG and release tags (`miner-v*`, `3bminer-v*`, `bbsearch-v*`), and CI
builds only the folder that changed: `puzzle.yml`, `pool.yml`, `explorer.yml`, `oracle.yml`, `miner.yml`,
`desktop.yml`, `bbsearch.yml`, and `images.yml` for the infrastructure images. Every image gets a signed build record
(`gh attestation verify oci://ghcr.io/profinch/<image>:<tag> --owner profinch`). The root `CMakeLists.txt`
builds the oracle (`cmake -S . -B build -G Ninja && cmake --build build && ctest --test-dir build`).

## For agents

| Site | MCP server | Skill |
|---|---|---|
| Puzzle | `https://puzzle.bumblebeam.org/mcp` | [`skills/bumblebeam-puzzle`](skills/bumblebeam-puzzle/SKILL.md) |
| Pool | `https://pool.bumblebeam.org/mcp` | [`skills/bumblebeam-pool`](skills/bumblebeam-pool/SKILL.md) |
| Explorer | `https://explorer.bumblebeam.org/mcp` | [`skills/bumblebeam-explorer`](skills/bumblebeam-explorer/SKILL.md) |

```sh
claude mcp add --transport http bumblebeam-puzzle https://puzzle.bumblebeam.org/mcp
```

The production setup (servers, site configs, firewall, runbook) is kept outside this repository.
Support: [support@bumblebeam.org](mailto:support@bumblebeam.org).

## License

[Apache-2.0](LICENSE), the same license as the Beam core, whose code `beam/oracle/third_party/beam`
reuses unchanged.
