---
name: bumblebeam-puzzle
description: Check the Bitcoin puzzle (the 1000 BTC puzzle of 2015) live - which of the 160 puzzles are open or solved, their prizes, key ranges, addresses and public keys, solves and spends as they happen - and the BumbleBeam pool that searches the easiest open puzzle in browsers (its speed, searchers, a searcher by payout address, finds and their proofs). Use when asked about the Bitcoin puzzle, puzzle #71 or another number, its prize or status, or the BumbleBeam puzzle pool.
---

# BumbleBeam Puzzle

The Bitcoin puzzle read live from BumbleBeam's own Bitcoin node, and an open-source pool that searches the easiest open puzzle on its searchers' devices (WebGPU in the browser, or the native client). Site `https://puzzle.bumblebeam.org`, JSON API under `https://puzzle.bumblebeam.org/api/`, no key. The MCP server at `https://puzzle.bumblebeam.org/mcp` has `puzzle_*` tools that do the same.

## Endpoints

| need | call |
|---|---|
| All 160 puzzles, live from a Bitcoin node | `/api/puzzles` |
| One puzzle, with every transaction of its address | `/api/puzzles/71` |
| The unspent outputs of a puzzle's address (asks the node each time) | `/api/puzzles/71/utxos` |
| The radar: the last 100 solves, spends waiting in the mempool, public keys revealed, top-ups | `/api/events` |
| Knocks: small payments into open puzzle addresses, with the notes approved to show | `/api/knocks?limit=20` |
| The pool: the puzzle it searches, keys and pieces done, speed, searchers, the split of a prize | `/api/pool` |
| The top 50 searchers of the puzzle searched now by keys checked on it (each puzzle counts from zero), and what a find now would pay each | `/api/pool/top` |
| The pool's speed over time, from finished pieces | `/api/pool/history?range=7d` |
| The latest pieces finished or failed, runs of slices finished (each its own row), single slices finished (one row a searcher and hour) and new searchers: 30 at most, each kind its share (18 pieces, 6 runs, 2 slice hours, 2 failed, 2 new searchers) | `/api/pool/recent` |
| One searcher by payout address: keys checked, pieces, rank, its place and share on the puzzle searched now, who invited them and whom they invited | `/api/pool/me?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4` |
| One searcher's speed over time, from the pieces credited to the address on every device (as /api/pool/history for the pool) | `/api/pool/me/history?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4&range=24h` |
| One searcher's devices (browsers, cards of the native client, boards) of the last 24 hours: each one's card, worker name and live speed. Public, as every number of an address | `/api/pool/me/devices?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4` |
| Every merge of two addresses of one owner (the work of one moved to the other for good), newest first, each with the message both addresses signed and their signatures (65-byte "sign message" or BIP-322), so anyone can check them. 500 a page | `/api/pool/merges` |
| Every find of the pool once its claim is in a block: the commitment made at the moment of the find, and the key, salt and claim once 6 blocks deep | `/api/pool/finds` |
| Benchmark results by device: keys per second, timed by the server | `/api/bench` |
| The price of one bitcoin in US dollars, from the node's price feed | `/api/price` |
| The node's recommended fee rates (sat/vB) | `/api/fees` |
| Whether the data is fresh: 200 while the node was read in the last five minutes, else 503 | `/api/health` |
| What runs: the site's release and commit (every file checkable on /verify), the API's own | `/api/version` |

```sh
curl -s https://puzzle.bumblebeam.org/api/puzzles/71 | jq '{n, address, balance, status, exposed}'
curl -s https://puzzle.bumblebeam.org/api/pool | jq '{puzzle, speed, active, keys_done, finder_btc}'
```

## Reading the answers

- Amounts are in **BTC** (`balance`, `amount`, `open_btc`, a transaction's `in` and `out`), except where a field says sats (`sats`, `value`, `finder_sats`). Times are **unix seconds**; keys per second are plain numbers.
- Prizes and statuses change as the chain moves: quote a number with the answer's `updated` (or `t`, `time`) and read it again rather than keep it.
- A puzzle with `unread: true` has not been read from the node since the API started: its status is not known yet (neither open nor solved). `target` stays null until every address before the first open puzzle is read.
- `status` is `open` or `solved`; `solved` is {time, txid, height, amount} of the spend that took the prize; `claiming` is a spend of it waiting in the mempool; `exposed` means its public key is on the chain (Pollard's kangaroo then finds the key far faster).
- The key of puzzle #n is a number in [2^(n-1), 2^n - 1]. The pool searches the easiest open puzzle (`target`, `/api/pool` `puzzle`); a find pays `finder_btc` to the finder and `work_btc` to the top `work_top` searchers of that puzzle by keys checked, in proportion (`/api/pool/top` `share_sats`), of `prize_btc`; the pool keeps the rest.
- `/api/health` answers **503** with the same body when the node has not been read for five minutes: read the body. Every endpoint answers 503 `{ error }` while the API starts (the node not read yet), and 429 when a client asks more than about 10 times a second.

## MCP

```sh
claude mcp add --transport http bumblebeam-puzzle https://puzzle.bumblebeam.org/mcp
```

Full reference: https://github.com/profinch/bumblebeam/blob/main/bitcoin/puzzle/API.md
