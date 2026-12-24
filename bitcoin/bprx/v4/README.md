# BPRX v4 prototype

A working prototype of BPRX draft 4.5 ([spec](../../puzzle/BPRX.md)): committed chunks with random openings. It
builds real windows from real searches and checks them as a follower would.

| File | What |
|---|---|
| `native/chunkscan.cpp` | the chunk search on the processor: for each chunk of 2^16 keys, the count and XOR of the hash160s of its candidates (keys whose hash160 starts with a 12-bit prefix). secp256k1 in 4 × 64-bit limbs, one inversion per 256 keys; SHA-256 and RIPEMD-160 from OpenSSL. A reference, not a fast engine |
| `bset.js` | sets of keys as BigInt intervals and the set codec (section 2), exact at any size of space |
| `bprx4.js` | the protocol: prefix and leaves (4.1), part trees from block nodes and the record root (4.2), seed and picks (4.3), the proof job (4.6), fail entries at any height, presence-bit proofs and the verdict `φ(q, m) ≤ ε · λ` with `λ` exact or sampled (4.4), the pass permutation (5), records (3) |
| `tests/v4.test.js` | Appendices A and B (prefix, leaves of #26, part root also from a block node, record root, draws, permutation, `φ`, the `λ` bound), the BigInt codec against `../lib/bprx.js`, then whole windows from block nodes: honest (proven, `λ` exact and sampled), a client's false node listed (a fail entry at height 2: short) or hidden (broken), a hostile account dropped and the window committed again (proven), fail entries out of grammar (broken), re-claimed work (short by `λ`), a pass with skipped and excepted units (proven), a lying re-searcher (caught by the producer's own pick check), puzzle #71 with chunk numbers past 2^53 (proven), tampered bytes (ignored: anyone could have altered them) |
| `vectors/` | whole records byte for byte (draft 4.5): `gen.js` writes `cases.json` (inputs, each with its truth table, so no elliptic-curve code is needed) and `expected.json`; `run.js` replays them through `bprx4.js` (`tests/vectors.test.js`); `go/` is a second implementation written from the spec alone by an agent that never saw this code: `cd vectors/go && go run . ../cases.json ../out.json && node ../compare.js` |
| `demo31.js` | puzzle #31 end to end: clients send one node per block of 2^20 keys; a pool working like ours (units of 2^22 in a keyed order, published as a pass; a hostile client is caught by the proof job and dropped), a pool working like btcpuzzle.info (aligned blocks of 2^26, published as a set) and a cheater; each follower re-searches the picked chunks itself |

```
make -C native                 # needs g++ and OpenSSL headers (libssl-dev; on a Mac: brew install openssl@3)
node --test tests/v4.test.js   # ~1 minute
node demo31.js [out dir] [threads]
```

## What the prototype leaves out

| Part | Here | Later |
|---|---|---|
| node storage and proof job | clients send one node per aligned block of `2^s` keys; the pool keeps only those, searches the picked blocks again (its own hardware, or a re-searcher whose leaves it checks against its own search of each picked chunk, with a second search on a dispute), lists a false node as a fail entry at its height or drops the account and commits again | folding finished neighbouring nodes; proof jobs handed out to clients over the pool's protocol |
| fail entries | at any height, with the follower's grammar checks (above the tree, nested, not at the lowest pick) | |
| `λ` | exact (interval arithmetic, no chunk listed) or the private sample: 8,192 draws, Clopper-Pearson at 2^-40 | |
| spaces | any puzzle: offsets, chunk numbers and positions are BigInt (`bset.js`: sets and the codec of section 2 in BigInt, read and written interchangeably with `../lib/bprx.js`); `chunkscan` takes chunk numbers up to 2^64 | other spaces (`N` = 0) |
| transport | files on disk | the index over HTTPS, snapshots, key changes |
| speed | a few million keys a second on all cores | the engines (GPU) report candidates; the follower's re-search in native code is the only part that must be fast |
