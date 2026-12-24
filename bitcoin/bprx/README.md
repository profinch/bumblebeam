# bprx: the BPRX protocol, its prototype and test vectors

BPRX ([spec](../puzzle/BPRX.md), draft 4.5) lets Bitcoin-puzzle pools publish which key ranges they searched, prove
they really searched them, and skip the ranges other pools already did. It is a protection against pools and clients
that claim work they never did, not a way to break keys.

| Folder | What it holds |
|---|---|
| [`v4/`](v4) | the draft 4.5 prototype in plain Node: block nodes, part trees, records, picks, openings, the verdict, the native chunk search (`v4/native`, OpenSSL), puzzle #31 end to end (`demo31.js`) |
| [`v4/vectors/`](v4/vectors) | byte-exact test vectors (`cases.json`, `expected.json`) and a second implementation in Go written from the spec alone; CI checks that both give the same bytes |
| [`lib/`](lib) | the Ed25519 records, the set codec and the record id the prototype builds on (`bprx.js`), and a copy of the pool's engine (`secp.js`, from `../puzzle/web/engine/secp.js`) |

Our pool runs the protocol in shadow mode ([`../puzzle/api/bprx-shadow.js`](../puzzle/api/bprx-shadow.js)); what a
client sends is in [`../puzzle/BPRX-CLIENTS.md`](../puzzle/BPRX-CLIENTS.md).

```
cd bitcoin/bprx/v4
node --test tests/vectors.test.js          # the vectors, no native code needed
make -C native && node --test tests/v4.test.js
```
