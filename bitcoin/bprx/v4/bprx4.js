'use strict';
// BPRX v4 (BPRX.md draft 4.5): committed chunks with random openings. A prototype of the protocol in plain Node 22 for
// any puzzle (offsets, chunk numbers and tree positions are BigInt, so #71's 2^54 chunks are exact); the chunk search
// itself is native (native/chunkscan).
//
// What is here: candidate prefix and leaves (4.1); part trees built from the nodes clients send, one per aligned block
// of 2^s keys, and the record root (4.2); seed and picks (4.3); the producer's proof job (4.6: blocks searched again,
// a re-searcher's leaves checked against the producer's own search of the picked chunk, a false node listed as a fail
// entry at its height or its account dropped and the window committed again); openings with fail entries at any height
// and presence-bit proofs; the follower's verdict phi(q, m) <= eps * lambda with lambda exact or from a private sample
// (4.4); the pass permutation (5); records (3). Sets: ./bset.js.

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const S = require('./bset.js');
const L = require('../lib/bprx.js');              // Ed25519 signer, verifySig, recordId
const { putVar, getVar, getVarBig, bitlen } = S;

const C = 16, D1 = 12, CHUNK = 2 ** C, CB = 16n;
const Q_MIN = 3200, Q_MAX = 32768, LAMBDA_DRAWS = 8192;
const Z32 = Buffer.alloc(32);
const TYPE = { snapshot: 1, delta: 2, end: 3 };
const TAG = { parts: 2, next: 5, commit: 8, openings: 10 };

const sha = (...b) => crypto.createHash('sha256').update(Buffer.concat(b.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(x))))).digest();
const asc = (s) => Buffer.from(s, 'ascii');
const varb = (n) => { const o = []; putVar(o, n); return Buffer.from(o); };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u8 = (n) => Buffer.from([n & 255]);
const big = (x) => BigInt(x);
const shl = (x, n) => x << BigInt(n);
const bigOf = (buf) => BigInt('0x' + buf.toString('hex'));

function space(N) { return { N, bits: N - 1, base: 1n << big(N - 1), size: 1n << big(N - 1) }; }
const chunkKeys = (ja, jb) => [ja << CB, jb << CB];            // the keys of chunks [ja, jb)

// ---------- 4.1 candidates and leaves ----------
function candPrefix(origin, N) { const h = sha(asc('BPRX/cand'), origin, varb(N)); return (h[0] << 4) | (h[1] >> 4); }
const prefixHex = (p) => p.toString(16).padStart(3, '0');
function leafOf(origin, N, j, n, x) { return sha(asc('BPRX/leaf'), origin, varb(N), varb(big(j)), u32(n), x); }

// the native search of chunks (numbers from the space's base, BigInt): Map j -> { n, x }
const SCAN = path.join(__dirname, 'native', 'chunkscan');
let scanCount = 0;                                   // chunks searched by this process (for the demo's costs)
function scanChunks(sp, prefix, chunks, threads) {
  const out = new Map();
  if (!chunks.length) return out;
  const args = [sp.base.toString(16), '-', prefixHex(prefix)];
  if (threads) args.push(String(threads));
  const r = spawnSync(SCAN, args, { input: chunks.map(String).join('\n') + '\n', maxBuffer: 1 << 30, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('chunkscan failed: ' + (r.stderr || r.error));
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [j, n, x] = line.split(' ');
    out.set(BigInt(j), { n: Number(n), x: Buffer.from(x, 'hex') });
  }
  scanCount += chunks.length;
  return out;
}
function searchLeaves(sp, origin, chunks, threads) { // Map j -> true leaf
  const sc = scanChunks(sp, candPrefix(origin, sp.N), chunks, threads), out = new Map();
  for (const [j, a] of sc) out.set(j, leafOf(origin, sp.N, j, a.n, a.x));
  return out;
}

// ---------- 5 the pass permutation ----------
function perm(key, M) {
  M = big(M);
  const w = Math.max(2, bitlen(M - 1n)), h = Math.ceil(w / 2), lo = w - h;
  const F = (r, x, n) => {
    const d = crypto.createHmac('sha256', key).update(asc(r + ':' + x.toString(16))).digest();
    return d.readBigUInt64BE(0) & ((1n << big(n)) - 1n);
  };
  const LO = big(lo), maskLo = (1n << LO) - 1n;
  const enc1 = (x) => { let Lh = x >> LO, R = x & maskLo; for (let r = 0; r < 4; r++) { if (r % 2 === 0) Lh ^= F(r, R, h); else R ^= F(r, Lh, lo); } return (Lh << LO) | R; };
  const dec1 = (y) => { let Lh = y >> LO, R = y & maskLo; for (let r = 3; r >= 0; r--) { if (r % 2 === 0) Lh ^= F(r, R, h); else R ^= F(r, Lh, lo); } return (Lh << LO) | R; };
  return {
    enc: (i) => { let v = enc1(big(i)); while (v >= M) v = enc1(v); return v; },
    dec: (u) => { let v = dec1(big(u)); while (v >= M) v = dec1(v); return v; },
  };
}

// ---------- parts: slots, chunks and tree positions, without listing chunks ----------
// a part: { kind: 'set', set: [BigInt keys], committed } or { kind: 'pass', u, key: Buffer(32), c0, c (BigInt),
// except: Set<BigInt unit>, committed }. resolveParts gives per part:
//   slots (BigInt), height, keys (set), kept (BigInt: chunks that are keys of it), chunkAt(slot) -> j | -1n,
//   posOf(slot) -> position, posOfChunk(j) -> position | null, under(H, pos) -> the keys under that node (set)
function resolveParts(sp, parts, prior) {
  let earlier = S.EMPTY;
  const out = [];
  for (const p of parts) {
    if (p.kind === 'set') {
      const A = p.set, ja = [], cum = [0n];
      for (let i = 0; i < A.length; i += 2) {
        if (A[i] & (big(CHUNK) - 1n) || A[i + 1] & (big(CHUNK) - 1n)) throw new Error('set part not on chunk boundaries');
        if (A[i] < 0n || A[i + 1] > sp.size) throw new Error('set part past the space');
        ja.push(A[i] >> CB); cum.push(cum[cum.length - 1] + ((A[i + 1] - A[i]) >> CB));
      }
      const slots = cum[cum.length - 1];
      const chunkAt = (s) => { let lo = 0, hi = ja.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1; } return ja[lo] + (s - cum[lo]); };
      out.push({
        p, slots, kept: slots, height: sp.bits - C, keys: A, chunkAt, posOf: chunkAt,
        posOfChunk: (j) => (S.covers(A, j << CB, (j + 1n) << CB) ? j : null),
        under: (H, pos) => S.inter(A, chunkKeys(shl(pos, H), shl(pos + 1n, H))),
      });
      earlier = S.union(earlier, A);
    } else {
      if (p.u < C) throw new Error('pass unit below a chunk');
      const uc = big(p.u - C), per = 1n << uc, n = Number(big(p.c) - big(p.c0)), M = 1n << big(sp.bits - p.u);
      if (n < 0 || big(p.c) > M) throw new Error('pass stretch past the space');
      if (n > 1 << 22) throw new Error('pass stretch too long for the prototype');
      const pi = perm(p.key, M);
      const unitOf = new Array(n), kept = new Array(n), index = new Map(), keys = [];
      for (let i = 0; i < n; i++) {
        const unit = pi.enc(big(p.c0) + big(i)), a = unit << big(p.u), b = a + (1n << big(p.u));
        unitOf[i] = unit;
        kept[i] = !p.except.has(unit) && !S.overlaps(prior, a, b) && !S.overlaps(earlier, a, b);
        if (kept[i]) { keys.push([a, b]); index.set(unit, i); }
      }
      const keySet = S.norm(keys), slots = big(n) * per;
      out.push({
        p, slots, kept: big(keys.length) * per, keys: keySet, height: slots > 0n ? bitlen(slots - 1n) : 0,
        chunkAt: (s) => { const i = Number(s >> uc); return kept[i] ? (unitOf[i] << uc) + (s & (per - 1n)) : -1n; },
        posOf: (s) => s,
        posOfChunk: (j) => { const i = index.get(j >> uc); return i === undefined ? null : (big(i) << uc) + (j & (per - 1n)); },
        under: (H, pos) => {
          const a = shl(pos, H), b = shl(pos + 1n, H), o = [];
          for (let i = Number(a >> uc); i < n && big(i) * per < b; i++) {
            if (!kept[i]) continue;
            const s0 = big(i) * per, x = a > s0 ? a : s0, y = b < s0 + per ? b : s0 + per;
            const j0 = (unitOf[i] << uc) + (x - s0);
            o.push(chunkKeys(j0, j0 + (y - x)));
          }
          return S.norm(o);
        },
      });
      earlier = S.union(earlier, keySet);
    }
  }
  return out;
}

// ---------- 4.2 sparse trees ----------
const nodeOf = (l, r) => (l.equals(Z32) && r.equals(Z32) ? Z32 : sha(asc('BPRX/node'), l, r));
// from nodes at any heights: placed (a Map of leaves, or an array: placed[d] = Map position -> node). levels[d]: every
// non-empty node at height d. Throws if a given node lies over another
function buildTree(placed, height) {
  if (placed instanceof Map) placed = [placed];
  const levels = [];
  for (let d = 0; d <= height; d++) levels.push(new Map(placed[d] || []));
  for (let d = 0; d < height; d++) {
    const cur = levels[d], next = levels[d + 1], made = new Set();
    for (const pos of cur.keys()) {
      const par = pos >> 1n, k = String(par);
      if (made.has(k)) continue;
      if (next.has(par)) throw new Error('a stored node over another at position ' + par + ', height ' + (d + 1));
      made.add(k);
      next.set(par, nodeOf(cur.get(par * 2n) || Z32, cur.get(par * 2n + 1n) || Z32));
    }
  }
  return { levels, root: levels[height].get(0n) || Z32 };
}
const recordRoot = (partRoots) => sha(asc('BPRX/root'), varb(partRoots.length), ...partRoots);
// the node of an aligned block of 2^h chunks from j0: what a client sends (it does not depend on the part)
function blockNode(leafOfChunk, j0, h) {
  const leaves = new Map();
  for (let r = 0n; r < 1n << big(h); r++) leaves.set(r, leafOfChunk(j0 + r));
  return buildTree(leaves, h).root;
}

// ---------- 4.3 seed and picks ----------
function seedOf(headBytes, partsBody, commitBody) {
  return sha(asc('BPRX/seed'), headBytes, varb(partsBody.length), partsBody, commitBody);
}
function drawPicks(seed, resolved, q) {
  const T = resolved.reduce((s, r) => s + big(r.slots), 0n);
  const picks = [];
  if (!T) return { picks, ok: false };
  for (let t = 0; picks.length < q; t++) {
    if (t >= 64 * q) return { picks, ok: false };
    let slot = bigOf(sha(asc('BPRX/pick'), seed, u32(t))) % T;
    let part = 0;
    while (slot >= big(resolved[part].slots)) { slot -= big(resolved[part].slots); part++; }
    const j = big(resolved[part].chunkAt(slot));
    if (j < 0n) continue;
    picks.push({ part, slot, pos: big(resolved[part].posOf(slot)), j });
  }
  return { picks, ok: true };
}

// ---------- 4.4 openings: the walk ----------
// known: Map height -> Map position -> node; need(d, pos): the node a needed position takes (producer: its tree;
// reader: the proof). Returns the part root; throws if a computed node meets a given one.
function walk(height, known, need) {
  for (let d = 0; d < height; d++) {
    const cur = known.get(d) || new Map();
    const up = known.get(d + 1) || new Map();
    const done = new Set();
    for (const pos of [...cur.keys()].sort((a, b) => (a < b ? -1 : 1))) {
      const par = pos >> 1n, k = String(par);
      if (done.has(k)) continue;
      done.add(k);
      const sib = pos ^ 1n;
      const sv = cur.has(sib) ? cur.get(sib) : need(d, sib);
      const l = (pos & 1n) === 0n ? cur.get(pos) : sv, r = (pos & 1n) === 0n ? sv : cur.get(pos);
      if (up.has(par)) throw new Error('fail node over computed node');
      up.set(par, nodeOf(l, r));
    }
    known.set(d + 1, up);
  }
  const top = known.get(height) || new Map();
  return top.has(0n) ? top.get(0n) : need(height, 0n);   // a part with no pick and no fail node: its root, one bit
}
function encodeProof(nodes) { // nodes: array of Buffer (Z32 = absent)
  const bits = Buffer.alloc(Math.ceil(nodes.length / 8));
  const present = [];
  nodes.forEach((n, i) => { if (!n.equals(Z32)) { bits[i >> 3] |= 0x80 >> (i & 7); present.push(n); } });
  return Buffer.concat([varb(nodes.length), bits, ...present]);
}

// ---------- Appendix A: phi(q, m); the follower's lambda bound ----------
function logSum(terms) { const best = Math.max(...terms); return best + Math.log(terms.reduce((s, t) => s + Math.exp(t - best), 0)); }
function logBinomCdf(q, p, m) { // log P[Bin(q, p) <= m]
  const lp = Math.log(p), lq = Math.log1p(-p), terms = [];
  let lc = 0;
  for (let k = 0; k <= m; k++) { if (k > 0) lc += Math.log((q - k + 1) / k); terms.push(lc + k * lp + (q - k) * lq); }
  return logSum(terms);
}
function phi(q, m) {
  const target = -136 * Math.LN2;
  let lo = 1e-9, hi = 0.999999;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (logBinomCdf(q, mid, m) <= target) hi = mid; else lo = mid; }
  return hi;
}
// Clopper-Pearson lower bound at one-sided level 2^-40 for h of n: the p with P[Bin(n, p) >= h] = 2^-40
function cpLower(h, n) {
  if (h <= 0) return 0;
  const target = -40 * Math.LN2;
  let lch = 0; for (let k = 1; k <= h; k++) lch += Math.log((n - k + 1) / k);       // log C(n, h)
  const logUpper = (p) => {
    const lp = Math.log(p), lq = Math.log1p(-p), terms = [];
    let lc = lch;
    for (let k = h; k <= n; k++) { if (k > h) lc += Math.log((n - k + 1) / k); terms.push(lc + k * lp + (n - k) * lq); }
    return logSum(terms);
  };
  let lo = 0, hi = h / n;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (logUpper(mid) < target) lo = mid; else hi = mid; }
  return lo;
}

// ---------- 3 records ----------
function encodeParts(sp, parts) {
  const o = [varb(parts.length)];
  for (const p of parts) {
    if (p.kind === 'set') o.push(u8(0), S.encodeSet(p.set, sp.bits), u8(p.committed ? 1 : 0));
    else {
      const ex = S.norm([...p.except].map((x) => [big(x), big(x) + 1n]));
      o.push(u8(1), u8(p.u), p.key, varb(p.c0), varb(p.c), S.encodeSet(ex, sp.bits - p.u), u8(p.committed ? 1 : 0));
    }
  }
  return Buffer.concat(o);
}
function flag(b) { if (b !== 0 && b !== 1) throw new Error('committed not 0 or 1'); return b === 1; }
function decodeParts(sp, buf) {
  const pr = { i: 0 };
  const n = getVar(buf, pr), parts = [];
  for (let k = 0; k < n; k++) {
    const kind = buf[pr.i++];
    if (kind === 0) {
      const set = S.decodeSet(buf, pr, sp.bits);
      parts.push({ kind: 'set', set, committed: flag(buf[pr.i++]) });
    } else if (kind === 1) {
      const u = buf[pr.i++];
      if (pr.i + 32 > buf.length) throw new Error('truncated pass');
      const key = Buffer.from(buf.subarray(pr.i, pr.i + 32)); pr.i += 32;
      const c0 = getVarBig(buf, pr), c = getVarBig(buf, pr);
      if (u > sp.bits || c < c0) throw new Error('bad pass');
      const ex = S.decodeSet(buf, pr, sp.bits - u), except = new Set();
      if (S.total(ex) > 1n << 20n) throw new Error('except too large for the prototype');
      for (const [a, b] of S.pairs(ex)) for (let x = a; x < b; x++) except.add(x);
      parts.push({ kind: 'pass', u, key, c0, c, except, committed: flag(buf[pr.i++]) });
    } else throw new Error('unknown part kind');
  }
  if (pr.i !== buf.length) throw new Error('bytes after parts');
  return parts;
}
function headBytes(r) {
  return Buffer.concat([asc('BPRX1'), u8(r.type), r.src, r.origin, varb(r.N), varb(r.seq), r.prev, varb(r.time)]);
}
function encodeRecord(r, signer, sections) { // sections: [[tag, Buffer]] ascending
  const body = Buffer.concat([headBytes(r), varb(sections.length), ...sections.flatMap(([t, b]) => [varb(t), varb(b.length), b])]);
  return Buffer.concat([body, signer.sign(L.recordId(body))]);
}
function decodeRecord(buf) {
  if (buf.length < 5 + 1 + 64 + 64 || buf.subarray(0, 5).toString('ascii') !== 'BPRX1') throw new Error('not a BPRX1 record');
  const pr = { i: 5 };
  const type = buf[pr.i++];
  const src = Buffer.from(buf.subarray(pr.i, pr.i + 32)); pr.i += 32;
  const origin = Buffer.from(buf.subarray(pr.i, pr.i + 32)); pr.i += 32;
  const N = getVar(buf, pr); if (!N) throw new Error('other spaces not in the prototype');
  const seq = getVar(buf, pr);
  const prev = Buffer.from(buf.subarray(pr.i, pr.i + 32)); pr.i += 32;
  const time = getVar(buf, pr);
  const head = buf.subarray(0, pr.i);
  const ns = getVar(buf, pr), sections = new Map(); let last = -1;
  for (let k = 0; k < ns; k++) {
    const tag = getVar(buf, pr), len = getVar(buf, pr);
    if (tag <= last) throw new Error('section tags not ascending'); last = tag;
    if (pr.i + len > buf.length - 64) throw new Error('truncated section');
    sections.set(tag, Buffer.from(buf.subarray(pr.i, pr.i + len))); pr.i += len;
    if ([1, 3, 4, 6].includes(tag)) throw new Error('section ' + tag + ' of an earlier draft');
    if (!Object.values(TAG).includes(tag) && tag % 2 === 0) throw Object.assign(new Error('unknown critical section ' + tag), { critical: true });
  }
  if (pr.i !== buf.length - 64) throw new Error('bytes after sections');
  const body = buf.subarray(0, pr.i), sig = buf.subarray(pr.i);
  return { type, src, origin, N, seq, prev, time, head: Buffer.from(head), sections, body: Buffer.from(body), sig: Buffer.from(sig), id: L.recordId(body) };
}

// ---------- producer: one window ----------
// A pool keeps the nodes its clients send, one per aligned block (4.6): store = array of { j0 (BigInt first chunk),
// h (a block of 2^h chunks), node, account }. Before signing it runs the proof job on the blocks under the picks.
//
// feed: { signer, origin, N, seq, prev, state (S(seq-1), a set) }; parts: as resolveParts, committed: true; q; time.
// opts:
//   reSearch(block) -> Map j -> leaf   who searches a picked block again: by default the pool's own hardware (native).
//                                      Another client may lie, so the producer then searches each picked chunk itself
//                                      and, where they disagree, the whole block once more on its own hardware
//   onFail: 'list' | 'drop'            a block whose stored node the true leaves do not rebuild: a fail entry at its
//                                      height, or every block of its account dropped from the claim and a new commit
//   search(sp, origin, chunks) -> Map j -> leaf   the true leaves (default: native chunkscan; vectors give a table)
//   threads, maxTries (8), tamper(fails, picks) (tests: change the fail list before it is written), allowUncommitted
function produce(feed, parts, store, q, time, opts = {}) {
  const sp = space(feed.N);
  const threads = opts.threads, onFail = opts.onFail || 'list';
  const search = opts.search ? (chunks) => opts.search(sp, feed.origin, chunks) : (chunks) => searchLeaves(sp, feed.origin, chunks, threads);
  const own = (blk) => search(Array.from({ length: 2 ** blk.h }, (_, r) => blk.j0 + big(r)));
  const reSearch = opts.reSearch || null;
  parts = parts.map((p) => ({ ...p, except: p.except ? new Set(p.except) : undefined }));
  let blocks = store.slice();
  const dropped = [], log = [], before = scanCount;
  for (let tryNo = 1; ; tryNo++) {
    if (tryNo > (opts.maxTries || 8)) throw new Error('no clean commitment after ' + (tryNo - 1) + ' tries');
    const resolved = resolveParts(sp, parts, feed.state);
    const committed = resolved.filter((r) => r.p.committed);
    // place each stored block in the part tree that holds it whole
    const placed = committed.map(() => []), at = committed.map(() => new Map()), heights = committed.map(() => new Set());
    const covered = committed.map(() => 0n);
    for (const blk of blocks) {
      committed.forEach((r, pi) => {
        const H = big(blk.h), pos0 = r.posOfChunk(blk.j0);
        if (pos0 === null || pos0 & ((1n << H) - 1n)) return;
        if (r.posOfChunk(blk.j0 + (1n << H) - 1n) !== pos0 + (1n << H) - 1n) return;   // the block whole inside the part
        const pos = pos0 >> H;
        (placed[pi][blk.h] = placed[pi][blk.h] || new Map()).set(pos, blk.node);
        at[pi].set(blk.h + ':' + pos, blk); heights[pi].add(blk.h);
        covered[pi] += 1n << H;
      });
    }
    committed.forEach((r, pi) => { if (covered[pi] !== r.kept) throw new Error(`part ${pi}: stored blocks cover ${covered[pi]} of ${r.kept} chunks`); });
    const trees = committed.map((r, pi) => buildTree(placed[pi], r.height));
    const partRoots = trees.map((t) => t.root);
    const commitBody = Buffer.concat([varb(partRoots.length), ...partRoots, varb(q)]);
    const partsBody = encodeParts(sp, parts);
    const rec = { type: TYPE.delta, src: feed.signer.pub, origin: feed.origin, N: feed.N, seq: feed.seq, prev: feed.prev, time };
    const seed = seedOf(headBytes(rec), partsBody, commitBody);
    const { picks, ok } = drawPicks(seed, committed, q);
    if (!ok && opts.allowUncommitted) { // vectors only: an uncommitted record (a follower defers it, reading no openings)
      const bytes = encodeRecord(rec, feed.signer, [[TAG.parts, partsBody], [TAG.commit, commitBody], [TAG.openings, varb(0)]]);
      return { bytes, id: L.recordId(bytes.subarray(0, bytes.length - 64)), uncommitted: true, picks: picks.length };
    }
    if (!ok) throw new Error('fewer than q kept slots in 64q draws');
    // proof job: the stored block under each pick, searched again
    const hs = heights.map((h) => [...h].sort((a, b) => a - b));
    const blockOf = (pk) => { for (const h of hs[pk.part]) { const b = at[pk.part].get(h + ':' + (pk.pos >> big(h))); if (b) return b; } throw new Error('a pick under no stored block'); };
    const jobs = new Map();
    picks.forEach((pk, idx) => { const blk = blockOf(pk); const k = pk.part + ':' + blk.h + ':' + blk.j0; if (!jobs.has(k)) jobs.set(k, { blk, part: pk.part, picks: [] }); jobs.get(k).picks.push(idx); });
    const truth = reSearch ? search([...new Set(picks.map((pk) => String(pk.j)))].map(BigInt)) : null;
    const bad = [];
    let disputes = 0;
    if (!reSearch) { // the pool's own hardware: all picked blocks in one native run
      const all = [];
      for (const job of jobs.values()) for (let r = 0; r < 2 ** job.blk.h; r++) all.push(job.blk.j0 + big(r));
      const lv = search(all);
      for (const job of jobs.values()) job.leaves = lv;
    }
    for (const job of jobs.values()) {
      const { blk } = job;
      let leaves = job.leaves || reSearch(blk);
      if (truth && job.picks.some((idx) => !(leaves.get(picks[idx].j) || Z32).equals(truth.get(picks[idx].j)))) { disputes++; leaves = own(blk); }
      const local = new Map();
      for (let r = 0n; r < 1n << big(blk.h); r++) local.set(r, leaves.get(blk.j0 + r));
      const sub = buildTree(local, blk.h);
      if (!sub.root.equals(blk.node)) { bad.push(job); continue; }
      const pos0 = committed[job.part].posOfChunk(blk.j0);        // the nodes under the block, for the walk
      for (let d = 0; d < blk.h; d++) for (const [p, n] of sub.levels[d]) trees[job.part].levels[d].set((pos0 >> big(d)) + p, n);
    }
    if (bad.length && onFail === 'drop') {
      const accounts = new Set(bad.map((j) => j.blk.account));
      const gone = blocks.filter((b) => accounts.has(b.account));
      for (const b of gone) {
        const [a, z] = chunkKeys(b.j0, b.j0 + (1n << big(b.h)));
        parts.forEach((p, i) => {
          if (p.kind === 'set') p.set = S.sub(p.set, [a, z]);
          else if (resolved[i].posOfChunk(b.j0) !== null) p.except.add(a >> big(p.u));   // a pass leaves out whole units
        });
      }
      blocks = blocks.filter((b) => !accounts.has(b.account));
      dropped.push(...gone);
      log.push({ try: tryNo, falseNodes: bad.length, accounts: [...accounts], droppedBlocks: gone.length });
      continue;
    }
    // fail entries: one per false stored node, at its height, with the lowest pick under it
    let fails = bad.map((job) => ({ idx: Math.min(...job.picks), part: job.part, H: job.blk.h, node: job.blk.node }));
    fails.sort((a, b) => a.idx - b.idx);
    if (opts.tamper) fails = opts.tamper(fails, picks);
    const failed = new Set(); for (const job of bad) for (const idx of job.picks) failed.add(idx);
    const proofs = committed.map((rp, pi) => {
      const known = new Map([[0, new Map()]]);
      for (const f of fails) if (f.part === pi) { if (!known.has(f.H)) known.set(f.H, new Map()); known.get(f.H).set(picks[f.idx].pos >> big(f.H), f.node); }
      picks.forEach((pk, idx) => { if (pk.part === pi && !failed.has(idx)) known.get(0).set(pk.pos, trees[pi].levels[0].get(pk.pos)); });
      const needed = [];
      let root;
      try { root = walk(rp.height, known, (d, pos) => { const v = trees[pi].levels[d].get(pos) || Z32; needed.push(v); return v; }); } catch (e) { if (!opts.tamper) throw e; return encodeProof([]); }
      if (!opts.tamper && !root.equals(trees[pi].root)) throw new Error('internal: proof root');
      return encodeProof(needed);
    });
    const openings = Buffer.concat([varb(fails.length), ...fails.flatMap((f) => [varb(f.idx), varb(f.H), f.node]), ...proofs]);
    const sections = [[TAG.parts, partsBody], [TAG.commit, commitBody], [TAG.openings, openings]];
    const bytes = encodeRecord(rec, feed.signer, sections);
    const keys = resolved.reduce((A, x) => S.union(A, x.keys), S.EMPTY);
    return {
      bytes, id: L.recordId(bytes.subarray(0, bytes.length - 64)), keys, parts, picks: picks.length, fails: fails.length,
      failedPicks: failed.size, root: recordRoot(partRoots), tries: tryNo, log, dropped, disputes,
      proofJob: { blocks: jobs.size, chunks: scanCount - before }, openingsBytes: openings.length,
    };
  }
}

// ---------- follower: one record ----------
// feedState: { seq, prev, state }; held: the keys this follower holds (put last from any feed, or searched itself).
// opts: eps (0.03), lambda: 'exact' | 'sample' (8192 private draws, Clopper-Pearson at 2^-40), maxQ, threads, search
// (as produce).
// returns { verdict: 'proven' | 'short' | 'broken' | 'uncommitted', phi, lambda, q, m, keys, failKeys, reason, ... }
function judge(buf, feedState, held, opts = {}) {
  try { return judgeInner(buf, feedState, held, opts); } catch (e) { return { verdict: 'broken', reason: e.message }; }
}
function judgeInner(buf, feedState, held, opts) {
  const eps = opts.eps ?? 0.03;
  // the signature first, on the raw bytes (src at byte 6, the signature the last 64): a record it does not cover is not
  // the feed's (a relay could have altered it): ignored, the copy stops here (4.4 step 1, 6)
  if (buf.length < 6 + 32 + 64 || !L.verifySig(buf.subarray(6, 38), L.recordId(buf.subarray(0, buf.length - 64)), buf.subarray(buf.length - 64))) return { verdict: 'ignored', reason: 'bad signature' };
  let rec;
  try { rec = decodeRecord(buf); } catch (e) { return { verdict: e.critical ? 'ignored' : 'broken', reason: e.message }; }
  if (rec.seq === 1 && !rec.src.equals(rec.origin)) return { verdict: 'ignored', reason: 'seq 1 not signed by origin' };
  if (rec.seq !== feedState.seq || !rec.prev.equals(feedState.prev)) return { verdict: 'ignored', reason: 'does not chain' };
  if (feedState.src && !rec.src.equals(feedState.src)) return { verdict: 'ignored', reason: 'not signed by the feed\'s current key' };
  if (rec.type !== TYPE.delta) return { verdict: 'broken', reason: 'the prototype judges deltas only' };
  if (rec.sections.has(TAG.next)) return { verdict: 'broken', reason: 'next in a delta' };
  const sp = space(rec.N);
  const partsBody = rec.sections.get(TAG.parts), commitBody = rec.sections.get(TAG.commit), openings = rec.sections.get(TAG.openings);
  if (!partsBody) return { verdict: 'broken', reason: 'no parts' };
  const parts = decodeParts(sp, partsBody);
  const resolved = resolveParts(sp, parts, feedState.state);
  let earlier = feedState.state;                      // a set meets neither S(seq-1) nor the keys of an earlier part
  for (const r of resolved) {
    if (r.p.kind === 'set') for (const [a, b] of S.pairs(r.p.set)) if (S.overlaps(earlier, a, b)) return { verdict: 'broken', reason: 'set part meets earlier work' };
    earlier = S.union(earlier, r.keys);
  }
  const keys = resolved.reduce((A, x) => S.union(A, x.keys), S.EMPTY);
  const committed = resolved.filter((r) => r.p.committed);
  if (!committed.length) return commitBody ? { verdict: 'broken', reason: 'commit without a committed part', keys } : { verdict: 'uncommitted', keys };
  if (!commitBody || !openings) return { verdict: 'broken', reason: 'a committed part without commit or openings', keys };
  const pc = { i: 0 };
  const k = getVar(commitBody, pc);
  if (k !== committed.length) return { verdict: 'broken', reason: 'commit k', keys };
  const partRoots = []; for (let i = 0; i < k; i++) { partRoots.push(commitBody.subarray(pc.i, pc.i + 32)); pc.i += 32; }
  const q = getVar(commitBody, pc);
  if (pc.i !== commitBody.length) return { verdict: 'broken', reason: 'bytes after commit', keys };
  if (q < Q_MIN || q > Q_MAX) return { verdict: 'broken', reason: 'q out of range', keys };
  if (opts.maxQ && q > opts.maxQ) return { verdict: 'uncommitted', reason: 'q above this follower\'s maximum', keys };
  const seed = seedOf(rec.head, partsBody, commitBody);
  const { picks, ok } = drawPicks(seed, committed, q);
  if (!ok) return { verdict: 'uncommitted', keys };
  // fail entries: grammar, no two on one node, none nested, each at the lowest pick under its node
  const po = { i: 0 };
  const f = getVar(openings, po), fails = [];
  if (f > q) return { verdict: 'broken', reason: 'more fail entries than picks', keys };
  let lastIdx = -1;
  for (let i = 0; i < f; i++) {
    const idx = getVar(openings, po), H = getVar(openings, po);
    if (po.i + 32 > openings.length) return { verdict: 'broken', reason: 'truncated fail entry', keys };
    const node = Buffer.from(openings.subarray(po.i, po.i + 32)); po.i += 32;
    if (idx <= lastIdx || idx >= q) return { verdict: 'broken', reason: 'fail entry order', keys };
    lastIdx = idx;
    const pk = picks[idx];
    if (H > committed[pk.part].height) return { verdict: 'broken', reason: 'fail height above the tree', keys };
    fails.push({ part: pk.part, H, pos: pk.pos >> big(H), node, idx });
  }
  const failAt = new Map(), failHeights = committed.map(() => new Set());
  for (const x of fails) {
    const key = x.part + ':' + x.H + ':' + x.pos;
    if (failAt.has(key)) return { verdict: 'broken', reason: 'two fail entries at one node', keys };
    failAt.set(key, x); failHeights[x.part].add(x.H);
  }
  for (const x of fails) for (const H of failHeights[x.part]) if (H > x.H && failAt.has(x.part + ':' + H + ':' + (x.pos >> big(H - x.H)))) return { verdict: 'broken', reason: 'overlapping fail entries', keys };
  const underFail = (part, pos) => { for (const H of failHeights[part]) { const x = failAt.get(part + ':' + H + ':' + (pos >> big(H))); if (x) return x; } return null; };
  const pickFail = picks.map((pk) => underFail(pk.part, pk.pos));
  const seen = new Set();
  for (let i = 0; i < picks.length; i++) { const x = pickFail[i]; if (x && !seen.has(x)) { seen.add(x); if (x.idx !== i) return { verdict: 'broken', reason: 'fail entry not at its lowest pick', keys }; } }
  // true leaves: every pick not under a fail node above height 0
  const toScan = [...new Set(picks.filter((pk, i) => !pickFail[i] || pickFail[i].H === 0).map((pk) => String(pk.j)))].map(BigInt);
  const t0 = Date.now();
  const truth = opts.search ? opts.search(sp, rec.origin, toScan) : searchLeaves(sp, rec.origin, toScan, opts.threads);
  const scanSecs = (Date.now() - t0) / 1000;
  const roots = [];
  for (let pi = 0; pi < committed.length; pi++) {
    const known = new Map();
    const lv = (d) => { if (!known.has(d)) known.set(d, new Map()); return known.get(d); };
    for (const x of fails) if (x.part === pi) {
      if (x.H === 0 && x.node.equals(truth.get(picks[x.idx].j))) return { verdict: 'broken', reason: 'a listed fail is a true leaf', keys };
      lv(x.H).set(x.pos, x.node);
    }
    picks.forEach((pk, i) => { if (pk.part === pi && !pickFail[i]) lv(0).set(pk.pos, truth.get(pk.j)); });
    const cnt = getVar(openings, po); const nb = Math.ceil(cnt / 8);
    if (po.i + nb > openings.length) return { verdict: 'broken', reason: 'truncated proof', keys };
    const bits = openings.subarray(po.i, po.i + nb); po.i += nb;
    let bi = 0, readErr = null;
    const root = walk(committed[pi].height, known, () => {
      if (bi >= cnt) { readErr = 'proof too short'; return Z32; }
      const present = bits[bi >> 3] & (0x80 >> (bi & 7)); bi++;
      if (!present) return Z32;
      if (po.i + 32 > openings.length) { readErr = 'truncated proof'; return Z32; }
      const n = openings.subarray(po.i, po.i + 32); po.i += 32;
      if (n.equals(Z32)) readErr = 'present node of zeros';
      return Buffer.from(n);
    });
    if (readErr || bi !== cnt) return { verdict: 'broken', reason: readErr || 'proof count', keys };
    if (cnt % 8 && (bits[nb - 1] & (0xff >> (cnt % 8)))) return { verdict: 'broken', reason: 'padding bits set', keys };
    roots.push(root);
  }
  if (po.i !== openings.length) return { verdict: 'broken', reason: 'bytes after proofs', keys };
  if (roots.some((r, i) => !r.equals(partRoots[i]))) return { verdict: 'broken', reason: 'root does not match', keys };
  const m = pickFail.filter(Boolean).length;
  const ph = phi(q, m);
  // lambda: the share of the record's kept chunks this follower does not hold (a chunk held only if wholly held)
  let lambda, lambdaHow;
  const keptAll = committed.reduce((s, r) => s + r.kept, 0n);
  if ((opts.lambda || 'exact') === 'exact') {
    let fresh = 0n;
    for (const r of committed) fresh += r.kept - S.cellsIn(S.inter(r.keys, held), C);
    lambda = keptAll ? Number(fresh * 1000000000n / keptAll) / 1e9 : 0;
    lambdaHow = 'exact';
  } else {
    const n = opts.lambdaDraws || LAMBDA_DRAWS, T = committed.reduce((s, r) => s + r.slots, 0n);
    let kept = 0, h = 0, draws = 0;
    while (kept < n) {
      if (++draws > 64 * n) return { verdict: 'uncommitted', reason: 'too few kept slots for the sample', keys };
      let slot = bigOf(crypto.randomBytes(32)) % T, part = 0;
      while (slot >= committed[part].slots) { slot -= committed[part].slots; part++; }
      const j = committed[part].chunkAt(slot);
      if (j < 0n) continue;
      kept++;
      if (!S.covers(held, j << CB, (j + 1n) << CB)) h++;
    }
    lambda = cpLower(h, n); lambdaHow = `sample: ${h} of ${n} new`;
  }
  let failKeys = S.EMPTY;
  for (const x of fails) failKeys = S.union(failKeys, committed[x.part].under(x.H, x.pos));
  return {
    verdict: ph <= eps * lambda ? 'proven' : 'short', phi: ph, lambda, lambdaHow, q, m, keys, failKeys, rec, scanSecs,
    scanned: toScan.length, failEntries: fails.map((x) => ({ idx: x.idx, H: x.H })),
  };
}

module.exports = {
  C, D1, CHUNK, Q_MIN, Q_MAX, Z32, TYPE, TAG, S, L, space, chunkKeys, candPrefix, prefixHex, leafOf, scanChunks,
  searchLeaves, perm, resolveParts, buildTree, blockNode, recordRoot, seedOf, drawPicks, walk, phi, cpLower,
  encodeParts, decodeParts, encodeRecord, decodeRecord, headBytes, produce, judge, sha,
  scanned: () => scanCount,
};
