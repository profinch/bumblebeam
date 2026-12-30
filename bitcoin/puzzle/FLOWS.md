# BumbleBeam · Puzzle: every flow, state and rule

Written from the code it is committed with (a change to a flow changes this file in the same commit), each statement
checked against it. References are `file:line` (or a
function name) under `bitcoin/puzzle/` unless they start with `deploy/`. Tests are named by file and the scenario or
assertion text they print (`T:`).

Contents: [1 Actors and data](#1-actors-and-data) · [2 State machines](#2-state-machines) ·
[3 Search flows](#3-search-flows-the-pool-page) · [4 Find flows](#4-find-flows) · [5 Radar and server life](#5-radar-and-server-life) ·
[6 Limits](#6-limits) · [7 Endpoints](#7-endpoints) · [8 Constants](#8-constants-limits-and-timers) · [9 Known limits](#9-known-limits) · [10 Slices](#10-slices-in-the-code-off-by-default-pool_slices)

---

## 1. Actors and data

### 1.1 Who takes part

| Actor | Code | Role |
|---|---|---|
| Page (a browser tab) | `web/*.html` + page scripts | `/` (`app.js`: table, radar, lucky key), `/pool` (`pooldash.js`: way in, feed), `/pool/<addr>` (`pool.js`: the search), `/play` (`play.js`), `/puzzle/<n>`, `/learn`, `/bench`, `/rules`, `/proof`, `/send`, `/donate`. Every page carries `head.js`, `nav.js`, `keep.js` (T: found-e2e "every page of the site carries keep.js") |
| Engine | `web/engine/gpu.js` (WebGPU), `cpu-worker.js` | Brute force of a range with up to 256 targets; self-test; tune |
| Keeper | `web/keep.js` | Seals, keeps and delivers a found key; the find's record in storage |
| Card | `web/found.js`, `findview.js`, `claim.js` | Shows a find's state; OpenTimestamps stamp; WIF |
| nginx in puzzle-web | `deploy/docker/containers/puzzle-web/default.conf` | Static site, the API's only door, rate zones, body caps, SSR pages |
| Host nginx | `deploy/docker/containers/nginx/conf/bumblebeam.conf` | TLS, real client IP from Cloudflare, 65 s for find posts |
| API | `api/server.js` | Radar, health, knocks, bench, routing; owns the process life |
| Coordinator | `api/pool.js` (`createPool`) | Pieces, leases, limits, outage rule, stats, live stream |
| Finds | `api/finds.js` (`createFinds`) | `/found`, `/solo`, `/found/address`, `/found/check`, `/finds`; the claim watch |
| Vault | `api/vault.js` | One AES-256-GCM file per puzzle address with the key, salt and signed txs |
| SSR | `api/pages.js` | `/api/page/<name>`: the page's HTML with its numbers filled in |
| Dash stats | `api/dash.js` | `GET /dash/stats`, `GET /dash/searchers` and `POST /dash/knocks/approve` on its own listener (`DASH_PORT`), bearer token: counts for the owner's dashboard on the private network, and its decisions on knock notes (§5.4) |
| Bitcoin node (REST, esplora-style: `NODE_API`, mempool.bumblebeam.org; mempool.space as a stand-in) | `server.js node()` | Addresses, txs, utxos, tip, fees, raw txs, block hashes, coinbases; `EXPLORER_URL` (mempool.bumblebeam.org) for the site's links |
| MARA Slipstream | `finds.js relayPost/send1/slipMin` | The only relay a claim goes to (`/api/transactions`, `/api/rates`) |
| Telegram | `server.js tgSend` | Radar posts (public chat) and owner notices (owner chat) |
| OpenTimestamps calendars | `web/claim.js` | Stamp the commitment's hash (browser only) |
| mempool.bumblebeam.org, mempool.space as its backup | `web/proof.js` `esplora()` | Only /proof's Verify (CSP `connect-src` has both): the prize's coins and the claim, asked at mempool.bumblebeam.org first and at mempool.space for each lookup it does not answer (no connection, 8 s, not 2xx, not JSON); the text names the one that answered |

### 1.2 Browser storage

localStorage (`head.js:60 store()` never throws; without storage the values live in memory):

| Key | Written by | What |
|---|---|---|
| `bb-addr` | `head.js:68 addr()` | the payout address (in memory too, `addrMem`, for a private window) |
| `bb-ref` | `pooldash.js:17` | the inviter from `/pool?ref=`, only if none yet; sent with every lease |
| `bb-who` | `pool.js:278 leaseBody()` | this browser's random 32-hex token; the server keeps `hmac('who', token)` |
| `bb-pieces` | `pool.js:448-458` | kept pieces: `[{ L, pos, pct, checks, addr, live?, tab?, report? }]`; `bb-piece` (old single form) migrated |
| `bb-gpu-health` | `common.js:206-221` | `{ fails: [t…] }` hard faults of the last 30 min, every tab's |
| `bb-gpu-cfg` | `common.js:148-151` | the tuned shape `{ v:3, K, threads, gpu, t }`, valid 7 days for the same card |
| `bb-gpu-rate` | `play.js:164`, `bench.js` | last GPU rate (play's lottery sizing) |
| `bb-bg` | `common.js:123-130` | "keep searching in the background" |
| `bb-auto` | `pool.js auto()` | "Start by itself when this page opens" (off by default) |
| `bb-load` | `pool.js gpuLoad()` | the graphics card's load: `1` Full, `0.5` Eco, `0.25` Quiet (3.11) |
| `bb-win`, `bb-play-win`, `bb-lucky-win` | `keep.js:25` | a find record per source (no key) |
| `bb-find-<commitment[0..32]>` | `keep.js:92 aside()` | an older find kept aside |
| `bb-warned-<addr>`, `bb-open-rows`, `bb-pool-range`, `bb-test` | pooldash/head | UI conveniences |

sessionStorage: `bb-tab` (this tab's id, kept only over a reload: `pool.js:472-481`), `bb-gpu-pause` (this tab's pause
end, `common.js:225`), `bb-start` (a Start pressed on /pool, `pooldash.js:151`), `bb-autorun` (this tab searches: the run's
token, held from Start to a Stop, a find or a refusal, `pool.js flag()`), `bb-release` (the release this tab last
loaded itself into, `pool.js releaseDue()`), `bb-426` (when it last reloaded on a 426). Memory only: the key while `hold()` seals it (`keep.js:213`), `secret[commit]` (the find's
plain body and the sealed answer's opener, `keep.js:34`), pings' beats on the server.

### 1.3 Server data (`DATA_DIR`, files 0600 / dirs 0700, `server.js:36-44`)

| Store | What |
|---|---|
| `state.json` | radar: `addr[160]` (`address`, `txs`, `checked`), `events`, `notes`, `bench`, `baseline`, `puzzleTime`; written atomically (`server.js:136-148`), a bad one kept as `state.json.bad-<t>` |
| `telegram.json` | the hourly post book and `once` times (`server.js:372-400`) |
| `knock-approvals.json` | the owner's decisions on knock notes from the dashboard, `{approved, hidden}` (`server.js:230-256`; written by `decideKnock` 330-346 with `writeAtomic`) |
| `pool-secret`, `receipt-key`, `transport-key`, (`vault-key` only in testing) | made on first start when not in env (`pool.js:105-148`) |
| `vault/<address>.key` (+ `.prev`, `.check`) | sealed key files (`vault.js`) |
| `pool.db` (SQLite, WAL, `synchronous=NORMAL`) | the tables below |

| Table | Written by | Holds |
|---|---|---|
| `leases` | pool.js | id, puzzle, chunk, addr, client (keyed net hash), who (hashed), issued(_ms), expires, checks (no longer written, NULL: `lease_checks`), status, rate, done_at(_ms), ref, open_client, open_addr, ext, silent, over, pinged, gpu, held, held_to |
| `lease_checks` | `lease`; emptied by the triggers `leases_checks_upd` / `_del`, `checksSweep` | (id, checks): the hex offsets of an open lease's check keys (JSON, ~2 KB), from its lease to its end only: the row goes with every way out of `open` (any write of `leases.status`, a row deleted). In the lease's own row they left every credited piece ~2 KB of file for good (SQLite merges no page emptied by an UPDATE); here the pages a row leaves are taken by the next, so the table stays the size of the leases open at once |
| `shuffles` | `shuffleAt` | (puzzle, idx, height, hash, counter) |
| `issued` | `nextChunk`, `closePiece` | every chunk ever handed out from a permutation (or keyed) |
| `retry` | `giveBack`, `nextChunk` | chunks given back, handed out first |
| `keyed` | `closePiece` | chunks holding a find's key outside its lease's chunk |
| `players`, `totals` | `credit`, `recount` | searchers (from the first credited piece), per-puzzle totals |
| `back_counts` + triggers, `meta` | pool.js:213-298 | per-minute sums for the given-back limit; `meta`: `fingerprint`, `back_from`, `back_version`, `issued`, `hearing`, `vacuum` (`due` once the check keys were moved out of the lease rows of a database from before, then `done` or `no need`: `compact`) |
| `limit_log` | `refused()` | refusals (at most one a minute per client and kind) |
| `fault_stats`, `suspects`, `suspect_events` | `countFaults`, `flagSuspects` | engine counters and suspect pieces (statistics only) |
| `finds` | finds.js | one row per find (status, receipt, claim, rest, bumps, relays, watch, mined, shown, swept, committed, key/salt once published) |
| `also_found` | `also()` | a second holder's genuine key of the same piece |
| `vault` | `keep()` | one row per puzzle address that ever got a key (status, source, kept, owed, alert, empties, coins, told) |

---

## 2. State machines

### 2.1 Lease (`leases.status`)

| From | To | Trigger | Code | Tests |
|---|---|---|---|---|
| – | `open` | `POST /lease` passes every check; written with its chunk in one transaction | `pool.js:694-775` | pool.test "a lease of the first target"; "a crash … counter where it was (the chunk is not lost)" |
| `open` | `done` | report with every check key, not over, not lapsed; credited | `report` 825-875 | pool.test "its late report is credited", "the report sent again is credited" |
| `open` | `failed` | report missing a check key; chunk → `retry` | `report` 848-864 | pool.test "a failed report…", poolfault "a piece searched again after gpu-wrong is credited only with the check keys that run found itself" |
| `done` | `redo` | another report of the same `who` failed; the last 64 (or all of 30 days at a 2nd failure within 7) go back, credit −1, `recount` | `report` 852-861 | pool.test "the 64 marked redo", "a second failure within a week…" |
| `open` | `released` | `POST /release` (`over=1` if the puzzle is over) | `release` 936-944 | pool.test "released without a piece: the invite does not count" |
| `open` | `expired` | sweep: past `expires + GRACE` (quiet time let off, ≤ HOLD_MAX less `held`), or a non-idle beat silent > SILENT (`silent=1`) | `sweep` 1092-1110, `lapsed` 1058 | pool.test "past the grace: swept", "pinged, then silent for 6 minutes: back to the pool", "the API stood still 7 minutes, then its overdue sweep: all 12 pinging leases still open" |
| `open`/`expired`/`redo`/`done` | `found` | a genuine find recorded for the lease | `closePiece` 959-983 via `finds.record` | finds.test "the piece is closed"; expired: "B holds the piece A held" (573, 602); redo: "a find from a lease in \"redo\": taken" |
| `open` | `open` (`over=1`) | ping/report while the puzzle is over → 410, beat dropped | `overLease` 824 | pool.test "a find of #24 with its claim in a block: a ping 410" |
| `open` | `open` (expires moved) | non-idle ping when `expires < now+600`, up to `issued + 4×LEASE_MIN + held`; first, the quiet time an outage held it for past that cap is written in (`held` += it, the end set to the new cap), as the ping moves its last ping to now and would wipe it out | `ping` 896-934 | pool.test "pings extend a lease to at most four times its length", "page 1 pings first: 200, its end and cap moved on by the time the outage held it past the cap", "... its report 30 s later: credited" |

Not a status: `pinged` (1 on any first ping, 2 on the first with a speed), `over`, `silent`, `ext`, `held` (s an outage
held it past its cap, ≤ HOLD_MAX in all), `held_to` (the time up to which a ping took the quiet time into account). Pruned after `POOL_KEEP_DAYS` if `released/expired/failed/redo` (`prune` 1369-1398); `done` rows fold monthly, after a kept backup (§10 "Rows"), `found` are never dropped. Its check keys are in `lease_checks` only while it is `open`: every row of the table above that leaves `open`, and a lease deleted, drops them (triggers; T: db.test "every other way out of `open` drops the row"). T: pool.test
"none of them older than 30 days: none dropped … dropped".

### 2.2 Piece (chunk)

Chunk numbers index `2^(N-1) + chunk·2^33`. `piece()` `pool.js:947`.

| State | Meaning | Enter | Leave |
|---|---|---|---|
| not drawn | its permuted position not reached | – | `nextChunk` draws it: `INSERT OR IGNORE INTO issued` (531-556) |
| issued + leased | an open lease holds it | lease | report/release/sweep/find |
| in `retry` | given back (released, expired, failed, redo) | `giveBack` 780 | the next lease picks a random retry row first (532-541) |
| done | a `done` lease, not in retry | report | `redo` puts it back in retry |
| found | a lease of it is `found` | `closePiece` (removed from retry) | never handed out again (`nextChunk` 540 skips it) |
| keyed | holds a find's key that came from another lease | `closePiece` 978-980 (+ `issued`, − `retry`) | never handed out again; an open lease of it ends as any |

Shuffle: one Feistel permutation per `(puzzle, idx, block hash)` (`feistel` 465, `permFor` 483), a new one at every
210-block boundary (`maybeShuffle` 511): 1/1000 of a halving era, so `/api/pool` numbers them `number` of 1000 within the
era `halving` (from its first block; the tile shows "N / 1000"); a lease at a boundary waits for the hash at most `POOL_SHUFFLE_WAIT_MS`
then uses the old Shuffle, and re-checks the open/back limits after the wait (inside `lease`, 694-775). A chunk any Shuffle handed out
is skipped (`issued`). T: pool.test "a third Shuffle: the pieces of both before skipped", "every piece handed out once
and credited once under churn" (1032-1036), "20 at once … one new Shuffle", "a lease at the first Shuffle … from the
Shuffle before … the new Shuffle in once the hash came" (1081-1091). `retry` exhaustion and an empty Shuffle → `503 no
chunk available right now` (`lease` 591): pool.test "the next lease: 503 \"no chunk available right now\"", "the piece given
back: handed out again from the retry list".

### 2.3 Puzzle (radar, `server.js`)

| State | Rule | Code |
|---|---|---|
| unread | `!state.addr[n-1].checked` (first start, or the node keeps failing on it). For pool and `/solo` also "read in the round under way while the last published list has it unread" (`unknown`, 680) | `unread` 197 |
| open | read, `status: 'open'`: no qualifying spend and balance > 0 | `analyse` 162-193 |
| solved | first spend that took ≥ half the balance (net of change), or balance ≤ 0 | `analyse` 167-183 |
| exposed (flag) | an earlier spend, unless within a day before the solve | 168-174 |
| claiming (flag) | a spend of the address in the mempool | `refreshAddress` 517-522 |
| target | first open, not exposed, before the first unread address (`targets`) | `snapshot` 199-207 |
| passed (pool) | a find of it shown (claim in a block), claimed or taken: `finds.passed()` | `pool.js target()` 515, `finds.js:1231` |
| over (pool) | radar `solved` or passed → ping/report 410 | `pool.js over` 645 |

The pool and `/solo` read `prev` (the last finished round's view, made only once the target is known: `known` 439,
`compare` 442). A restart takes `prev` from `state.json` if it knows the target (435). T: server.test "#71's address
not read: unread, and no target", "tx_count 0: unread", "a lease: 503 … never a piece of #72", "read at a
later round: the target is #71", "a lease at once: a piece of #71 (it was 503…)", "/solo for #75 meanwhile … 422";
pages.js "a puzzle whose address is not read yet (unread)…". Solved puzzles are re-read every 30 min (`poll` 560).

### 2.4 Find on the server (`finds.status`, `mined`, `shown`)

| From | To | Trigger | Code | Tests |
|---|---|---|---|---|
| – | `pending` | `createFind`: vault first, then row; claim signed if coins read (else `claim` NULL) | 354-380 | finds.test "pending until the spend"; "the find is recorded at once … no claim yet" |
| `pending` | `pending` + claim | watch signs a missing claim | `watch` 797-823 | finds.test "the node back: the watch signs the claim" |
| `pending` | `pending` + new claim | fee bump (MARA block without it), Slipstream min, race, reorg | `bump`, `resign`, 852-865, 900-931 | finds.test "MARA mined a block without it: signed again…", "taken at 12 sat/vB … 400, its minimum…", "the next round: a claim on the coin left" |
| `pending` | `pending`, `mined`+`shown` set | coin 0's spend in a block | 868-878 | finds.test "the claim in a block: the find is public now" |
| `pending`(mined) | `pending`, `mined` NULL | its block gone (reorg); re-signed at top rate; `shown` stays | 900-914 | finds.test "its block gone: not mined any more…", "what was shown stays shown" |
| `pending` | `claimed` | spend is ours, ≥ `FOUND_CONFIRMATIONS` deep, no coin worth sweeping left | `publish` 1061 | finds.test "claimed by our own transaction" |
| `pending` | `taken` | spend not ours, deep (also `prizeGone` when no claim was ever signed) | 876, 943-953 | finds.test "\"taken\": the spend and its transaction recorded", "deep: taken by that transaction" |

`visible(f)` = status ≠ pending, or mined, or shown (1216): only then do `/finds`, the `.ots`, found/check in the
clear, `stats.found` and `passed()` know of it. T: finds.test "while the claim waits for its block, the pool goes on as
if nothing happened", "GET /api/pool/finds: no find listed while its claim waits".

### 2.5 Vault row (`vault.status` × `vault.source`)

Status: `held` → `find` (a find made from it: `createFind` 371, reconcile 1137) → `published` (`publish` 1068);
`held` → `spent` (`vaultTick` 1086). Source: `pool`, `play`, `lucky`, `refused`, `failed`, `pruned`, `badcommit`,
`badpayout`, `unknown` (`WHY` 265). Columns: `kept` (the no-address commitment of a /play or lucky key), `owed`
(address given too late), `alert` (1: kept while unread → critical later), `empties`, `coins`, `told`.

| Transition | Trigger | Code | Tests |
|---|---|---|---|
| → held (`refused`) | find from a released/failed lease → 409 | `record` 507-510 | finds.test "its find: 409 … the key kept in the vault, with its piece" |
| → held (`failed`) | pool key fails a check (no addr, payout mismatch, bad salt, commitment) | `record` 512-522 | finds.test "a wrong commitment … kept in the vault with its piece" |
| → held (`pruned`) | key with no lease row, puzzle not solved | `pruned` 593-606 | finds.test "the real key with no lease: 404, saying the key is kept" |
| → held (`badcommit` / `badpayout`) | /solo commitment mismatch / puzzle address as payout | `solo` 635-642 | finds.test "a commitment that does not match … badcommit", "… address as the payout: 422 … kept" |
| → held (`play`/`lucky`, `kept`) | /solo without payout | `solo` 666-668 | finds.test "/play without an address: kept, with a receipt, no find" |
| → held with `held` salt | /solo with payout answered 503 | `solo` 648, `keep` 281 | finds.test "the node down: 503, the key kept with the finder's payout address" |
| held (other source) → held (`play`/`lucky`) | the same key comes as /play or lucky (`TAKEN_OVER`) | `keep` 294-304 | finds.test "the key held first as … then a lucky key without an address" (1890-1899) |
| held → find | address in time; deadline swept; held payout; reconcile | `giveAddress`, `vaultTick` 1093-1108, `reconcile` | finds.test "in time: a find", "unclaimed after 24 hours: … swept to the pool", "the next round: a find for the finder's address" |
| held → `owed` (column) | address after the deadline or after the sweep | `giveAddress` 705-711 | finds.test "after the sweep: owed", "an address after the deadline, before the sweep: owed" |
| held → spent | a seen coin spent in a block, or 5 empty reads in a row while not unread, radar says solved, and the seen coin is not unspent by its outspend | `vaultTick` 1076-1089 | finds.test "seven empty reads, the coin seen unspent", "the fifth: spent", "a coin seen before, now spent in a block" |
| `alert` 1 → null/0 | address read: critical notice if open and no find | `vaultTick` 1071-1075 | finds.test "the address read, the puzzle open: told again, critical (once)" |

### 2.6 A find in the browser (`keep.js` record, `v: 3`)

Fields: `source`, `slot` (aside), `path`, `puzzle`, `address`, `payout`, `lease`, `commit`, `salt`, `sealed`, `chk`,
`t`, `told`, `tries`, `first`, `sent`, `refused`, `second`, `status`, `receipt`, `finderSats`, `deadline`, `paidTo`,
`swept`, `txids`, `addr {payout, path, sealed, t, told, refused}`, `addrOff`, `cal`, `ots`, `stamped`, `otsInFind`,
`resendOts`, `chkOts`, `otsTold`, `otsTries`, `otsGaveUp`, `forgotAt`, `refusedCommit`, `refusedPayout`, `done`, `key`
(published only), `spend`, `noStorage`.

| From | To | Trigger | Code | Tests |
|---|---|---|---|---|
| key in page | sealed (stored, no key) | `take()`: salt, commitment, sealed body + `chk` | 190-208 | found-e2e "happy path: sealed and kept…" |
| seal fails | retry every 10 s | `hold()` | 213-222 | found-e2e "the first seal fails: tried again" (play, lucky, pool) |
| sealed | told | the server's sealed 200 (`isTaken`) | `deliver` 264-278 | found-e2e "a WAF (403 page), a proxy (413 page), a 200 that is no JSON…: tried again, then taken" |
| sealed | sealed (retry 5,10,20,40 s then 60 s) | anything not a refusal, `online`, every page visit (1.5 s after load) | `run` 418-456, `pause` 242 | found-e2e "the server down (503), then busy (429)", "the tab closed before the server had it" |
| sealed | refused | 400/404/409/422 with JSON `error` | `isRefusal` 237 | found-e2e "the server refuses (422)…" |
| refused (/play, lucky, 422 puzzle address) | sealed anew, no payout | `unpay` while the page holds the key | 386-399 | found-e2e "/play: our server refuses a puzzle's address…" |
| refused | sealed | "Try again" (`BBKeep.retry`) | 533 | found-e2e "Try again: taken" |
| told | told + status | `takeAnswer` from the sealed answer or found/check | 279-294, `check` 329-357 | found-e2e happy path |
| told | `second` | status `already_found` | 284 | found-e2e "a second finder…" |
| told | sealed again | found/check `recorded: false` (at most once in 10 min) | 346-354 | found-e2e "the server forgot the find", "not recorded: the find and the payout address … both sent again" |
| told (no payout) | addr pending → addr told | `give()` → `/found/address` once the find is told | 401-416, `run` 429 | found-e2e "/play without a payout address: … sealed, kept and sent again" |
| any | `done` (key revealed) | found/check `published` (or `/finds`), key opens the address and matches the commitment | `reveal` 359-378 | found-e2e happy path "the key shown once the server publishes it" |
| done / second | dropped | a week after (`WEEK`) | `get` 147 | pages.js "a find record in this browser is forgotten a week after its key was published, or after \"already found\"; not before" |
| live in slot | aside (`bb-find-…`) | a newer find of the same source while the older is not done/second | `save` 120-131, `aside` 92 | found-e2e "/play: a second find while the first is not with our server yet…" |
| aside refused | dropped | its unpay successor was told | `get` 145-146 | found-e2e "/play, two tabs: … the refused copy aside, shown nowhere…" |

Never stored: the key (until published). `pending()` (531): `hold()` busy, or a live find not told and not refused, or
its address not told → `beforeunload` asks, `nav.js` keeps the page, `pagehide` beacons the same sealed bytes
(157-186). T: found-e2e "a key whose seal is being tried again counts as pending", "a find not yet taken when the
page goes (…): the browser asks first; a beacon delivers it".

### 2.7 The find's card (`found.js:125 state()`)

First that holds: `done-owed` / `done-swept` / `done` (key published) → `taken` → `second` → `refused` → told:
`pool` | `owed` | `paid` | `addr` (address sent) | `over` (deadline passed) | `ask` → `late` (no storage, offline, or
no answer for `KP.LATE` = 2 min: offers the `.bbfind` and /send) → `sending`. T: found-e2e "offline at the find …
the file and /send offered at once", "no storage", "after LATE the file and /send".

### 2.8 The search card on `/pool/<addr>` (`pool.js`)

| State | Enter | Leave |
|---|---|---|
| idle (Start enabled) | load; `startWhy()` = '' | Start (`go` → `start`) |
| Start disabled | `startWhy()` 137-146: no address (or no storage: enter it on /pool), a kept pool find (`findBlocks` 160), too slow (`tooSlow`), paused | reload (too slow), pause over, find done/refused/pool moved on |
| starting | `P.gpuQuiet` (create, shape, self-test) | engine ready, or error (`stop`, or `pauseCard` if the start-up self-test failed at the 3rd fault) |
| running | loop 562-746 | Stop, find, fault, too slow, stale run |
| testing | `testCard` (after a fault, `CARD.suspect`, or "Test the card now") | passed → running; failed → fault |
| paused | 3rd hard fault in 30 min: `CARD.pause(now+10 min)` (sessionStorage) | timer → `go()` with a full test (`resumeLater` 409); "Test the card now" passed → `CARD.unpause` |
| find | `win()` 780 | the pool moves past its puzzle, or the find is refused/done |

T: pages.js "Start: no WebGPU, the processor searches; off, the reason on it and under it (a find, the card paused);
no storage…", "Test the card now, while paused…"; poolfault "gpu-wrong after a Stop…" (×2), "gpu-wrong of the search stopped before its first progress…", "a card too slow to finish a piece…".

---

## 3. Search flows (the pool page)

### 3.1 Page load and navigation

1. `/pool`: the address form (`pooldash.js:143-155`): normalised (`BBKeep.norm`, bech32 lower case), must be a mainnet
   address and not a puzzle's own (`BBPuzzles.of`), saved (`BB.addr`), `bb-start` = `/pool/<addr>`, then `BBNav.go`.
   A never-used address is warned once (`/api/address/<a>` → `tx_count 0`, `bb-warned-<a>`).
2. `/pool/<addr>` (`searcher.html` by nginx, `default.conf:291`): `whose()` (862) decides `own` (the saved address or
   the running one: `head.js` `poolMode`), `other`, or `bad` (its checksum fails: one note, no numbers); only `own` searches. `attach()` (878) wires the buttons, reads
   `/api/pool/me` and `/api/pool`, starts if `bb-start` (or `BB.startAt` without storage) names this path, or resumes
   a pause; with `bb-auto` on, one's own page opened afresh starts by itself unless a tab of this browser holds the shared
   Web Lock `bb-searching` (searching, starting, paused or lost: `taken('*')`, asked after 3 s so tabs restored at the
   same time take theirs first); `bb-autorun` continues after a full
   load that left mid-search (3.1a); `resend()` sends reports an
   earlier page left (955). Its reads of `/api/pool/me` and `/api/pool` answered 429 are asked again in 10-15 s
   (`later`), and after each credited piece they are read at most once in 5 s (`reread`, `READ_GAP`). T: pages.js "a
   puzzle's own address is no payout address: /pool's Start and 'this address is mine' refuse it"; poolfault
   "a full load of the page mid-search continues the kept piece by itself (bb-autorun)", "the searcher's own
   numbers answered 429 (nginx's zone): asked again in 10-15 s…".
3. `nav.js`: while a search runs or `BBKeep.pending()`, an in-site link swaps `<main>` instead of loading (`go` 107);
   a page that cannot be fetched keeps the current page with a note (`failed` 92). T: nav.test.js "…: the page stays
   (no load that would end the search), a note says why"; pages.js "nav.js moves: what a page started does not
   outlive it".
3a. (3.1a) A tab loaded afresh mid-search goes on searching on whatever page of the site it opens: pool.js holds
   `bb-autorun` while it searches; on a page without the search `nav.js resume()` loads the scripts of
   `searcher.html` that page lacks (`SEARCH`, held equal to the page by nav.test.js), same release, and pool.js's
   reader asks whether a tab holds that token's Web Lock `bb-search-<token>` (held while it searches, also frozen: a
   duplicated tab copies sessionStorage): if not, it takes the token, its lock and its old `bb-tab` id back and goes on (`go()`, its kept piece by `kept()`), not while the card's faults pause it (the pause ends by
   itself, `resumeLater`) nor while a find holds Start. Off a searcher's page the payout address is the browser's own
   (`ownAddr()`: `BB.addr`, a valid address, not a puzzle's). A new release: `/api/pool` names the release served
   (`release`, from puzzle-web's `/version.json`); between two pieces, with the tab hidden or no click or key for a
   minute (`IDLE_MS`), no report on its way, the piece asked ahead settled (it goes back by beacon) and the page at
   least 3 minutes old (the API reads the release once a minute), a page of another release reloads itself
   (`reloadNow`), once per release, again after 5 minutes if the old page came back (`bb-release` = release|time); the
   API reads its page templates afresh when the release changes (`pages.fresh()`). T:
   nav.test.js "a searching tab loaded afresh on /learn…"; poolfault "a searching tab loaded afresh on another page
   (/learn)…", "a duplicated tab does not search beside the tab still searching…", "a new release: between two
   pieces…", "\"Start by itself\"…".
4. `head.js BBLive`: polling and the SSE stream only while the tab is visible. T: pages.js "a hidden tab asks the
   server nothing and holds no stream open".
5. SSR: nginx proxies `/`, `/pool`, `/bench`, `/proof`, `/rules`, `/puzzle/<n>` to `/api/page/…` (1 s connect, 4 s read); on
   5xx it serves the file from `/_tpl/` (`/puzzle/<n>` with 503) (`default.conf:266-286`); `pages.js` caches the
   template 60 s (kept 1 h if puzzle-web fails) and a page 10 s. T: seo.js "the pages with the API down".
6. "A GPU search runs" (`bb-gpu-busy` on `<html>`: nothing animates, the home page's lucky key draws nothing:
   `app.js:201`, and says so with a "paused during your pool search" badge, `puzzle.css` `.kp`; the video cover's lens
   stands still, `video.js` `busy()`) is set and cleared by `paint()` (`P.quiet(running)`) first thing, whatever page is shown, so a search
   that ends on another page (a 426, too slow, a pause) clears it too. T: poolfault "a search that ends while
   another page of the site is shown leaves nothing \"busy\"…".

### 3.2 GPU start, tune, self-test (`common.js:152-202`)

One engine per page (`gpuP`); given up after `GPU_WAIT` 90 s; a lost device forgets it. The shape (K, threads) comes
from `bb-gpu-cfg` if the same card and < 7 days old and `tryShape` takes it; else `tune()` (not in a hidden tab).
Then the self-test (planted keys, every thread) in a loop: each failure is a hard fault (`card.fault()`); at the 3rd
in 30 min the device is destroyed and the error carries `.paused`. Pacing 60 ms a dispatch (16 ms Apple, 12 ms Firefox
on a Mac: `gpu.js:464`). T: gpu.js (SwiftShader), pacer.test.js, checks.test.js "the self-test … passes, twice";
pages.js "the tuned shape is kept for the same card 7 days (bb-gpu-cfg): tried first; older, or another card's, the card
is tuned again".

### 3.3 Lease (`pool.js` page 567-595 → API `lease` 694-775)

Page: a kept piece first (`kept()` 493: its own address, not another tab's live one, not within 120 s of `expires`
— those are released); else the piece asked for ahead (`next`, dropped if < 600 s left); else `POST /lease { addr,
ref (bb-ref), slots: BBGpu.maxTargets (256), who }`. Only an answer with string `lease` and `from` is the API's
(`api()` 20-28); its `Date` then sets the server clock skew (`common.js:358`, ignored within 30 s).

API order: target (503 "no open puzzle") → address required/mainnet/not a puzzle's (400) → `ref` dropped if bad, own,
or a puzzle's → `slots < 256` → 426 → rate limit (429 "too many requests") → open limit (429 "too many pieces open")
→ given-back limit (429 "too many pieces given back") → Shuffle wait → limits again if it waited → `nextChunk` →
1 + Poisson(191) check offsets (≤ slots−2), 255 places always drawn and hashed (`ringers.js`), decoys to 255 →
`targets = [puzzle hash160, …shuffled]` → `counted(client)`. The answer carries `hold` (HOLD_MAX: how long an outage
may hold the lease past its end and grace). The page checks `L.address` and `targets[0]` against the built-in
`BBPuzzles` and stops if they differ (600-604). T: pool.test "426, reload", "slots 256 (and more): a piece with
256 targets", "/api/pool tells the mean", "a lease says how long an outage may hold it…"; poolfault "the lease refused:
a 429 is waited out 10-15 s…", "a lease for another address than the puzzle's own, or with another first target: the
search stops…", "a kept piece within 2 minutes of its end goes back to the pool at Start…", "the piece asked for ahead
with under 10 minutes left is given back, a fresh one searched".

Page reaction to a failed lease (578-593): 426 → the page reloads itself and searches on (`reloadNow`, `bb-426`),
a second 426 within 10 minutes → stop; `err.refused` (API JSON 4xx other than 403/408/429) → stop with the
reason; 429 "given back" → 15 min; 429 "pieces open" → 30 s; other 429 → 10-15 s random; anything else (5xx, no
answer in 30 s, non-API page) → 30 s. T: poolfault (as above); pages.js "a lease the API refuses for good stops the
loop; a request with no answer is given up after a while, then asked again".

### 3.4 Search (`gpu.js Engine.search` 907; page 598-678)

- A chunk is cut into per-thread segments of whole steps (2K+1 keys): the last threads walk past `to` by up to ~0.4 %
  of a piece (`seg` 864). A range starting at K+1 starts one key lower.
- Walks of a few seconds; a walk counts only when it passed: the chain check (each thread's centre; failures → a
  repair pass of the failed spans), sentinels (one in EVERY lane every walk, random step/offset, must come back once
  from exactly its place), every hit's key re-hashed, and the probe (every target found in the card's copy). A walk
  with a sentinel/hit/probe wrong is walked again once with the wrong sentinels re-planted; wrong again → error
  `gpu-wrong` (`wrong()` 457). A repair job's fifth failure is a hard fault.
- `onProgress` gives `pos { chunk, done, shape }` = end of the last walk that passed; the page stores it in `piece.pos`
  and every `KEEP_MS` (30 s) in `bb-pieces` with `live` and `tab` (628).
- `onHit(key, i)`: `i === 0` (the puzzle) or any puzzle address (`PZ.which`) → `BBKeep.take` at once (663-672); other
  targets are check keys, deduplicated into `checks`.
- The next piece is asked at 50 % (625). Past `reportDeadline(L)` the search stops (633).
- Counters for the report: `onCheck` → `checks`, `onRepair` → `repairs`.
T: checks.test.js (every message, e.g. "a piece of 2^33 keys on each of the … shapes of the ladder", "stopped after a
readback with missed sentinels: the pos stays…", "… resumes … the keys found after each are exactly the ones again()
names"), faults.js (mutants), field.test.js, gpu.js.

### 3.5 Ping (page 641-653 → API `ping` 896-934)

The first 5 s after the start, then as often as the pool asks (`ping_s` in the lease's and the ping's answer: `POOL_PING_S`,
20 s; longer as more leases are open, 400 pings a second in all, at most 50 s so that each sweep's window hears every page;
no `ping_s`: every 5 s), with the speed since the last one. A lease counts as searched for 2.5 times that interval; a resumed piece pings at once with rate 0 (621). 200 →
`pingWait` as told, `unreached` false, `expires` and `hold` taken (always in the answer). API refusal (404 no such open
lease, 410) → `gone`, the search stops; a 410 is logged with the server's words, "puzzle #N is solved…" or "the lease
expired" (its end and grace passed, the quiet time of an outage let off), a 404 as "no longer yours" (693-700).
Anything else → `unreached`, the wait doubles to 60 s. Server: the speed is capped at 2 × the proven rate of the
network (`provenRate`: max of its last 8 done pieces) or 5e9 unproven; first ping sets `pinged=1`, first with a speed
`pinged=2`; a ping with no `idle` first writes into the lease the quiet time an outage held it for past its cap
(`held`, 3.10; the quiet time it took into account is not counted again, `held_to`), then extends it; `idle` pings (Stop, hidden tab) are not swept as silent and do not extend. Answer
`{ ok, expires, hold, ping_s }`: the lease's end and `HOLD_MAX − held`. Hidden tab: an `idle` ping on hide, a rate-0 ping on
return (844-859). T: pool.test "a ping 10 minutes past its end, before the sweep: 410", "stopped and kept for later
(idle): still yours", "page 1 pings first: 200, its end and cap moved on…"; poolfault "a ping refused because the
puzzle is solved…", "a tab hidden mid-search pings \"idle\"…, and at once (rate 0) when shown again", "at its cap:
a lease held past its end by an outage is still the page's after its first ping…".

### 3.6 Report and credit (page `report` 298-335 → API `report` 825-875)

The page reports a finished piece at once with `{ lease, keys: checks, rate, stats: P.takeFaults(), gpu }`, saved in
`bb-pieces` as `report` before each try. API: 404 no lease; 409 "this lease is <status>"; over → 410 (`over=1`);
lapsed → 410 "the lease expired"; every check offset present → `done`, credit (totals, player row from the first
credited piece, invite written then), `rate` = min(page rate, 2 × keys / ran-ms) where ran is from the lease or the
`who`'s previous report, ≥ ¼ of the lease time (`reportRate` 700); fault counters (clamped 0..100) into
`fault_stats`; suspects listed when checks/repairs/faults/relapses > 0. Missing → `failed` + redo (2.1) → 422 with
`back`.

Page: credited → session counters, `me()` and `refresh()` (`reread`: at most once in 5 s); no API answer → retry 5 s
doubling to 2 min while `serverNow < reportDeadline(L)` (`expires + 600 s`, + `L.hold` once `unreached`: the server's
`hold`, or `HOLD_S` = 1800 for a piece kept before it was told) and `unreached` saved at once; 409 "… is
done" → success; other refusal → dropped, logged; 422 → `cardFault` (3.9). T: pool.test "a piece reported 4 s after
its lease, claiming 1e10 keys/s: credited … 2 x 2^16 keys in 4 s", "a credited report with counters", "… lists the 5
pieces of that network and card…"; poolfault "a proxy's HTML 404 for a report is sent again and credited",
"(409 'this lease is done') is a success", "a report with no answer is kept in bb-pieces at once…",
"the front unreachable 25 minutes…"; pages.js "a finished piece whose report cannot get through (a 503; a 200
that is not our server's…) is kept, and sent on the next visit". Report answered 410 "the lease expired": pool.test
"... its report with every check key: 410 \"the lease expired\" too, not credited"; poolfault "a report answered 410
\"the lease expired\": the server's words in the log, the report dropped, the next piece".

### 3.7 Stop, close, reload, crash, resume

- Stop (`stop` 749): the search stopped; the piece asked ahead released (`dropNext`); a piece with a `pos` kept in
  `bb-pieces` and pinged `idle`; one with no pos released only once its search has ended without a key
  (`releaseAfter` 686). T: found-e2e "Stop in the first second of a piece: the lease is not given back while a
  readback can still bring the key", "no key in flight: the lease goes back once the search has ended".
- Close / full load (`pagehide` 767): `bb-autorun` held (it is from Start on); the piece asked ahead released by beacon; the current
  one kept (`keep()`) + idle beacon; one with no pos whose search has not ended is not released (it goes back by
  silence or expiry). T: poolfault "closing the tab with a piece kept gives back the piece asked for ahead…",
  "a tab closed after a Stop, before its search has ended, does not give the piece back", "a full load of the page
  mid-search continues the kept piece by itself (bb-autorun)".
- Crash: the 30 s `live` copy remains; the same tab after a reload (same `bb-tab`) continues it at once; another tab
  waits 90 s (3.8). T: pages.js "the searcher page: a piece keeps its place while searched (a crashed tab resumes); deadlines on the server's clock".
- Resume: `resume.checks` keeps only check keys `again()` says are not walked again; a pos of another shape restarts
  from that pos's chunk start (611-615). T: poolfault "the shape there and back…".
- Kept pieces of a solved puzzle are dropped (`dropSolved` 512-529: `stats.found.puzzle`, or `/api/puzzles/N`
  solved and not unread). T: poolfault "a kept piece of a solved puzzle is dropped, one of a puzzle still open is
  continued".

### 3.8 Two tabs

Each tab has its own `bb-tab`; `bb-pieces` is a list by lease. `kept()` leaves a piece whose `live` is < 90 s old and
belongs to another tab (503), whatever its deadline; Start takes a kept piece out of the list, so two tabs never
continue the same piece. Faults are shared (`bb-gpu-health`), a pause is per tab. Find records merge across tabs
(`storage` event, `merge` 84). T: pages.js "another tab's live piece is left alone, its deadline near or not … this
tab's own after a reload is continued at once"; poolfault "a 422 for the piece before…: another tab's kept piece too (the same card searched
it)"; found-e2e "a payout address given in another tab…" (three scenarios).

### 3.9 Card faults: gpu-wrong, 422, relapse, pause, test, lost device, too slow

- `gpu-wrong` during a piece (708-735): the piece kept from its start with no check key (`restartEntry`), every other
  kept unfinished piece too (`restartKept`), `recover`: count the fault; at the 3rd in 30 min `pauseCard` (10 min,
  `PAUSE_MS`), else full self-test (it replays the sentinels the card got wrong) until it passes. After a Stop the
  piece is still restarted and the fault counted, but a 3rd fault does not resume by itself (725); if a new Start is
  running another piece, that one pauses.
- A failed report (422) → `cardFault`: kept pieces restarted; while running the current piece is stopped and handled
  as above; while stopped the fault is counted and the next Start tests the card.
- Relapse: a `gpu-wrong` within 30 min of a passed test that replayed the wrong keys → logged and counted
  (`card.wrong`, statistics only).
- "Test the card now" (419-438): only while paused; passed → unpause and go; failed → fault counted, pause kept.
- Lost device (`lost` 833): a fault; at the limit pause, else restart in 5 s, the piece continues from its pos.
- Too slow (634-640, 687-692): three visible minutes in a row each under 80 % of `keys / (4 × lease_minutes × 60)` →
  stop, release, `tooSlow` holds Start until a reload.
T: poolfault "a piece searched again after gpu-wrong…", "gpu-wrong after a Stop…" (×2), "gpu-wrong of the search stopped before its first progress…", "a 422 for the piece before…", "a card too slow to finish a piece…" ("…not one near the line or slow for a minute"); pages.js "Test the
card now…"; checks.test.js "a fault the self-test's one-step replay cannot show is a relapse to the page"; poolfault
"the card lost mid-piece on the pool page: a fault counted, started again in 5 s, the piece continued from its place".

### 3.10 Give back, expiry, silence and the outage rule (`pool.js:999-1110`)

- Sweep every 60 s (`SWEEP_S`; `POOL_SWEEP_MS` for tests, 1 s to 1 h): leases past `expires + GRACE (600 s)` and
  non-idle beats silent > `SILENT (300 s)` → `expired`, chunk to `retry`; `over=1` if the puzzle is over.
- Outage: each sweep looks at the window since the last; if ≥ `OUTAGE_PAGES` (10) non-idle beats from ≥ `OUTAGE_NETS`
  (3) networks were expected and ≤ 2 % pinged, the window is quiet. So is a window longer than two sweep periods with
  as many pages expected, whatever pinged in it: the API itself did not run (a process, container or VM paused, a host
  asleep, the event loop held up) or the clock jumped on, and nobody could reach it (`hearing` 862, "no sweep for N s"
  in the log). Silence and time past expiry leave out the quiet time since a lease's last ping, up to `HOLD_MAX` =
  1800 s less what the lease's pings already wrote into it (`held`). Kept in `meta.hearing`; at start the API's own
  downtime is quiet too when it expected enough pages, and it keeps expecting them (`expect`) until heard or `HOLD_MAX`.
- A ping with no `idle` moves the lease's last ping to now, so it would wipe out the quiet time let off since the one
  before. Up to the lease's cap (`issued + LEASE_MAX`) the ping's extension covers that; what the outage held it for
  past the cap is written into the lease first (`held` += it, `expires` = the new cap), so a lease at its cap held past
  its end is not expired by its first ping after the outage. The ping's answer gives `expires` and `hold` (`HOLD_MAX −
  held`), the page's deadline for its report (3.6).
- The quiet time a non-idle ping took into account (into `held`, or covered by its extension) is not counted again:
  the ping writes its time into `held_to`, and a lease's quiet time counts from the later of its last ping (else its
  issue) and `held_to` (`heardFrom` 856). Without it the last ping was lost to an `idle` ping (a hidden tab: its beat has
  no `seen`) or a restart (beats are memory only), and the next ping counted the same outage from the lease's issue
  again, into `held` a second time (bounded by HOLD_MAX all the same).
- A lease held so counts as open for its network (`openCount` uses `expires > now − GRACE − HOLD_MAX`).
- Which pages are expected: those whose last ping had no `idle` and whose lease is still open. A page answered 410
  for a solved puzzle drops its beat at once (`overLease`), so a solved puzzle's pages going quiet is no outage; one
  answered 410 "the lease expired" stays expected until the next sweep gives its piece back (at most a minute); a
  report taken (credited, or failed: 422), a release or a find drop it too; an `idle` ping makes it not expected (its beat dropped every
  5 minutes once the lease is not open: `dropIdle` 1142).
T: pool.test 818-963 ("40 searchers…", "no ping from anyone for 35 minutes: still open", "36 minutes: back to the pool
all the same", "the only searcher (2 pages) closes the laptop…", "a farm (8 pages) and an office (4)…", "solved: its
40 pages are answered 410…", "the API restarted (down 0 s), the outage goes on…", "51 minutes: back to the pool", "12
pages pinging for 6 hours: every lease at its cap…", "page 1 pings first: 200, its end and cap moved on…", "... and not
past them: back to the pool (held at most HOLD_MAX in all)", "... shown again, its next ping: the outage not counted a
second time", "... the API restarts, its next ping: the outage not counted a second time", "the API stood still 7 minutes, then its overdue sweep: all
12 pinging leases still open", "... a lone searcher's 2 pages over such a freeze: back to the pool as silent", "an idle
beat … dropped once its lease is not open"); poolfault "the front unreachable 25 minutes…", "at its cap…".

---

### 3.11 A lighter load (`gpu.js` `Governor`, `rest()`; `pool.js gpuLoad()`)

The searcher page's Full / Eco / Quiet (`bb-load`: 1, 0.5, 0.25) is passed as `opts.load()`, read before every
batch, so a change reaches the running search at once. Below 1 the engine rests between batches: after a pace's worth
of work (`pace.ms`) it drains the queue and waits `worked × (1 − duty) / duty` (in `engine/rest.js`, a worker, since a
hidden tab's timers are held back; never more than `ms + 2 s`; the work counted at most `WORK_MAX` 4.5 s, a rest at
most `REST_MAX` 15 s; a Stop ends it at once). The Governor aims at a share of the card's full speed, not of the time:
at the drains (when the keys counted are the keys done), over windows of at least `LOAD_WIN` (2.5 s), it compares the
speed with `fullRate` and moves `duty` by `(want / got)^0.7` within 3%..97%. `fullRate` is learnt in windows at full
while the tab is seen (a search started below full runs at full until it has one), never from a window with a repeat
walk or a repair pass in it, never more than 20% lower at once; `stepMs` (walk lengths) is not learnt under a lighter
load; the duty learnt is kept per load on the engine (`govDuty`) for the next piece. Eco starts at 95% work:
measured on an RTX 3090, any gap drops an NVIDIA card to ~800 MHz, so 95% work = half the speed at half the power,
as many keys per joule. The pace learns nothing from a rest (`lastT`); the rate shown counts it. A card too slow at a
lighter load stops as at full (`tooSlow`, with its load: the reason says to choose Full; a heavier load clears it).
T: pacer.test.js "the governor of a lighter load"; gpu.js "a lighter load (opts.load)…"; poolfault "the graphics
card's load…".

## 4. Find flows

### 4.1 A pool find (onHit → seal → hold → /found → record → close → claim)

1. `onHit` (pool.js:663): `BBKeep.take({ source:'pool', key, puzzle, address, payout: runAddr, lease })`: fresh salt,
   `commitment = sha256(key32 ‖ payout ‖ salt32)`, body `{ lease, key, salt, payout, commitment }` sealed for
   `/api/pool/found` (`seal.js`: ECDH P-256 + HKDF + AES-GCM, path bound in), `chk` sealed for found/check; stored
   in `bb-win` without the key; `run()`.
2. The search ends (`key` or `won`): `win()` 780: stops, drops the ahead piece, drops the piece from `bb-pieces`,
   `winData`, `BBKeep.hold` (retries the seal every 10 s until kept), then shows the card (or `BBNav.go` to the own
   page).
3. `run()`: before the find is told, pings the lease (rate 0) so it is not swept for silence (432); posts the sealed
   bytes; a 200 must be sealed (`isTaken`); answer opened → status/receipt.
4. API `found` (480): key format → lease row (none → `pruned`) → addresses read (503) → key outside the puzzle's range
   → 422 → a resent known commitment of this lease → 200 already (no point multiplication) → `gate` (10 keys/min per
   network → 429; queue 256 → 503, at 192 already for a key with no lease (`pruned`, `/solo`), a released/failed
   one's, or a lease's past its 2 keys waiting at once; key must open the address, else 422) → `serial(puzzle, record)`.
5. `record` (511): outside the piece, not `pastEnd`, and another lease's find stands → 422 "not in this lease's
   piece"; lease released/failed → 409 + vault `refused`; checks (addr, payout = lease addr, salt, commitment) → else
   vault `failed` + 422/400; a find of the puzzle exists: same commitment → 200 already; same lease → 409 replay;
   else `also()`; first find → vault file (fsync, read back) + row `held`, then `closePiece`, then `createFind`
   (claim signed if coins read, receipt signed, row, `wal_checkpoint(FULL)`), answer 200 `{ ok, find }`; claim sent
   after the answer (`setImmediate` → `sendAll`). Anything that fails after the vault file (`afterKeep`: a row that
   cannot be written) → 500 (the page sends it again: recorded once, one claim), the owner told once (critical), and
   the next tick runs `reconcile` again, which resumes the find from the vault if the page is gone (/solo's find with a
   payout the same).
6. Start stays disabled while the kept find's puzzle is the pool's (`findBlocks`).
T: finds.test 54-180 (each assertion of the first find), "the vault cannot be written (a full disk): the find is not
answered 200 … the piece is still open", "a find that fails after its key is in the vault, sent again by its page before
any round: recorded once, one claim", "a /solo find with a payout that fails after its key is in the vault: 500, the
owner told, the next round resumes it"; found-e2e "happy path…", "reload while the server is being told: the same
sealed bytes again", "pool (…): the first seal fails…".

### 4.2 Find past the piece's end, from an expired lease, a second find, a pruned lease

- A key in the puzzle's range but outside the lease's piece is the lease's find while no other find stands
  (`record` 512); `closePiece` marks the piece holding it `keyed`. Once a find stands, a key outside the piece and
  not within `pastEnd` (≤ 1/128 of the piece past `to`) from another lease → 422, nothing written. T: finds.test "the
  real key outside the lease's piece: 200, a find of that lease", "the key from a lease whose piece does not hold it,
  after the find: 422", "pieces given back after it: … the one with the key is not"; found-e2e "pool: the key of
  the puzzle found past the piece's end…"; /proof: found-e2e "/proof's Verify of a key just past its piece's end".
- Expired or redo lease: taken as any find (only released/failed are refused). T: finds.test "B holds the piece A
  held … the first written is the find"; redo: finds.test "a find from a lease in \"redo\": taken".
- Second holder (same key, another lease of the piece or the one just before): `also()` 577: one row per lease in
  `also_found`, status `already_found`, no prize, an info notice at most hourly; another commitment from the same lease
  → 409. T: finds.test "the second: 'the key was already found'…", "the first from that lease: 'already found'; another
  salt from it: 409, a replay"; found-e2e "a second finder…".
- No lease row (pruned after 30 days): key length gives the puzzle; unread → 503; wrong key → 404; solved → 404 "spent
  already", nothing kept; else vault `pruned` + 404 "write to support". T: finds.test 805-820, 2108.

### 4.3 /play and the lucky key (`/solo`)

Page: `/play` (`play.js:170-219`) keeps the hit at once if it opens the address and the puzzle is open (or lottery);
the lucky key (`app.js:159-180`) draws a key of the target every 1.6 s while visible and not searching, checks it
locally, on a hit stops drawing and `hold()`s it. Payout: the saved `bb-addr` only if `payoutOk` (mainnet, not a
puzzle's), else none. API `solo` (611):

1. puzzle 1..160 (400); addresses not read (503); key in the puzzle's range (422); commitment without salt (400).
2. A resend known by commitment (find, or kept row) → 200 already, a `.ots` with it kept.
3. Radar solved → 409 before any multiplication. `gate`.
4. `serial`: payout is a puzzle's → vault `badpayout`, 422; commitment mismatch → `badcommit`, 422.
5. `prize()`: unread → 503; coins unreadable → 503; no prize coin and no find → 503 (radar says open); no prize coin
   with a find → 409 "spent already". On 503 the key is kept first (with `held` salt+payout if given).
6. A find stands → 200 already (same commitment, or same source+payout) or a fresh `already_found` receipt (no row).
7. With payout → find (server salt if no commitment), 200 `{ first: true }`; without → vault `kept`, 200 kept with
   `deadline = created + LUCKY_HOURS`.
8. `/found/address` (675): proves the salt against the vault key over `''`; in time → find with the original
   commitment and `committed: ''`; another address → 409; after the deadline or after the sweep → `owed` + notice.
9. `vaultTick`: kept with a held payout → the finder's find; no address by the deadline → the pool's own find
   (`swept: 1`, finder 0).
10. Unpay: a 422 "puzzle address" for a /play or lucky find → `unpay()` reseals without payout while the page holds the
    key; the card asks for an address.
T: finds.test 831-1088, 1844-1912, 1978-2030, 2074-2106; found-e2e "/play: a key for an open prize…", "/play without a
payout address in time (LUCKY_HOURS short): the pool claims it; the address given late: owed", "home: the lucky key
hits an open prize…", "/play: the key hit, then the last readback fails…", "/play: the key comes after an in-site
link left the page", "/play and the find card: a stored payout address that is no payout address…"; pages.js "/play: a
Stop while the card starts…", "/play's CPU lottery ticket never runs past the puzzle's last key".

### 4.4 .ots (OpenTimestamps)

After the find is first sent, `stamp()` (246) asks the calendars for the commitment; while the page still holds the key
the find is resealed with `ots` and sent again (`resendOts`); the server keeps the first valid one (`laterOts`,
`otsOf`: ≤ 16 KB, must stamp the commitment, a bad one dropped silently). A page that lost the key sends `{ commitment,
salt, ots }` sealed to found/check until it answers `ots: true`; a `.ots` not taken (200 without `ots: true`, 413, an
API refusal) goes 3 times then no more; a proxy's 408/403/404 does not count. `GET /api/pool/finds/<c>.ots` serves it
once the find is visible. T: finds.test 1090, 1740-1787, 2197; found-e2e "the find goes out before its stamp…",
"a .ots made after a reload…", "three times, then no more", "(413) …", "proxy's 408 page …
sent again", "no calendar answers: the find goes on without the timestamp".

### 4.5 The claim: sign, send, bump, reorg, race, sweep, publish (`finds.js watch` 786-934, every `FOUND_CHECK_SECONDS`)

- Split (`splitOf` 337, `claimkit.build`): the searchers' part `searchersSats(n)` = (floor(n/10) − 1) BTC, of it the
  finder `finderSats(n)` = 1 BTC (with its own work share if in the top) and each of `finds.shares` its work share
  (`workSats(n)`, the rest, split by `workSplit` over the top 50 of `puzzle_players` for that puzzle, the find's own
  piece counted; fixed when the find is written, every claim and bump signs the same outputs); the pool the rest less
  the fee (fee ≤ 0.3 % of the prize, `MAX_FEE_SHARE`). No shares (a find from before them, or no work): the whole
  searchers' part to the finder. A swept find has no finder: its bonus is the pool's, its shares are paid all the same
  (none: all the pool's). Every coin's amount is proven from its
  raw tx before signing (`proveCoins`); a mismatch signs nothing and tells the owner once per coin.
- Every signed tx goes into the vault file before it is sent (`keepTx`). Sent only to Slipstream (`send1`), at once and
  every `FOUND_RESEND_SECONDS`; after a restart all at once (`lastSent` empty).
- Unreachable (no answer, 5xx, 403/408/429, non-JSON) vs refused (a JSON 4xx); the owner told once per outage, at most
  hourly (`sendAll` 733-768).
- Bump: only a MARA block (coinbase "MARA Made in USA") after `w.after` without the claim, and not while unreachable →
  re-sign at max(1.5×, market, Slipstream min) ≤ `topRate` (`bump` 977). At most 12 blocks looked at per round.
- Slipstream refusal with a higher minimum → re-sign at once at min(top, its minimum); above the top the owner is told
  once.
- Race (some claim coins spent by another tx) → re-sign on the coins left at the top rate, told once.
- Reorg (mined, then not) → `mined` NULL, re-sign at top rate, told; `shown` stays (the pool stays moved on).
- Mined: later confirmed coins worth more than their input fee are swept to `rest` (the pool) and bumped like the claim
  (`sweepRest`, `bumpRest`); coins under `MIN_COIN` hold the key at most `FOUND_SMALL_HOLD_HOURS` after the claim is
  deep and only while confirmed; ≥ `MIN_COIN` hold while confirmed (swept), and unconfirmed (anyone can send one with
  a fee too low for any block) at most `FOUND_SMALL_HOLD_HOURS`, the owner told once that one holds (only while it is
  within that bound, not while a confirmed coin holds past it) and once that the key went out past it (`prizeLeft`).
- Publish when the spend is `FOUND_CONFIRMATIONS` deep, every other coin spent deep and nothing worth sweeping left:
  `claimed` (ours) or `taken`; key, salt (the find's own, also from `.prev`), claim hex, piece become public.
- Unsigned after `FOUND_UNSIGNED_ALERT_MINUTES` → told with the reason's kind, again hourly, and once signed.
- A tx missing from a vault file read from `.prev` → re-signed (same tx, RFC 6979) and sent, told once.
T: finds.test 187-249, 334-537, 548-554, 1208-1306, 1513-1546, 1580-1601, 1643-1690, 2126-2162; kit.test.js "#71: 6 BTC
to the finder…", "signed again 30 → 2000 sat/vB: the finder's output stays 6 BTC…", "check: fees over 0.3% … refused".

### 4.6 found/check, /send, the `.bbfind`, /proof

- `check` (467): in the clear → `{ hidden: true }` until the find is visible; sealed with a salt that proves it (the
  vault key recomputes the commitment over `''`, payout or its normal form) → the view (+ `ots: true`); a salt that
  does not prove → `{ recorded: false }`. A kept or `also_found` key is told only with the salt, ever. T: finds.test
  158-167, 277-299, 840-841, 902.
- `.bbfind` (`keep.js file` 471): `{ v:2, what, path, sealed, puzzle, address, payout, commitment, lease?, source,
  created, address_request?, check? }`, offered after 2 min without answer, offline or without storage.
- `/send` (`send.js`): validates the file, posts `sealed` to `path`, then `address_request` once the find is taken,
  then shows found/check's state. T: found-e2e "the file sent from another device on /send…", "/send: a .bbfind
  with the address given after the find delivers both, the find first".
- `/proof`: lists `/api/pool/finds`, verifies the commitment, receipt (`RECEIPT_PUB`), piece and `pastEnd` in the
  browser; the claim's coins and the prize left on the address are looked up at mempool.bumblebeam.org, at
  mempool.space when it does not answer (per lookup), the text naming the one that answered or neither. T: found-e2e
  "/proof: a published find verifies in the browser; tampered ones are flagged" (with "mempool.bumblebeam.org answering
  503 / … not reachable: each lookup asked mempool.space after it…", "mempool.bumblebeam.org answering: the text names
  it"), "a receipt signed with a key that is not the published one: shown as worthless".

---

## 5. Radar and server life

### 5.1 Radar reads (`server.js poll` 561, every `POLL_SECONDS`)

First start (`init` 548): reads the 2015 puzzle tx and refuses it unless its 160 outputs equal `puzzles.js`. Each round
reads every unsolved address and solved ones every 30 min (4 at a time); `refreshAddress` 495: a lower tx count, or the
same count with a new confirmed txid on the newest page while the newest held tx is within 100 blocks → full re-read;
a re-read missing a tx deeper than 100 blocks (or any while the tip is unknown) is an error, the address kept; a first
read with no tx is an error (stays unread). Then the tip, the price (every 10 min), `compare` (events: solved,
claiming, exposed, top-up ≥ 0.01 BTC, target move; none for an address read late), knock notes (`refreshNotes`
269-285: 40 node reads a round, kept in `state.notes`; a text over 80 characters or with a control, U+FFFD, bidi or
invisible character (U+200B–U+200F, U+202A–U+202E, U+2066–U+2069, U+FEFF, U+061C) is stored as no note; shown on the site, `/api/knocks` (`knocks` 293-306), a puzzle's
history (`history` 286-291) and the home page, only if approved (`noteShown` 225-256): in `knock-notes.json` or by
the owner from the dashboard, and not hidden by the owner (`DATA_DIR/knock-approvals.json`). A note not approved is
logged and listed for the owner in the dash stats' `knocks` (`dashKnocks` 307-329, §5.4), never on the site; the
owner's decision (`POST /dash/knocks/approve`, `decideKnock` 330-346) shows it or hides it on the site at once). The first error-free round sets `baseline`; radar posts only after it.
Health: 200 while the last good round (tip read, ≤ ¼ addresses failing) is < 5 rounds old. T: server.test 85-110,
196-284; owner alerts 130-143 ("the node down for longer than NODE_ALERT_MINUTES: the owner told"); knock notes
and the radar post cap: server.test "the knock on #71, its txid approved: its OP_RETURN text shown", "the knock on #72,
not approved: listed, its text not shown", "dash stats knocks: the two notes not approved waiting…", "/api/knocks:
still no text of a note not approved", "the home page (filled in by the API): the approved note only", "approve #72
from the dash…", "hide #71 (approved in knock-notes.json)…", "restarted: #72 approved from the dash still shown", "... one sent (the 30th this hour), the other two not"; `/api/price`:
server.test "/api/price: the node's USD price and when it was read".

### 5.2 Start, stop, crash, reconcile

- Start: umask 077 and chmod of `DATA_DIR`; `state.json` unreadable → exit; unparsable → kept aside, start empty;
  `createPool` (keys, DB, the check keys of a database from before moved out of the lease rows (below), `fingerprint`
  check: another secret or chunk size → refuse, back_counts version, `issued` backfill, `hearing` restore, `prune`,
  `checksSweep`, `compact`); vault check file (`vault.js:96-121`: wrong key → refuse; damaged `.check` →
  remade; bad files listed); `checkSettings` (payout address set/valid/not a puzzle's, vault key in env, transport and
  receipt keys equal the published ones) → `refuseStart` (log + owner notice at most every 10 min) unless testing.
  Outside testing (`TESTING`: `POOL_TEST_PUZZLE` or `POOL_ALLOW_TEST_KEYS=1`): `TG_BOT_TOKEN` or `TG_OWNER_CHAT_ID`
  empty → a loud `settings: !!!` line (the start goes on); both set → a "started" owner notice ('info': the code's
  hash, the target) once listening.
- `lease_checks` at a start (`pool.js`, after `meta`): the table, its two triggers (made again each time, so they are
  this build's) and the partial index `leases_checks_old` (lease rows still holding check keys: empty on a database of
  this build, so the move reads nothing). In one transaction the open leases' check keys of a database from before are
  copied to `lease_checks` and every row's `checks` set NULL (given-back rows kept theirs until pruned); at every
  start, a no-op once done, and rows an older build wrote in between are moved the same way. It commits before the
  `fingerprint` check: a database of another secret is moved too, then refused as ever (the move depends on no
  secret and loses nothing). The build before this one reads `leases.checks`: on this database as it is, the report
  of every lease this build gave fails there (500, the piece back when it runs out); the way back is to put the open
  leases' check keys into their rows first, the API stopped (README, Deploy, step 4), and this move runs again at the
  next start of this build. `checksSweep` (start, then daily with `prune`): a `lease_checks` row whose lease is not open
  is dropped, an open lease without one is given back as `expired` (never credited: `report` answers 410 "the lease
  expired" for one it meets first); both are said in the log, neither should happen. `compact`: after that move
  (`meta.vacuum` = `due`), once, before the API listens: `VACUUM` (`db.js vacuum()`, its temporary copy in `DATA_DIR`,
  not the container's memory-backed `/tmp`; the WAL cut off after it) when it frees at least `POOL_DB_VACUUM_MB` (64)
  and a third of the file and `DATA_DIR` has two and a half times the data's size plus 128 MB free; else the start goes on and says
  so (no room, an error, `dbstat` failing: tried again at the next start; 0: left to `node api/db.js vacuum`). The pages try again
  meanwhile and the time the API did not run is quiet time for the leases (§3.10). T: db.test "a database from the
  build before: moved over at the start", "the sweep that sets right what the triggers could not", "the file of a
  database from before, rewritten once at the start".
- `createPool`, before the first sweep, and each `reconcile`: `closeCut` (finds.js): every vault file (row `held` or
  no row at all; a row of another kind, the same key kept before as failed or refused, counts too) holding an
  unwritten pool find that checks (key, payout, salt → its commitment) → its lease closed (`closePiece`) whatever its
  status but `found` (open, run out, given back, sent for a redo, credited): its piece or slice out of
  `retry`/`subretry`, never handed out again. Before the addresses are read (the lease names the puzzle) and whether
  the find can be resumed or not; a file that fails is left to the next round, the others still closed. The case: the
  close's commit lost (`synchronous = NORMAL`; the vault row is checkpointed) or the close threw, and the lease ran
  out or went back before the find was resumed.
- First finds tick, and the tick after a find failed past its vault file (`afterKeep`): `reconcile` (1128): a vault
  file without row → row (`find` in it → resumed; else `unknown`, told);
  a held row whose file has an unwritten find → `createFind` (its lease closed if not yet); not resumable (another
  find stands, salt missing, file does not check) → told once (`told`).
- Stop (SIGTERM/SIGINT) or uncaught exception (`shutdown` 783): no new connections; `finds.drain` (30 s, 10 s on a
  crash; new finds 503 "restarting"); idle connections closed; `state.json` written; pool timers stopped; DB closed;
  pending Telegram posts ≤ 2.5 s; hard exit after drain + 5 s. Compose gives 40 s.
T: server.test 118-121, 350-494, 570-572 ("a POOL_VAULT_KEY that does not open the vault's check file: exit 1", "crashed again: …
not told again within 10 min", "outside testing, no Telegram for the owner: a loud warning naming both settings");
finds.test 1318-1353, "a find cut off with its piece not closed", 1358-1455, 1467-1499, 1562-1565, 1726-1728, 2172-2188; pool.test "another secret on the same
database: the pool will not start".

### 5.3 Telegram

Radar posts (public chat, with the site link) only after `baseline`; owner notices (finds, vault, claim trouble, node
alerts, crash, refused start) never carry a key, piece or address. Hourly caps 30 radar / 20 info / 100 critical, kept
in `telegram.json`; dropped ones are counted in the next owner post (or a 15-min notice). Three tries, 10 s each, no
retry on a 4xx other than 429; that refusal is logged naming the setting to check (`TG_BOT_TOKEN` on a 401/404,
else the chat's: `TG_OWNER_CHAT_ID`, `TG_CHAT_ID`; a 400 also says the message itself may be refused). Outside testing,
when both Telegram settings are set, each start sends the owner a "started" notice (`startedText`).
T: server.test "the first owner notice of a start (the vault's check file made) refused: the log names
TG_OWNER_CHAT_ID, and that a 400 may be the message itself", "the owner's \"started\" notice: the code and the pool's
target, or that it is not known yet", "the first notice of a start, Telegram failing twice: it gets there at the third try", "the owner
told of the crash once, though the info notices are used up this hour"; the radar's cap: server.test "three puzzles
given 0.02 BTC: three radar posts", "... one sent (the 30th this hour), the other two not (said in the log)", "... not
counted as owner notices dropped".

### 5.4 Dash stats (`dash.js`, `server.js:225-256, 307-346, 836-842, 910-929`)

Off unless `DASH_PORT` and `DASH_TOKEN` are both set (one alone: off, said in the log); a token under 32 characters
or with a space refuses the start naming `DASH_TOKEN`, in tests too. A second `http` server on `DASH_PORT` serves
`GET /dash/stats`, `GET /dash/searchers` (every searcher's address, keys, pieces, first and last seen, inviter and invited, ranked as the public top, at most 5000, cached 15 s: for the owner's labels) and `POST /dash/knocks/approve` only: the bearer token first (both sides hashed, `timingSafeEqual`),
else 401 on any path; then the path (404), then the method (405: GET only for the stats, POST only for the approval). The body is built at most once in 15 s from what the process holds: `stats()`,
`pool.js dashStats` (1053: totals, `issued`, the leases' statuses by index, `history('7d')` by the hour, the quiet
windows of the day), `finds.js dashStats` (1262: finds and `also_found` by status and time, vault rows by kind,
Slipstream's last sends), `report.js` (the `faults.js` rows of 7 days, suspects and `limit_log` of the day) and
`dashHealth` (node, Telegram, start, code). Counts and statuses only, but for `knocks` (v1's extra field,
`dashKnocks` `server.js:307-329`, `dash.js:62`): the knock notes not shown on the site, read from `state.notes` (no
node read), so the owner can read them and approve or not: `waiting` (`txid`, `puzzle`, `time`, `sats`, `text`, and
`hidden: true` on one the owner hid: newest first, at most 200, the text a plain string as stored, at most 80
characters with no control or bidi character (`opReturnText`; cut at 300 in the stats for an older stored one),
escaped by the dashboard; no payer address), `approved` and `total_with_text` (counts), `approved_recent` (the last
50 shown, the same fields, to hide one again).
`POST /dash/knocks/approve` (`dash.js:72-95`, `decideKnock` `server.js:330-346`): `application/json`, at most 1 KiB,
exactly `{"txid": "<64 lower-case hex>", "approve": true|false}`, else 400; a txid that is no knock with a note: 404.
Shown = (`knock-notes.json` ∪ approved here) − hidden here (a hide holds for a `knock-notes.json` one too). Kept in
`DATA_DIR/knock-approvals.json` `{approved, hidden}` (written whole: temp file, fsync, rename; 0600). `decideKnock`
builds the new sets, writes them, and only once that succeeded puts them in force; a write that fails throws, 500,
memory and the site unchanged. One that cannot be read or parse (kept aside as `.bad-<t>`) sets `DECIDED.broken`:
`noteShown` false for every note (fail closed: a hidden note must not come back), the owner told once at the start
(Telegram, critical), `"decisions_broken": true` in the stats' `knocks`, every decision 409 until the owner fixes or
removes the file and restarts. Logged with the txid, never the text; the pages' cache
(`pages.js forget`) and the stats' cache dropped, so the site and the stats show it at once (`/api/knocks` is
cached 30 s by browsers). Answers the `knocks` block as it is now. The site's listener is unchanged (404 there);
puzzle-web and the host proxy nothing to it; compose publishes it (8095 in the container) as host port 8098 (8095
may be taken by another service of the VM) only on `PUZZLE_DASH_BIND` (through `puzzle-out`: the `puzzle` network is
internal). A failure to listen on `DASH_PORT` (`EADDRINUSE`, …) is an `error` event of that listener: logged naming
`DASH_PORT`, the dash stats off, the site going on (not an uncaught exception, which would stop the process). A stop
closes it with the site's listener.
T: server.test "the dash stats (DASH_PORT, DASH_TOKEN)…" (off, a short token, 401/404/405, the keys, pieces.done
equals the credited leases, no secret in the body, `DASH_PORT` already taken: the site still up, the log naming the
port), "dash stats knocks: the two notes not approved waiting…" (the approved one counted only; a hostile note, markup,
quotes, newlines, 400+ characters, a JSON string cut at 300; `/api/knocks` and the home page without them); "approve #72
from the dash…" (shown at once, logged without the text), "hide #71 (approved in knock-notes.json)…", "the hostile note
approved…" (escaped on the home page), "knock-approvals.json: {approved, hidden}, 0600", "POST /dash/knocks/approve, …:
400", "... a knock without a note (#77): 404", "... #78, its note with a bidi or invisible character…: 404", "hide #72
with knock-approvals.json not writable: 500" (the site, the stats and the file unchanged; the restart shows #72 still),
"... no token: 401", "the site's listener: no such route", "restarted: #72 approved from the dash still shown",
"knock-approvals.json broken: …" (no note shown at all, kept aside, the owner told once, `decisions_broken`, 409); pool.test "the dash stats (api/dash.js)…" (each number against
the tables; keys, salts, commitments, addresses, lease ids planted in them never in the body); nginx.test "the dash
stats … are never reached through puzzle-web".

---

### 5.6 The public API's description and the MCP server (`web/apicat.js`, `api/mcp.js`, `tools/apidoc.js`)

`web/apicat.js` describes every public GET once. From it the API serves `/api/` (the index), `/api/openapi.json` and
the list in its 404; `tools/apidoc.js` writes `API.md`, the /api page's tables, `skills/bumblebeam-puzzle/SKILL.md`
and llms.txt's list (apidoc.test.js holds them to it). `/mcp` (nginx: its own zone `puzzle_mcp`, 2 r/s, burst 5,
64 KiB) is JSON-RPC over POST, stateless, read-only: `Content-Type: application/json` only (415 else), a batch at most
3 messages with one `tools/call`, a tool call sent as a notification not run. Each of its 12 `puzzle_*` tools reads the
API's own GETs over loopback (`127.0.0.1:PORT`, no zone sees those: hence the small zone), each answer kept for its
endpoint's cache time (at least 2 s) and shared by calls meanwhile; arguments are checked before any request (a
number 1-160, a whitelisted range, an address by its pattern). T: server.test.js "the API itself: its index (/api/),
OpenAPI, the 404's list, and the MCP server (/mcp)"; nginx.test "= /mcp: puzzle_mcp…".

### 5.5 Release and /verify (`web/release.js`, `verify.js`, `tools/verify.js`, `server.js readRelease`)

puzzle-web's image is built in two stages: a Node stage runs `release.js <site> <version> <commit>` on web/ + ui/ (the
CI's build args: `sha-<7>` or the tag's version, and the commit): every page's `?v=dev` becomes the release and each
`<script src>` / `<link rel="stylesheet">` gets `integrity="sha384-…"` of its file (the browser refuses a script whose
bytes differ; nav.js copies the pin on in-page moves); then `/version.json` lists the release, the commit, the build
time and the sha256 of every text file served. The API reads it every minute from puzzle-web (`/_tpl/version.json`)
and tells it in `/api/version` (with its own release, commit and code hash from `PUZZLE_VERSION`, `PUZZLE_COMMIT`,
`CODE_ID`) and as `release` in `/api/pool` (3.1a); a value that is not a plain word is not taken. `/verify` (and the
footer's link, which names the page's release) and `tools/verify.js` check three things against GitHub's files of
the commit: the list (every text file of the commit, `release.js served()`, no more, no less: the CLI by `git ls-tree`,
the page by GitHub's tree API); every listed file, fetched with the release's `?v=` (pages as plain text from
`/_raw/`, which Cloudflare's e-mail obfuscation does not rewrite), against GitHub's made the way the build makes it;
and every page at its address (`release.js ROUTES`: the 5 filled with live numbers by their pins, the others byte for
byte, the searcher's page with BIP-173's example address, the 404 at a path that is no page), with no script it does
not pin (inline, a CDN's) and the Content-Security-Policy `default.conf` of the commit sends (`release.js csp()`).
The CLI reads the commit once (`git archive`): about 8 s. nav.js `resume()` pins the scripts it loads from
`/_raw/searcher.html` of the release (unpinned only if that page cannot be had). `tools/verify.js` does it from a copy of the
repository (`git show <commit>:<path>`), trusting nothing of the site. The CSP lets only /verify fetch from `raw.githubusercontent.com` and `api.github.com` (`$puzzle_csp_gh`); `tools/verify.js` fetches only
plain paths of the site (`/[\w.-]+(/[\w.-]+)*`, no `..`). The CI signs a build record of each image
(`actions/attest-build-provenance`): `gh attestation verify oci://ghcr.io/profinch/<image>:<tag> --owner profinch`.
The API's code cannot be checked from outside. T: release.test.js; server.test.js "/api/version and /api/pool's
release…".

## 6. Limits

| Limit | Where | Value | Test |
|---|---|---|---|
| nginx `puzzle_api` | GETs (burst 30), bench (burst 10) | 10 r/s per /48 | nginx.test "puzzle_api and puzzle_send: 10 a second" |
| nginx `puzzle_read` | `GET /api/pool`, `/api/pool/me`, found/check (burst 30) | 20 r/s | nginx.test "puzzle_read: 20 a second, twice the farm's two reads…" |
| nginx `puzzle_send` | /found, /solo, /found/address (burst 10) | 10 r/s | nginx.test |
| nginx `puzzle_ping` | /ping (burst 100) | 50 r/s | nginx.test "(pings of many tabs at once, after an outage)" |
| nginx `puzzle_lease` | /lease, /release (burst 60) | 20 r/s | nginx.test |
| nginx `puzzle_report` | /report (burst 60) | 20 r/s | nginx.test |
| body caps (nginx / API) | lease, release, ping 8k/8 KB; report 32k/32 KB; found 2m/96 KB; solo 128k/96 KB; found/address 16k/16 KB; found/check 48k/48 KB; bench 4k/4 KB | | nginx.test "/api/pool/report: 32k, as the API"; finds.test "a body over 96 KB … refused"; pool.test "a ping over 8 KB: refused" |
| Methods | `/api/` GET/HEAD only, POSTs by exact path (403 otherwise); `/api/page/` 404 from outside; bad path 400 | | nginx.test, server.test 581 |
| Leases a minute | `limited` 663 | `POOL_LEASES_PER_MINUTE` 300 + 2 × credited/min over 5 min; only given leases count | pool.test 771-787 |
| Open per network | `tooOpen` 671 | `POOL_MAX_OPEN` 256 + 3 × browsers credited in 2 h, ≤ `POOL_MAX_OPEN_CAP` (4×) | pool.test 38-45, 762 |
| Given back per day | `tooBack` 363, `back` 356 | 21 per address, 210 per network, beyond pieces finished; not counted: over, unpinged (one per open pinged-with-speed piece) | pool.test 364-452 |
| Counters | `touch` 320 | oldest of 20000 networks dropped one at a time | pool.test "asks from 20500 other networks … still refused" |
| Keys checked | `allowKey` 236, `opens` 220 | `FOUND_KEYS_PER_MINUTE` 10 per network; queue 256, 192 for keys with no lease (a lease's beyond its 2 waiting count as such) | finds.test "ten keys checked in a minute…", "300 keys at once from 150 leases: 256 checked in turn …, the other 44 answered 503", "192 lease-less keys waiting: the next /solo key and the next key of no lease answered 503", "192 lease-less keys waiting, 10 wrong keys under one lease: 2 checked (422), the 3rd on answered 503", "192 lease-less keys waiting: a key of a lease given back and one of a failed lease answered 503" |
| Live streams | `liveOpen` 1472 | 16 per network, 20000 in all (`POOL_LIVE_MAX`); >256 KB unread → closed | pool.test "the 17th is turned away", "a page that stopped reading (300 KB waiting)…", "the 5001st, from a network with none: turned away" |
| /api/address | `addrLookupOk` 569 | 20/min per network, 5/s in all, cached 5 min | server.test "21 lookups … the 21st refused (429)" |
| /api/fees | 30 s cache | | server.test "five at once: the node asked once" |
| Bench | challenge 6/min, a result a minute, 10 a day per network | | bench.test.js |
| Telegram | 30/20/100 an hour | | server.test (owner) |

---

## 7. Endpoints

"Page" = what the site's code does with the answer. Every API JSON answer carries `access-control-allow-origin: *`.
`P.post` (`common.js:372`) marks `.refused` only for an API JSON 4xx other than 403/408/429; keep.js's `isRefusal` only
400/404/409/422 with JSON `error`; a find endpoint's 200 must be sealed.

| Endpoint | Request | Codes → meaning | Page |
|---|---|---|---|
| `POST /api/pool/lease` | `{addr, ref?, slots, who}` | 200 piece `{lease, puzzle, address, from, to, keys, targets, expires, hold, pool_payout}`; 400 JSON body / address required / not mainnet / a puzzle address; 426 slots < 256; 429 too many requests / pieces open / given back; 503 no open puzzle / no chunk; 500 | 200 search; 400/426 stop with reason; 429 wait 10-15 s / 30 s / 15 min; 503, other, no answer: 30 s |
| `POST /api/pool/ping` | `{lease, rate, idle?}` | 200 `{ok, expires, hold}`; 404 no such open lease; 410 "puzzle #N is solved…" / "the lease expired"; 400 | 200 reset backoff, take `expires` and `hold`; 404/410 stop the piece (a 410's words said); else back off to 60 s |
| `POST /api/pool/report` | `{lease, keys, rate, stats?, gpu?}` (32 KB) | 200 `{ok, credited}`; 404; 409 this lease is <status>; 410 "puzzle #N is solved…" / "the lease expired"; 422 checks missing `{back}` | 200 credit; 409 "done" = success; 422 card fault; other refusal (a 410 too): drop, its words logged; else retry ≤ deadline |
| `POST /api/pool/release` | `{lease}` | 200; 404 | fire and forget (or beacon) |
| `POST /api/pool/found` (sealed) | `{lease, key, salt, payout, commitment, ots?}` | 200 sealed `{ok, already?, find}`; 400 key/salt/body/not sealed; 404 no such lease (kept or not); 409 given back / replay; 422 not in piece / does not open / payout / commitment / no address; 429 keys; 503 not read / busy / restarting | sealed 200 told; 400/404/409/422 refused (kept, card); else retry |
| `POST /api/pool/solo` (sealed) | `{puzzle, source, key, salt?, payout?, commitment?, ots?}` | 200 `{ok, first?, already?, kept?, receipt, find}`; 400; 409 solved / spent already (a find stands); 422 range / opens not / puzzle payout / commitment; 429; 503 unread / coins / no coin while open / busy / restarting | as /found; 422 puzzle payout → `unpay` |
| `POST /api/pool/found/address` (sealed) | `{commitment, salt, payout}` | 200 `{ok, find}` (find, owed, already); 400 commitment or salt not 64 hex; 404 no key for commitment+salt; 409 another address / prize spent already; 422 not an address / puzzle address; 429 keys; 503 coins | the record's `addr`: told / refused; card asks again after `unaddr` |
| `POST /api/pool/found/check` | `{commitment}` or sealed `{commitment, salt, ots?}` | 200 `{hidden}` / `{recorded:false}` / view (+`ots`); 400 | hidden: nothing; recorded false: resend (≤ 1/10 min); view: status, `published` → reveal |
| `GET /api/pool/finds` | – | 200 visible finds | /proof, `reveal` fallback |
| `GET /api/pool/finds/<c>.ots` | – | 200 file / 404 | /proof link |
| `GET /api/pool` | – | 200 stats (5 s cache) | Start/odds/split, `dropSolved`, `lucky_hours`; a 429 asked again in 10-15 s |
| `GET /api/version` | – | 200 `{release, web: {version, commit, built, files}, api: {version, commit, code}, started_at}` (also while starting) | /verify, tools/verify.js; `/api/pool`'s `release` reloads a searching page between pieces |
| `GET /api/pool/live` | SSE | 200 stream (`retry: 5000`) / 503 too many | /pool tiles; on 503 polls |
| `GET /api/pool/top`, `/history?range`, `/recent`, `/me?addr` | – | 200; `/me` 400 bad address | the top: the current puzzle's, with `share_sats` (kept 10 s); `/me` adds `puzzle_keys`, `puzzle_rank`, `share_sats`; dashboards; the searcher page's `/me` answered 429 asked again in 10-15 s |
| `GET /api/pool/<other>` | – | 404 with endpoint list | – |
| `GET /api/puzzles`, `/puzzles/{n}` | – | 200; 404 n; 503 starting | tables; `dropSolved` |
| `GET /api/puzzles/{n}/utxos` | – | 200 / 404 / 502 | unused by web |
| `GET /api/events`, `/api/knocks` | – | 200 / 503 starting | home |
| `GET /api/address/{a}` | – | 200 `{tx_count}` / 400 / 429 / 502 | /pool never-used warning |
| `GET /api/price`, `/api/fees` | – | 200 `{usd, time}` (price, from the poll) / 200 rates or 502 (fees) | price chip |
| `GET /api/go/(tx\|address)/…` | – | 302 to `EXPLORER_URL` | links |
| `GET /api/health` | – | 200 / 503 `{ok, last_poll, last_ok, error, tip}` | status pill |
| `GET /api/bench`, `POST /api/bench/challenge`, `/check`, `/api/bench` | – | 200; 400; 404; 409; 422; 429 | /bench |
| `GET /api/page/{index\|pool\|bench\|proof\|puzzle/n}` | nginx only | 200 html / 404 / 503 | nginx falls back to the file |
| any non-GET elsewhere | – | 405 | – |
| `GET /dash/stats` (dash listener, `DASH_PORT`) | `Authorization: Bearer <DASH_TOKEN>` | 200 v1 counts (`no-store`, 15 s cache); 401 `{"error":"unauthorized"}` without the token, on any path; 404 another path; 405 another method | the owner's dashboard, not the site |
| `GET /dash/searchers` (dash listener) | the token | 200 `{v, at, searchers: [{addr, keys, pieces, first, last, ref, refs}]}` (`no-store`, 15 s); 401 / 405 as above | the owner's dashboard: labels on searchers' addresses (§5.4) |
| `POST /dash/knocks/approve` (dash listener) | the token; `{"txid", "approve"}` JSON ≤ 1 KiB | 200 the `knocks` block; 400 a bad body; 404 no knock note under that txid; 409 `knock-approvals.json` broken; 500 the file not written (nothing changed); 401 / 405 as above | the owner's dashboard: a knock note shown or hidden on the site (§5.4) |

---

## 8. Constants, limits and timers

The numeric `POOL_*`, `FOUND_*` and `LUCKY_HOURS` are read by `envNum` (finds.js, end): unset or empty is the
default, anything else a finite number in the variable's range (whole for counts; 0 only where it means something) or
the start is refused naming it (`createPool` throws, `server.js refuseStart`). T: pool.test "each of the 24 numbers set
to \"2O\"…", "out of range…", "... empty is the default…"; server.test "a typo in a number of .env…".

| Name | Value | Env | Where |
|---|---|---|---|
| Poll | 60 s; solved every 30 min | `POLL_SECONDS` | server.js:17,20 |
| Node timeout | 30 s (history pages 2×) | `NODE_TIMEOUT_SECONDS` | server.js:19 |
| Mempool list fallback | mempool.space, blockstream.info | `MEMPOOL_API` | server.js mempoolTxs |
| Reorg depth | 100 blocks | – | server.js:494 |
| Health | good round < 5 polls old | – | server.js:931 |
| Node / address alert | 15 / 60 min | `NODE_ALERT_MINUTES`, `ADDRESS_ALERT_MINUTES` | server.js:465 |
| Drain | 30 s stop / 10 s crash (+5 s hard exit) | – | server.js:833 |
| Telegram | 30 / 20 / 100 an hour; 3 tries × 10 s | `TG_*` | server.js:372 |
| Dash stats | off; token ≥ 32 characters; body cached 15 s; history 7 days by the hour, the rest of the last day (faults 7 days) | `DASH_PORT`, `DASH_TOKEN` | dash.js:10-11, server.js:818 |
| Chunk | 2^33 keys | `POOL_CHUNK_BITS` | pool.js:21 |
| Targets | 256 | `POOL_TARGETS` | pool.js:31 |
| Check keys | 1 + Poisson(191), mean 192 | `POOL_CHECKS_MEAN` | pool.js:30 |
| Redo | 64 pieces / 30 days / 2nd failure in 7 days → all, `POOL_REDO_BATCH` (250) leases with the report, the rest in batches after it (`redo_due`, `redoRest`; goes on after a restart) | `POOL_REDO_WINDOW`, `POOL_REDO_DAYS`, `POOL_STRIKE_DAYS` | pool.js:32 |
| Lease | 90 min; pings to 4× (360 min) + `held`, in steps to now+10 min | `POOL_LEASE_MINUTES` | pool.js:41-43, 929 |
| Grace | 600 s | – | pool.js:43 |
| Silent | 300 s | – | pool.js:45 |
| Alive ("searching now") | 30 s | – | pool.js:461 |
| Rate caps | 1e10 proven; 5e9 unproven; ping ≤ 2× max of last 8 | – | pool.js:48-49, 905 |
| Open | 256 + 3/browser (2 h), cap 1024 | `POOL_MAX_OPEN`, `POOL_MAX_OPEN_CAP` | pool.js:65-67 |
| Leases/min | 300 + 2 per credited/min (5 min) | `POOL_LEASES_PER_MINUTE` | pool.js:68 |
| Given back | 21 / address, 210 / network a day | `POOL_MAX_BACK_ADDR`, `POOL_MAX_BACK_NET` | pool.js:70-71 |
| Shuffle | 210 blocks; wait 8 s | `POOL_SHUFFLE_WAIT_MS` | pool.js:77, 693 |
| Outage | 2 %, HOLD_MAX 1800 s (less `held`), ≥ 10 pages, ≥ 3 networks; a sweep > 2 periods late is quiet | – | pool.js:1020, 1075 |
| Keep | 30 days | `POOL_KEEP_DAYS` | pool.js:1368 |
| pool.db rewritten at a start | once, when ≥ 64 MB and a third of the file come free (0: never) | `POOL_DB_VACUUM_MB` | pool.js:1424-1444 |
| Sweep | 60 s | `POOL_SWEEP_MS` (tests, 1000-3600000) | pool.js:1023, 1548 |
| Live | 5000; 16 per network; 256 KB buffer; keep-alive 25 s; push ≤ 1/s | – | pool.js:1449-1492 |
| Suspects | 24 h, 20000 | – | pool.js:421 |
| Found check / resend | 60 s / 600 s | `FOUND_CHECK_SECONDS`, `FOUND_RESEND_SECONDS` | finds.js:17-18 |
| Confirmations | 6 | `FOUND_CONFIRMATIONS` | finds.js:19 |
| Keys / min | 10; queue 256 (`QUEUE_MAX`), 192 for keys with no lease (`QUEUE_NO_LEASE`), 2 waiting per lease (`PER_LEASE`) | `FOUND_KEYS_PER_MINUTE` | finds.js:20, 214 |
| Unsigned alert | 10 min, then hourly | `FOUND_UNSIGNED_ALERT_MINUTES` | finds.js:22 |
| Small or unconfirmed coin hold | 6 h | `FOUND_SMALL_HOLD_HOURS` | finds.js:26 |
| Lucky | 24 h | `LUCKY_HOURS` | finds.js:16 |
| Empty reads | 5 | – | finds.js:1077 |
| Slipstream | `https://slipstream.mara.com`, 20 s timeout | `RELAY_SLIPSTREAM_URL` | finds.js:15, 126 |
| Claim | MIN_COIN 100000 sat, DUST 546, MAX_RATE 2000, floor 10 sat/vB, fee ≤ 0.3 % | – | claimkit.js:7-9, 46 |
| pastEnd | ≤ 1/128 of the piece | – | claimkit.js:162 |
| Page: keep | 30 s; another tab's live 90 s; release kept < 120 s left | – | pool.js:491, 501-502 |
| Page: ping | 5 s → 60 s on failure | – | pool.js:618, 651 |
| Page: report | 5 s × 2 → 120 s, to `expires + 600 (+ hold unreached: the server's, else 1800)` | – | pool.js:290-291, 308 |
| Page: reads | `/api/pool/me` + `/api/pool` after a credit ≤ 1 in 5 s; a 429 asked again in 10-15 s | – | pool.js:112-121 |
| Page: resend gap | 150 s | – | pool.js:338 |
| Page: lease waits | 10-15 s / 30 s / 15 min | – | pool.js:360-363, 589 |
| Page: next piece | at 50 %; dropped if < 600 s left | – | pool.js:572, 625 |
| Page: faults | 3 in 30 min → 10 min pause (≤ 1 h ahead) | – | common.js:206-231, pool.js:358 |
| Page: too slow | 3 visible minutes < 80 % of keys / (4 × lease min) | – | pool.js:153, 638 |
| Page: GPU start | 90 s; shape kept 7 days | – | common.js:143, 146 |
| Page: post | 30 s; skew ignored within 30 s | – | common.js:360, 373 |
| keep.js | seal retry 10 s; send 5 s → 60 s; post 20 s; check 10 s; LATE 2 min; forget 7 days; .ots 3 tries; "not recorded" ≤ 1/10 min | – | keep.js:28, 219, 242, 337, 349, 539 |
| Lucky draw | 1.6 s | – | app.js:201 |
| SSR | template 60 s (kept 1 h); page 10 s | – | pages.js:5 |

---

## 9. Known limits

1. A wall clock that jumps forward is forgiven only from the next sweep (≤ 60 s later: `hearing` sees a sweep more
   than two periods late and makes the jump quiet time). A ping or report that comes in between decides `lapsed`
   without it: a lease whose end and grace the jump carried it past is answered 410 "the lease expired" (its piece back
   to the pool at that sweep) though the sweep after would have held it. Rare (a jump of minutes on the server), and
   the cost is one piece searched again.
2. Who sees a find's key, by design. Our server opens the sealed find at once (it signs the claim). MARA Slipstream
   gets the signed claim, which shows the puzzle's public key: a 71-bit key falls to a kangaroo search in seconds,
   so Slipstream (or anything that leaks from it) could take the prize; every re-sign, fee bump and resend after a
   reorganisation shows it again. The searcher's own browser could keep a key it finds (the puzzle's target is
   always `targets[0]`; its address is public anyway). Whoever can change the scripts the site serves (our server,
   Cloudflare in front) could swap `TRANSPORT_PUB` and read finds: the pins (`integrity`) and /verify do not change
   that, as the same party serves the pins and /verify (only `tools/verify.js` from one's own copy is independent).
3. A find kept without a payout address (/play, the lucky key) is claimed for the finder by its commitment and salt
   alone (`/api/pool/found/address`, within `LUCKY_HOURS`): the salt sits in clear in localStorage (and on the card),
   so a script running on the site, a browser extension or anyone with the browser's profile could name their own
   address first.
4. "Search under it here" (someone else's `/pool/<addr>` declared one's own) replaces the saved payout address with
   no question asked, and a search going on in another tab of the browser continues under it at its next full load
   (it takes `BB.addr` off its own page). Accepted (owner, 2026-12-08): the button says the address is one's own.
5. A tab that was searching holds `bb-autorun` until a Stop, and a browser that restores its tabs restores
   sessionStorage too, so the search starts again when the browser does, even with "Start by itself" off (a tab not
   in front stays paused unless "Keep searching in the background" is on).
6. What /verify and `tools/verify.js` do not see: the 5 pages filled with live numbers are checked by their pins
   and policy, not their bytes (the numbers change); the searcher's page at one example address, not at every one;
   images and fonts are not listed. Workers (`rest.js`, `cpu-worker.js`) cannot carry a pin (browsers have none for
   `new Worker`, and the CSP allows no blob workers); they are compared with GitHub's as files. /verify's own result
   is only as good as the site that serves it: `tools/verify.js` from one's own copy is the independent check.
7. The CI builds a release image from any `puzzle-v*` tag on a commit of main, and anyone who can push can tag.
8. `pool.db` holds every piece credited in the last 30 to 61 days: ~0.5 KB of file each (its row ~0.2 KB, the rest its
   indexes), so ~120 MB a day at 230,000 pieces a day, ~0.85 GB at the 1.7 million of 2026-12-20; 61 days are
   ~7 GB at 230,000 a day (~50 GB at 1.7 million: watch the disk, the backup needs one and a half times the file).
   Older ones fold once a month (`fold`, §10 "Rows"), after which the file levels off (`issued` alone grows for good:
   ~20 bytes a piece, ~5 MB a day). Who searched a given folded piece, when and at what speed, is in the kept backups
   only. A server with no such backup never folds: its file only grows.

## 10. Slices (in the code, off by default: `POOL_SLICES`)

A piece cut into 512 slices of 2^(CHUNK_BITS − 9) keys (2^24 in production) for devices too slow for a piece: the CPU
search, a board. A piece is 2^33 keys and the pool holds it at most `LEASE_MAX` = 6 h, so a piece needs ≥ ~398k keys/s;
a slice needs ≥ ~777. Off until `POOL_SLICES=1`; the 3BMiner board's puzzle mode (firmware 1.3.0) asks for slices, the CPU mode of the page
comes next. Code: `api/pool.js` (`SLICE_*`, `nextSlice`, `splitMark`, `giveBack`, `credit`, `recount`, `closePiece`,
`prune`), `api/slices.js` (the state, read only); tests `tests/slices.test.js`.

```
key = 2^(N-1) + c·2^CHUNK_BITS + s·2^SLICE_BITS + i      c: nextChunk() as for a piece, s ∈ [0, 512)
```

**Who gets one** (`lease`): only a lease that asks `size: 'slice'`, only while `POOL_SLICES` is 1, only for a puzzle
whose pieces are whole (`sliceable`: N − 1 ≥ CHUNK_BITS), and only for a browser (`who`, never its network) that has not
proved a piece in 30 min (`provenWhoOnly` < 2^CHUNK_BITS / 1800, ~4.77 M/s). The server never picks a slice on its own:
the GPU engine walks whole steps and would run far past a slice's end. The answer says `size: 'slice'` or `'piece'`;
`from`, `to`, `keys` are the slice's. Check keys as for a piece (1 + Poisson(191) inside the slice), 255 slots.

**Order** (`nextSlice`, in the lease's transaction): a random slice from `subretry` (passing over one that holds a
find's key, is credited (`splits.map`) or has an open, done or found lease); else the open split's `next` (passing over
the same); else a new piece from `nextChunk()` becomes the split (`splits`: next, done, made, map of 64 bytes). The piece
is in `issued` (or came from `retry`), so no whole lease gets it. One split open at a time.

| Slice state | Enter | Leave |
|---|---|---|
| not handed out | `s ≥ splits.next` | `nextSlice` |
| leased | lease | report, release, sweep (run out, silent), found |
| in `subretry` | `giveBack` (released, expired, failed, redo) unless in `subkeyed` | `nextSlice` first |
| credited | report: `credit` sets its bit, `splits.done` + 1 | a redo clears both and puts it in `subretry` |
| keyed (`subkeyed`) | `closePiece`: a key in it (its own lease's, a neighbour's, or a whole lease's key in a piece that was split since) | never handed out again |

`giveBack` throws when the lease row was read without `sub` (it would put the whole piece in `retry`): `sweep`, the redo
and `release` read it. A find never ends a split early: a split that moved on before its last slice would tell every
slice searcher that a key was found there; only the slice with the key is blocked, the other 511 go on.

**Credit.** `leases.sub` (NULL for a piece); `totals.slices` and `players.slices` next to `chunks`, which counts whole
pieces only (no carry). `keys` count both. Shown apart: pieces and slices in their own columns (top, invited) and under the pieces tile (pool,
searcher), with hover hints on both; the rank and the badges by keys and pieces + slices/512 (`/api/pool` `slices_done`, `slice_keys`;
`/top`, `/me` `slices`; `/recent` one `slices` event an address and hour, at the hour's start; the hay line by
`keys_done / chunk_keys`). `recount` adds `slice_folds`. Searchers with slices only count as searchers and are kept by
`prune`.

**Limits.** Slices given back count 1/32 of a piece in `back()` (weight 16 of 512), pieces and slices each net of their
own unpinged ones (`back_counts` b u p d and bs us ps ds); the slices' part never goes below 0, so credited slices offset only slices given
back, never pieces: an address may give back 21 pieces' worth, 672 slices. Slice
leases a minute per network: `POOL_SLICES_PER_MINUTE` (120) + 2 per slice credited a minute, at most
`POOL_SLICES_PER_MINUTE_CAP` (600), counted apart from the piece leases (`POOL_LEASES_PER_MINUTE`); refusals logged as
`slices`. Slices credited do not raise the network's piece limits
(`provenOf.done` counts pieces). A report's speed is capped by the slice's size.

**Rows.** Credited pieces and slices fold together, once a month, into `slice_folds` (address, puzzle: n slices, pieces,
first, joined, last), and their rows go. First the backup: a monthly job on the server (`bb-month`) makes a full
snapshot of `pool.db`, checks it, keeps its archive for good, then writes the snapshot's time (s) to
`DATA_DIR/fold-ok`. `fold` (at a start and every 10 minutes) sees a newer time than the last one done (`meta.folded`) and folds what was
credited `POOL_REDO_DAYS` (30, the redo's reach) before that snapshot, `POOL_FOLD_BATCH` (500, ~50 ms) a turn of the
event loop. No file, no backup: nothing folds. Coverage stays in `issued` and `splits.map`; a piece on the `suspects`
list keeps its row. sha-960c99b and 78d5d08 fold with no backup, at a start and
daily: never go back to them. An image from before `pieces` (sha-e1de7e6 and older) does not know them: once pieces have folded,
its `recount` (a redo) and a merge would lose them (the merge for good), so no going back to one then. A find sent for a
folded lease takes the `pruned` path: the key kept in the vault, the owner told.

**Statistics.** The dash: `slices` (done, open, 24 h given back, failed, redo; splits, open, the oldest's age, those
with every slice handed out but not all credited, subretry, subkeyed): owner only, since a split that never finishes
(a slice with a find's key) must not show in public before the claim is mined. `fault_stats.slices`; suspects are whole
pieces only. `limits.js` and `faults.js` count slices apart.

**Turning them off.** `POOL_SLICES=0` on this build (or a later one): no new slices; open slice leases end as any; the
open split waits for the next time (a pause in its coverage, not a hole). Never back to a build without slices once they
ran: it would take every credited slice for its whole piece (credit, totals, `back()` and a redo all wrong) and pass
over a split piece whose slice lease found a key past its end. `node api/slices.js` shows the state.

**Not yet:** the CPU mode of the page (it would ask for slices; the board does since firmware 1.3.0), `gpuname.js` names
for them, a "first slice" badge. Sharing searched ranges with other pools (BPRX, a draft) would publish a split piece only
whole.

## 11. Ranges and packs (in the code, off by default: `POOL_RANGES`)

The keyspace of a puzzle cut into **ranges** of 4096 pieces (2^45 keys; 2^25 ranges in #71), and a fast card's work given
as one lease over a **pack** of pieces in a row. What the pool stores of the work done no longer grows with every piece:
8 MB of bits for all of #71, whatever its share done. Code: `api/ranges.js` (the bits, the choice of a pack), `api/pool.js`
(`KEYRANGES`, `packFor`, `piecesOf`, `legacyPiece`); tests `tests/ranges.test.js` (alone), `tests/packs.test.js` (in the pool).

```
key = 2^(N-1) + c·2^CHUNK_BITS + i      c = r·4096 + p      a pack: 2^k pieces from p, p a multiple of 2^k, k ≤ 7
```

**Order.** The Shuffle's permutation goes over ranges (`shuffles.ranges`: its counter); one opened under any Shuffle is
never opened again (`range_pages.taken`). `POOL_RANGES_WORKING` (64) of them are worked on at once, at most two opened a
lease. A lease draws one of the (at most 64) most used up ranges with a free block of its size, and in it takes the block that
comes first in the range's own secret order; small packs come out of the smallest free blocks, so the large ones stay
whole. Ranges with only leftovers smaller than what is asked for do not count as in work.

**Who gets a pack** (`packFor`): bbsearch 0.4.0 or later on a card, as many pieces as its own proven speed (`who`)
searches in 5 min (`PACK_S`), rounded down to a power of two, at most `POOL_PACK_MAX` (128 = 2^40 keys: bbsearch refuses
more). An unproven card, a page, a board, a processor: a piece or slices as before. A run asked for (`pieces`) that starts
with a pack is that pack alone. The answer has `pieces`; `from`, `to`, `keys` are the pack's; `size` stays `piece`.

**One lease in every way**: a row (`leases.chunk` its first piece, `leases.pn` how many, NULL for one), one set of check
keys over all of it, one report, credited or given back whole. Credit, totals, devices, hours, folds and a redo count its
pieces; a redo after a failed report goes back `POOL_REDO_WINDOW` pieces, so one or two packs. The limits count leases:
a pack given back is one of the 21 a day. BPRX: one node a piece (`bprx.nodes`), its blocks stay piece-size.

| Piece of an opened range | Bits | Leave |
|---|---|---|
| free | – | `take` |
| handed out | given | credited, given back, found |
| credited | given, done | a redo: free again |
| holds a find's key | given (and in `keyed`) | never handed out again |

A range with every piece credited loses its row (`ranges`) and gets its bit (`range_pages.done`); a redo brings the row
back. Slices: a split piece is `given`, `done` with its last slice.

**Pieces from before.** `issued` is written no more and stays. When a range is opened its 4096 pieces are looked up there
once (`legacyPiece`): credited ones count as done, those held by an open lease, half cut into slices or a find's stay
given, those in `retry` are free again. Until then `retry` hands them out first, one by one. A credited piece whose lease
has folded has no row left: handed out, not in `retry`, not open is credited.

**No way back.** Once on it stays on (`meta.ranges`), also without the variable. A build without ranges must never run on
this database: it would hand out again everything given since. The way back is the copy of `pool.db` from before, with
the work since lost; so a copy is made right before the switch.

**Shown.** `/api/pool` has `ranges` (`keys` of one, `total`, `opened`, `done`; counted once a minute) only while they are on:
/pool then shows a row of them and /rules a paragraph (`render.js rangesRule`). A puzzle's whole range of keys is its
*keyspace* on the site; "key range" stays the name of its first and last key (`range` in the API).

**The switch.** One transaction writes `meta.ranges`, adds `/ranges` to `meta.fingerprint` (a build from before ranges
checks it at its start and refuses: "the pool's secret or POOL_CHUNK_BITS is not the one…") and puts the pieces of finds
into `keyed`. While ranges are off the build before can be put back: it makes the two dropped lease indexes again at its
start (seconds to minutes on a large database) and does not see the BPRX nodes in `bprx_packs`. Nor does it see
`redo_due`: go back only when that table is empty (a redo of many pieces under way: a minute at most), or the pieces
still in it stay credited.

**Known limits.** The dash's `pieces.issued` counts the pieces handed out before the switch only. The `suspects` list names a pack by its first piece. A stopped card gives its whole pack back: up to
5 min of its work.
