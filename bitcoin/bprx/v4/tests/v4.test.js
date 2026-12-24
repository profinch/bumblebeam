'use strict';
// node --test bitcoin/bprx/v4/tests/v4.test.js   (needs native/chunkscan: make -C bitcoin/bprx/v4/native)
const test = require('node:test');
const assert = require('node:assert');
const B = require('../bprx4.js');
const { S, L } = B;

const origin = Buffer.from([...Array(32).keys()]);
const sp26 = B.space(26);
const hex = (b) => b.toString('hex');
const K = BigInt(B.CHUNK);

test('Appendix B: prefix, leaves, part root, record root (#26, real keys)', () => {
  const p = B.candPrefix(origin, 26);
  assert.strictEqual(B.prefixHex(p), 'baa');
  const sc = B.scanChunks(sp26, p, [0n, 1n, 2n, 3n]);
  const want = [
    [11, 'baaca7881eb93ac5d974653f7fd659fc1363d3a3', 'ed19cb3b371011cc40747ecbbe1edc03f12f3fa802033c992cbd56d238118180'],
    [22, '0002ee43579541027eb4eff07a50e1dd2caf4024', 'b0f0f97babe5ba27f8211e3055efbe5e9e57bfaca1efd3f85999d88bd47d9143'],
    [18, '0009e83e739954bf027e1acf56a05a462df00d3d', '10831fa719d3a11d49a428c8f513db8442ec93f7cd16bbb4f62fb19b3e1495ee'],
    [20, '000a6091ec7910514335f20ce8eb69cb539b624d', '6b1db6fd6fe96b73049461e30ba74ededbc8bfa4327f6282d94a489c4e69ac87'],
  ];
  const leaves = new Map();
  want.forEach(([n, x, lf], j) => {
    const a = sc.get(BigInt(j));
    assert.strictEqual(a.n, n); assert.strictEqual(hex(a.x), x);
    const l = B.leafOf(origin, 26, BigInt(j), a.n, a.x); assert.strictEqual(hex(l), lf); leaves.set(BigInt(j), l);
  });
  const t = B.buildTree(leaves, sp26.bits - B.C);
  assert.strictEqual(hex(t.root), 'e298ea5adf745dfacb9a8922b779801ed960b4be2ea0ea3bb6632677efbbe303');
  assert.strictEqual(hex(B.recordRoot([t.root])), '3343bf17601315f5f0fa2bbeb3eb694402e104088bc90b4c811cffeb76a57985');
  // the same root from one block node over chunks 0..3 (what a client sends) placed at height 2
  const node = B.blockNode((j) => leaves.get(j), 0n, 2);
  assert.strictEqual(hex(B.buildTree([, , new Map([[0n, node]])], sp26.bits - B.C).root), hex(t.root));
});

test('Appendix B: draws and the permutation', () => {
  const seed = B.sha(Buffer.from('BPRX test seed'));
  const fake = [{ slots: 4n, chunkAt: (s) => s, posOf: (s) => s }];
  const { picks } = B.drawPicks(seed, fake, 8);
  assert.deepStrictEqual(picks.map((p) => Number(p.slot)), [0, 2, 0, 1, 2, 0, 2, 3]);
  const pi = B.perm(B.sha(Buffer.from('BPRX test permutation')), 32);
  const got = Array.from({ length: 32 }, (_, i) => Number(pi.enc(i)));
  assert.deepStrictEqual(got, [13, 27, 3, 21, 30, 25, 16, 4, 20, 1, 10, 29, 22, 18, 15, 31, 14, 12, 17, 5, 24, 9, 19, 7, 23, 2, 26, 8, 6, 0, 11, 28]);
  for (let i = 0; i < 32; i++) assert.strictEqual(Number(pi.dec(got[i])), i);
});

test('Appendix A: phi(q, m); the lambda bound of a sample', () => {
  const r = (x) => Math.round(x * 10000) / 100;
  assert.strictEqual(r(B.phi(3200, 0)), 2.9);
  assert.strictEqual(r(B.phi(3200, 1)), 3.04);
  assert.strictEqual(r(B.phi(4000, 0)), 2.33);
  assert.strictEqual(r(B.phi(9380, 0)), 1.0);
  assert.strictEqual(r(B.phi(9380, 100)), 3.18);
  assert.strictEqual(B.cpLower(8192, 8192).toFixed(4), '0.9966');    // 4.4 step 7
  assert.ok(B.cpLower(4096, 8192) < 0.5 && B.cpLower(4096, 8192) > 0.45);
});

test('the set codec in BigInt reads and writes what ../lib/bprx.js does, and past 2^53', () => {
  for (let t = 0; t < 200; t++) {
    const bits = 10 + (t % 40), prs = [];
    for (let i = 0; i < 1 + (t % 25); i++) { const u = (t * 7 + i) % Math.min(bits, 8), a = ((t * 7919 + i * 104729) % 2 ** (bits - u)); prs.push([a * 2 ** u, Math.min(2 ** bits, (a + 1 + (i % 3)) * 2 ** u)]); }
    const A = L.normalize(prs), AB = S.fromNumbers(A);
    assert.ok(L.same(L.decodeSet(S.encodeSet(AB, bits), { i: 0 }, bits), A));
    assert.deepStrictEqual(S.decodeSet(L.encodeSet(A, bits), { i: 0 }, bits), AB);
  }
  const big = [(1n << 69n) + (5n << 16n), (1n << 69n) + (9n << 16n), (1n << 70n) - (1n << 16n), 1n << 70n];
  assert.deepStrictEqual(S.decodeSet(S.encodeSet(big, 70), { i: 0 }, 70), big);
});

// ---------- whole windows on #26 ----------
function feed(seedByte, N = 26) {
  const s = L.signer(Buffer.alloc(32, seedByte).toString('hex'));
  return { signer: s, origin: s.pub, N, seq: 1, prev: B.Z32, state: S.EMPTY };
}
const truth = new Map();
function trueLeaf(f, j) {
  const k = hex(f.origin) + ':' + f.N + ':' + j;
  if (!truth.has(k)) prefill(f, [j]);
  return truth.get(k);
}
function prefill(f, chunks) {
  for (const [j, lf] of B.searchLeaves(B.space(f.N), f.origin, chunks)) truth.set(hex(f.origin) + ':' + f.N + ':' + j, lf);
}
const range = (a, b) => Array.from({ length: Number(b - a) }, (_, i) => BigInt(a) + BigInt(i));
// the nodes clients send: one per aligned block of 2^h chunks over the given chunks; lie(j0) -> a false node instead
function blocks(f, chunks, h, account = 'c1', lie = () => false) {
  const out = [];
  for (let i = 0; i < chunks.length; i += 2 ** h) {
    const j0 = chunks[i];
    const node = lie(j0) ? B.sha(Buffer.from('a false node ' + j0)) : B.blockNode((j) => trueLeaf(f, j), j0, h);
    out.push({ j0, h, node, account: typeof account === 'function' ? account(j0) : account });
  }
  return out;
}
const setPart = (a, b) => ({ kind: 'set', set: [BigInt(a) * K, BigInt(b) * K], committed: true });
const st = (f) => ({ seq: f.seq, prev: f.prev, state: f.state });

test('an honest window from block nodes is proven, with lambda exact and sampled', () => {
  const f = feed(1); prefill(f, range(0, 64));
  const w = B.produce(f, [setPart(0, 64)], blocks(f, range(0, 64), 2), 3200, 1000);
  assert.strictEqual(w.fails, 0);
  const v = B.judge(w.bytes, st(f), S.EMPTY);
  assert.strictEqual(v.verdict, 'proven', JSON.stringify(v.reason));
  assert.strictEqual(v.m, 0); assert.strictEqual(v.lambda, 1);
  assert.strictEqual(S.total(v.keys), 64n * K);
  const vs = B.judge(w.bytes, st(f), S.EMPTY, { lambda: 'sample' });
  assert.strictEqual(vs.verdict, 'proven'); assert.ok(vs.lambda > 0.996);
});

test('a client\'s false node: a fail entry at its height (short), hidden it breaks the root', () => {
  const f = feed(2); prefill(f, range(0, 64));
  const st0 = blocks(f, range(0, 64), 2, 'c1', (j0) => j0 === 20n);   // one block of 4 chunks in 16 is false
  const w = B.produce(f, [setPart(0, 64)], st0, 3200, 1000);
  assert.strictEqual(w.fails, 1);
  const v = B.judge(w.bytes, st(f), S.EMPTY);
  assert.strictEqual(v.verdict, 'short');
  assert.deepStrictEqual(v.failEntries.map((x) => x.H), [2]);
  assert.ok(v.m > 100);                                              // ~1/16 of the picks lie under it
  assert.deepStrictEqual(v.failKeys, [20n * K, 24n * K]);            // deferred, not put last
  const hide = B.produce(f, [setPart(0, 64)], st0, 3200, 1000, { tamper: () => [] });
  assert.strictEqual(B.judge(hide.bytes, st(f), S.EMPTY).verdict, 'broken');
});

test('a hostile account dropped and the window committed again: proven without its blocks', () => {
  const f = feed(3); prefill(f, range(0, 64));
  const acct = (j0) => (j0 === 8n || j0 === 40n ? 'hostile' : 'honest');
  const st0 = blocks(f, range(0, 64), 2, acct, (j0) => j0 === 40n);  // it lied on one block, the other looks fine
  const w = B.produce(f, [setPart(0, 64)], st0, 3200, 1000, { onFail: 'drop' });
  assert.strictEqual(w.tries, 2); assert.strictEqual(w.dropped.length, 2); assert.strictEqual(w.fails, 0);
  const v = B.judge(w.bytes, st(f), S.EMPTY);
  assert.strictEqual(v.verdict, 'proven', JSON.stringify(v.reason));
  assert.strictEqual(S.total(v.keys), 56n * K);
  assert.ok(!S.overlaps(v.keys, 8n * K, 12n * K) && !S.overlaps(v.keys, 40n * K, 44n * K));
});

test('fail entries out of grammar: above the tree, nested, not at the lowest pick', () => {
  const f = feed(4); prefill(f, range(0, 64));
  const st0 = blocks(f, range(0, 64), 2, 'c1', (j0) => j0 === 20n);
  const under = (picks, i0) => picks.findIndex((p, i) => i > i0 && p.j >> 2n === picks[i0].j >> 2n);
  const cases = {
    'above the tree': (fails) => [{ ...fails[0], H: 99 }],
    nested: (fails, picks) => [fails[0], { idx: under(picks, fails[0].idx), part: 0, H: 0, node: B.sha(Buffer.from('x')) }],
    'not the lowest pick': (fails, picks) => [{ ...fails[0], idx: under(picks, fails[0].idx) }],
  };
  for (const [name, tamper] of Object.entries(cases)) {
    const w = B.produce(f, [setPart(0, 64)], st0, 3200, 1000, { tamper });
    assert.strictEqual(B.judge(w.bytes, st(f), S.EMPTY).verdict, 'broken', name);
  }
});

test('re-claimed work with new fakes: lambda drops and the record is short', () => {
  const f = feed(5); prefill(f, range(0, 80));
  const held = [0n, 64n * K];                                        // the follower holds chunks 0..63 already
  const st0 = blocks(f, range(0, 80), 2, 'c1', (j0) => j0 >= 64n);   // 64..79 never searched: false nodes
  const w = B.produce(f, [setPart(0, 80)], st0, 3200, 1000);
  const v = B.judge(w.bytes, st(f), held);
  assert.strictEqual(v.verdict, 'short');
  assert.ok(Math.abs(v.lambda - 0.2) < 1e-9);
});

test('a pass of units 2^18 in a keyed order: proven, units meeting earlier work skipped', () => {
  const f = feed(6);
  const key = B.sha(Buffer.from('test order key'));
  const pi = B.perm(key, 2 ** (sp26.bits - 18));                     // 128 units of 4 chunks
  const units = Array.from({ length: 20 }, (_, i) => pi.enc(i));
  const chunks = units.flatMap((u) => range(u * 4n, u * 4n + 4n));
  prefill(f, chunks);
  f.state = [units[3] * 4n * K, (units[3] * 4n + 4n) * K];           // unit 3 already published
  const part = { kind: 'pass', u: 18, key, c0: 0n, c: 20n, except: new Set([units[7]]), committed: true };
  const keep = chunks.filter((j) => j >> 2n !== units[3] && j >> 2n !== units[7]);
  const w = B.produce(f, [part], blocks(f, keep, 1), 3200, 1000);    // blocks of 2 chunks
  const v = B.judge(w.bytes, st(f), S.EMPTY);
  assert.strictEqual(v.verdict, 'proven', JSON.stringify(v.reason));
  assert.strictEqual(S.total(v.keys), 18n * 4n * K);
});

test('a lying re-searcher in the proof job: the producer\'s own pick check catches it', () => {
  const f = feed(7); prefill(f, range(0, 64));
  const reSearch = (blk) => {                                        // returns false leaves for every other block
    const out = new Map();
    for (const j of range(blk.j0, blk.j0 + 4n)) out.set(j, (blk.j0 / 4n) % 2n ? B.sha(Buffer.from('lie ' + j)) : trueLeaf(f, j));
    return out;
  };
  const w = B.produce(f, [setPart(0, 64)], blocks(f, range(0, 64), 2), 3200, 1000, { reSearch });
  assert.ok(w.disputes >= 6); assert.strictEqual(w.fails, 0);
  assert.strictEqual(B.judge(w.bytes, st(f), S.EMPTY).verdict, 'proven');
});

test('puzzle #71: chunk numbers past 2^53, a set and a pass in one record', () => {
  const f = feed(8, 71), sp = B.space(71);
  // chunkscan at a chunk number past 2^53 agrees with a search from a shifted first key
  const jBig = (1n << 53n) + 12345n;
  const a = B.scanChunks(sp, 0x123, [jBig]).get(jBig);
  const b = B.scanChunks({ ...sp, base: sp.base + (jBig << 16n) }, 0x123, [0n]).get(0n);
  assert.deepStrictEqual([a.n, hex(a.x)], [b.n, hex(b.x)]);
  const j0 = (3n << 52n) + 4096n;                                     // 48 chunks of a set high in the space
  const setChunks = range(j0, j0 + 48n);
  const key = B.sha(Buffer.from('a #71 order key'));
  const pi = B.perm(key, 1n << BigInt(sp.bits - 18));                // 2^52 units of 2^18 keys
  const units = Array.from({ length: 6 }, (_, i) => pi.enc(i));
  const passChunks = units.flatMap((u) => range(u * 4n, u * 4n + 4n));
  prefill(f, setChunks.concat(passChunks));
  const parts = [
    { kind: 'set', set: [j0 * K, (j0 + 48n) * K], committed: true },
    { kind: 'pass', u: 18, key, c0: 0n, c: 6n, except: new Set(), committed: true },
  ];
  const w = B.produce(f, parts, blocks(f, setChunks, 4).concat(blocks(f, passChunks, 2)), 3200, 1000);
  const v = B.judge(w.bytes, st(f), S.EMPTY);
  assert.strictEqual(v.verdict, 'proven', JSON.stringify(v.reason));
  assert.strictEqual(S.total(v.keys), 72n * K);
});

test('tampered bytes: never accepted; ignored (anyone could have altered them), not broken', () => {
  const f = feed(9); prefill(f, range(0, 16));
  const w = B.produce(f, [setPart(0, 16)], blocks(f, range(0, 16), 2), 3200, 1000);
  for (const at of [w.bytes.length - 70, w.bytes.length - 200, 120]) {
    const bad = Buffer.from(w.bytes); bad[at] ^= 1;
    const v = B.judge(bad, st(f), S.EMPTY).verdict;
    assert.ok(v === 'ignored' || (at < 120 && v === 'broken'), 'byte ' + at + ': ' + v);
  }
});
