// BPRX shadow mode (api/bprx-shadow.js) end to end, in-process, no network: off, a lease answer carries no `bprx`;
// on, clients that compute the fingerprint send a node per piece (old ones send none: still credited), a window is
// built after its end, proof tasks go to other searchers, their paths are checked against the pool's own search of
// the picked chunks, and the record is checked as a follower would: proven. A client that reports a false node is
// caught by two searchers who agree with each other: its account is dropped and the window committed again.
// The fingerprints are real (secp256k1 on the processor, api/bprx4/scan.js), so this takes a minute or so.
// Run: node bitcoin/puzzle/tests/bprx-shadow.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');
const B = require('../api/bprx4/proto.js');
const SCAN = require('../api/bprx4/scan.js');

const CB = 18, PUZ = 24;                     // #24: 2^23 keys, 32 pieces of 2^18 keys = 4 chunks each
let clock = 1_900_000_000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
const who = () => crypto.randomBytes(16).toString('hex');

function makePool(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bprx-'));
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
    target: () => PUZ, targets: () => [PUZ], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  return { pool, db: pool.db, dir };
}

// the truth of a chunk (cached: it is the real search, the same for every honest client)
const truth = new Map();
function leafOf(origin, j) {
  const k = origin.toString('hex') + ':' + j;
  if (!truth.has(k)) { const r = SCAN.chunkPrint(S, 1n << BigInt(PUZ - 1), j, B.candPrefix(origin, PUZ)); truth.set(k, B.leafOf(origin, PUZ, j, r.n, r.x)); }
  return truth.get(k);
}

(async () => {
  const base = { POOL_CHUNK_BITS: String(CB), POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '55'.repeat(32), FOUND_CHECK_SECONDS: '3600' };

  // ---- the copy of the protocol in the pool gives Appendix B (bitcoin/bprx/v4 on branch bprx), with the pool's own
  // chunk search
  {
    const org = Buffer.from([...Array(32).keys()]), p = B.candPrefix(org, 26);
    eq(B.prefixHex(p), 'baa', 'Appendix B: prefix');
    const want = [[11, 'baaca7881eb93ac5d974653f7fd659fc1363d3a3'], [22, '0002ee43579541027eb4eff07a50e1dd2caf4024'], [18, '0009e83e739954bf027e1acf56a05a462df00d3d'], [20, '000a6091ec7910514335f20ce8eb69cb539b624d']];
    const leaves = new Map();
    for (let j = 0; j < 4; j++) {
      const r = SCAN.chunkPrint(S, 1n << 25n, BigInt(j), p);
      eq([r.n, r.x.toString('hex')].join(' '), want[j].join(' '), 'Appendix B: chunk ' + j + ' (count, XOR)');
      leaves.set(BigInt(j), B.leafOf(org, 26, BigInt(j), r.n, r.x));
    }
    eq(B.buildTree(leaves, 9).root.toString('hex'), 'e298ea5adf745dfacb9a8922b779801ed960b4be2ea0ea3bb6632677efbbe303', 'Appendix B: part root');
  }
  // ---- the fold over typed arrays gives the reference tree's root and nodes, at mixed heights
  {
    const BUILD = require('../api/bprx-build.js');
    const list = [[3, 0], [3, 5], [0, 9 * 8 + 3], [1, 13 * 4 + 1], [3, 1000], [2, 4001 * 2]].map(([h, pos]) => ({ h, pos, node: crypto.randomBytes(32), j0: pos * 2 ** h })).sort((a, b) => a.j0 - b.j0);
    const blocks = { j0: Float64Array.from(list.map((x) => x.j0)), h: Uint8Array.from(list.map((x) => x.h)), node: Buffer.concat(list.map((x) => x.node)) };
    const placed = [];
    for (const x of list) (placed[x.h] = placed[x.h] || new Map()).set(BigInt(x.pos), x.node);
    const ref = B.buildTree(placed, 20), want = new Map([[5, Float64Array.from([31])], [3, Float64Array.from([5])], [4, Float64Array.from([2])], [1, Float64Array.from([9])]]);
    const f = BUILD.fold(blocks, list.map((_, i) => i), 20, want);
    eq(f.root.toString('hex'), ref.root.toString('hex'), 'fold: the root of the reference tree');
    ok([...want].every(([d, ps]) => [...ps].every((p) => (f.got.get(d + ':' + p) || B.Z32).equals(ref.levels[d].get(BigInt(p)) || B.Z32))), 'fold: the nodes asked for');
  }
  // ---- the fast set encoder: bset reads back what it writes, and its size is bset's
  {
    const F = require('../api/bprx4/fastset.js'), BS = require('../api/bprx4/bset.js');
    let good = 0;
    for (let t = 0; t < 60; t++) {
      const bits = [25, 35, 70][t % 3], sh = [2, 3, 8, 17][t % 4], max = 2 ** (bits - 16), arr = [];
      for (let i = 0; i < 1 + (t * 37) % 40; i++) { const a = Math.floor(((t * 7919 + i * 104729) % 1e9) / 1e9 * (max / 2 ** sh)) * 2 ** sh; arr.push([a, Math.min(max, a + 2 ** sh * (1 + i % 3))]); }
      const want = BS.norm(arr.map(([a, b]) => [BigInt(a) << 16n, BigInt(b) << 16n]));
      const enc = F.encodeChunkSet(Float64Array.from(want.map((x) => Number(x >> 16n))), bits);
      if (String(BS.decodeSet(enc, { i: 0 }, bits)) === String(want) && enc.length <= BS.encodeSet(want, bits).length + 2) good++;
    }
    eq(good, 60, 'fast encoder: 60 sets read back by bset, no larger than its own encoding');
  }

  // ---- off: nothing new in a lease answer
  {
    const { pool } = makePool(base);
    const r = await pool.lease({ addr: A(700), slots: 256, who: who() }, 'net-off');
    eq(r[0], 200, 'off: a lease');
    ok(!('bprx' in r[1]) || r[1].bprx === undefined, 'off: no bprx in the answer');
    ok(!JSON.stringify(r[1]).includes('bprx'), 'off: the JSON has no bprx at all');
    ok(!pool.bprx.on, 'off: the module is off');
    pool.stop();
  }

  const env = Object.assign({}, base, { POOL_BPRX: '1', POOL_BPRX_EPOCH: String(clock), POOL_BPRX_WINDOW_DAYS: String(1 / 24), POOL_BPRX_DELAY_DAYS: '0', POOL_BPRX_Q: '3200' });
  const { pool, db, dir } = makePool(env);
  ok(pool.bprx.on, 'on: the module is on');
  const origin = pool.bprx.origin;
  const checks = (L) => { const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), { from } = pool.piece(l); return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
  const firstChunk = (L) => (BigInt(L.from) - (1n << BigInt(PUZ - 1))) >> 16n;
  const nodeOfPiece = (L) => B.blockNode((j) => leafOf(origin, j), firstChunk(L), L.bprx.node_bits - 16);

  // ---- searchers: 3 honest with the fingerprint, 1 old client without, 1 that lies on one piece
  const W = { h1: [who(), A(701)], h2: [who(), A(702)], h3: [who(), A(703)], old: [who(), A(704)], liar: [who(), A(705)] };
  const credited = [];
  async function search(name, n, lie) {
    for (let i = 0; i < n; i++) {
      clock += 5;
      const r = await pool.lease({ addr: W[name][1], slots: 256, who: W[name][0] }, 'net-' + name);
      eq(r[0], 200, name + ': lease');
      const L = r[1];
      if (name !== 'old') { ok(L.bprx && L.bprx.node_bits === CB && L.bprx.prefix === B.prefixHex(B.candPrefix(origin, PUZ)) && L.bprx.origin === origin.toString('hex'), name + ': the lease asks for a fingerprint'); }
      const body = { lease: L.lease, keys: checks(L), rate: 1e6 };
      if (name !== 'old') body.bprx = { nodes: [lie && i === 0 ? crypto.randomBytes(32).toString('hex') : nodeOfPiece(L).toString('hex')] };
      const rr = pool.report(body, 'net-' + name, name === 'old' ? 'bbsearch/0.3.5' : 'Mozilla/5.0 Chrome/150');
      eq(rr[0], 200, name + ': credited (shadow mode never changes credit)');
      credited.push(L);
    }
  }
  await search('h1', 4); await search('h2', 3); await search('h3', 3); await search('old', 2); await search('liar', 2, true);
  eq(db.prepare('SELECT COUNT(*) AS n FROM bprx_nodes').get().n, 12, 'nodes kept: 12 (the old client sent none)');
  eq(pool.bprx.stats().counts.withNodes, 12, 'counted: 12 reports with nodes');

  // ---- the window ends; built: proof tasks wait for searchers
  clock += 3600;
  let rep = await pool.bprx.tick();
  ok(rep && rep.tries && rep.tries[0].committed === 12 && rep.tries[0].uncommitted === 2, 'the window: 12 pieces committed, 2 without a node uncommitted (' + JSON.stringify(rep && rep.tries) + ')');
  const open = db.prepare("SELECT COUNT(*) AS n FROM bprx_proofs WHERE status = 'open'").get().n;
  ok(open >= 10, 'proof tasks for the picked pieces (' + open + ')');
  eq(db.prepare("SELECT status FROM bprx_windows").get().status, 'proving', 'the window waits for its proofs');

  // proof searchers: they search the block again (the true leaves) and send each pick's path
  function pathOf(L, r) {
    const j0 = (BigInt(L.from) - (1n << BigInt(PUZ - 1))) >> 16n, h = L.bprx.node_bits - 16;
    const leaves = new Map();
    for (let i = 0n; i < 1n << BigInt(h); i++) leaves.set(i, leafOf(origin, j0 + i));
    const t = B.buildTree(leaves, h), out = [];
    let pos = BigInt(r);
    for (let d = 0; d < h; d++) { out.push((t.levels[d].get(pos ^ 1n) || B.Z32).toString('hex')); pos >>= 1n; }
    return out;
  }
  async function prove(name, max = 1000) {
    let n = 0;
    for (;;) {
      clock += 1;
      const r = await pool.lease({ addr: W[name][1], slots: 256, who: W[name][0], bprx_proof: true }, 'net-' + name);
      if (r[0] !== 200 || r[1].kind !== 'proof') {
        // a normal piece instead: given back, not searched
        if (r[0] === 200) pool.release({ lease: r[1].lease });
        return n;
      }
      const L = r[1], paths = {};
      for (const c of L.picks) paths[c] = pathOf(L, c);
      const rr = pool.report({ lease: L.lease, bprx: { paths } }, 'net-' + name, 'bbsearch/0.4.0');
      eq(rr[0], 200, name + ': proof report taken');
      if (++n >= max) return n;
    }
  }
  const proved = (await prove('h1')) + (await prove('h2')) + (await prove('h3'));
  ok(proved >= open, 'the proof tasks done by other searchers (' + proved + ')');

  // the liar's piece: its path from two searchers agree with each other, not with its node -> its account dropped
  for (let round = 0; round < 6; round++) {
    clock += 60;
    rep = await pool.bprx.tick();
    if (rep && rep.verdict) break;
    await prove('h1'); await prove('h2'); await prove('h3');
  }
  ok(rep && rep.verdict, 'the record is built (' + JSON.stringify(rep && rep.tries) + ')');
  eq(db.prepare('SELECT dropped FROM bprx_windows WHERE puzzle = ?').get(PUZ).dropped, JSON.stringify([W.liar[1]]), 'the false node found by the proof job: the liar\'s account dropped');
  eq(rep.droppedAccounts, 1, 'one account dropped (the liar)');
  eq(rep.verdict.verdict, 'proven', 'the record, checked as a follower would: proven (' + JSON.stringify(rep.verdict) + ')');
  eq(rep.verdict.m, 0, 'no failed pick');
  // what it claims: 10 committed pieces, 2 uncommitted; none of the liar's
  eq(rep.keysCommitted, String(10 * 2 ** CB), 'committed: the 10 pieces of honest searchers');
  eq(rep.keysUncommitted, String(2 * 2 ** CB), 'uncommitted: the old client\'s 2 pieces');
  const bin = fs.readFileSync(path.join(dir, 'bprx', 'records', PUZ + '-1.bin'));
  eq(bin.length, rep.bytes, 'the record is on disk');
  const v = B.judge(bin, { seq: 1, prev: B.Z32, state: [] }, [], { search: (sp, org, chunks) => new Map(chunks.map((j) => [j, leafOf(org, j)])) });
  eq(v.verdict, 'proven', 'judged again from the file with the true leaves: proven');

  // ---- the next window: the claimed pieces are not claimed again
  await search('h1', 2);
  clock += 3600;
  rep = await pool.bprx.tick();
  ok(rep && rep.tries && rep.tries[0].committed === 2, 'the next window holds only its own 2 pieces');
  // nobody proves it: given up after POOL_BPRX_PROOF_DAYS (3), nothing claimed
  clock += 4 * 86400;
  rep = await pool.bprx.tick();
  ok(rep && /no proof/.test(rep.error || ''), 'unproven for 3 days: the window is given up (' + (rep && rep.error) + ')');
  eq(db.prepare("SELECT COUNT(*) AS n FROM bprx_proofs").get().n, 0, 'its proof tasks are gone');
  eq(JSON.parse(fs.readFileSync(path.join(dir, 'bprx', 'feed-' + PUZ + '.json'), 'utf8')).seq, 1, 'the feed is still at its first record');
  // a run of 3 slices of 2^16 keys: one node each, at its own chunk
  pool.bprx.credited({ id: 'run1', puzzle: PUZ, who: 'w', addr: 'a' }, { bprx: { nodes: ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32)] } }, (1n << 23n) + (40n << 16n), 1n << 16n, 3, clock);
  eq(db.prepare("SELECT GROUP_CONCAT(j0 || '/' || h, ' ') AS g FROM bprx_nodes WHERE lease = 'run1' ORDER BY k").get().g, '40/0 41/0 42/0', 'a run of slices: a node per slice, at chunks 40, 41, 42');
  pool.bprx.credited({ id: 'run2', puzzle: PUZ }, { bprx: { nodes: ['11'.repeat(32)] } }, 1n << 23n, 1n << 16n, 3, clock);
  eq(db.prepare("SELECT COUNT(*) AS n FROM bprx_nodes WHERE lease = 'run2'").get().n, 0, 'a wrong count of nodes: none kept');
  pool.stop();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
