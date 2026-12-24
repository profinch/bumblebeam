# BPRX v1: an open standard for puzzle pools to share searched key ranges, with proof of work

BPRX (Bitcoin Puzzle Range eXchange) lets a pool that brute-forces a Bitcoin puzzle's key range publish which keys it
has searched, prove that it really searched them, and lets other pools follow that and stop searching those keys again.
Each pool signs its own feed; there is no coordinator, no registry and no trust in any third party. Every pool keeps
its own block sizes and its own order of work: the protocol carries exact key ranges, and a follower fits them to its
own blocks.

Status: **v1, draft 4.5** (2026-12-23). Draft 4 replaced marks by **committed chunks with random openings**: every
claimed key lies in a chunk of 2^16 keys whose fingerprint (from the rare keys whose hash160 starts with a fixed
prefix) is committed in a Merkle root before anyone knows which chunks will be checked; the commitment itself picks a
few thousand chunks, and anyone re-searches those to check the fingerprints. It proves both how much and **where**,
for blocks of any size, order or alignment, with no money, no timestamps, no Bitcoin headers and no change to how a
pool hands out work. Drafts 4.1 to 4.4 apply seven audits: the verdict scales the certified share by the part of the
claim new to the follower (re-claimed work and sibling feeds cannot dilute it, whatever the follower already holds), a
client's false node can be opened, passes keep working with a start index, the multiproof needs no knowledge of empty
subtrees, chunks of 2^16, a 3 % default tolerance, proven keys are searched last rather than never. Draft 4.5 settles the points a second implementation, written from
this text alone, found open (byte-exact vectors: section 13); its records match the reference byte for byte. The words MUST, SHOULD and MAY are used as in RFC 2119.
Reference implementation: the prototype in [`../bprx/v4`](../bprx/v4) (and a second one in Go, written from this
text alone, in `v4/vectors/go`), our pool's shadow mode [`api/bprx-shadow.js`](api/bprx-shadow.js) and its clients
([`BPRX-CLIENTS.md`](BPRX-CLIENTS.md)); section 13 says what is done.

Out of scope: puzzles searched by kangaroo or BSGS (public-key puzzles: no range is "searched" in this sense), spaces
of fewer than 2^16 or more than 2^127 keys, payments between pools.

## 0. In one page

| Question | Answer |
|---|---|
| What is published | per window (SHOULD be a week, at most one a day), a signed record of the key ranges a pool finished, a commitment to their chunks' fingerprints, and the openings the commitment picks; now and then a signed snapshot of the state |
| How it is sent | plain HTTPS files that never change (any CDN caches them) and a small index; no sockets, no API to call |
| Chunk | a fixed public grid: `[j · 2^16, (j + 1) · 2^16)` of offsets. Any block of 2^16 keys or more is a run of whole chunks plus at most two partial ones, which are not claimed |
| Fingerprint (leaf) | from the chunk's **candidates**: keys whose hash160 starts with the feed's 12-bit prefix (16 a chunk on average). The leaf hashes their count and the XOR of their hash160s. Only searching the chunk gives it; one candidate left out changes it beyond guessing |
| Commitment | a Merkle root per claimed part, all hashed into the record's root |
| Openings | `q` chunks (at least 3,200, SHOULD 5,000) drawn uniformly by hashing the record and its root among the record's claimed chunks. The record carries their Merkle paths. Anyone re-searches the `q` chunks (2^16 keys each) and checks the paths |
| What it proves | per record: at most a share `φ` of its claimed chunks has a wrong fingerprint (was not searched), so at most `φ / λ` of the share `λ` that is new to a follower, except with probability 2^-40 over every record of every feed for ever, after allowing 2^96 attempts by producers to pick a lucky commitment (a follower that estimates `λ` by sampling adds 2^-40 per record, 4.4). A forgery at the bound costs about 2^136 attempts. `φ` = 2.9 % at q 3,200 with no failed pick, 2.3 % at 4,000, 1.0 % at 9,380 |
| Where, not just how much | the openings are drawn from the claimed chunks themselves, after the claim is fixed: a chunk that was never searched is caught wherever it lies, however the pool chose what to claim |
| Assumptions | SHA-256 and hash160 behave as random functions; the hash160 of a key needs its public key; producers compute fewer than 2^96 SHA-256 in all (one to two years of the whole Bitcoin network at ~10^21 hashes a second; a forgery at the bound needs 2^136). This one computational bound replaces timestamps and beacons. No third party, no honest majority |
| What a pool changes | its engine reports candidates (a masked compare of 12 bits, as for a found check key); the client XORs them per chunk and sends one 32-byte node per block; the server keeps those nodes until the window is published and, once a window, has the picked blocks searched again (about 45 seconds of its own speed). Block sizes, hand-out and resume stay as they are; a pool that publishes its order as passes can publish a pass only after that order key has stopped handing out units (section 5), otherwise it lists its blocks as sets |
| Follower cost | re-search `q · 2^16` keys a record: 3.3 × 10^8 at q 5,000, ~66 seconds of one CPU core in native code; no GPU. ~1 hour a year for a weekly feed, whatever the pool's speed |
| How a find stays safe | windows are published days late, never after the first find, whole units only, nothing taken back |

## 1. Data model

| Term | Definition |
|---|---|
| Space | `[base, base + 2^bits)` and its target. Puzzle #N: `base = 2^(N-1)`, `bits = N-1`; another space: `(hash160 of the target, bits, base)` |
| Offset | `key - base` |
| Chunk `j` | offsets `[j · 2^C, (j + 1) · 2^C)`, `C = 16`; the space has `2^(bits - C)` chunks |
| Candidate | a key whose `hash160(compressed public key)` starts with the feed's prefix of `d1 = 12` bits (4.1) |
| Leaf `j` | the fingerprint of chunk `j` (4.1) |
| Set | a canonical list of half-open offset intervals `[a, b)`: sorted, disjoint, never adjacent |
| Unit | the producer's smallest block it publishes (ours: a piece of 2^33 keys; a piece searched as slices only once all its slices are credited: section 7) |
| Pass | a keyed order of a space's units of `2^u` keys (section 5): the units at positions `c0 .. c-1` of the permutation `π_key` |
| Part | what a record adds: a set or a pass, committed (its chunks are under the record's root) or not |
| Feed | one chain of records for one space, signed by `src` (an Ed25519 public key); `seq = 1, 2, ...` chained by `prev`. `origin` = the `src` of its first record; a key change continues the same feed under a new `src` (6) |
| Record | `delta` (parts added, with their commitment and openings), `snapshot` (every part at a seq), `end` |
| State | `S(seq) = S(seq-1) ∪ keys of the delta's parts`, `S(0) = ∅`. Nothing is ever taken back |

All keys of a committed part are whole chunks: its intervals (and a pass's units, `u ≥ C`) MUST start and end on
multiples of `2^C`. Intervals, not a grid of units: any block of any size or alignment is one interval, adjacent work
merges by itself, and no follower needs to know the producer's units.

## 2. The set codec

All integers LEB128 (`var`) unless marked `u8`/`u32`; integers are unbounded (a reader MUST handle values past 2^53
or refuse them). Fixed-size integers are big-endian.

```
set   := var tiers, tier*
tier  := u8 u, var count, u8 gapCode, u8 lenCode, bits (padded to a byte)      values in units of 2^u keys
code  := 0..127 Exp-Golomb of order code; 128..254 Rice of order code - 128
intervals mode: per interval gap (first: a >> u; later: ((a - previous b) >> u) - 1), then length ((b - a) >> u) - 1
cells mode (lenCode 255): per unit cell (a - previous end) >> u (first: a >> u); 0 = next to the cell before
```

Bits are written most significant first within each value and bytes filled from their most significant bit. Both codes
start with a run of zero bits ended by a 1. Rice of order `k`: `v >> k` zeros, a 1, then the low `k` bits of `v`.
Exp-Golomb of order `c`: with `x = v + 2^c` of `n` bits, `n - 1 - c` zeros, then the `n` bits of `x` (its leading 1
ends the run). `count` is the number of values of the tier: intervals in intervals mode, cells in cells mode;
"previous" starts afresh in each tier (its first value is measured from 0). A tier's bits are padded with zero bits to a
byte, and the next tier starts at that byte; a reader MUST refuse a set whose padding bits are not zero. Every `var` is
minimal LEB128 (no trailing `0x80`… `0x00` groups) and a reader MUST refuse any other: ids and seeds hash the raw bytes.
A set is the union of its tiers (a reader normalises it: cells next to each other merge); a reader MUST accept any tiering and any codes. A tier's values MUST stay inside the space;
tiers MUST NOT overlap. In a committed part every tier has `u ≥ C` (a pass's `except` is over unit numbers and exempt).

**Minimal encoder** (enough for any pool whose blocks are one size, 2^u keys): one tier, cells mode, Rice of order
`k = max(0, floor(log2(M / n)))` where `M` is the number of blocks in the space and `n` the blocks in the set. Within
~1 % of the best for random blocks; ~30 lines in any language.

## 3. Records

```
"BPRX1"          magic and major version (5 bytes)
u8   type         1 snapshot, 2 delta, 3 end
32   src          Ed25519 public key that signs this record
32   origin       the src of the feed's first record
var  N            puzzle number; 0 = another space: then 20 B target hash160, u8 bits, var base
var  seq          delta, end: its number; snapshot: the seq it reflects
32   prev         delta, end: id of record seq-1 (zeros for seq 1); snapshot: id of the record at its seq
var  time         unix seconds: the end of the window the record covers
var  sections     then per section: var tag, var length, bytes; tags strictly ascending
64   sig          Ed25519 over the 32-byte id (RFC 8032 section 5.1.7, the equation without the cofactor; a reader
                  MUST refuse S ≥ L and encodings of A or R whose y is not below p)
id = sha256(sha256("BPRX/record") || sha256("BPRX/record") || every byte before sig)
```

| Tag | Section | In |
|---|---|---|
| 2 | `parts` (below) | delta: the parts added; snapshot: every part of the state |
| 5 | `next`: 32 B, the Ed25519 key that signs the feed's next record; an `end` without `next` closes the feed for good | end (which carries no parts) |
| 8 | `commit` (4.2) | a delta with a committed part |
| 10 | `openings` (4.4) | a delta with `commit` |
| 1, 3, 4, 6 | used by drafts 1 to 3; MUST NOT appear | |
| even, unknown | critical: a reader that does not know it MUST stop following the feed (the record is ignored, not broken) | |
| odd, unknown | information: a reader passes over it | |

```
parts := var n, part*
part  := u8 kind, body, u8 committed
  kind 0, a set:   body := set                                       its keys: the set
  kind 1, a pass:  body := u8 u, 32 B key, var c0, var c, set except  its keys: the units π_key(i), c0 ≤ i < c, that are
                                                                      not in except, do not meet S(seq-1) and do not
                                                                      meet an earlier part of this record; each unit
                                                                      [unit · 2^u, (unit + 1) · 2^u); except is a set
                                                                      over unit numbers (as if keys were units)
```

Rules for a delta (a follower MUST check them; a delta that breaks one is **broken**, 4.4): it carries `parts`, and
`next` only in an `end`; a set part MUST NOT meet `S(seq-1)` or the keys of an earlier part of the same record
(committed or not, a pass's keys as resolved below), checked exactly; `c0 < c ≤ 2^(bits - u)`. "Earlier part" in the
pass rule likewise counts parts with `committed = 0`, and a unit that meets earlier work anywhere is left out whole. A pass's units that meet earlier work are
simply not its keys, so a pass never claims a key twice. A snapshot carries the whole state with its parts in their
original order (a pass's keys depend on what came before it): the producer MAY merge consecutive set parts (no pass between them) only; in a snapshot, a pass's keys are its units that are not in `except` and meet no earlier part of the snapshot; it carries no commitment and no openings, so a follower judges a feed from its deltas (6).

## 4. Proof of work: committed chunks and openings

### 4.1 Candidates and leaves

| Name | Value |
|---|---|
| `C` | 16: a chunk holds `2^16` keys |
| `d1` | 12: a chunk holds `2^(C - d1)` = 16 candidates on average |
| prefix | the first 12 bits of `sha256("BPRX/cand" ‖ origin ‖ var N)`; another space: `‖ var 0 ‖ 20 B target ‖ u8 bits ‖ var base` instead of `‖ var N` |
| candidate | a key `k` of chunk `j` whose `hash160(compressed public key of k)` starts with the prefix |
| `n_j`, `x_j` | the number of candidates of chunk `j` (u32) and the XOR of their 20-byte hash160s |
| leaf `j` | `sha256("BPRX/leaf" ‖ origin ‖ var N ‖ var j ‖ u32 n_j ‖ x_j)`; another space: its fields after `var 0` as in the prefix |

An engine takes the prefix as 8 bytes, its 12 bits first and the rest zero, and reports every key whose hash160
matches, **with its hash160**: one key in 4,096, so the hit path MUST NOT re-derive each hit on the processor and its
buffer MUST be sized for the mean plus 8 standard deviations per step; a step whose buffer overflows MUST be searched
again (a dropped candidate makes a wrong leaf, which counts against the pool). The client XORs the hash160s per chunk.
A candidate's order does not matter.

### 4.2 The commitment

**Part trees.** Each committed part has a binary Merkle tree whose leaves are its chunks at fixed positions:

| Part | Positions | Height |
|---|---|---|
| a set | chunk number `j` (the whole space) | `bits - C` |
| a pass | `(i - c0) · 2^(u - C) + r` for chunk `r` of unit `π_key(i)` | `ceil(log2((c - c0) · 2^(u - C)))`, at least 0 |

A position that holds no key of the part (outside the set, a skipped pass unit, past the end) is empty: 32 zero bytes.
A node is `sha256("BPRX/node" ‖ left ‖ right)`, or 32 zero bytes when both children are. An aligned block of `2^s`
keys (`s ≥ C`) of a set, or of a pass unit, is one node, so a client sends one node per aligned block and a pool can
fold nodes of finished neighbouring blocks.

```
commit := var k, k × 32 B part root (the committed parts in the order they come), var q
root   := sha256("BPRX/root" ‖ var k ‖ the k part roots)
```

### 4.3 Picks

```
seed = sha256("BPRX/seed" ‖ every byte of the record from the magic through time
              ‖ var length of the parts section body ‖ the parts section body ‖ the commit section body)
                                  (bodies: the section bytes after its tag and length)
draw t (t = 0, 1, ...):  x_t = sha256("BPRX/pick" ‖ seed ‖ u32 t), an unsigned 256-bit big-endian integer;
                         slot = x_t mod L
```

`L` is the number of slots of the record's committed parts laid end to end in the order they come: a set part gives
its chunks in ascending order; a pass part gives `(c - c0) · 2^(u - C)` slots, slot `(i - c0) · 2^(u - C) + r` being
chunk `r` of unit `π_key(i)`. A slot whose chunk is not a key of its part (a pass unit skipped by section 3) is passed
over and the next draw taken. The slots kept, in draw order, are the picks `0, 1, ..., q - 1` (a chunk drawn twice
is two picks; that is not an overlap of parts). A follower MUST stop after `64q` draws and treat the record as uncommitted (deferred, 8.1) if fewer than
`q` were kept.

`3200 ≤ q ≤ 32768`; a producer SHOULD take `q ≥ 5000` (at q 3,200 a record wholly new to the follower passes with no
failed pick and nothing more: `φ(3200, 0)` = 2.90 % against `ε · λ` = 2.99 %). A larger `q` lowers `φ` and absorbs more failed picks (Appendix A). A pool
that expects a share `o` of its claim to be held already by its followers needs about `q / (1 - o)` with no failed
pick, more with some (0.1 % failed picks and `o` = 50 %: q 11,800 against a follower that counts `λ` exactly, 13,200
against one that samples 8,192 draws); above `o` ≈ 88 % (90 % with an exact count) nothing is provable within the cap,
and such keys stay deferred. A follower that holds much already SHOULD draw more than 8,192 slots or count exactly. A follower
MAY set a lower maximum `q` it checks and defer records above it.

### 4.4 Openings and the verdict

```
openings  := var f, f × fail, proof*                 one proof per committed part, in order
fail      := var pick index, var H, 32 B node        the committed node at height H above the pick's leaf (H = 0:
                                                     the committed leaf); pick index = the lowest pick under that
                                                     node; strictly ascending; one entry per node; H at most the
                                                     part tree's height; pick index < q
proof     := var count, presence bits (count bits, padded with zero bits to a byte), the present nodes (32 B each)
```

For each part, the reader walks its tree from the leaves up, height by height and position by position ascending.
At each node it needs and cannot compute from the picks' leaves, the fail nodes and nodes already computed, it reads
the next presence bit: 1 = the next 32-byte node of the proof, 0 = empty (32 zero bytes). `count` is the number of
presence bits read; the nodes that follow are as many as the bits set; a present node MUST NOT be 32 zero bytes; no
byte may follow the last proof. A fail node MAY be any 32 bytes, zeros included. A reader does not check that
positions outside the part are empty: a non-empty one only changes the root. The producer chooses nothing here: the
walk fixes which nodes are needed. A part with no pick and no fail node needs only its root: its proof is one presence
bit and, if set, the root. A pick is **under** a fail entry when it lies in the entry's part and its position shifted
right by `H` is the entry's node; the entry's pick index MUST be the lowest such pick; two entries **overlap** when one
node is the other or lies beneath it. The walk takes the fail node as the value of its node and never descends below it.

A follower checks a delta with `commit`, in this order (the first that fails gives the verdict):

1. The signature, checked on the raw bytes before anything is parsed (`src` at byte 6, `sig` the last 64 bytes, `id`
   over all before it), by the feed's current key (at `seq` 1: `origin`); then the chain (`seq`, `prev`, 6). A record
   that fails here is not the feed's: it is **ignored** and the copy stops there (6, 8.1), never broken, since a relay
   could have altered it. So is a record with an unknown even tag. Then, broken if any fails: the record parses (minimal
   `var`s included), the rules of section 3 (tags 1, 3, 4 and 6 absent; a judged record is a delta), every committed
   part on chunk boundaries and inside the space, `committed` 0 or 1, `commit` and `openings` present exactly when a
   part is committed, `commit` well formed (`k` equal to the number of committed parts, no byte after `q`), `q` in range.
2. The picks (4.3): uncommitted if `L` = 0 or fewer than `q` kept slots in `64q` draws. The openings are read only
   after this.
3. For each pick not under a fail node of height above 0, it re-searches the chunk (`2^16` keys) and computes the true
   leaf (a pick under an `H = 0` entry too: step 4 compares it).
4. It recomputes every part root from the true leaves, the fail nodes and the proofs, then the record's root. The
   record is **broken** (a signed proof of a false record, checkable by anyone) if the root differs, if two fail entries
   overlap, if a fail entry breaks the grammar above, or if a fail entry with `H = 0` gives the true leaf. Also broken:
   any break of the openings grammar (a `count` other than the bits the
   walk reads, non-zero padding bits, bytes left over).
5. A pick under a fail node is a **failed pick**. A producer MUST list a fail entry for every pick whose committed leaf
   differs from the true one, at the height where its tree first disagrees with the true leaves it can rebuild (a
   client's false node: that node's height). Hiding one breaks the root; listing a good subtree as failed only costs
   the producer.
6. `m` = the failed picks, counted with repeats (a chunk drawn twice and failed is two). The certified share is `φ(q, m)` = the least `φ` with
   `2^96 · P[Binomial(q, φ) ≤ m] ≤ 2^-40` (Appendix A; 20 lines of code with log-gamma), over **all** the picks;
   computed in double precision to within 10^-9 and compared unrounded.
7. `λ` = the share of the record's **kept** chunks (the keys of its committed parts, all parts together) that the
   follower does not already hold, where "held" means put last from any feed or searched by the follower itself; a
   chunk is held only if every key of it is held, in the exact count as in the sample; parts with `committed = 0` do
   not count.
   The follower computes it itself, never from the record's picks: it MAY count it exactly (against everything held, passes of
   other feeds included); otherwise it draws slots of the whole record with cryptographic randomness that is fresh
   for the record and never published, passes over skipped slots exactly as in 4.3, until it has `n` ≥ 8,192 kept
   slots, counts the `h` of them whose chunk is new (a chunk is held only if every key of it is held), and takes for
   `λ` the Clopper-Pearson lower bound at one-sided level 2^-40 for `h` of `n` (`h = n` = 8,192: 0.9966). It computes
   `λ` once per record.

| Verdict | When | Use (8.1) |
|---|---|---|
| ignored | step 1's signature or chain fails, or an unknown even tag | not the feed's record: the copy stops there (6) |
| broken | the rest of step 1, or step 4, fails | ignore the feed from this record on (8.1); show the proof |
| uncommitted | step 2 | defer |
| proven | `φ(q, m) ≤ ε · λ` (`ε` the follower's tolerance; default 3 %, the target of this standard) | its committed keys go last, except the chunks under fail nodes; final |
| short | otherwise | defer |

Each record is judged alone; there is no score per feed to bank and no "failed for ever": a short record is only
deferred, and the next record starts afresh. If at most a share `φ` of all the record's chunks is wrong, at most
`φ / λ` of the chunks new to the follower can be, wherever the producer put them and whatever the follower already
holds, even a set chosen after the picks were known. A follower MUST judge records one at a time and add a proven
record's keys to what it holds before it judges the next; judging several records against one old state lets sibling
feeds stack their allowances. Two failure chances remain: the picks, 2^-40 in total over all tries for ever, and the
follower's own sample, 2^-40 for each record it judges. Chunks under fail nodes count in `λ` but are deferred, which
can add a few tenths of a percent to the bound. (Counting only the picks on new chunks is unsound: a producer knows
its record's picks before publishing it and can have a second feed search exactly the failed ones first.)

### 4.5 Why it holds

- **A leaf needs the whole chunk.** To know `n_j` and `x_j` one must know every candidate of the chunk, which needs the
  hash160 of every key of it. A producer that skipped a share `y` of a chunk misses `Poisson(16 y)` candidates; missing
  one leaves at least 148 bits of the XOR unknown, so its leaf is a guess (2^-148). Skipping 1 % of every chunk leaves
  85 % of the leaves right; the 15 % wrong ones are far over any tolerance, so partial skipping saves at most a few
  tenths of a percent of the work. The negation `-k` and the endomorphism `λ·k` of a key land outside the space, so
  they give no candidates for free.
- **XOR is enough.** The follower re-searches each opened chunk and computes `n_j` and `x_j` itself; it never takes a
  list of candidates from the producer, so birthday or linear tricks on XOR have nothing to act on. Leaves are bound to
  `origin`, `N` and `j`, so none can be reused across chunks or feeds. (A SHA-256 over the sorted candidates would do
  as well; XOR only spares the engine an order.)
- **The claim is fixed before the picks exist.** The picks hash the whole record and the commitment. A producer can
  try many commitments (other claims, other leaves, other `time`, `q`, other feeds), but each try costs at
  least one SHA-256 and passes only if its picks hold at most `m` failed ones: probability `P[Binomial(q, φ) ≤ m]`
  when a share `φ` is wrong. Allowing 2^96 tries in all, over every record of every feed for ever, the chance that any
  record ever passes with more than `φ(q, m)` wrong chunks is at most 2^-40; one forgery at the bound costs about
  2^136 tries (`(1 - 0.029)^-3200`). Nothing has to be unique, so no timestamp, beacon or paid seal is needed.
- **Place.** Picks are uniform over the claimed chunks, wherever they lie. A producer that swaps searched chunks for
  unsearched ones (draft 3's open hole) has wrong leaves exactly at the unsearched ones; how it chose what to claim
  does not matter.
- **Re-claimed work buys nothing.** A feed cannot claim a key twice (section 3), a key change continues the same state
  (6), and the verdict scales `φ` by the share `λ` new to the follower (step 7): a record that re-claims held work `W`
  with fakes `F` has `λ = F / (W + F)` and must show `φ ≤ ε · λ`, which needs almost no wrong pick among `F`'s share.
  Leaves held from an earlier record, an earlier key or a sibling feed fed by the same search never dilute the new,
  unsearched chunks, and a second feed that searches a record's picked chunks first changes `λ` by `q / n` only.

| Attack | Result |
|---|---|
| claim unsearched chunks | each is a wrong leaf; caught in the share `φ` |
| claim after seeing results, swap chunks, cherry-pick | the same: picks come after the claim |
| try many commitments, `time` values, `q`, feeds | priced in by 2^96 (the fail list is not a seed input: it only raises `m`) |
| re-claim own earlier work with new fakes (same feed, key change, sibling feeds with other prefixes) | a broken record, a continued state, or `φ ≤ ε · λ` with a small `λ`: short |
| a sibling feed searches a record's picked chunks before the record appears | `λ` drops by `q / n` only; failed picks still count |
| a rival searches an honest record's picks first to make it short | the same: no effect |
| copy another feed's records or leaves | leaves are bound to `origin`; counts and XORs are never published |
| search part of a chunk | wrong leaf unless the skipped part holds no candidate: `e^-16y` |
| a client of an honest pool reports false nodes | the proof job finds them; they become fail entries at their node's height (`m`), or the pool drops them and commits again |
| a rival poisons a pool as its client | at most the picks under its blocks, as `m`; it never makes a follower skip an unsearched key |
| a hostile client with real speed keeps a small pool short | the proof job names the account behind each failed pick; the pool drops all its blocks and commits again (4.6); never a skipped key |

### 4.6 What a producer MUST do

- Put a key into a committed part only if its chunk's leaf came from a client that ran the candidate search with the
  feed's prefix over the whole chunk.
- Keep the nodes its clients send (32 B for each aligned block of `2^s` keys; `s` its own choice, see 4.7) until the
  window's record is published; then it MAY delete them.
- Before signing, run a **proof job**: for each pick, obtain the leaves under the stored node that holds it, by
  keeping them, by searching the block again on its own hardware, or by handing the block out again as a job to a
  client other than the one that reported it. The producer MUST itself re-search each picked chunk (2^16 keys each, about a
  core-minute for all picks at q 5,000) and compare its leaf, so that a lying re-searcher cannot make it sign a false
  record. Where the leaves do not rebuild the stored node, the producer lists a fail entry at that node, or drops the
  block from the claim and commits again (a new try, already priced in). A re-searcher returns the path from the
  picked chunk to the stored node (`s - C` nodes, under 1 KB), not the whole block's leaves.
- SHOULD, when a returned path does not rebuild the stored node, have the whole block searched once more, on its own
  hardware or by a second, unrelated client, before it lists a fail entry or blames anyone: the picked chunk alone
  cannot tell a false stored node from a false path. An account whose stored node two independent searches contradict
  has every uncommitted block dropped, and the pool commits again; a re-searcher contradicted the same way gets no
  more proof jobs. So a client spoiling one leaf per block (which a one-chunk audit misses) costs the pool one proof
  job, not its verdict.
- SHOULD audit each client account before including its work, in proportion to its share of the window: for random
  blocks of the account, obtain the path of a random chunk (the client keeps the leaves of its blocks until they are
  credited) and re-search that chunk. An account
  caught once has all its uncommitted blocks dropped; dropped units MAY go into a pass's `except`.
- Never take a key back.

### 4.7 Cost (a pool at 10^12 keys/s on puzzle #71: `bits` 70, set trees of height 54)

| Who | What | Cost |
|---|---|---|
| engine | candidates | one masked compare a key; one hit in 4,096 keys, 0.25 to 1.5 million a second on a card of 1 to 6 × 10^9 keys/s, with its hash160. The client SHOULD fold a chunk's count and XOR into its leaf as soon as the engine's progress shows the chunk complete; an engine that sweeps a 2^45 block in strides with no such progress needs up to 2^29 accumulators (~13 GB), so such a client launches the engine on smaller sub-blocks (2^40: ~400 MB) |
| client → pool | nodes | 32 B per `2^s` keys. Rule of thumb `s = floor(log2(keys/s of the pool)) - 6`: at 10^12, `s` 33, 3.7 KB/s |
| pool | storage | the nodes of the open window and its `delay`: ~320 MB a day, ~3.2 GB for a weekly window published 3 days late; at any speed when `s` follows the rule |
| pool | proof job | `q · 2^s` keys a window: 4.3 × 10^13 at q 5,000 and `s` 33, about 45 seconds of the pool's own speed (the same at any speed with the rule), plus ~66 core-seconds to re-check the picked chunks |
| record | openings | ~3.25 MB at q 3,200, 4.0 MB at 4,000, ~5 MB at 5,000; ~29 MB at the maximum 32,768 |
| follower | checking a record | `q · 2^16` keys: 3.3 × 10^8 at q 5,000, ~66 seconds of one core at 5 × 10^6 keys/s (native code; the plain-JS reference is far too slow) |
| follower | a weekly feed | ~1 core-hour and ~260 MB a year at q 5,000; the whole of #71 searched by one pool at 10^12 keys/s (37 years of weekly records) ~35 core-hours and ~10 GB |
| follower | pass skip rule | testing a drawn pass unit against earlier passes: one `π^-1` (four HMACs) per earlier pass key per draw; a feed that changes its order key daily makes this the larger cost (hundreds of core-hours over a whole puzzle, HMAC speed not yet measured): a pool SHOULD keep an order key for a whole window (a week) and not change it more often |

Unit sizes (10^12 keys/s, #71):

| Pool's units | Nodes kept by the pool | Claim list, one weekly delta | Note |
|---|---|---|---|
| 2^45 or 2^48, any order | ~3 GB (rule `s`) | 27 KB / 3 KB as sets | fits |
| 2^33 in a keyed order (passes) | ~3 GB (nodes folded along the pass) | ~100 B per pass | fits |
| 2^33 at random, listed as sets | 0.3 GB a day (a node a unit) | ~110 MB; ~210 GB over the puzzle | the list is the information "which units"; no protocol can shrink it |
| 2^22 at random, listed as sets | ~660 GB a day | ~220 GB | too large: such a pool SHOULD publish its order as passes (any random hand-out has a seed) or claim blocks once they fill |

## 5. Passes: a keyed order instead of a list

A pool that hands out its units in a keyed pseudo-random order MAY publish a finished stretch `c0 .. c-1` of that
order as a pass: `u`, the key, `c0`, `c` and `except`. A pass costs ~50 bytes plus its except set, whatever its length.
A list of `n` scattered units costs at least `log2 C(M, n)` bits (16 GiB for half of #71 in units of 2^33): only an
order keeps such a feed small. A pass is only a compact claim: its place is proven by the openings like any set, so
its key need not be fixed in advance. A pass can be published only once its order has stopped handing out units
(below), so a pool that wants to publish passes every window changes its order key every window (our pool's Shuffle
already does, every 210 blocks): the new order runs over the whole space and the skip rule of section 3 leaves out
what is already in `S`. Its records then appear one key life plus `delay` after the work. An order that has stopped
MAY be published as consecutive passes with the same key (`c0` of each = `c` of the one before) as its stretches
become complete. A pool that keeps one order key for long lists its blocks as sets instead.

**The permutation** `π_key` over `M = 2^(bits - u)` units (our pool's Shuffle, unchanged):

```
w  = max(2, bitlen(M - 1));  h = ceil(w / 2);  lo = w - h
F(r, x, n) = the first 8 bytes, big-endian, of HMAC-SHA256(key, ascii(r) ":" lower-case hex of x, no leading zeros
             ("0" for 0)), keeping the low n bits
enc(x):  L = x >> lo, R = x mod 2^lo;  for r = 0, 1, 2, 3: r even: L = L xor F(r, R, h); r odd: R = R xor F(r, L, lo)
         return L · 2^lo + R
dec(y):  the rounds of enc in the order 3, 2, 1, 0
π(i)    = enc(i), then enc again while the value is ≥ M          (cycle-walking; M a power of two: never needed)
π^-1(v) = dec(v), then dec again while the value is ≥ M
```

Rules (MUST): a pass is published only when every unit of its stretch that is a key of it (section 3) and not in
`except` is credited; `except` holds only units the feed will never search under that pass (another feed searched
them, or the pool dropped them, 4.6); its key never before the order has stopped handing out units;
passes in the order they started (section 7).

## 6. Transport and integrity

| Path | Answer |
|---|---|
| `GET {index}` | `{"v":1,"feeds":[{"puzzle":71,"origin":"<hex>","src":"<hex>","prefix":"<3 hex>","head":seq,"id":"<hex>","time":t,"window":604800,"delay":259200,"next":t,"records":"<path>/r/","snapshot":{"seq":s,"url":"<path>/s/<s>.bin","bytes":n,"keys":"<dec>"}}]}` |
| `GET {records}{seq}.bin` | one record; `Cache-Control: public, max-age=31536000, immutable` |
| `GET {snapshot.url}` | the snapshot record; immutable too |

The index is a pointer, not evidence: a follower recomputes the prefix and trusts only signed records. Paths are
relative to the index's URL and on its origin. A producer MUST keep every delta for as long as the feed is served (a
follower starting late judges each one: 4.4) and MUST NOT publish more than one delta a day; it SHOULD publish weekly
and cut a snapshot with each delta. A follower MAY refuse a feed that publishes more often or whose records exceed
64 MB.

A follower reads the index at `next` (plus a few random seconds); it takes records `held + 1 .. head`, each checked
(signature by the feed's current `src`, `origin`, space, `seq = held + 1`, `prev = held id`). A record that does not
chain stops the copy there. Limits of the reference: https only, no redirects, nothing off the index's origin, 64 MB a
record, 4 GB a snapshot, 10^6 parts a record, signed records only ever decoded, sets read as streams, failures backed
off.

| Mechanism | Guards against |
|---|---|
| Ed25519 signature of each record | forged or altered records, caches or relays that change bytes |
| `seq` + `prev` chain from the first record | dropped, reordered or replayed records; a feed made up under someone else's `origin` |
| two signed records with one `(origin, N, seq)` | equivocation: the pair is a public proof |
| commitment + openings | work claimed and not done, anywhere (4) |
| (optional) index field `"seen": [{"origin","puzzle","seq","id"}]` | a producer showing different histories to different followers |

**Key change.** The feed's record `seq` is an `end` carrying `next`; the record after it (`seq + 1`, `prev` = the
`end`'s id) and every later one is signed by `next`. State, `seq` and `prev` continue: a key change starts nothing
afresh. A follower MUST verify the chain from the record `seq = 1` signed by `origin` and MUST ignore a feed whose
chain it cannot verify; there is at most one feed per `origin` and space (two chains are equivocation). A record
with a seq above the `end`'s that is signed by the retired key does not chain and is ignored. Two different records
with one seq, each signed by the key in force at that seq, are equivocation whenever they were signed (a second `end`
with another `next` too), so a producer MUST destroy a retired key. After an `end` without `next` no record chains. A producer
MUST NOT change its key while a find of a puzzle it searches is not over.

## 7. Privacy (normative)

Publishing searched ranges is safe; what is dangerous is letting anyone narrow where a **found** key lies before its
claim transaction is buried. A published block says "nothing here" and tells nothing about a key. The danger is an
**absence**: a block someone knows was handed out that never appears.

| Rule | Why |
|---|---|
| MUST publish only units searched whole and credited after the pool's own checks | open, given-back or half-searched work shows what the pool is doing now |
| MUST NOT publish a unit holding a find, ever | the unit plus a few billion hashes gives the key away |
| MUST publish a window only after `delay` (SHOULD be ≥ 3 days), and MUST NOT cut any window that ends after the puzzle's first find until the puzzle is over | no absence can be seen before the claim is buried; the producer SHOULD alert its operator at `delay / 2` |
| MUST publish whole units only: a unit split into parts (for slow devices) only once every part is credited | parts that stop appearing would point at a find |
| a pass: only once every unit of its stretch is credited or will never be searched under that pass (it is in `except`; the feed MAY hand it out again under a later order); never the key of an order that still hands out any unit (its key would show where it goes next); passes in the order they started | a pass's units are known from its key: if it could hold a unit in flight, the unit with a find would be the one missing |
| nothing is taken back | the one block never added back would point at a find |
| MUST NOT carry addresses, workers, speeds, per-unit times or client data | none are needed |
| openings and fail entries name chunks of published blocks only | they reveal nothing about a find |

## 8. Following

### 8.1 Trust and use

| Level | From | Use |
|---|---|---|
| ignore | an unverified chain, equivocation, and a feed from its first broken record on (4.4) | nothing; its earlier proven records keep their verdict |
| defer | short records, uncommitted parts, chunks under fail nodes | search these keys after every key nobody claims; a key both deferred by one record and put last by another goes last |
| last | committed keys of proven records | search them after every unclaimed and every deferred key, that is, in practice never while others remain |

"Exclude" below means "put last". `λ` (4.4 step 7) is computed against the keys the follower already holds (put last
from any feed, or searched itself); the verdict holds whatever that set is, provided records are judged one at a time
with the held set updated between verdicts (4.4). Every chained record enters the feed's state `S` whatever its verdict (later passes' skip rule depends on
it). Its risk of putting the key last is at most `ε` times the share of the space it puts last on each record, and
these add up over records. While a puzzle's coverage is small, defer and last act the same, and following even a dishonest feed leaves the follower's odds unchanged: a follower that skips
a share `s` of the space misses the key with probability `s` but searches the rest `1 / (1 - s)` times as fast.

### 8.2 Any grid, both ways

Pools keep their own block sizes and orders. A follower takes the union `F` of the keys it excludes; for each block it
is about to hand out:

| The block is | The follower |
|---|---|
| wholly inside `F` | skips it |
| partly inside `F` | hands it out with the runs of `F` inside it as a **skip list**: an engine that takes one jumps over them and searches the rest; the block is credited, and published, as what was searched. An engine that cannot skip: the block is searched whole, or deferred |
| wholly in deferred keys | handed out after the blocks nobody claims |
| outside | handed out as usual |

A follower SHOULD leave out of a skip list runs shorter than its engine's jump cost, cap the runs per block (the
reference: 4096), bound the blocks skipped per lease (64), refuse a feed claiming more than half the space, keep
followed feeds on disk and read only the runs inside the blocks it hands out. Pass feeds cannot be kept as a sorted list
(16 GiB at half of #71 in 2^33 units): the follower tests its blocks against them symbolically (`π^-1` per pass key,
`except`, earlier parts).

## 9. How a pool plugs in

| Step | What the pool does | Its code |
|---|---|---|
| candidates | its engine reports every key whose hash160 starts with the feed's 12-bit prefix, with the hash160 | ours do: bbsearch 0.4.0 (CUDA, HIP, Metal, processor) and 3BMiner 1.4.0 ([`BPRX-CLIENTS.md`](BPRX-CLIENTS.md)); BitCrack, VanitySearch, KeyHunt-Cuda and btcpuzzle v2 need the same compare, returning hash160s without re-deriving each hit, with buffers sized for it (4.1) |
| nodes | the client XORs candidates per chunk, hashes the leaves, keeps them until the block is credited, and sends the node of each aligned block of `2^s` keys with its report | bbsearch and 3BMiner; [`../bprx/v4/bprx4.js`](../bprx/v4/bprx4.js) (Node) |
| keep | the server keeps the nodes of the open window | a table or a file |
| prove | once a window: build the root, compute the picks, run the proof job (4.6), write the record | [`api/bprx-shadow.js`](api/bprx-shadow.js) (our pool, on a worker thread) or `../bprx/v4`; about 45 seconds of the pool's speed |
| publish | serve the records | a static folder (HTTP feeds: to do) |
| follow | read another pool's records; re-search the picks (CPU, native) and keep the blocks covered and the runs to skip | `../bprx/v4` (verdict, native chunk search) |

Known pools (public information, 2026-12):

| Pool | Block of #71 | Order | Nodes per report | Claim size |
|---|---|---|---|---|
| btcpuzzle.info | 2^45, aligned | random, challenges, custom ranges | `2^(45 - s)` nodes (s 33: 4,096 × 32 B = 128 KB) | ~4 MB at half coverage (sets) |
| TTD 71 Bit Collective | 2^45, aligned | random | the same; closed client: only the operator can add it | the same |
| puzzle.bumblebeam.org | 2^33 pieces in Shuffle order, 2^24 slices | keyed (Shuffle) | one node a piece; proof job `q · 2^33` keys (~27 minutes of its speed a week at 27 × 10^9 keys/s and q 5,000) | passes: KBs |

## 10. Rationale

| Choice | Instead of | Because |
|---|---|---|
| committed chunks + openings | marks counted against the claim (draft 3) | a count shows how much, not where: a pool that sees results before it fixes its claim can swap mark-free searched blocks for unsearched ones (35.7 % of claims at one expected mark a block, measured on real keys), and nothing a follower counts afterwards tells them apart. Openings check the claimed chunks themselves |
| leaves from candidates (count + XOR of hash160s) | a hash over every key's hash160 | the engine already has a masked compare and a hit path; one key in 4,096 reaches the host, in any thread order |
| chunks of 2^16 | 2^18 | a follower re-searches `q` chunks a record: a quarter of the work; the pool's storage depends on `s`, not `C` |
| picks from the record and root, 2^96 tries priced in | timestamps (OpenTimestamps), a Bitcoin block as beacon, a paid seal per pool | uniqueness of the commitment is not needed when every alternative is paid for in the bound; no third party, no headers, no money, no waiting for blocks |
| `φ(q, m)` over all picks, scaled by the share `λ` new to the follower | a verdict on the whole record (draft 4); a verdict on the picks landing on new chunks only (draft 4.1) | the first lets held work dilute new fakes without limit; the second lets a producer, who knows its picks in advance, have a sibling feed search the failed picks first. Scaling by `λ` holds whatever the follower already holds |
| proven keys searched last | never searched | the residue `φ` stays searchable; costs nothing while unclaimed keys remain |
| fail entries at any height | at leaves only | a client's false node has no leaves; a pool must be able to say "this block is wrong" and go on |
| each record judged alone | a score per feed | a score could be banked and spent; alternatives multiply across records |
| `q` chosen by the producer, `φ` computed by the follower | a fixed `q` | a pool with sloppy clients takes more picks to absorb `m`; a strict follower sets its own `ε` |
| no marks, no `D` | marks as an extra count | the openings prove how much as well; one engine output instead of two |
| per-pool signed feeds | one shared ledger | no coordinator to trust or run; relays and caches are free |
| intervals over offsets, plus passes | a fixed grid, a bitmap | size-neutral; adjacent work merges; a list of scattered small units can never be small, an order can |
| nothing taken back | `del` | count-once by construction; a taken-back block points at a find |
| fitting by the follower (skip lists) | a common grid | each pool keeps its blocks and its order |
| HTTPS files, days of delay | live publication | a published block reveals nothing; only absences could, and none is seen before the claim is buried |
| Ed25519 | BIP340 | in every standard library; same sizes |

## 11. What BPRX does not prove

- **Up to `ε`.** A proven record may hold up to a share `ε` of unsearched chunks among those new to the follower
  (3 % at the default), and the producer may put them all in one region; a producer taking a large `q` can get close
  to it without grinding. That is why proven keys go last, not out. The follower's risk adds up over records
  (8.1); a lower `ε`, with producers taking larger `q`, shrinks it.
- **Keys in partial chunks** at the edges of unaligned ranges are never claimed (at most 2 · 2^16 keys a range).
- **Small scattered units without a keyed order at very high speed** fit the proof but not modest sizes (4.7): the
  list of which units were searched is itself large.
- **That a find would be reported.** Openings prove searching, not honesty about a find.

## 12. Measured

| What | Result |
|---|---|
| snapshot of 2,164,385 random 2^33 blocks of #71 | 4.73 MB (bound 4.71 MB) |
| candidates of #26, chunks 0 to 3 (12-bit prefix, 2^16 keys a chunk) | 11, 22, 18, 20 (16 expected each) |
| leaf survival after skipping a share `y` of a chunk, real #26 keys (draft-4 audit, 2^18 chunks) | follows `e^-64y`; with 2^16 chunks `e^-16y` |
| hash160 of sequential keys, native CPU engine (bbsearch) | 8.5 × 10^6 keys/s on one thread of a Ryzen 9 5900X; 3.8 × 10^6 a core on a Raspberry Pi 5 |
| one key's hash160 in plain JS (BigInt) | ~55 to 73 µs |
| Ed25519 sign / verify | 0.08 / 0.2 ms |

## 13. Reference implementation: status

Draft 4.5 is specified; a working prototype is in [`../bprx/v4`](../bprx/v4): native chunk search, block nodes and
the proof job, records, picks, openings with fail entries at any height, the verdict with `λ` exact or sampled, BigInt
offsets for any puzzle (#71 tested); puzzle #31 end to end with two pools, a hostile client and a cheater. Our pool
runs it in shadow mode: block nodes from the clients, weekly records with the proof job, nothing published yet.

| Part | Status |
|---|---|
| sets, codec, records, chain, picks, openings, verdict | done: the prototype, and the pool's copy (`api/bprx4/`) |
| leaves and block nodes in clients | done: bbsearch 0.4.0 (CUDA, HIP, Metal, processor), 3BMiner 1.4.0; the browser page: to do |
| node storage, part trees, the proof job, records | done in the pool's shadow mode (`api/bprx-shadow.js`, `POOL_BPRX=1`); records kept, not published |
| the follower's native re-search | prototype (`../bprx/v4/native`) |
| passes as claims, with `c0` | prototype; to do in the pool |
| transport (HTTP feeds), snapshots, key change | to do |
| test vectors in CI, byte for byte | done for the records of Appendix B's list (two implementations, JS and Go, in CI); key change and snapshot vectors to add |

## Appendix A: the certified share `φ(q, m)`

`φ` = the least share with `2^96 · P[Binomial(q, φ) ≤ m] ≤ 2^-40`. Least `q` with `φ(q, 0) ≤ ε`: 1,838 (5 %),
3,095 (3 %; the wire minimum is 3,200), 4,667 (2 %), 9,380 (1 %).

| q | m = 0 | 1 | 5 | 10 | 20 | 50 | 100 |
|---|---|---|---|---|---|---|---|
| 3,200 | 2.90 % | 3.04 % | 3.48 % | 3.92 % | 4.67 % | 6.53 % | 9.14 % |
| 4,000 | 2.33 % | 2.44 % | 2.79 % | 3.15 % | 3.75 % | 5.25 % | 7.36 % |
| 9,380 | 1.00 % | 1.05 % | 1.20 % | 1.35 % | 1.62 % | 2.27 % | 3.18 % |
| 20,000 | 0.47 % | 0.49 % | 0.56 % | 0.64 % | 0.76 % | 1.07 % | 1.50 % |

A pool whose clients leave a share `β` of picks failed passes at `ε` = 3 % (`λ` = 1) with probability ≥ 1 - 10^-6 at:
`β` 0.1 %, q ~5,000 (up to 19 failed picks); 0.5 %, q ~8,900 (80); 1 %, q ~16,500 (229).
A pool keeps `β` low by its account audits (4.6) and fail entries at node height (a false block counts once per pick
under it).

## Appendix B: test vectors

`origin` = bytes `00 01 02 .. 1f` (a test value, not a key). Puzzle #26 (`bits` 25, set trees of height 9).

| What | Value |
|---|---|
| `sha256("BPRX/cand" ‖ origin ‖ 1a)` | `baaf5c3f870da9dc792e0b9682993b5ac874f0ddfab4a9e7330e5b5be5fc7f80`: prefix `baa` (12 bits) |
| first candidates of chunk 0 | key `2000d9e` (hash160 `baa6c14399710425b259eb2e68b295292b50cde2`), key `200230a` (`baab691b…`) |
| chunk 0: `n`, `x`, leaf | 11, `baaca7881eb93ac5d974653f7fd659fc1363d3a3`, `ed19cb3b371011cc40747ecbbe1edc03f12f3fa802033c992cbd56d238118180` |
| chunk 1 | 22, `0002ee43579541027eb4eff07a50e1dd2caf4024`, `b0f0f97babe5ba27f8211e3055efbe5e9e57bfaca1efd3f85999d88bd47d9143` |
| chunk 2 | 18, `0009e83e739954bf027e1acf56a05a462df00d3d`, `10831fa719d3a11d49a428c8f513db8442ec93f7cd16bbb4f62fb19b3e1495ee` |
| chunk 3 | 20, `000a6091ec7910514335f20ce8eb69cb539b624d`, `6b1db6fd6fe96b73049461e30ba74ededbc8bfa4327f6282d94a489c4e69ac87` |
| part root of a set holding chunks 0 to 3 | `e298ea5adf745dfacb9a8922b779801ed960b4be2ea0ea3bb6632677efbbe303` |
| record root with that one part | `3343bf17601315f5f0fa2bbeb3eb694402e104088bc90b4c811cffeb76a57985` |
| draws with `seed = sha256("BPRX test seed")`, `L` = 4, t = 0..7 | slots 0 2 0 1 2 0 2 3 |
| permutation key = `sha256("BPRX test permutation")` | `b5410d9978ce2f4d9790e2cb26fefeac087d26107a3f5d092db65c07739a82cd` |
| `π(0..31)`, M = 2^5 | 13 27 3 21 30 25 16 4 20 1 10 29 22 18 15 31 14 12 17 5 24 9 19 7 23 2 26 8 6 0 11 28 |

Whole records, byte for byte: [`../bprx/v4/vectors`](../bprx/v4/vectors) (`cases.json` the inputs, `expected.json`
the outputs): sets and passes (with `c0`, skips and `except`), puzzle #71, a part with `committed = 0`, nodes of mixed
heights, fail entries at heights 0 and 2, multiproofs of hundreds of nodes, `φ` and exact `λ`, and records that are
broken (hidden fails, a fail entry not at its lowest pick or above the tree, a set meeting an earlier pass, a
non-minimal `var`, a wrong `k`, a section of an earlier draft) or ignored (signature, chain, seq 1 not by `origin`, an
unknown even tag), uncommitted records and a part with no pick. Two implementations, one written from this text alone
(Go), give them identically. Still to add: a key change, a snapshot, the sampled `λ`'s bound.
