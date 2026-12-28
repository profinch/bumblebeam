# BumbleBeam Puzzle: HTTP API and MCP server

The public, read-only API of [puzzle.bumblebeam.org](https://puzzle.bumblebeam.org): the Bitcoin puzzle (the 1000 BTC puzzle of 2015) read live from a Bitcoin node, and the pool that searches the easiest open puzzle on its searchers' devices (browsers and the native client). Base URL `https://puzzle.bumblebeam.org`, plain JSON, no key, `Access-Control-Allow-Origin: *`, about 10 requests a second per client network. Each answer is cached for the seconds given (`Cache-Control: public, max-age`): polling faster gains nothing.

The same as JSON: [`/api/`](https://puzzle.bumblebeam.org/api/), as OpenAPI 3.1: [`/api/openapi.json`](https://puzzle.bumblebeam.org/api/openapi.json). For agents: the MCP server below, [`/llms.txt`](https://puzzle.bumblebeam.org/llms.txt) and the skill in [`skills/bumblebeam-puzzle`](../../skills/bumblebeam-puzzle/SKILL.md). This file is written by `tools/apidoc.js` from [`web/apicat.js`](web/apicat.js).

## Puzzles

The puzzle, live from a Bitcoin node.

| Endpoint | What | Fields | Cache |
|---|---|---|---|
| `GET /api/puzzles` | All 160 puzzles, live from a Bitcoin node ([try](https://puzzle.bumblebeam.org/api/puzzles)) | `updated`, `tip` (block height), `btc_usd`, `target` (the pool's puzzle), `open`, `open_btc`, `solved`, `unread` (addresses not read yet), `puzzles[]`: `n`, `address`, `range` {from, to}, `balance` (BTC), `status` (open or solved), `solved` {time, txid, height, amount}, `exposed` (public key on the chain), `claiming` (a spend waiting in the mempool), `unread` | 20 s |
| `GET /api/puzzles/{n}` | One puzzle, with every transaction of its address. `n`: the puzzle's number, 1 to 160 ([try](https://puzzle.bumblebeam.org/api/puzzles/71)) | the same as one entry of `/api/puzzles`, and `history[]`: `txid`, `time`, `height`, `in`, `out` (BTC), `note` (a knock's approved note) | 20 s |
| `GET /api/puzzles/{n}/utxos` | The unspent outputs of a puzzle's address (asks the node each time). `n`: the puzzle's number, 1 to 160 ([try](https://puzzle.bumblebeam.org/api/puzzles/71/utxos)) | `address`, `utxos[]`: `txid`, `vout`, `value` (sats), `confirmed` | 10 s |
| `GET /api/events` | The radar: the last 100 solves, spends waiting in the mempool, public keys revealed, top-ups ([try](https://puzzle.bumblebeam.org/api/events)) | `events[]`: `time`, `kind` (solved, claiming, exposed, topup, target), `n`, and what the kind adds (`txid`, `delta`, `from`, `to`) | 20 s |
| `GET /api/knocks?offset=&limit=` | Knocks: small payments into open puzzle addresses, with the notes approved to show. `offset`: skip this many, newest first (default 0); `limit`: 1 to 1000 (default 1000) ([try](https://puzzle.bumblebeam.org/api/knocks?limit=20)) | `total`, `offset`, `knocks[]`: `n`, `time`, `sats`, `txid`, `note` | 30 s |

## Pool

The pool that searches it in browsers.

| Endpoint | What | Fields | Cache |
|---|---|---|---|
| `GET /api/pool` | The pool: the puzzle it searches, keys and pieces done, speed, searchers, the split of a prize ([try](https://puzzle.bumblebeam.org/api/pool)) | `puzzle`, `address`, `chunk_keys`, `chunks_total`, `chunks_done` (whole pieces), `slices_done` (slices of a piece searched by slow devices), `slice_keys`, `keys_done` (both), `share_done`, `ranges` (only while the pool hands out work by ranges: `keys` of one, `total`, `opened`, `done`), `speed` (keys/s), `active` (devices searching), `players`, `players_week`, `found`, `shuffle`, `prize_btc`, `finder_btc` (the finder's bonus), `work_btc` (the work part, shared by the top `work_top` searchers of the puzzle by keys checked), `work_top`, `early_bird` (whether new searchers still get the Early bird badge), `early_bird_keys` (the keys checked it takes), `payout_address` (the pool's, which also takes donations: /donate), `checks_mean`, `lease_minutes`, `release` | 5 s |
| `GET /api/pool/top` | The top 50 searchers of the puzzle searched now by keys checked on it (each puzzle counts from zero), and what a find now would pay each ([try](https://puzzle.bumblebeam.org/api/pool/top)) | `puzzle`, `work_btc`, `players[]`: `addr`, `chunks` (pieces), `slices`, `keys` (on this puzzle), `keys_all` (over all puzzles), `share_sats` (its share of the work part if the key were found now), `refs` (invited), `last`, `early` (when it got the Early bird badge, or null), `speed` (keys/s now, 0 when not searching) | 30 s |
| `GET /api/pool/history?range=` | The pool's speed over time, from finished pieces. `range`: how far back (default 24h) (24h, 7d, 30d, all) ([try](https://puzzle.bumblebeam.org/api/pool/history?range=7d)) | `range`, `step` (s), `points[]`: [unix time, keys/s] | 60 s |
| `GET /api/pool/recent` | The latest pieces finished or failed, runs of slices finished (each its own row), single slices finished (one row a searcher and hour) and new searchers: 30 at most, each kind its share (18 pieces, 6 runs, 2 slice hours, 2 failed, 2 new searchers) ([try](https://puzzle.bumblebeam.org/api/pool/recent)) | `events[]`: `t`, `kind` (piece, run: a run of slices in one lease, slices: an hour's single slices, failed, joined), `addr`, `puzzle`, `keys`, `rate`, `n` (slices; pieces, when one lease held several) | 10 s |
| `GET /api/pool/me?addr=` | One searcher by payout address: keys checked, pieces, rank, its place and share on the puzzle searched now, who invited them and whom they invited. `addr`: the searcher's Bitcoin payout address ([try](https://puzzle.bumblebeam.org/api/pool/me?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4)) | `rank`, `keys`, `chunks`, `slices` (over all puzzles), `puzzle`, `puzzle_keys`, `puzzle_rank` (on the puzzle searched now, or null), `share_sats` (its share of the work part if the key were found now), `first`, `last`, `speed` (keys/s now), `early` (when it got the Early bird badge, or null), `ref`, `refs`, `ref_keys`, `referrals[]`, `merged[]` (addresses merged into it: `addr`, `at`, `keys`), `merged_into`, `merged_at` (only for an address merged into another: where its work counts now, and since when) | none |
| `GET /api/pool/me/history?addr=&range=` | One searcher's speed over time, from the pieces credited to the address on every device (as /api/pool/history for the pool). `addr`: the searcher's Bitcoin payout address; `range`: the chart's range (24h, 7d, 30d, all) ([try](https://puzzle.bumblebeam.org/api/pool/me/history?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4&range=24h)) | `range`, `step` (s), `points[]`: [time, keys/s] (a bucket still running: over the part gone by), `at`, `now`: [time, keys/s live] | none |
| `GET /api/pool/me/devices?addr=` | One searcher's devices (browsers, cards of the native client, boards) of the last 24 hours: each one's card, worker name and live speed. Public, as every number of an address. `addr`: the searcher's Bitcoin payout address ([try](https://puzzle.bumblebeam.org/api/pool/me/devices?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4)) | `devices[]`: `id`, `worker` (its name: bbsearch --worker, a board's name, a browser's; or null), `app` (bbsearch 0.3.2, bbsearch-cpu 0.3.4, 3BMiner 1.3.3, Chrome…), `gpu` (the card, a board's model, or CPU: bbsearch-cpu, a browser's slices), `speed` (keys/s now), `pieces`, `slices`, `keys` (last 24 h), `last` | none |
| `GET /api/pool/merges?page=` | Every merge of two addresses of one owner (the work of one moved to the other for good), newest first, each with the message both addresses signed and their signatures (65-byte "sign message" or BIP-322), so anyone can check them. 500 a page. `page`: the page, from 0 (default 0) ([try](https://puzzle.bumblebeam.org/api/pool/merges)) | `merges[]`: `from`, `to` (where its work counts now), `signed_to` (the address the signatures name: `to` too, unless that one was merged on later), `at`, `keys`, `pieces`, `slices` (what moved), `message` (the text signed), `sig_from`, `sig_to`; `page`, `more` (a next page) | 30 s |
| `GET /api/pool/merge?from=&to=` | Before a merge: what would move from one address to another and the exact message both must sign (the merge itself: POST the same with `sig_from` and `sig_to`). `from`: the address whose work moves; `to`: the address kept | `from`, `to`, `message`, `keys`, `chunks`, `slices`; 404 when `from` has no credited work, 409 when either was merged already | none |
| `GET /api/pool/finds` | Every find of the pool once its claim is in a block: the commitment made at the moment of the find, and the key, salt and claim once 6 blocks deep ([try](https://puzzle.bumblebeam.org/api/pool/finds)) | `finds[]`: `puzzle`, `address`, `payout`, `source` (pool, play, lucky), `commitment`, `created`, `status`, `ots`, and once published `key`, `salt`, `piece`, `coins`, `finder_sats` (the finder's output: the bonus and its own work share), `shares[]` (the work part the claim pays: `addr`, `keys`, `sats`; null for a find from before it), `txids`, `spend`, `receipt` | 30 s |
| `GET /api/pool/finds/{commitment}.ots` | A find's OpenTimestamps file (binary). `commitment`: the find's commitment, 64 hex digits | the .ots file | 30 s |
| `GET /api/pool/live?feed=` | The same as /api/pool, pushed as Server-Sent Events; with feed=1 also the latest events as they change. `feed`: 1: also the latest events (event recent) (1) | an event stream of /api/pool bodies; with feed=1 also `event: recent`: /api/pool/recent's body (its latest 30 events) as the stream opens, then only the events new or changed since the last one (at most 8, `delta`: true) | none |

## Site

The site and the API itself.

| Endpoint | What | Fields | Cache |
|---|---|---|---|
| `GET /api/bench` | Benchmark results by device: keys per second, timed by the server ([try](https://puzzle.bumblebeam.org/api/bench)) | `rows[]`: `gpu`, `kind` (gpu or cpu), `runs`, `best`, `median` (keys/s) | 30 s |
| `GET /api/price` | The price of one bitcoin in US dollars, from the node's price feed ([try](https://puzzle.bumblebeam.org/api/price)) | `usd`, `time` | 60 s |
| `GET /api/fees` | The node's recommended fee rates (sat/vB) ([try](https://puzzle.bumblebeam.org/api/fees)) | `fastestFee`, `halfHourFee`, `hourFee`, `economyFee`, `minimumFee` | 30 s |
| `GET /api/address/{address}` | Whether a Bitcoin address has been used (20 lookups a minute per client). `address`: a Bitcoin mainnet address | `address`, `tx_count` | 60 s |
| `GET /api/health` | Whether the data is fresh: 200 while the node was read in the last five minutes, else 503 ([try](https://puzzle.bumblebeam.org/api/health)) | `ok`, `last_poll`, `last_ok`, `error`, `tip` | none |
| `GET /api/version` | What runs: the site's release and commit (every file checkable on /verify), the API's own ([try](https://puzzle.bumblebeam.org/api/version)) | `release`, `web` {version, commit, built, files}, `api` {version, commit, code}, `started_at` | 30 s |
| `GET /api/` | This list, as JSON: every endpoint, the OpenAPI and the MCP server ([try](https://puzzle.bumblebeam.org/api/)) | `name`, `docs`, `openapi`, `mcp`, `endpoints[]` | 300 s |
| `GET /api/openapi.json` | The API as OpenAPI 3.1 ([try](https://puzzle.bumblebeam.org/api/openapi.json)) | OpenAPI | 300 s |

```sh
curl -s https://puzzle.bumblebeam.org/api/puzzles | jq '.puzzles[] | select(.status == "open") | {n, balance, exposed}'
curl -s https://puzzle.bumblebeam.org/api/pool | jq '{puzzle, speed, active, keys_done, finder_btc, prize_btc}'
```

## Reading the answers

- Amounts are in **BTC** (`balance`, `amount`, `open_btc`, a transaction's `in` and `out`), except where a field says sats (`sats`, `value`, `finder_sats`). Times are **unix seconds**; keys per second are plain numbers.
- Prizes and statuses change as the chain moves: quote a number with the answer's `updated` (or `t`, `time`) and read it again rather than keep it.
- A puzzle with `unread: true` has not been read from the node since the API started: its status is not known yet (neither open nor solved). `target` stays null until every address before the first open puzzle is read.
- `status` is `open` or `solved`; `solved` is {time, txid, height, amount} of the spend that took the prize; `claiming` is a spend of it waiting in the mempool; `exposed` means its public key is on the chain (Pollard's kangaroo then finds the key far faster).
- The key of puzzle #n is a number in [2^(n-1), 2^n - 1]. The pool searches the easiest open puzzle (`target`, `/api/pool` `puzzle`); a find pays `finder_btc` to the finder and `work_btc` to the top `work_top` searchers of that puzzle by keys checked, in proportion (`/api/pool/top` `share_sats`), of `prize_btc`; the pool keeps the rest.
- `/api/health` answers **503** with the same body when the node has not been read for five minutes: read the body. Every endpoint answers 503 `{ error }` while the API starts (the node not read yet), and 429 when a client asks more than about 10 times a second.

## MCP for agents

`https://puzzle.bumblebeam.org/mcp` is the site's MCP server (Streamable HTTP, stateless, read-only). Each tool reads the endpoints above, with their caches. JSON only (`Content-Type: application/json`), about 2 requests a second per client network, a batch of at most 3 messages with one tool call among them; a tool call sent as a notification is not run.

| tool | what it answers |
|---|---|
| `puzzle_list` | All 160 Bitcoin puzzles (the 1000 BTC puzzle) live from BumbleBeam's Bitcoin node: address, key range, balance in BTC, open or solved (when, in which transaction), whether the public key is on the chain. `status` keeps only the open or the solved ones. |
| `puzzle_get` | One Bitcoin puzzle by number (1-160): its address, key range [2^(n-1), 2^n - 1], balance, status, how it was solved, and every transaction of its address (`history`, newest first; `history_limit` keeps that many). |
| `puzzle_radar` | The latest events of the Bitcoin puzzle: solves, spends waiting in the mempool, public keys revealed, top-ups. |
| `puzzle_knocks` | Knocks: small payments into open puzzle addresses, newest first, with the notes the site shows. |
| `puzzle_pool` | The BumbleBeam pool that searches the easiest open Bitcoin puzzle on its searchers' devices: the puzzle, keys checked, share of the keyspace done, speed in keys/s, devices searching, searchers, and the split of a prize (`finder_btc` to the finder and `work_btc` to the top `work_top` searchers by keys checked, of `prize_btc`). |
| `puzzle_pool_top` | The top searchers of the puzzle the pool searches now, by keys checked on it: payout address, pieces, keys, the share of the work part a find now would pay, invited, last seen. |
| `puzzle_pool_history` | The pool's speed over time (keys/s), from finished pieces. |
| `puzzle_pool_recent` | The latest pieces finished or failed in the pool, and new searchers. |
| `puzzle_searcher` | One searcher of the pool by Bitcoin payout address: keys checked, pieces, rank, its place and share of the work part on the puzzle searched now, first and last piece, who invited them and whom they invited. |
| `puzzle_finds` | Every key the pool found once its claim is in a block: the commitment made at the moment of the find (OpenTimestamps), and the key, salt and claim once 6 blocks deep. |
| `puzzle_bench` | Benchmark results by device: how many Bitcoin keys per second graphics cards and processors check in a browser, timed by the server. |
| `puzzle_site` | The site itself: whether its data is fresh (health), the release and commit it runs (checkable file by file on https://puzzle.bumblebeam.org/verify), and the BTC price in USD. |

```sh
claude mcp add --transport http bumblebeam-puzzle https://puzzle.bumblebeam.org/mcp
```

Beam mining has its own: `https://pool.bumblebeam.org/mcp`, the Beam blockchain `https://explorer.bumblebeam.org/mcp`.

## What is not this API

The `POST` endpoints under `/api/pool/` and `/api/bench` are the site's own pages talking to their server (pieces of the search, finds sealed for the server, benchmark runs): they are no interface for others and may change with any release. They are described in [`README.md`](README.md#api), with the limits of every endpoint.
