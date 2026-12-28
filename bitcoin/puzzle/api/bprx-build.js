// BPRX shadow mode: the heavy steps of a window, run in a worker thread (never on the API's event loop) with its own
// read-only connection to pool.db. Steps:
//   freeze  the window's credited blocks, once, into DATA_DIR/bprx/win-<puzzle>-<w>.bin (+ .json): they no longer
//           change with redos or merges while the window waits for its proofs
//   commit  the parts, the tree's root (the fold), the seed and the picks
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

// Memory: a window's blocks are never in memory together. They are read from its file a batch at a time, and the fold
// keeps one node a height, so a week of any size takes the same (what grows is the sets of keys, 16 bytes an interval of
// keys in a row: few when the work goes out by ranges).

// ---------- the fold ----------
// each: a function that calls its argument (j0, h, node) for every block, ascending and apart; the node may be a view
// of a buffer used again. want: Map d -> positions whose nodes to keep. Returns { root, got }
function fold(each, height, want) {
  const keep = new Map(), got = new Map();
  if (want) for (const [d, a] of want) keep.set(d, new Set(a));
  const st = [];   // the open nodes, left to right: { d, p, v }; each but the last waits for its right half
  const add = (d, p, v) => { const w = keep.get(d); if (w && w.has(p)) got.set(d + ':' + p, v); st.push({ d, p, v }); };
  // the last open node goes up until its parent reaches past chunk `to` (its right half may still come)
  const close = (to) => {
    while (st.length) {
      const t = st[st.length - 1], up = Math.floor(t.p / 2);
      if (t.d >= height || (up + 1) * 2 ** (t.d + 1) > to) return;
      st.pop();
      const l = st[st.length - 1];
      if (t.p % 2 && l && l.d === t.d && l.p === t.p - 1) { st.pop(); add(t.d + 1, up, nodeOf(l.v, t.v)); }
      else add(t.d + 1, up, t.p % 2 ? nodeOf(Z32, t.v) : nodeOf(t.v, Z32));
    }
  };
  let end = 0;
  each((j0, h, node) => {
    const pos = j0 / 2 ** h;
    if (!Number.isSafeInteger(pos)) throw new Error('bprx-build: a position past 2^53');
    if (j0 < end) throw new Error('bprx-build: two nodes at height ' + h + ', position ' + pos + ' (or blocks out of order)');
    if (h > height || pos >= 2 ** (height - h)) throw new Error('bprx-build: nodes outside the tree');
    close(j0);
    add(h, pos, Buffer.from(node));
    end = j0 + 2 ** h;
  });
  close(Infinity);
  if (st.length > 1) throw new Error('bprx-build: nodes outside the tree');
  return { root: st.length ? st[0].v : Z32, got };
}

// ---------- freeze ----------
const winFile = (dir, p, w) => path.join(dir, `win-${p}-${w}`);
function loadClaims(file) { try { const b = fs.readFileSync(file); return new Float64Array(b.buffer, b.byteOffset, b.length / 8); } catch (_) { return new Float64Array(0); } }
function overlaps(iv, a, b) { // iv sorted pairs; does [a, b) meet them
  let lo = 0, hi = iv.length / 2;
  while (lo < hi) { const m = (lo + hi) >> 1; if (iv[2 * m + 1] <= a) lo = m + 1; else hi = m; }
  return 2 * lo < iv.length && iv[2 * lo] < b;
}
// a growing list of [a, b) pairs, ascending; one that begins where the last ends makes it longer
class Pairs {
  constructor(cap) { this.a = new Float64Array(Math.max(1024, cap || 0)); this.m = 0; }
  add(a, b) {
    if (this.m && a <= this.a[this.m - 1]) { if (b > this.a[this.m - 1]) this.a[this.m - 1] = b; return; }
    if (this.m === this.a.length) { const x = new Float64Array(2 * this.a.length); x.set(this.a); this.a = x; }
    this.a[this.m++] = a; this.a[this.m++] = b;
  }
  done() { return this.a.subarray(0, this.m); }
}
// ascending lists of [a, b) pairs as one, read side by side
function mergePairs(lists) {
  const ix = lists.map(() => 0), out = new Pairs(lists.reduce((a, l) => a + l.length, 0));
  for (;;) {
    let b = -1;
    for (let i = 0; i < lists.length; i++) if (ix[i] < lists[i].length && (b < 0 || lists[i][ix[i]] < lists[b][ix[b]])) b = i;
    if (b < 0) return out.done();
    out.add(lists[b][ix[b]], lists[b][ix[b] + 1]); ix[b] += 2;
  }
}
// the columns of a window's file, one after another: j0, acct, h, has, node; their bytes a block
const COLS = [8, 4, 1, 1, 32], BATCH = 65536;
function freeze(o) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(o.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA temp_store = FILE');   // the sort below spills to SQLITE_TMPDIR (the data disk), never to memory
    const claims = loadClaims(o.claimsFile);
    const pieceChunks = 2 ** (o.chunkBits - 16), sliceChunks = 2 ** (o.sliceBits - 16);
    const t0 = o.epoch + o.w * o.window, t1 = t0 + o.window;
    const base = winFile(o.dir, o.puzzle, o.w), accts = [], acctIx = new Map();
    // each column to a file of its own, put together at the end
    const bufs = COLS.map((c) => Buffer.alloc(c * BATCH)), parts = COLS.map((_, i) => base + '.col' + i + '.tmp'), fds = parts.map((f) => fs.openSync(f, 'w'));
    let n = 0, m = 0;
    const write = () => { bufs.forEach((b, i) => writeAll(fds[i], b.subarray(0, COLS[i] * m))); m = 0; };
    const push = (j0, h, node, acct) => {
      bufs[0].writeDoubleLE(j0, 8 * m); bufs[1].writeUInt32LE(acct, 4 * m); bufs[2][m] = h; bufs[3][m] = node ? 1 : 0;
      if (node) node.copy(bufs[4], 32 * m); else bufs[4].fill(0, 32 * m, 32 * m + 32);
      n++; if (++m === BATCH) write();
    };
    const skipped = { claimed: 0, unaligned: 0, twice: 0 };
    // in the order of the space (the sort is SQLite's, on disk if need be), a lease's nodes next to each other
    const q = db.prepare(`SELECT l.id, l.chunk, l.sub, l.subn, l.pn, l.addr, l.who, l.client, n.k, n.h, n.node, p.h AS ph, p.nodes FROM leases l LEFT JOIN bprx_packs p ON p.lease = l.id LEFT JOIN bprx_nodes n ON n.lease = l.id
      WHERE l.puzzle = ? AND l.status = 'done' AND l.done_at >= ? AND l.done_at < ? ORDER BY CAST(l.chunk AS INTEGER), COALESCE(l.sub, -1), l.id, n.k`);
    let cur = null, end = -1;
    const flush = () => {
      if (!cur) return;
      const l = cur.l, slice = l.sub != null, count = (slice ? l.subn : l.pn) || 1, size = slice ? sliceChunks : pieceChunks;
      const key = (l.addr || '') + '|' + (l.who || '') + '|' + (l.client || '');
      if (!acctIx.has(key)) { acctIx.set(key, accts.length); accts.push({ addr: l.addr || null, who: l.who || null, net: l.client || null }); }
      for (let k = 0; k < count; k++) {
        if (size < 1) { skipped.unaligned++; continue; }
        const j0 = slice ? Number(l.chunk) * pieceChunks + (l.sub + k) * sliceChunks : (Number(l.chunk) + k) * pieceChunks;
        if (overlaps(claims, j0, j0 + size)) { skipped.claimed++; continue; }
        if (j0 < end) { skipped.twice++; continue; }   // credited twice in the window (or a piece and its slices)
        const nd = cur.nodes.get(k), h = Math.log2(size);
        push(j0, h, nd && nd.h === h ? nd.node : null, acctIx.get(key));
        end = j0 + size;
      }
    };
    try {
      for (const r of q.iterate(o.puzzle, t0, t1)) {
        if (!cur || cur.l.id !== r.id) { flush(); cur = { l: r, nodes: new Map() }; }
        if (r.nodes && !cur.nodes.size) for (let k = 0; 32 * k < r.nodes.length; k++) cur.nodes.set(k, { h: r.ph, node: Buffer.from(r.nodes.subarray(32 * k, 32 * k + 32)) });
        else if (r.k != null) cur.nodes.set(r.k, { h: r.h, node: Buffer.from(r.node) });
      }
      flush(); write();
    } finally { fds.forEach((fd) => fs.closeSync(fd)); }
    const out = fs.openSync(base + '.bin.tmp', 'w'), buf = Buffer.alloc(1 << 20);
    try {
      for (const f of parts) {
        const fd = fs.openSync(f, 'r');
        try { for (let k; (k = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) writeAll(out, buf.subarray(0, k)); } finally { fs.closeSync(fd); }
        fs.rmSync(f);
      }
    } finally { fs.closeSync(out); }
    fs.writeFileSync(base + '.json.tmp', JSON.stringify({ n, accts, skipped }));
    fs.renameSync(base + '.bin.tmp', base + '.bin'); fs.renameSync(base + '.json.tmp', base + '.json');
    return { n, skipped };
  } finally { db.close(); }
}
function writeAll(fd, b) { for (let at = 0; at < b.length;) at += fs.writeSync(fd, b, at, b.length - at); }
// a frozen window: { n, accts, skipped, each(fn) }. each: fn(i, j0, h, has, acct, node) for every block in order; node is
// a view of a buffer used again
function openFrozen(o) {
  const base = winFile(o.dir, o.puzzle, o.w), { n, accts, skipped } = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
  const size = fs.statSync(base + '.bin').size, row = COLS.reduce((a, c) => a + c, 0);
  if (size !== n * row) throw new Error('bprx-build: ' + path.basename(base) + '.bin is ' + size + ' bytes, not the ' + n * row + ' of its ' + n + ' blocks');
  function each(fn) {
    const fd = fs.openSync(base + '.bin', 'r'), bufs = COLS.map((c) => Buffer.alloc(c * Math.min(BATCH, n)));
    try {
      for (let i0 = 0; i0 < n; i0 += BATCH) {
        const m = Math.min(BATCH, n - i0);
        let at = 0;
        COLS.forEach((c, k) => {
          for (let got = 0; got < c * m;) { const r = fs.readSync(fd, bufs[k], got, c * m - got, at + c * i0 + got); if (!r) throw new Error('bprx-build: the window\'s file ends early'); got += r; }
          at += c * n;
        });
        for (let i = 0; i < m; i++) fn(i0 + i, bufs[0].readDoubleLE(8 * i), bufs[2][i], bufs[3][i], bufs[1].readUInt32LE(4 * i), bufs[4].subarray(32 * i, 32 * i + 32));
      }
    } finally { fs.closeSync(fd); }
  }
  return { n, accts, skipped, each };
}

// ---------- commit ----------
// o: { dir, puzzle, w, origin (hex), seq, prev (hex), time, q, dropped: [acct keys] }. The parts: the committed blocks
// (with a node, of an account not dropped) as one set, the others (not dropped) as an uncommitted one
function partsOf(o, F) {
  const dropped = new Set(o.dropped || []), out = F.accts.map((a) => dropped.has(a.addr || a.who || ''));
  const com = new Pairs(), unc = new Pairs();
  let nc = 0, nu = 0;
  F.each((i, j0, h, has, acct) => { if (out[acct]) return; if (has) { nc++; com.add(j0, j0 + 2 ** h); } else { nu++; unc.add(j0, j0 + 2 ** h); } });
  const sp = B.space(o.puzzle), comIv = com.done(), uncIv = unc.done();
  const body = [varb((nc ? 1 : 0) + (nu ? 1 : 0))];
  if (nc) body.push(Buffer.from([0]), encodeChunkSet(comIv, sp.bits), Buffer.from([1]));
  if (nu) body.push(Buffer.from([0]), encodeChunkSet(uncIv, sp.bits), Buffer.from([0]));
  // the committed blocks, for the fold
  const each = (fn) => F.each((i, j0, h, has, acct, node) => { if (has && !out[acct]) fn(j0, h, node, acct); });
  return { com: nc, unc: nu, each, comIv, uncIv, partsBody: Buffer.concat(body), sp };
}
function commitOf(o, F, P) {
  const height = P.sp.bits - 16, origin = Buffer.from(o.origin, 'hex');
  const rec = { type: B.TYPE.delta, src: origin, origin, N: o.puzzle, seq: o.seq, prev: Buffer.from(o.prev, 'hex'), time: o.time };
  if (!P.com) return { rec, height, root: null, commitBody: null, picks: [] };
  const root = fold(P.each, height, null).root;
  const commitBody = Buffer.concat([varb(1), root, varb(o.q)]);
  const seed = B.seedOf(B.headBytes(rec), P.partsBody, commitBody);
  // the committed part's slots: its chunks in ascending order, counted over its intervals
  const iv = P.comIv, k = iv.length / 2, cum = new Float64Array(k + 1);
  for (let i = 0; i < k; i++) cum[i + 1] = cum[i] + iv[2 * i + 1] - iv[2 * i];
  // (slots and offsets inside the window are below 2^53: Numbers; the chunk is the interval's first chunk plus the
  // offset, added in BigInt)
  const chunkAt = (sb) => { const s = Number(sb); let lo = 0, hi = k - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1; } return BigInt(iv[2 * lo]) + BigInt(s - cum[lo]); };
  const d = B.drawPicks(seed, [{ slots: BigInt(cum[k]), chunkAt, posOf: chunkAt }], o.q);
  if (!d.ok) throw new Error('bprx-build: fewer than q kept slots in 64q draws (a set part has none to skip: cannot happen)');
  return { rec, height, root, commitBody, seed, picks: d.picks.map((p) => chunkAt(p.slot)) };   // BigInt
}
function commit(o) {
  if (!fs.existsSync(winFile(o.dir, o.puzzle, o.w) + '.json')) freeze(o);
  const F = openFrozen(o), P = partsOf(o, F), C = commitOf(o, F, P);
  // the blocks picked, found in one more pass (both ascending; a BigInt and a Number compare exactly)
  const turn = new Map();
  C.picks.forEach((j, i) => { if (!turn.has(j)) turn.set(j, i); });
  const js = [...turn.keys()].sort((a, b) => (a < b ? -1 : 1)), picked = [];
  let at = 0;
  if (js.length) P.each((j0, h, node, acct) => {
    const end = j0 + 2 ** h;
    if (at === js.length || js[at] >= end) return;
    const b = { j0: BigInt(j0).toString(), h, node: node.toString('hex'), owner: F.accts[acct], offsets: [] };
    let first = Infinity;
    for (; at < js.length && js[at] < end; at++) { b.offsets.push((js[at] - BigInt(j0)).toString()); first = Math.min(first, turn.get(js[at])); }
    picked.push([first, b]);
  });
  if (at !== js.length) throw new Error('bprx-build: a pick outside the committed blocks');
  return {
    blocks: F.n, skipped: F.skipped, committed: P.com, uncommitted: P.unc, partsBytes: P.partsBody.length,
    root: C.root && C.root.toString('hex'), seed: C.seed && C.seed.toString('hex'), uncommittedOnly: !P.com,
    picks: C.picks.map(String), picked: picked.sort((a, b) => a[0] - b[0]).map((x) => x[1]),   // in the order drawn
  };
}

// ---------- record ----------
// o as commit, plus: below (['d:pos', hex] pairs: the leaves and path nodes under the picked blocks), seedHex (the
// commit step's: the frozen window must still give it), signSeed, claimsFile, judgeMax
function record(o) {
  const F = openFrozen(o), P = partsOf(o, F), C = commitOf(o, F, P);
  if (C.seed && C.seed.toString('hex') !== o.seedHex) throw new Error('bprx-build: the window no longer gives the seed its proofs are for');
  const sections = [[B.TAG.parts, P.partsBody]];
  let openings = null;
  if (C.commitBody) {
    const below = new Map(o.below.map(([k, v]) => [k, Buffer.from(v, 'hex')]));
    const known = new Map([[0, new Map()]]);
    for (const j of C.picks) { const lf = below.get('0:' + j); if (!lf) throw new Error('bprx-build: no leaf for pick ' + j); known.get(0).set(j, lf); }
    const want = new Map();
    B.walk(C.height, new Map([[0, new Map(known.get(0))]]), (d, pos) => { if (!want.has(d)) want.set(d, []); want.get(d).push(Number(pos)); return Z32; });
    const got = fold(P.each, C.height, want).got;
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
  const after = mergePairs([loadClaims(o.claimsFile), P.comIv, P.uncIv]);
  const recFile = path.join(o.dir, 'records', `${o.puzzle}-${o.seq}.bin`);
  fs.writeFileSync(recFile + '.tmp', bytes);
  fs.writeFileSync(o.claimsFile + '.tmp', Buffer.from(after.buffer, after.byteOffset, after.byteLength));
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

module.exports = { run, fold, freeze, commit, record, openFrozen, mergePairs, STEPS };
