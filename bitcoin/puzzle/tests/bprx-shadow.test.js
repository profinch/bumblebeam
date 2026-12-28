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

  // ---- the copy of the protocol in the pool gives Appendix B (bitcoin/bprx/v4), with the pool's own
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
    const placed = [];
    for (const x of list) (placed[x.h] = placed[x.h] || new Map()).set(BigInt(x.pos), x.node);
    const ref = B.buildTree(placed, 20), want = new Map([[5, Float64Array.from([31])], [3, Float64Array.from([5])], [4, Float64Array.from([2])], [1, Float64Array.from([9])]]);
    const f = BUILD.fold((fn) => list.forEach((x) => fn(x.j0, x.h, x.node)), 20, want);
    eq(f.root.toString('hex'), ref.root.toString('hex'), 'fold: the root of the reference tree');
    ok([...want].every(([d, ps]) => [...ps].every((p) => (f.got.get(d + ':' + p) || B.Z32).equals(ref.levels[d].get(BigInt(p)) || B.Z32))), 'fold: the nodes asked for');
    // random blocks of mixed heights, every node of the reference tree asked for
    let same = 0;
    for (let t = 0; t < 40; t++) {
      const H = 12, bl = [], pl = [], all = new Map();
      for (let a = 0; a < 2 ** H;) { let h = Math.floor(Math.random() * 5); while (a % 2 ** h) h--; if (Math.random() < 0.02 * (t % 8)) { bl.push({ j0: a, h, node: crypto.randomBytes(32) }); (pl[h] = pl[h] || new Map()).set(BigInt(a / 2 ** h), bl[bl.length - 1].node); } a += 2 ** h; }
      const r = B.buildTree(pl, H);
      r.levels.forEach((m, d) => all.set(d, [...m.keys()].map(Number)));
      const g = BUILD.fold((fn) => bl.forEach((x) => fn(x.j0, x.h, x.node)), H, all);
      if (g.root.equals(bl.length ? r.root : B.Z32) && r.levels.every((m, d) => [...m].every(([p, v]) => (g.got.get(d + ':' + p) || B.Z32).equals(v)))) same++;
    }
    eq(same, 40, 'fold: 40 random trees, every node the reference\'s');
    let bad = 0;
    for (const two of [[[8, 3], [8, 0]], [[16, 0], [8, 3]], [[0, 3], [2 ** 20, 0]]]) try { BUILD.fold((fn) => two.forEach(([j, h]) => fn(j, h, B.Z32)), 20); } catch (_) { bad++; }
    eq(bad, 3, 'fold: refused: blocks over each other, out of order, outside the tree');
  }
  // ---- the claimed set after a record: three lists as one, those that touch or overlap joined
  {
    const m = require('../api/bprx-build.js').mergePairs(['1 3 10 12 40 50', '3 5 12 13 60 61', '5 6 11 14 45 55'].map((x) => Float64Array.from(x.split(' ').map(Number))));
    eq([...m].join(' '), '1 6 10 14 40 55 60 61', 'claims: merged, joined where they touch');
  }
  // ---- picks in the upper half of #71 (chunk numbers past 2^53): the commit step's equal the reference's (BigInt)
  {
    const BUILD = require('../api/bprx-build.js');
    const d71 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bprx71-')), n = 40;
    const j0 = new Float64Array(n), h = new Uint8Array(n).fill(17), has = new Uint8Array(n).fill(1), acct = new Uint32Array(n), node = crypto.randomBytes(32 * n);
    for (let i = 0; i < n; i++) j0[i] = 2 ** 53 + i * 2 ** 17 * 1000;
    fs.writeFileSync(path.join(d71, 'win-71-0.bin'), Buffer.concat([Buffer.from(j0.buffer), Buffer.from(acct.buffer), Buffer.from(h.buffer), Buffer.from(has.buffer), node]));
    fs.writeFileSync(path.join(d71, 'win-71-0.json'), JSON.stringify({ n, accts: [{ addr: 'x', who: null, net: null }], skipped: {} }));
    const c = BUILD.commit({ dir: d71, puzzle: 71, w: 0, origin: '11'.repeat(32), seq: 1, prev: '00'.repeat(32), time: 1, q: 5000, dropped: [], claimsFile: path.join(d71, 'none') });
    const pairs = []; for (let i = 0; i < n; i++) { const a = BigInt(j0[i]); pairs.push([a << 16n, (a + (1n << 17n)) << 16n]); }
    const R = B.resolveParts(B.space(71), [{ kind: 'set', set: B.S.norm(pairs), committed: true }], B.S.EMPTY);
    const d = B.drawPicks(Buffer.from(c.seed, 'hex'), R, 5000);
    eq(c.picks.filter((p, i) => BigInt(p) !== d.picks[i].j).length, 0, '#71 past 2^53: all 5000 picks equal the reference\'s');
    ok(c.picked.every((b) => b.offsets.every((x) => BigInt(x) >= 0n && BigInt(x) < 1n << 17n)), '#71: every pick inside its block');
  }
  // ---- the freeze at #71's sizes (pieces 2^33, slices 2^24): a piece, a run of 3 slices with nodes, a slice of that
  // run credited again, a piece already claimed, work outside the window
  {
    const BUILD = require('../api/bprx-build.js'), { DatabaseSync } = require('node:sqlite');
    const df = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bprxf-')), dbf = path.join(df, 'pool.db'), d = new DatabaseSync(dbf);
    d.exec(`CREATE TABLE leases (id TEXT, puzzle INTEGER, chunk TEXT, sub INTEGER, subn INTEGER, addr TEXT, who TEXT, client TEXT, status TEXT, done_at INTEGER, pn INTEGER);
      CREATE TABLE bprx_nodes (lease TEXT, k INTEGER, puzzle INTEGER, h INTEGER, node BLOB, at INTEGER, PRIMARY KEY (lease, k));
      CREATE TABLE bprx_packs (lease TEXT PRIMARY KEY, puzzle INTEGER, h INTEGER, nodes BLOB, at INTEGER);`);
    const L = d.prepare('INSERT INTO leases (id, puzzle, chunk, sub, subn, addr, who, client, status, done_at) VALUES (?, 71, ?, ?, ?, ?, ?, ?, ?, ?)'), N = d.prepare('INSERT INTO bprx_nodes VALUES (?, ?, 71, ?, ?, 0)');
    L.run('p5', '5', null, null, 'A', 'wa', 'na', 'done', 100); N.run('p5', 0, 17, Buffer.alloc(32, 5));
    L.run('s7', '7', 10, 3, 'B', 'wb', 'nb', 'done', 110); for (let k = 0; k < 3; k++) N.run('s7', k, 8, Buffer.alloc(32, 70 + k));
    L.run('s7b', '7', 11, null, 'C', 'wc', 'nc', 'done', 120);
    L.run('p9', '9', null, null, 'A', 'wa', 'na', 'done', 130);
    L.run('p11', '11', null, null, 'A', 'wa', 'na', 'done', 99999);
    L.run('p12', '12', null, null, 'A', 'wa', 'na', 'redo', 140);
    // a pack of 4 pieces, its second one claimed already
    L.run('k16', '16', null, null, 'D', 'wd', 'nd', 'done', 150); d.exec("UPDATE leases SET pn = 4 WHERE id = 'k16'");
    d.prepare("INSERT INTO bprx_packs VALUES ('k16', 71, 17, ?, 150)").run(Buffer.concat([160, 161, 162, 163].map((x) => Buffer.alloc(32, x))));   // (the others' nodes in the old table)
    d.close();
    const claims = path.join(df, 'claims.f64');
    fs.writeFileSync(claims, Buffer.from(Float64Array.from([9 * 2 ** 17, 10 * 2 ** 17, 17 * 2 ** 17, 18 * 2 ** 17]).buffer));
    const r = BUILD.freeze({ dbPath: dbf, dir: df, puzzle: 71, w: 0, epoch: 0, window: 1000, claimsFile: claims, chunkBits: 33, sliceBits: 24 });
    const F = { j0: [], h: [], has: [], node: [] };
    BUILD.openFrozen({ dir: df, puzzle: 71, w: 0 }).each((i, j0, h, has, acct, node) => { F.j0.push(j0); F.h.push(h); F.has.push(has); F.node.push(Buffer.from(node)); });
    F.node = Buffer.concat(F.node);
    eq(r.n, 7, 'freeze: the piece, the run\'s 3 slices and 3 pieces of the pack');
    eq(JSON.stringify(r.skipped), JSON.stringify({ claimed: 2, unaligned: 0, twice: 1 }), 'freeze: two already claimed (one in the pack), one credited twice');
    eq([...F.j0].join(' '), [5 * 2 ** 17, 7 * 2 ** 17 + 10 * 256, 7 * 2 ** 17 + 11 * 256, 7 * 2 ** 17 + 12 * 256, 16 * 2 ** 17, 18 * 2 ** 17, 19 * 2 ** 17].join(' '), 'freeze: first chunks in order');
    eq([...F.h].join(' ') + ' / ' + [...F.has].join(' '), '17 8 8 8 17 17 17 / 1 1 1 1 1 1 1', 'freeze: heights and nodes');
    ok(F.node.subarray(32, 64).equals(Buffer.alloc(32, 70)) && F.node.subarray(96, 128).equals(Buffer.alloc(32, 72)), 'freeze: each slice its own node');
    ok(F.node.subarray(160, 192).equals(Buffer.alloc(32, 162)) && F.node.subarray(192, 224).equals(Buffer.alloc(32, 163)), 'freeze: each piece of a pack its own node');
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

  const env = Object.assign({}, base, { POOL_BPRX: '1', POOL_BPRX_EPOCH: String(clock), POOL_BPRX_WINDOW_DAYS: String(1 / 24), POOL_BPRX_DELAY_DAYS: '0', POOL_BPRX_Q: '3200', POOL_BPRX_PROVER_KEYS: String(2 ** CB) });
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
  eq(db.prepare('SELECT SUM(LENGTH(nodes)) / 32 AS n FROM bprx_packs').get().n, 12, 'nodes kept: 12 (the old client sent none)');
  eq(pool.bprx.stats().counts.withNodes, 12, 'counted: 12 reports with nodes');

  // ---- the window ends; built: proof tasks wait for searchers
  clock += 3600;
  let rep = await pool.bprx.tick();
  ok(rep && rep.tries && rep.tries[0].committed === 12 && rep.tries[0].uncommitted === 2, 'the window: 12 pieces committed, 2 without a node uncommitted (' + JSON.stringify(rep && rep.tries) + ')');
  const open = db.prepare("SELECT COUNT(*) AS n FROM bprx_proofs WHERE status = 'open'").get().n;
  ok(open >= 10, 'proof tasks for the picked pieces (' + open + ')');
  {
    const t = db.prepare('SELECT MAX(json_array_length(picks)) AS m FROM bprx_proofs').get();
    ok(t.m >= 1 && t.m <= 256, 'a proof task holds at most 256 picks (' + t.m + ')');
  }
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
  // a key found while searching a proof task is a find: its lease id is a lease row of the prover, the block its piece
  {
    const pl = db.prepare('SELECT * FROM bprx_proof_leases ORDER BY issued LIMIT 1').get();
    const row = pool.bprx.leaseRowOf(pl.lease_id), pc = pool.piece(row), from = (1n << BigInt(PUZ - 1)) + (BigInt(pl.j0) << 16n);
    ok(row && row.addr === pl.addr && row.status === 'open' && row.sub === null, 'a proof lease: a lease row of its prover (' + JSON.stringify(row) + ')');
    eq(pc.from.toString(16) + '-' + pc.to.toString(16), from.toString(16) + '-' + (from + (1n << BigInt(pl.h + 16)) - 1n).toString(16), 'its piece: the block searched again');
    ok(pool.bprx.leaseRowOf('bp-nope') === undefined && pool.bprx.leaseRowOf('0123') === undefined, 'an unknown id: no row');
  }
  ok(proved >= open, 'the proof tasks done by other searchers (' + proved + ')');

  // the liar's piece: its path from three searchers (POOL_BPRX_AGREE) agree with each other, not with its node -> its
  // account dropped; two agreeing are not enough
  let agreeing = null, twoSeen = false;
  for (let round = 0; round < 8; round++) {
    const two = db.prepare("SELECT COUNT(*) AS n FROM bprx_proofs WHERE owner_addr = ? AND json_array_length(answers) = 2").get(W.liar[1]).n;
    clock += 60;
    rep = await pool.bprx.tick();
    if (two && db.prepare("SELECT status FROM bprx_windows WHERE puzzle = ?").get(PUZ).status === 'proving') twoSeen = true;
    const tr = rep && rep.tries && rep.tries[rep.tries.length - 1];
    if (tr && tr.falseNodes && agreeing === null) agreeing = db.prepare("SELECT MAX(json_array_length(answers)) AS n FROM bprx_proofs WHERE owner_addr = ?").get(W.liar[1]).n;
    if (rep && rep.verdict) break;
    await prove('h1'); await prove('h2'); await prove('h3');
  }
  ok(twoSeen, 'two agreeing answers against the liar\'s node: the window still waits (not yet false)');
  ok(agreeing >= 3, 'its node called false only with three agreeing answers (' + agreeing + ')');
  ok(rep && rep.verdict, 'the record is built (' + JSON.stringify(rep && rep.tries) + ')');
  { const w = db.prepare('SELECT fails, error FROM bprx_windows WHERE puzzle = ? ORDER BY w LIMIT 1').get(PUZ); ok(w.fails === 0 && w.error === null, 'no step failed on the way (' + JSON.stringify(w) + ')'); }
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
  // a step the process died in (out of memory, say) three times: the window is given up, not tried for ever
  {
    db.prepare("INSERT INTO bprx_windows (puzzle, w, seq, status, made, fails) VALUES (?, 1000, 2, 'commit', ?, 3)").run(PUZ, clock);
    const r = await pool.bprx.tick();
    ok(r && r.status === 'given up' && /ended in the middle/.test(r.error || ''), 'a step that killed the process 3 times: given up (' + (r && r.error) + ')');
  }
  // a run of 3 slices of 2^16 keys: one node each, at its own chunk
  pool.bprx.credited({ id: 'run1', puzzle: PUZ, who: 'w', addr: 'a' }, { bprx: { nodes: ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32)] } }, (1n << 23n) + (40n << 16n), 1n << 16n, 3, clock);
  eq(db.prepare("SELECT h || '/' || hex(nodes) AS g FROM bprx_packs WHERE lease = 'run1'").get().g, '0/' + '11'.repeat(32) + '22'.repeat(32) + '33'.repeat(32), 'a run of slices: a node per slice, in order, at height 0');
  pool.bprx.credited({ id: 'run2', puzzle: PUZ }, { bprx: { nodes: ['11'.repeat(32)] } }, 1n << 23n, 1n << 16n, 3, clock);
  eq(db.prepare("SELECT COUNT(*) AS n FROM bprx_packs WHERE lease = 'run2'").get().n, 0, 'a wrong count of nodes: none kept');

  // ---- last (a find pauses the pool): #24's key found while searching a proof task is a find of its prover
  {
    const key = 0xdc2a04n, pl = db.prepare('SELECT * FROM bprx_proof_leases ORDER BY issued LIMIT 1').get();
    const work0 = JSON.stringify(db.prepare('SELECT addr, chunks, keys FROM puzzle_players WHERE puzzle = ? ORDER BY addr').all(PUZ));
    const send = (lease, addr) => { const salt = crypto.randomBytes(32).toString('hex'); return pool.finds.found({ lease, key: '0x' + key.toString(16), salt, payout: addr, commitment: K.commitment(key, addr, salt) }, null); };
    const salt = crypto.randomBytes(32).toString('hex'), body = { lease: pl.lease_id, key: '0x' + key.toString(16), salt, payout: pl.addr, commitment: K.commitment(key, pl.addr, salt) };
    const r1 = await pool.finds.found(body, null);
    eq(r1[0], 200, 'a find sent with a proof lease id: taken (' + JSON.stringify(r1[1]).slice(0, 120) + ')');
    const f = db.prepare('SELECT * FROM finds').get();
    ok(f && f.lease === pl.lease_id && f.payout === pl.addr, 'the find: the prover\'s, under its proof lease');
    const r2 = await pool.finds.found(body, null);
    ok(r2[0] === 200 && r2[1].already, 'sent again: already taken');
    const other = db.prepare('SELECT * FROM bprx_proof_leases WHERE addr <> ? LIMIT 1').get(pl.addr);
    // another prover's lease: its block without the key, refused; the same block (tasks go out in random order), the
    // first find stands (also(): 200, already)
    if (other) {
      const r3 = await send(other.lease_id, other.addr), f2 = db.prepare('SELECT lease, payout FROM finds').all();
      ok(r3[0] >= 400 || (r3[0] === 200 && r3[1].already && f2.length === 1 && f2[0].lease === pl.lease_id),
        'another prover\'s proof lease with the same key: refused, or the first find stands (' + r3[0] + ')');
    }
    eq(JSON.stringify(db.prepare('SELECT addr, chunks, keys FROM puzzle_players WHERE puzzle = ? ORDER BY addr').all(PUZ)), work0, 'no work credited for it (the block stays its first searcher\'s)');
    db.prepare('INSERT INTO bprx_banned (addr, at, why) VALUES (?, 0, ?)').run(pl.addr, 'test');
    eq(pool.bprx.leaseRowOf(pl.lease_id).status, 'open', 'a prover banned from proof tasks since: its proof lease still a lease row (a find is decided on its key)');
  }
  pool.stop();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
