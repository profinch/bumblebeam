// BPRX shadow mode: the heavy steps of a window, run in a worker thread (never on the API's event loop) with its own
// read-only connection to pool.db. Steps:
//   freeze  the window's credited blocks, once, into DATA_DIR/bprx/win-<puzzle>-<w>.bin (+ .json): they no longer
//           change with redos or merges while the window waits for its proofs
//   commit  the parts, the tree's root (a fold over typed arrays), the seed and the picks
//   record  the openings (the fold again for the nodes the walk needs, the paths from the proof tasks below the
//           blocks), the signed record, the claimed set after it; judged as a follower would when not too large
// Positions in the fold are Numbers: blocks of at least 2^8 chunks in #71 (pieces 2^17, slices 2^8), so every position
// at a block's height or above and every first chunk is exact (fold() refuses a block position that is not). A picked
// chunk is a first chunk plus any offset, past 2^53 in the upper half of #71: picks are BigInt (decimal strings across
// threads), never Numbers.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('./bprx4/proto.js');
const S = B.S;
const { encodeChunkSet } = require('./bprx4/fastset.js');

const Z32 = B.Z32;
const P53 = 2 ** 53;
const nodeOf = (l, r) => (l.equals(Z32) && r.equals(Z32) ? Z32 : crypto.createHash('sha256').update('BPRX/node').update(l).update(r).digest());
const varb = (n) => { const a = []; S.putVar(a, n); return Buffer.from(a); };

// ---------- the fold ----------
// blocks: { j0: Float64Array (first chunks, ascending), h: Uint8Array, node: Buffer (32 bytes each) }, idx: the blocks
// to take (ascending j0). want: Map d -> sorted Float64Array of positions whose nodes to keep. Returns { root, got }
function fold(blocks, idx, height, want) {
  const byH = new Map();
  for (const i of idx) {
    const h = blocks.h[i], pos = blocks.j0[i] / 2 ** h;
    if (!Number.isSafeInteger(pos)) throw new Error('bprx-build: a position past 2^53');
    if (!byH.has(h)) byH.set(h, []);
    byH.get(h).push(i);
  }
  const got = new Map();
  let pos = new Float64Array(0), val = Buffer.alloc(0);
  for (let d = 0; d <= height; d++) {
    const inc = byH.get(d);
    if (inc) { // merge the blocks stored at this height (ascending, as idx is) into the level
      const n = pos.length + inc.length, p2 = new Float64Array(n), v2 = Buffer.allocUnsafe(32 * n);
      let i = 0, j = 0, k = 0;
      while (i < pos.length || j < inc.length) {
        const pj = j < inc.length ? blocks.j0[inc[j]] / 2 ** d : Infinity;
        if (i < pos.length && pos[i] < pj) { p2[k] = pos[i]; val.copy(v2, 32 * k, 32 * i, 32 * i + 32); i++; }
        else if (i < pos.length && pos[i] === pj) throw new Error('bprx-build: two nodes at height ' + d + ', position ' + pj);
        else { p2[k] = pj; blocks.node.copy(v2, 32 * k, 32 * inc[j], 32 * inc[j] + 32); j++; }
        k++;
      }
      pos = p2; val = v2;
    }
    const w = want && want.get(d);
    if (w) { let i = 0; for (const p of w) { while (i < pos.length && pos[i] < p) i++; if (i < pos.length && pos[i] === p) got.set(d + ':' + p, Buffer.from(val.subarray(32 * i, 32 * i + 32))); } }
    if (d === height) break;
    // the level above, in place: entry k is written only after entries k.. have been read (k <= i), and each parent is
    // hashed before it is copied in, so no second pair of arrays (a week of #71: 3.2M nodes, ~130 MB)
    let k = 0;
    for (let i = 0; i < pos.length; i++) {
      const p = pos[i], v = val.subarray(32 * i, 32 * i + 32);
      let up;
      if (p % 2 === 0) {
        const pair = i + 1 < pos.length && pos[i + 1] === p + 1;
        up = nodeOf(v, pair ? val.subarray(32 * (i + 1), 32 * i + 64) : Z32);
        if (pair) i++;
      } else up = nodeOf(Z32, v);
      up.copy(val, 32 * k);
      pos[k++] = Math.floor(p / 2);
    }
    pos = pos.subarray(0, k); val = val.subarray(0, 32 * k);
  }
  if (pos.length > 1 || (pos.length === 1 && pos[0] !== 0)) throw new Error('bprx-build: nodes outside the tree');
  return { root: pos.length ? Buffer.from(val.subarray(0, 32)) : Z32, got };
}

// ---------- freeze ----------
const winFile = (dir, p, w) => path.join(dir, `win-${p}-${w}`);
function loadClaims(file) { try { const b = fs.readFileSync(file); return new Float64Array(b.buffer, b.byteOffset, b.length / 8); } catch (_) { return new Float64Array(0); } }
function overlaps(iv, a, b) { // iv sorted pairs; does [a, b) meet them
  let lo = 0, hi = iv.length / 2;
  while (lo < hi) { const m = (lo + hi) >> 1; if (iv[2 * m + 1] <= a) lo = m + 1; else hi = m; }
  return 2 * lo < iv.length && iv[2 * lo] < b;
}
// growable typed columns: no object per block (a week of slices is millions)
class Cols {
  constructor(cap) { this.n = 0; this.cap = Math.max(1024, cap || 0); this.j0 = new Float64Array(this.cap); this.h = new Uint8Array(this.cap); this.has = new Uint8Array(this.cap); this.acct = new Uint32Array(this.cap); this.node = Buffer.alloc(32 * this.cap); }
  push(j0, h, node, acct) {
    if (this.n === this.cap) {
      const c = this.cap * 2, g = (A) => { const x = new A.constructor(c); x.set(A); return x; };
      this.j0 = g(this.j0); this.h = g(this.h); this.has = g(this.has); this.acct = g(this.acct);
      const nb = Buffer.alloc(32 * c); this.node.copy(nb); this.node = nb; this.cap = c;
    }
    const i = this.n++;
    this.j0[i] = j0; this.h[i] = h; this.acct[i] = acct; this.has[i] = node ? 1 : 0;
    if (node) node.copy(this.node, 32 * i);
  }
}
function freeze(o) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(o.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA temp_store = FILE');   // the sort below spills to SQLITE_TMPDIR (the data disk), never to memory
    const claims = loadClaims(o.claimsFile);
    const pieceChunks = 2 ** (o.chunkBits - 16), sliceChunks = 2 ** (o.sliceBits - 16);
    const t0 = o.epoch + o.w * o.window, t1 = t0 + o.window;
    // sized once from a count of the window's blocks (a week of #71 at today's speed: 3.2M): no doubling and copying
    const est = db.prepare(`SELECT SUM(COALESCE(CASE WHEN sub IS NULL THEN pn ELSE subn END, 1)) AS n FROM leases WHERE puzzle = ? AND status = 'done' AND done_at >= ? AND done_at < ?`)
      .get(o.puzzle, o.epoch + o.w * o.window, o.epoch + (o.w + 1) * o.window).n || 0;
    const cols = new Cols(est), accts = [], acctIx = new Map();
    const skipped = { claimed: 0, unaligned: 0, twice: 0 };
    // in the order of the space (the sort is SQLite's, on disk if need be), a lease's nodes next to each other
    const q = db.prepare(`SELECT l.id, l.chunk, l.sub, l.subn, l.pn, l.addr, l.who, l.client, n.k, n.h, n.node FROM leases l LEFT JOIN bprx_nodes n ON n.lease = l.id
      WHERE l.puzzle = ? AND l.status = 'done' AND l.done_at >= ? AND l.done_at < ? ORDER BY CAST(l.chunk AS INTEGER), COALESCE(l.sub, -1), l.id, n.k`);
    let cur = null, end = -1;
    const flush = () => {
      if (!cur) return;
      const l = cur.l, slice = l.sub != null, n = (slice ? l.subn : l.pn) || 1, size = slice ? sliceChunks : pieceChunks;
      const key = (l.addr || '') + '|' + (l.who || '') + '|' + (l.client || '');
      if (!acctIx.has(key)) { acctIx.set(key, accts.length); accts.push({ addr: l.addr || null, who: l.who || null, net: l.client || null }); }
      for (let k = 0; k < n; k++) {
        if (size < 1) { skipped.unaligned++; continue; }
        const j0 = slice ? Number(l.chunk) * pieceChunks + (l.sub + k) * sliceChunks : (Number(l.chunk) + k) * pieceChunks;
        if (overlaps(claims, j0, j0 + size)) { skipped.claimed++; continue; }
        if (j0 < end) { skipped.twice++; continue; }   // credited twice in the window (or a piece and its slices)
        const nd = cur.nodes.get(k), h = Math.log2(size);
        cols.push(j0, h, nd && nd.h === h ? nd.node : null, acctIx.get(key));
        end = j0 + size;
      }
    };
    for (const r of q.iterate(o.puzzle, t0, t1)) {
      if (!cur || cur.l.id !== r.id) { flush(); cur = { l: r, nodes: new Map() }; }
      if (r.k != null) cur.nodes.set(r.k, { h: r.h, node: Buffer.from(r.node) });
    }
    flush();
    const n = cols.n, base = winFile(o.dir, o.puzzle, o.w);
    // j0 (8 bytes each), acct (4), h (1), has (1), node (32): every column at an offset its type can be read from in
    // place (loadFrozen makes views, no copies). Written piece by piece, never one buffer of the whole
    const fd = fs.openSync(base + '.bin.tmp', 'w');
    try { for (const part of [Buffer.from(cols.j0.buffer, 0, 8 * n), Buffer.from(cols.acct.buffer, 0, 4 * n), Buffer.from(cols.h.buffer, 0, n), Buffer.from(cols.has.buffer, 0, n), cols.node.subarray(0, 32 * n)]) fs.writeSync(fd, part); } finally { fs.closeSync(fd); }
    fs.writeFileSync(base + '.json.tmp', JSON.stringify({ n, accts, skipped }));
    fs.renameSync(base + '.bin.tmp', base + '.bin'); fs.renameSync(base + '.json.tmp', base + '.json');
    return { n, skipped };
  } finally { db.close(); }
}
function loadFrozen(o) {
  const base = winFile(o.dir, o.puzzle, o.w), meta = JSON.parse(fs.readFileSync(base + '.json', 'utf8')), b = fs.readFileSync(base + '.bin'), n = meta.n;
  let at = 0;
  // views on the file's bytes (a file this size has a buffer of its own, at offset 0); a copy only if it is not aligned
  const ab = b.byteOffset % 8 === 0 ? b.buffer : Uint8Array.from(b).buffer, off = b.byteOffset % 8 === 0 ? b.byteOffset : 0;
  const take = (A, count, size) => { const v = new A(ab, off + at, count); at += count * size; return v; };
  const j0 = take(Float64Array, n, 8), acct = take(Uint32Array, n, 4), h = take(Uint8Array, n, 1), has = take(Uint8Array, n, 1);
  const node = Buffer.from(ab, off + at, 32 * n);
  return { n, j0, h, has, acct, node, accts: meta.accts, skipped: meta.skipped };
}

// ---------- commit ----------
// o: { dir, puzzle, w, origin (hex), seq, prev (hex), time, q, dropped: [acct keys] }. The parts: the committed blocks
// (with a node, of an account not dropped) as one set, the others (not dropped) as an uncommitted one
function partsOf(o, F) {
  const dropped = new Set(o.dropped || []), keyOf = (i) => { const a = F.accts[F.acct[i]]; return a.addr || a.who || ''; };
  const com = [], unc = [];
  for (let i = 0; i < F.n; i++) { if (dropped.has(keyOf(i))) continue; (F.has[i] ? com : unc).push(i); }
  const ivOf = (idx) => { const o2 = new Float64Array(2 * idx.length); let m = 0; for (const i of idx) { const a = F.j0[i], b = a + 2 ** F.h[i]; if (m && o2[m - 1] === a) o2[m - 1] = b; else { o2[m++] = a; o2[m++] = b; } } return o2.slice(0, m); };
  const sp = B.space(o.puzzle), comIv = ivOf(com), uncIv = ivOf(unc);
  const body = [varb((com.length ? 1 : 0) + (unc.length ? 1 : 0))];
  if (com.length) body.push(Buffer.from([0]), encodeChunkSet(comIv, sp.bits), Buffer.from([1]));
  if (unc.length) body.push(Buffer.from([0]), encodeChunkSet(uncIv, sp.bits), Buffer.from([0]));
  return { com, unc, comIv, uncIv, partsBody: Buffer.concat(body), sp };
}
function commitOf(o, F, P) {
  const height = P.sp.bits - 16, origin = Buffer.from(o.origin, 'hex');
  const rec = { type: B.TYPE.delta, src: origin, origin, N: o.puzzle, seq: o.seq, prev: Buffer.from(o.prev, 'hex'), time: o.time };
  if (!P.com.length) return { rec, height, root: null, commitBody: null, picks: [] };
  const root = fold(F, P.com, height, null).root;
  const commitBody = Buffer.concat([varb(1), root, varb(o.q)]);
  const seed = B.seedOf(B.headBytes(rec), P.partsBody, commitBody);
  // the committed part's slots: its chunks in ascending order (its blocks are disjoint and sorted)
  const cum = new Float64Array(P.com.length + 1);
  P.com.forEach((i, k) => { cum[k + 1] = cum[k] + 2 ** F.h[i]; });
  // (slots and offsets inside the window are below 2^53: Numbers; the chunk is the block's first chunk plus the offset,
  // added in BigInt)
  const chunkAt = (sb) => { const s = Number(sb); let lo = 0, hi = P.com.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1; } return { j: BigInt(F.j0[P.com[lo]]) + BigInt(s - cum[lo]), b: lo }; };
  const part = { slots: BigInt(cum[P.com.length]), chunkAt: (s) => chunkAt(s).j, posOf: (s) => chunkAt(s).j };
  const d = B.drawPicks(seed, [part], o.q);
  if (!d.ok) throw new Error('bprx-build: fewer than q kept slots in 64q draws (a set part has none to skip: cannot happen)');
  const picks = d.picks.map((p) => { const c = chunkAt(p.slot); return { j: c.j, b: P.com[c.b] }; });   // j: BigInt
  return { rec, height, root, commitBody, seed, picks };
}
function commit(o) {
  if (!fs.existsSync(winFile(o.dir, o.puzzle, o.w) + '.json')) freeze(o);
  const F = loadFrozen(o), P = partsOf(o, F), C = commitOf(o, F, P);
  const blocks = new Map();
  for (const p of C.picks || []) {
    if (!blocks.has(p.b)) { const a = F.accts[F.acct[p.b]]; blocks.set(p.b, { j0: BigInt(F.j0[p.b]).toString(), h: F.h[p.b], node: F.node.subarray(32 * p.b, 32 * p.b + 32).toString('hex'), owner: a, offsets: new Set() }); }
    blocks.get(p.b).offsets.add((p.j - BigInt(F.j0[p.b])).toString());
  }
  return {
    blocks: F.n, skipped: F.skipped, committed: P.com.length, uncommitted: P.unc.length, partsBytes: P.partsBody.length,
    root: C.root && C.root.toString('hex'), seed: C.seed && C.seed.toString('hex'), uncommittedOnly: !P.com.length,
    picks: (C.picks || []).map((p) => p.j.toString()), picked: [...blocks.values()].map((b) => Object.assign(b, { offsets: [...b.offsets] })),
  };
}

// ---------- record ----------
// o as commit, plus: below (['d:pos', hex] pairs: the leaves and path nodes under the picked blocks), seedHex (the
// commit step's: the frozen window must still give it), signSeed, claimsFile, judgeMax
function record(o) {
  const F = loadFrozen(o), P = partsOf(o, F), C = commitOf(o, F, P);
  if (C.seed && C.seed.toString('hex') !== o.seedHex) throw new Error('bprx-build: the window no longer gives the seed its proofs are for');
  const sections = [[B.TAG.parts, P.partsBody]];
  let openings = null;
  if (C.commitBody) {
    const below = new Map(o.below.map(([k, v]) => [k, Buffer.from(v, 'hex')]));
    const known = new Map([[0, new Map()]]);
    for (const p of C.picks) { const lf = below.get('0:' + p.j); if (!lf) throw new Error('bprx-build: no leaf for pick ' + p.j); known.get(0).set(p.j, lf); }
    const want = new Map();
    B.walk(C.height, new Map([[0, new Map(known.get(0))]]), (d, pos) => { if (!want.has(d)) want.set(d, []); want.get(d).push(Number(pos)); return Z32; });
    for (const [d, a] of want) want.set(d, Float64Array.from(a).sort());
    const got = fold(F, P.com, C.height, want).got;
    const needed = [];
    const root = B.walk(C.height, known, (d, pos) => { const k = d + ':' + pos; const v = below.get(k) || got.get(k) || Z32; needed.push(v); return v; });
    if (!root.equals(C.root)) throw new Error('bprx-build: the openings do not rebuild the root');
    openings = Buffer.concat([varb(0), B.encodeProof(needed)]);
    sections.push([B.TAG.commit, C.commitBody], [B.TAG.openings, openings]);
  }
  const signer = B.L.signer(o.signSeed);
  const bytes = B.encodeRecord(C.rec, signer, sections);
  const id = B.L.recordId(bytes.subarray(0, bytes.length - 64));
  // checked as a follower would, if the reference judge (BigInt sets) can take it
  let verdict = null;
  if (C.commitBody && F.n <= o.judgeMax) {
    const below = new Map(o.below.map(([k, v]) => [k, Buffer.from(v, 'hex')]));
    const claims = loadClaims(o.claimsFile), state = [];
    for (let i = 0; i < claims.length; i += 2) state.push(BigInt(claims[i]) << 16n, BigInt(claims[i + 1]) << 16n);
    const search = (sp, org, chunks) => new Map(chunks.map((j) => [j, below.get('0:' + j)]));
    const v = B.judge(bytes, { seq: C.rec.seq, prev: C.rec.prev, state, src: C.rec.src }, S.EMPTY, { search });
    verdict = { verdict: v.verdict, phi: v.phi, lambda: v.lambda, m: v.m, reason: v.reason };
  }
  // the claimed set after this record (the uncommitted keys too: claimed is claimed)
  const claims = loadClaims(o.claimsFile), all = [];
  for (let i = 0; i < claims.length; i += 2) all.push([claims[i], claims[i + 1]]);
  for (const iv of [P.comIv, P.uncIv]) for (let i = 0; i < iv.length; i += 2) all.push([iv[i], iv[i + 1]]);
  all.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const [a, b] of all) { if (merged.length && a <= merged[merged.length - 1]) { if (b > merged[merged.length - 1]) merged[merged.length - 1] = b; } else merged.push(a, b); }
  const recFile = path.join(o.dir, 'records', `${o.puzzle}-${o.seq}.bin`);
  fs.writeFileSync(recFile + '.tmp', bytes);
  fs.writeFileSync(o.claimsFile + '.tmp', Buffer.from(Float64Array.from(merged).buffer));
  const keys = (iv) => { let s = 0; for (let i = 0; i < iv.length; i += 2) s += iv[i + 1] - iv[i]; return (BigInt(s) << 16n).toString(); };
  return {
    id: id.toString('hex'), bytes: bytes.length, partsBytes: P.partsBody.length, openingsBytes: openings ? openings.length : 0, verdict,
    keysCommitted: keys(P.comIv), keysUncommitted: keys(P.uncIv), recFile, claimsTmp: o.claimsFile + '.tmp',
  };
}

const STEPS = { freeze, commit, record };
const wt = require('worker_threads');
if (!wt.isMainThread && wt.workerData && wt.workerData.bprxStep) {
  try { wt.parentPort.postMessage({ ok: STEPS[wt.workerData.bprxStep](wt.workerData.o) }); } catch (e) { wt.parentPort.postMessage({ error: e.stack || e.message }); }
}
// a step on a worker thread: a promise of its result
function run(step, o) {
  return new Promise((resolve, reject) => {
    // its heap capped (o.workerMb): a window too large for the container fails its step, it does not kill the pool
    const w = new wt.Worker(__filename, { workerData: { bprxStep: step, o }, resourceLimits: { maxOldGenerationSizeMb: o.workerMb || 512 } });
    let done = false;
    w.on('message', (m) => { done = true; if (m.error) reject(new Error(m.error)); else resolve(m.ok); });
    w.on('error', (e) => { done = true; reject(e); });
    w.on('exit', (c) => { if (!done) reject(new Error('bprx-build: worker exited with ' + c)); });
  });
}

module.exports = { run, fold, freeze, commit, record, loadFrozen, STEPS };
