'use strict';
// The fingerprint of a chunk (BPRX.md 4.1) on the server, in plain JS on web/engine/secp.js: the count and XOR of
// the hash160s of the chunk's 2^16 keys whose hash160 starts with the feed's 12-bit prefix. The producer searches
// each picked chunk itself before it signs (4.6): ~5,000 chunks a window, spread over worker threads (scanMany).
const path = require('path');

const C = 16, LANES = 256, STEPS = (1 << C) / LANES;

// S: secp.js; base: the space's first key (BigInt); j: chunk number (BigInt); prefix: 12 bits (number)
function chunkPrint(S, base, j, prefix) {
  const k0 = base + (BigInt(j) << BigInt(C));
  const G = [S.GX, S.GY], step = S.mulG(BigInt(STEPS));
  const pts = [S.mulG(k0)];
  for (let l = 1; l < LANES; l++) pts.push(S.addAffine(pts[l - 1], step));   // lane l starts at k0 + l * STEPS
  const adds = new Array(LANES).fill(G);
  let n = 0;
  const x = new Uint32Array(5);
  let cur = pts;
  for (let t = 0; t < STEPS; t++) {
    for (let l = 0; l < LANES; l++) {
      const h = S.hash160Words(cur[l][0], cur[l][1]);
      // words are little-endian (the first byte of the hash160 is the low byte of h[0]): its first 12 bits
      if ((((h[0] & 0xff) << 4) | ((h[0] >>> 12) & 0xf)) === prefix) { n++; for (let i = 0; i < 5; i++) x[i] ^= h[i]; }
    }
    if (t < STEPS - 1) cur = S.batchAdd(cur, adds);
  }
  const xb = Buffer.alloc(20);
  for (let i = 0; i < 5; i++) xb.writeUInt32LE(x[i] >>> 0, 4 * i);
  return { n, x: xb };
}

// many chunks on up to `threads` worker threads: Map j (BigInt) -> { n, x }
async function scanMany(base, chunks, prefix, threads) {
  const { Worker } = require('worker_threads');
  const out = new Map();
  if (!chunks.length) return out;
  const nt = Math.max(1, Math.min(threads || require('os').availableParallelism(), chunks.length));
  const parts = Array.from({ length: nt }, (_, i) => chunks.filter((_, k) => k % nt === i).map(String));
  await Promise.all(parts.map((list) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { base: base.toString(), prefix, list }, resourceLimits: { maxOldGenerationSizeMb: 96 } });   // ~25 MB used
    w.on('message', (rows) => { for (const [j, n, x] of rows) out.set(BigInt(j), { n, x: Buffer.from(x, 'hex') }); resolve(); });
    w.on('error', reject);
    w.on('exit', (code) => { if (code) reject(new Error('chunk search worker exited with ' + code)); });
  })));
  return out;
}

const wt = require('worker_threads');
if (!wt.isMainThread && wt.workerData && wt.workerData.list) {
  // secp.js next to the API in the image (/app), or in the repo's web/engine
  const fs = require('fs');
  const S = require([path.join(__dirname, '..', 'secp.js'), path.join(__dirname, '..', '..', 'web', 'engine', 'secp.js')].find((p) => fs.existsSync(p)));
  const { base, prefix, list } = wt.workerData, B = BigInt(base);
  wt.parentPort.postMessage(list.map((j) => { const r = chunkPrint(S, B, BigInt(j), prefix); return [j, r.n, r.x.toString('hex')]; }));
}

module.exports = { chunkPrint, scanMany, C };
