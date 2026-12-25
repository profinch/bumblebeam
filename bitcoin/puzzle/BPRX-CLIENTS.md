# BPRX fingerprints in the pool's clients

What a client of this pool (the WebGPU page, bbsearch, 3BMiner and its USB head) computes and sends for BPRX shadow
mode (`api/bprx-shadow.js`; the protocol is BPRX.md draft 4.5, sections 4.1, 4.2 and 4.6). Done in bbsearch 0.4.0 and
3BMiner 1.4.0; the WebGPU page does not send fingerprints or take proof tasks yet. The pool
asks for it only while `POOL_BPRX=1`; a client that ignores it keeps working exactly as before, and a report is
credited or refused on its check keys alone, with or without a fingerprint.

## 1. When the lease asks

A lease answer may carry:

```
"bprx": { "v": 1, "N": 71, "origin": "<64 hex>", "prefix": "<3 hex>", "node_bits": 33, "nodes": 1 }
```

`node_bits` is the size of one block, 2^node_bits keys: the whole piece, or one slice of a run of `nodes` slices.
No `bprx`, or a `v` the client does not know: send nothing extra.

## 2. What to compute

Offsets are from the puzzle's base, `2^(N-1)`. A **chunk** `j` is the keys `[base + j·2^16, base + (j+1)·2^16)`; a
block of the lease starts on a chunk boundary and holds `2^(node_bits-16)` chunks.

1. **Candidates.** A key is a candidate when the first 12 bits of `hash160(compressed public key)` equal `prefix`
   (3 hex digits = 12 bits, most significant first). One key in 4,096. The engines already compute every hash160 for
   the check keys; this is one more masked compare (e.g. take the 8-byte prefix `prefix` followed by zero bits and
   compare under a 12-bit mask), and the hit carries **its hash160** (no re-derivation of the key on the host).
2. **Per chunk:** `n_j` = the number of candidates (u32) and `x_j` = the XOR of their 20-byte hash160s. Order does not
   matter, so lanes, the ±i·G symmetry and any stride are fine, but every one of the chunk's 2^16 keys must be counted
   once. The engines walk lanes, not key after key, so keep the accumulators for the whole block (24 bytes a chunk:
   2^17 chunks = 3 MB for a piece of 2^33; 256 chunks = 6 KB for a slice of 2^24), or run the engine on sub-blocks.
   A candidate lost (a full hit buffer) makes a wrong fingerprint: size the buffer for the mean plus 8 standard
   deviations a step, and search again a step whose buffer overflowed.
3. **Leaf** of chunk `j`: `sha256("BPRX/leaf" ‖ origin ‖ var N ‖ var j ‖ u32 n_j ‖ x_j)`; `origin` the 32 bytes of the
   lease's `origin`, `var` an unsigned LEB128 (minimal), `u32` big-endian.
4. **Node** of a block: the Merkle root over its chunks' leaves in ascending order, `node = sha256("BPRX/node" ‖ left
   ‖ right)` level by level (a block is a power of two, no padding).

## 3. What to send

With the report of the lease (`POST /api/pool/report`, or each entry of `reports`), next to `keys`:

```
"bprx": { "nodes": ["<64 hex>", ...] }
```

one node per block, in order (`nodes` of them). Wrong count or form: ignored (still credited on the check keys).

## 4. Proof tasks (bbsearch and the page only; never boards)

A client that can do them asks its lease with `"bprx_proof": true` (a single lease: never in a run with `pieces`), once its
payout address has enough work credited (`POOL_BPRX_PROVER_KEYS`, 256 pieces by default) and a piece or slice done in
the last 7 days. It may then get, instead of a piece, a task picked at random (never a block of its own or of an
address merged with it), with at most 256 picks:

```
{ "lease": "bp-...", "kind": "proof", "puzzle": 71, "from": "0x..", "to": "0x..", "keys": 8589934592,
  "picks": ["<chunk offset in the block, decimal>", ...], "expires": t, "bprx": { ... as above } }
```

It searches the block again exactly as in section 2 and reports, for each pick, the **path** from that chunk's leaf to
the block's node: the sibling at each height, bottom up (`node_bits - 16` nodes):

```
POST /api/pool/report  { "lease": "bp-...", "bprx": { "paths": { "<pick>": ["<64 hex>", ...], ... } } }
```

No check keys, no credit (it is work searched once already). The pool searches each picked chunk itself and checks
the path: one that rebuilds the block's node proves it, and an address whose path went against a proven one gets no
proof task for 30 days (a key it finds in the block is still its find). A path that does not rebuild the node goes to
other searchers; the node is called false only when `POOL_BPRX_AGREE` (3) of them, unrelated to each other and to the
block's own searcher, send the same path.

## 5. Test vector

`origin` = bytes `00 01 .. 1f`, puzzle #26 (prefix `baa`), the block of chunks 0..3 (`node_bits` 18):

| | |
|---|---|
| chunk 0 | `n` 11, `x` `baaca7881eb93ac5d974653f7fd659fc1363d3a3` |
| leaf 0 preimage | `425052582f6c656166` `000102…1f` `1a` `00` `0000000b` `baaca788…d3a3` |
| leaf 0 | `ed19cb3b371011cc40747ecbbe1edc03f12f3fa802033c992cbd56d238118180` |
| chunks 1, 2, 3 | `n` 22, 18, 20; leaves `b0f0f97b…9143`, `10831fa7…95ee`, `6b1db6fd…ac87` (BPRX.md Appendix B) |
| block node | `620df16fc25e6b88817c55a2f80b26b6164c7148a8656a6653d522d95720434e` |
| path of pick 2 | `6b1db6fd6fe96b73049461e30ba74ededbc8bfa4327f6282d94a489c4e69ac87`, `e9197d6e0d6d090a686d1c8c90450c22453381123e6951015d716de4b8010f3c` |

The server's reference search is `api/bprx4/scan.js` (plain JS on `web/engine/secp.js`).
