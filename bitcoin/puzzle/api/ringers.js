// Check-key hash160s for a lease, batched: from*G once, then x*G from four 11-bit window tables (x < 2^44), added in
// affine with one inversion per round for all keys (Montgomery's trick); about 9x faster than S.hash160OfKey.
// makeRingers(S).hashes(from, offsets[]) -> hex[]. Self-check and timing: node api/ringers.js [path to bitcoin/puzzle]
'use strict';

function makeRingers(S) {
  const P = S.P, W = 11, NW = 4, MASK = (1 << W) - 1;
  let tables = null;
  // T[j][d] = d * 2^(11 j) * G, d = 1..2047, affine, built once
  function build() {
    tables = [];
    let base = [S.GX, S.GY];
    for (let j = 0; j < NW; j++) {
      const js = [], n = MASK;
      let q = [base[0], base[1], 1n];
      for (let d = 1; d <= n + 1; d++) { js.push(q); q = S.jadd(q, base[0], base[1]); }
      const aff = S.toAffineAll(js), out = [null];
      for (let d = 0; d < n; d++) out.push(aff[d]);
      tables.push(out);
      base = aff[n]; // 2^(11 (j + 1)) * G
    }
  }
  // pts[i] += add[i] (affine; add[i] may be null), one inversion for all
  function addAll(pts, add) {
    const n = pts.length, pref = new Array(n), dx = new Array(n);
    let acc = 1n;
    for (let i = 0; i < n; i++) {
      pref[i] = acc;
      if (!add[i]) continue;
      let d = add[i][0] - pts[i][0]; if (d < 0n) d += P;
      if (d === 0n) { pts[i] = S.addAffine(pts[i], add[i]); add[i] = null; continue; } // equal x: the rare case, alone
      dx[i] = d; acc = acc * d % P;
    }
    let iv = S.inv(acc);
    for (let i = n - 1; i >= 0; i--) {
      if (!add[i]) continue;
      const a = pts[i], b = add[i], di = iv * pref[i] % P;
      iv = iv * dx[i] % P;
      let l = (b[1] - a[1]) * di % P; if (l < 0n) l += P;
      let x = (l * l - a[0] - b[0]) % P; if (x < 0n) x += P;
      let y = (l * (a[0] - x) - a[1]) % P; if (y < 0n) y += P;
      pts[i] = [x, y];
    }
  }
  function hashes(from, offsets) {
    if (!tables) build();
    const p0 = S.mulG(BigInt(from)), n = offsets.length, pts = new Array(n), xs = new Array(n);
    for (let i = 0; i < n; i++) { pts[i] = p0; xs[i] = BigInt(offsets[i]); if (xs[i] >> BigInt(W * NW)) throw new Error('offset too large'); }
    for (let j = 0; j < NW; j++) {
      const add = new Array(n); let any = false;
      for (let i = 0; i < n; i++) { const d = Number((xs[i] >> BigInt(W * j)) & BigInt(MASK)); add[i] = d ? tables[j][d] : null; if (d) any = true; }
      if (any) addAll(pts, add);
    }
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = S.wordsToHex(S.hash160Words(pts[i][0], pts[i][1]));
    return out;
  }
  return { hashes, build: () => { if (!tables) build(); } };
}
// The same on worker threads, off the caller's event loop (~5 ms a lease, most of what a lease costs):
// makeRingerPool(S, threads).hashes(from, offsets) -> a promise of hex[]. 0 threads, or a thread that fails: worked out
// here. A thread keeps the process alive only while it has work
function makeRingerPool(S, threads) {
  const here = makeRingers(S), free = [], waiting = [];
  let made = 0, ended = 0;   // ended: threads that stopped by themselves; past 3 no more are started
  here.build();
  const inline = (j) => { try { j.done(here.hashes(j.from, j.offsets)); } catch (e) { j.fail(e); } };
  const gone = () => { if (++ended === 3) { threads = 0; console.error('ringers: three threads ended: the check keys are worked out on the main one from now on'); } while (!made && waiting.length) inline(waiting.shift()); };
  // a thread, or null when the system gives none (no memory, the container's pids limit)
  function start() {
    let w;
    try { w = new (require('worker_threads').Worker)(__filename, { workerData: { ringers: true } }); } catch (e) { console.error('ringers: no thread, the keys are worked out on the main one:', e.message); gone(); return null; }
    made++;
    w.unref();
    w.on('message', (m) => { const j = w.job; w.job = null; if (m.out) j.done(m.out); else inline(j); next(w); });
    w.on('error', (e) => console.error('ringers: a thread failed, its keys are worked out on the main one:', e.message));
    w.on('exit', () => { made--; const i = free.indexOf(w); if (i >= 0) free.splice(i, 1); if (w.job) inline(w.job); gone(); });
    return w;
  }
  function next(w) {
    const j = waiting.shift();
    if (!j) { free.push(w); w.unref(); return; }
    w.job = j; w.ref(); w.postMessage({ from: j.from, offsets: j.offsets });
  }
  return {
    hashes: (from, offsets) => new Promise((done, fail) => {
      const j = { from, offsets, done, fail };
      if (!(threads > 0)) return inline(j);
      waiting.push(j);
      if (free.length) next(free.pop()); else if (made < threads) { const w = start(); if (w) next(w); }
    }),
  };
}
module.exports = { makeRingers, makeRingerPool };

{
  const wt = require('worker_threads');
  if (!wt.isMainThread && wt.workerData && wt.workerData.ringers) {
    const fs = require('fs'), path = require('path');
    const S = require([path.join(__dirname, 'secp.js'), path.join(__dirname, '../web/engine/secp.js')].find((f) => fs.existsSync(f)));
    const G = makeRingers(S);
    wt.parentPort.on('message', (m) => { try { wt.parentPort.postMessage({ out: G.hashes(m.from, m.offsets) }); } catch (e) { wt.parentPort.postMessage({ error: e.message }); } });
  }
}

if (require.main === module && require('worker_threads').isMainThread) {
  const R = (process.argv[2] || require('path').join(__dirname, '..')).replace(/\/$/, '') + '/';
  const S = require(R + 'web/engine/secp.js'), crypto = require('crypto');
  const rb = (bits) => BigInt('0x' + crypto.randomBytes(8).toString('hex')) & ((1n << BigInt(bits)) - 1n);
  const ms = (f) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };
  const G = makeRingers(S);
  console.log('tables built in', ms(() => G.build()).toFixed(1), 'ms');
  // against the reference: #71 and small puzzles, zero digits and edges
  let bad = 0, n = 0;
  for (const [pz, bits] of [[71, 33], [71, 33], [24, 16], [40, 33], [160, 44], [20, 16]]) {
    const size = 1n << BigInt(Math.min(bits, pz - 1)), from = (1n << BigInt(pz - 1)) + rb(Math.max(0, pz - 1 - bits)) * size;
    const offs = [0n, 1n, size - 1n, 2047n, 2048n, 1n << 22n, (1n << 22n) - 1n].filter((x) => x < size);
    while (offs.length < 300) offs.push(rb(64) % size);
    const got = G.hashes(from, offs);
    for (let i = 0; i < offs.length; i++) { n++; if (got[i] !== S.hash160OfKey(from + offs[i])) bad++; }
  }
  console.log(`correct: ${n - bad} of ${n} hash160s equal the reference (S.hash160OfKey)`);
  const from = (1n << 70n) + rb(37) * (1n << 33n);
  for (const k of [5, 31, 128, 192, 255, 256, 383, 511]) {
    const offs = []; for (let i = 0; i < k; i++) offs.push(rb(33));
    G.hashes(from, offs);
    const R1 = 200, tf = ms(() => { for (let r = 0; r < R1; r++) G.hashes(from + BigInt(r) * (1n << 33n), offs); }) / R1;
    const R2 = 20, tr = ms(() => { for (let r = 0; r < R2; r++) for (const x of offs) S.hash160OfKey(from + x); }) / R2;
    console.log(`${String(k).padStart(4)} keys: batched ${tf.toFixed(3)} ms a lease (${(1000 * tf / k).toFixed(2)} us a key), reference ${tr.toFixed(3)} ms (${(1000 * tr / k).toFixed(1)} us a key), x${(tr / tf).toFixed(1)}`);
  }
  process.exit(bad ? 1 : 0);
}
