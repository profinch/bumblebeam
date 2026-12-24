'use strict';
// Test vectors for BPRX draft 4.5: whole records, byte for byte. Writes
//   cases.json     the inputs only (what a second implementation, written from BPRX.md alone, gets)
//   expected.json  what this implementation (../bprx4.js) produces from them
// node gen.js   (needs ../native/chunkscan: the true leaves are searched for real and put into cases.json, so a reader
// of the vectors needs no elliptic-curve code)
//
// A producer case: the feed (Ed25519 seed, N, seq, prev, time, S(seq-1)), the parts section body (hex: the set encoder
// is free, so its bytes are an input), q, the nodes the pool keeps (one per aligned block; some false), the true
// count and XOR of every chunk the parts hold. Its outputs: prefix, part roots, record root, seed, picks, fail entries,
// the openings and the whole record. The producer lists every false stored node under a pick as a fail entry at its
// height (4.4 step 5) and drops nothing.
// A follower case: a record (hex), the follower's state for the feed and what it holds; its outputs: the verdict and,
// unless broken or uncommitted, q, m, phi and lambda (exact).
const fs = require('fs');
const path = require('path');
const B = require('../bprx4.js');
const { S, L } = B;

const K = BigInt(B.CHUNK);
const hex = (b) => Buffer.from(b).toString('hex');
const range = (a, n) => Array.from({ length: Number(n) }, (_, i) => BigInt(a) + BigInt(i));
const pairsOut = (A) => S.pairs(A).map(([a, b]) => [String(a), String(b)]);

function feed(seedByte, N) {
  const seed = Buffer.alloc(32, seedByte);
  const s = L.signer(hex(seed));
  return { seedHex: hex(seed), signer: s, origin: s.pub, N, seq: 1, prev: B.Z32, state: S.EMPTY };
}
const truthCache = new Map();
function truthOf(f, chunks) {
  const need = chunks.filter((j) => !truthCache.has(hex(f.origin) + f.N + ':' + j));
  if (need.length && f.synthetic) for (const j of need) { const h = B.sha(Buffer.from('synthetic chunk ' + j)); truthCache.set(hex(f.origin) + f.N + ':' + j, { n: h[0] % 33, x: h.subarray(1, 21) }); }
  else if (need.length) for (const [j, a] of B.scanChunks(B.space(f.N), B.candPrefix(f.origin, f.N), need)) truthCache.set(hex(f.origin) + f.N + ':' + j, a);
  return chunks.map((j) => truthCache.get(hex(f.origin) + f.N + ':' + j));
}
// the true leaves, as produce and judge take them: from the table (searched for real once, or synthetic)
const searchOf = (f) => (sp, origin, chunks) => { const t = truthOf(f, chunks), m = new Map(); chunks.forEach((j, i) => m.set(j, B.leafOf(origin, sp.N, j, t[i].n, t[i].x))); return m; };
const truthOut = (f, chunks) => { const t = truthOf(f, chunks); return chunks.map((j, i) => ({ j: String(j), n: t[i].n, x: hex(t[i].x) })); };
const leafF = (f) => (j) => { const [a] = truthOf(f, [j]); return B.leafOf(f.origin, f.N, j, a.n, a.x); };
function blocks(f, chunks, h, lie = () => false) {
  const out = [];
  for (let i = 0; i < chunks.length; i += 2 ** h) {
    const j0 = chunks[i];
    out.push({ j0, h, account: 'a', node: lie(j0) ? B.sha(Buffer.from('a false node ' + f.N + ':' + j0)) : B.blockNode(leafF(f), j0, h) });
  }
  return out;
}

const cases = [], expected = [];
function producerCase(name, f, parts, chunks, store, q, time, note, opts = {}) {
  truthOf(f, chunks);
  const w = B.produce(f, parts, store, q, time, { search: searchOf(f), ...opts });
  const sp = B.space(f.N);
  const rec = B.decodeRecord(w.bytes);
  const partsBody = rec.sections.get(B.TAG.parts), commitBody = rec.sections.get(B.TAG.commit), openings = rec.sections.get(B.TAG.openings);
  const committed = B.resolveParts(sp, B.decodeParts(sp, partsBody), f.state).filter((r) => r.p.committed);
  const seed = B.seedOf(rec.head, partsBody, commitBody);
  const { picks } = B.drawPicks(seed, committed, q);
  const pc = { i: 0 }, k = S.getVar(commitBody, pc), roots = [];
  for (let i = 0; i < k; i++) { roots.push(hex(commitBody.subarray(pc.i, pc.i + 32))); pc.i += 32; }
  const po = { i: 0 }, nf = S.getVar(openings, po), fails = [];
  for (let i = 0; i < nf; i++) { const idx = S.getVar(openings, po), H = S.getVar(openings, po); fails.push({ pick: idx, H, node: hex(openings.subarray(po.i, po.i + 32)) }); po.i += 32; }
  cases.push({
    name, kind: 'produce', note,
    feed: { ed25519_seed: f.seedHex, N: f.N, seq: f.seq, prev: hex(f.prev), time, state: pairsOut(f.state) },
    parts_body: hex(partsBody), q,
    store: store.map((b) => ({ j0: String(b.j0), h: b.h, node: hex(b.node) })),
    truth: truthOut(f, chunks), synthetic_truth: !!f.synthetic,
  });
  expected.push({
    name, origin: hex(f.origin), prefix: B.prefixHex(B.candPrefix(f.origin, f.N)),
    part_roots: roots, record_root: hex(B.recordRoot(roots.map((r) => Buffer.from(r, 'hex')))),
    seed: hex(seed), picks_first: picks.slice(0, 16).map((p) => ({ part: p.part, slot: String(p.slot), j: String(p.j) })),
    picks_sha256: hex(B.sha(Buffer.from(picks.map((p) => p.part + ':' + p.slot).join(',')))),
    fails, openings_bytes: openings.length, openings_sha256: hex(B.sha(openings)),
    record: hex(w.bytes), id: hex(w.id),
  });
  return w;
}
function followerCase(name, f, bytes, held, note, chunks) {
  const v = B.judge(bytes, { seq: f.seq, prev: f.prev, state: f.state }, held, { search: searchOf(f) });
  cases.push({ name, kind: 'judge', note, record: hex(bytes), feed_state: { seq: f.seq, prev: hex(f.prev), state: pairsOut(f.state) }, held: pairsOut(held), eps: 0.03, truth: truthOut(f, chunks), synthetic_truth: !!f.synthetic });
  const e = { name, verdict: v.verdict };
  if (v.phi !== undefined) Object.assign(e, { q: v.q, m: v.m, phi: Number(v.phi.toFixed(6)), lambda: Number(v.lambda.toFixed(9)) });
  expected.push(e);
  return v;
}
const setPart = (a, n) => ({ kind: 'set', set: [BigInt(a) * K, (BigInt(a) + BigInt(n)) * K], committed: true });

// 1. #26, a set of 64 chunks, blocks of 4 chunks, all true
const f1 = feed(1, 26), c1 = range(0, 64);
const w1 = producerCase('p1-set-honest', f1, [setPart(0, 64)], c1, blocks(f1, c1, 2), 3200, 1767225600, 'a set of chunks 0..63, nodes of 2^18-key blocks, all true');
followerCase('j1-honest', f1, w1.bytes, S.EMPTY, 'proven, lambda 1', c1);
followerCase('j1-held-half', f1, w1.bytes, [0n, 32n * K], 'the follower holds chunks 0..31: lambda 0.5, eps * lambda 1.5 % < phi(3200, 0) 2.90 %: short', c1);

// 2. #26, two sets in one part, a false node of a 2^18 block and a false single-chunk node (fail entries at H 2 and H 0)
const f2 = feed(2, 26), c2 = range(128, 32).concat(range(448, 32));
const st2 = blocks(f2, range(128, 32), 2, (j0) => j0 === 140n).concat(blocks(f2, range(448, 16), 0, (j0) => j0 === 455n), blocks(f2, range(464, 16), 4));
const w2 = producerCase('p2-false-nodes', f2, [{ kind: 'set', set: [128n * K, 160n * K, 448n * K, 480n * K], committed: true }], c2, st2, 3300, 1767830400,
  'two intervals; nodes of mixed heights (2, 0, 4); the node of chunks 140..143 and the leaf of chunk 455 are false');
followerCase('j2-false-nodes', f2, w2.bytes, S.EMPTY, 'short: the picks under the two fail entries count as failed', c2);

// 3. #26, a pass of units 2^18 with c0 > 0, one unit in S(seq-1), one in except, nodes of 2 chunks, seq 2
const f3 = feed(3, 26);
const key3 = B.sha(Buffer.from('vector order key'));
const pi3 = B.perm(key3, 1n << BigInt(25 - 18));
const units3 = Array.from({ length: 24 }, (_, i) => pi3.enc(4 + i));
f3.seq = 2; f3.prev = B.sha(Buffer.from('the id of record 1'));
f3.state = [units3[5] * 4n * K, (units3[5] * 4n + 4n) * K];
const keep3 = units3.filter((u, i) => i !== 5 && i !== 9).flatMap((u) => range(u * 4n, 4));
const part3 = { kind: 'pass', u: 18, key: key3, c0: 4n, c: 28n, except: new Set([units3[9]]), committed: true };
const w3 = producerCase('p3-pass', f3, [part3], keep3, blocks(f3, keep3, 1), 3200, 1768435200,
  'pass u 18, positions 4..27 of the order; the unit at position 9 is in S(seq-1), the one at 13 in except');
followerCase('j3-pass', f3, w3.bytes, S.EMPTY, 'proven', keep3);

// 4. #71: a set high in the space (chunk numbers past 2^53) and a pass of units 2^18 in one record
const f4 = feed(4, 71);
const j4 = (3n << 52n) + 4096n, c4set = range(j4, 32);
const key4 = B.sha(Buffer.from('a #71 vector order key'));
const pi4 = B.perm(key4, 1n << BigInt(70 - 18));
const c4pass = Array.from({ length: 4 }, (_, i) => pi4.enc(i)).flatMap((u) => range(u * 4n, 4));
const w4 = producerCase('p4-71', f4, [{ kind: 'set', set: [j4 * K, (j4 + 32n) * K], committed: true }, { kind: 'pass', u: 18, key: key4, c0: 0n, c: 4n, except: new Set(), committed: true }],
  c4set.concat(c4pass), blocks(f4, c4set, 3).concat(blocks(f4, c4pass, 2)), 3200, 1769040000, 'puzzle #71: a set of 32 chunks from chunk 3 * 2^52 + 4096 and a pass of 4 units');
followerCase('j4-71', f4, w4.bytes, S.EMPTY, 'proven', c4set.concat(c4pass));

// 5. a set part not committed next to a committed one
const f5 = feed(5, 26), c5 = range(400, 16);
const w5 = producerCase('p5-uncommitted-part', f5, [{ kind: 'set', set: [0n, 16n * K], committed: false }, setPart(400, 16)], c5, blocks(f5, c5, 2), 3200, 1769644800,
  'part 0 is a set of chunks 0..15 with committed 0 (no tree, no slots); part 1 is committed');
followerCase('j5-uncommitted-part', f5, w5.bytes, S.EMPTY, 'proven; the keys of both parts are the record\'s', c5);

// 6. big windows (synthetic truth: the table is the true search by definition), so proofs carry many nodes
// #36: 2^19 chunks; a set of 4096 chunks in three intervals, nodes of 4 chunks, one false; then a pass of 256 units of
// 2^20 keys with 3 in except and 2 meeting S(seq-1)
const f6 = feed(6, 36); f6.synthetic = true;
const c6 = range(1000, 1048).concat(range(70000, 2048), range(300000, 1000));
const set6 = S.norm([[1000n * K, 2048n * K], [70000n * K, 72048n * K], [300000n * K, 301000n * K]]);
const c6a = range(1000, 1048);
const st6 = blocks(f6, range(1000, 24), 3).concat(blocks(f6, range(1024, 1024), 2, (j0) => j0 === 1500n), blocks(f6, range(70000, 2048), 4), blocks(f6, range(300000, 1000), 0));
const w6 = producerCase('p6-big-set', f6, [{ kind: 'set', set: set6, committed: true }], c6, st6, 5000, 1770249600,
  'synthetic truth; a set of 4096 chunks in three intervals, nodes of heights 3, 2, 4 and 0 (each block aligned); the node of chunks 1500..1503 is false');
followerCase('j6-big-set', f6, w6.bytes, S.EMPTY, 'short or proven by phi; the fail entry at height 2 defers 4 chunks', c6);
followerCase('j6-big-set-held', f6, w6.bytes, [70000n * K, 72048n * K], 'the follower holds the second interval: lambda exact', c6);
const f7 = feed(7, 36); f7.synthetic = true;
const key7 = B.sha(Buffer.from('a #36 vector order key'));
const pi7 = B.perm(key7, 1n << BigInt(35 - 20));
const units7 = Array.from({ length: 256 }, (_, i) => pi7.enc(100 + i));
f7.seq = 5; f7.prev = B.sha(Buffer.from('the id of record 4'));
f7.state = S.norm([[units7[17] << 20n, (units7[17] + 1n) << 20n], [units7[200] << 20n, ((units7[200] + 1n) << 20n) - K * 3n]]);
const ex7 = new Set([units7[3], units7[4], units7[255]]);
const kept7 = units7.filter((u, i) => ![17, 200, 3, 4, 255].includes(i));
const c7 = kept7.flatMap((u) => range(u * 16n, 16));
const w7 = producerCase('p7-big-pass', f7, [{ kind: 'pass', u: 20, key: key7, c0: 100n, c: 356n, except: ex7, committed: true }], c7, blocks(f7, c7, 4), 5000, 1770854400,
  'synthetic truth; a pass of units 2^20 at positions 100..355, seq 5; positions 117 and 300 meet S(seq-1) (one wholly, one partly), 103, 104 and 355 are in except');
followerCase('j7-big-pass', f7, w7.bytes, S.EMPTY, 'proven', c7);

// follower cases that break
const flip = (b, at) => { const c = Buffer.from(b); c[at] ^= 1; return c; };
followerCase('j6-bad-signature', f1, flip(w1.bytes, w1.bytes.length - 1), S.EMPTY, 'ignored: the last byte of the signature flipped (not the feed\'s record)', c1);
const hidden = B.produce(f2, [{ kind: 'set', set: [128n * K, 160n * K, 448n * K, 480n * K], committed: true }], st2, 3300, 1767830400, { search: searchOf(f2), tamper: () => [] });
followerCase('j7-hidden-fails', f2, hidden.bytes, S.EMPTY, 'broken: the producer listed no fail entry, so the root does not rebuild', c2);
const under = (picks, i0) => picks.findIndex((p, i) => i > i0 && p.j >> 2n === picks[i0].j >> 2n);
const t8 = B.produce(f2, [{ kind: 'set', set: [128n * K, 160n * K, 448n * K, 480n * K], committed: true }], st2, 3300, 1767830400, { search: searchOf(f2), tamper: (fl, picks) => fl.map((x) => (x.H === 2 ? { ...x, idx: under(picks, x.idx) } : x)).sort((a, b) => a.idx - b.idx) });
followerCase('j8-fail-not-lowest', f2, t8.bytes, S.EMPTY, 'broken: the fail entry at height 2 names a later pick under its node, not the lowest', c2);
const t9 = B.produce(f2, [{ kind: 'set', set: [128n * K, 160n * K, 448n * K, 480n * K], committed: true }], st2, 3300, 1767830400, { search: searchOf(f2), tamper: (fl) => fl.map((x) => (x.H === 2 ? { ...x, H: 10 } : x)) });
followerCase('j9-fail-above-tree', f2, t9.bytes, S.EMPTY, 'broken: a fail entry at height 10 in a tree of height 9', c2);
followerCase('j10-wrong-chain', { ...f3, seq: 3 }, w3.bytes, S.EMPTY, 'ignored: the follower expects seq 3 (the record does not chain)', keep3);

// draft 4.5 cases
// a part with no pick: its proof is one presence bit and its root
const f8 = feed(8, 36); f8.synthetic = true;
const c8 = range(200000, 4096).concat([450000n]);
let w8, t8x = 1771459200;
for (;; t8x++) {
  const parts8 = [setPart(200000, 4096), setPart(450000, 1)];
  const st8 = blocks(f8, range(200000, 4096), 4).concat(blocks(f8, [450000n], 0));
  const sp8 = B.space(36);
  const probe = B.produce(f8, parts8, st8, 3200, t8x, { search: searchOf(f8) });
  const r8 = B.decodeRecord(probe.bytes);
  const com = B.resolveParts(sp8, B.decodeParts(sp8, r8.sections.get(B.TAG.parts)), S.EMPTY).filter((r) => r.p.committed);
  const { picks } = B.drawPicks(B.seedOf(r8.head, r8.sections.get(B.TAG.parts), r8.sections.get(B.TAG.commit)), com, 3200);
  if (!picks.some((pk) => pk.part === 1)) { w8 = producerCase('p8-part-without-picks', f8, parts8, c8, st8, 3200, t8x, 'synthetic truth; part 1 is one chunk and gets no pick: its proof is count 1, bit 1, its root'); break; }
}
followerCase('j8b-part-without-picks', f8, w8.bytes, S.EMPTY, 'proven', c8);

// uncommitted: a pass whose units are all in S(seq-1) but one: 1 kept slot in 128, fewer than q in 64q draws
const f9 = feed(9, 26);
const key9 = B.sha(Buffer.from('an uncommitted order key'));
const pi9 = B.perm(key9, 128n);
const u9 = pi9.enc(0);
f9.state = S.sub([0n, 1n << 25n], [u9 << 18n, (u9 + 1n) << 18n]);
const c9 = range(u9 * 4n, 4);
truthOf(f9, c9);
const w9 = B.produce(f9, [{ kind: 'pass', u: 18, key: key9, c0: 0n, c: 128n, except: new Set(), committed: true }], blocks(f9, c9, 2), 3200, 1772064000, { search: searchOf(f9), allowUncommitted: true });
followerCase('j11-uncommitted', f9, w9.bytes, S.EMPTY, 'uncommitted: 4 kept chunks among 512 slots, fewer than q kept in 64q draws; the openings are not read', c9);

// a set part meeting the keys of an earlier pass part of the same record: broken
const f10 = feed(10, 26);
const key10 = B.sha(Buffer.from('an overlapping order key'));
const pi10 = B.perm(key10, 128n);
const units10 = Array.from({ length: 4 }, (_, i) => pi10.enc(i));
const c10 = units10.flatMap((u) => range(u * 4n, 4));
truthOf(f10, c10);
const w10 = B.produce(f10, [{ kind: 'pass', u: 18, key: key10, c0: 0n, c: 4n, except: new Set(), committed: true }, { kind: 'set', set: [units10[0] << 18n, (units10[0] + 1n) << 18n], committed: true }],
  blocks(f10, c10, 2), 3200, 1772668800, { search: searchOf(f10) });
followerCase('j12-set-meets-earlier-pass', f10, w10.bytes, S.EMPTY, 'broken: part 1 is a set over the first unit of part 0, a pass', c10);

// an unknown even (critical) section: ignored, not broken
const resign = (f, body) => Buffer.concat([body, f.signer.sign(L.recordId(body))]);
const r1 = B.decodeRecord(w1.bytes);
const secs = [...r1.sections.entries()];
const enc = (r, list) => B.encodeRecord({ type: r.type, src: r.src, origin: r.origin, N: r.N, seq: r.seq, prev: r.prev, time: r.time }, f1.signer, list);
followerCase('j13-unknown-critical', f1, enc(r1, secs.concat([[12, Buffer.from('a section from the future')]])), S.EMPTY, 'ignored: tag 12 is even and unknown; the reader stops following', c1);
followerCase('j14-unknown-information', f1, enc(r1, secs.concat([[13, Buffer.from('a note')]])), S.EMPTY, 'proven: tag 13 is odd and passed over', c1);
// a non-minimal varint (time written in 6 bytes): broken
const head = r1.head, tv = []; S.putVar(tv, r1.time);
const tvLong = Buffer.from([...tv.slice(0, -1), tv[tv.length - 1] | 0x80, 0x00]);
const body15 = Buffer.concat([head.subarray(0, head.length - tv.length), tvLong, r1.body.subarray(head.length)]);
followerCase('j15-non-minimal-varint', f1, resign(f1, body15), S.EMPTY, 'broken: time is written as a non-minimal LEB128', c1);

// a wrong k (commit names 2 part roots for 1 committed part): broken, before the picks
{ const cb = r1.sections.get(B.TAG.commit), pc = { i: 0 }; S.getVar(cb, pc); const roots = cb.subarray(pc.i, pc.i + 32), rest = cb.subarray(pc.i + 32);
  const cb2 = Buffer.concat([Buffer.from([2]), roots, roots, rest]);
  followerCase('j16-wrong-k', f1, enc(r1, secs.map(([t, b]) => [t, t === B.TAG.commit ? cb2 : b])), S.EMPTY, 'broken: commit says k = 2 with one committed part', c1); }
// a section of an earlier draft (tag 4): broken, not ignored
followerCase('j17-old-section', f1, enc(r1, [secs[0], [4, Buffer.from('a del set')], ...secs.slice(1)]), S.EMPTY, 'broken: tag 4 belongs to drafts 1 to 3 and MUST NOT appear', c1);
// seq 1 signed by a key other than origin: ignored
{ const other = L.signer(Buffer.alloc(32, 0xee).toString('hex'));
  const b18 = B.encodeRecord({ type: r1.type, src: other.pub, origin: r1.origin, N: r1.N, seq: 1, prev: r1.prev, time: r1.time }, other, secs);
  followerCase('j18-seq1-not-origin', f1, b18, S.EMPTY, 'ignored: seq 1 is signed by a key other than origin', c1); }

const dir = __dirname;
fs.writeFileSync(path.join(dir, 'cases.json'), '{"spec": "BPRX.md draft 4.5", "cases": [\n' + cases.map((c) => JSON.stringify(c)).join(',\n') + '\n]}\n');   // a case a line
fs.writeFileSync(path.join(dir, 'expected.json'), JSON.stringify({ spec: 'BPRX.md draft 4.5', results: expected }, null, 1) + '\n');
console.log(expected.map((e) => `${e.name}: ${e.verdict || (e.fails.length + ' fails, ' + e.record.length / 2 + ' B')}${e.m !== undefined ? ` m ${e.m} phi ${e.phi} lambda ${e.lambda}` : ''}`).join('\n'));
