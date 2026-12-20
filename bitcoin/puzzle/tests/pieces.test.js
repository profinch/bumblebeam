// Unit tests of runs of whole pieces in api/pool.js (body.pieces on a lease, body.reports on a report), in-process,
// no network: an unproven card gets one piece in the run's form, a proven one up to PIECES_MAX and what it proved in
// PIECES_S; every piece of a run is a lease of its own (rows, checks, credit); a run of reports answers each in order
// (a good, a bad, a done, a missing one); the old forms are unchanged; the open limit lets a network hold what it
// earned by credited work; a slice request ignores `pieces`.
// Run: node bitcoin/puzzle/tests/pieces.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');

// pieces of 2^18 keys; #24 has 32 pieces
const CB = 18;
let clock = 1_800_000_000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
const who = () => crypto.randomBytes(16).toString('hex');

function makePool(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pieces-'));
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
    target: () => 24, targets: () => [24], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  return { pool, db: pool.db };
}

(async () => {
  const base = { POOL_CHUNK_BITS: String(CB), POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '44'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_SLICES: '1' };
  const { pool, db } = makePool(base);
  const row = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  const checks = (L) => { const l = row(L.lease), { from } = pool.piece(l); return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
  const lease = async (o, client = 'farm') => { clock += 1; return pool.lease(Object.assign({ addr: A(600), slots: 256 }, o), client); };
  const rep = (L, rate) => ({ lease: L.lease, keys: checks(L), rate });

  // ---- an unproven card asking for a run gets one piece, in the run's form
  const w1 = who();
  let r = await lease({ who: w1, pieces: 8 });
  eq(r[0], 200, 'a run asked for: 200');
  ok(Array.isArray(r[1].leases) && r[1].leases.length === 1, 'an unproven card: a run of one piece (' + JSON.stringify(Object.keys(r[1])) + ')');
  const L0 = r[1].leases[0];
  ok(L0.lease && L0.size === 'piece' && L0.targets.length === 256, 'the run\'s piece is a whole lease answer');
  // proven: a report at 2^18 keys a second -> 30 s of it = 30 pieces, capped at 16
  r = pool.reports({ reports: [rep(L0, Math.pow(2, CB))] }, 'farm', 'bbsearch/0.3.4');
  eq(r[0], 200, 'a run of one report: 200');
  eq(r[1].results.length, 1, 'one result');
  eq(r[1].results[0][0], 200, 'its piece credited');
  eq(r[1].credited, Math.pow(2, CB), 'credited: the piece\'s keys');

  // ---- proven: a full run, every piece a lease of its own
  r = await lease({ who: w1, pieces: 50 });
  eq(r[0], 200, 'a proven card\'s run: 200');
  eq(r[1].leases.length, 16, 'at most PIECES_MAX (16) pieces');
  const ids = new Set(r[1].leases.map((x) => x.lease)), froms = new Set(r[1].leases.map((x) => x.from));
  eq(ids.size, 16, 'sixteen leases');
  eq(froms.size, 16, 'sixteen different pieces');
  ok(r[1].leases.every((x) => row(x.lease).status === 'open'), 'each one open in the database');
  // what it proved limits the run: a slow card's 4 pieces in 30 s
  const w2 = who();
  r = await lease({ who: w2 });
  const Lslow = r[1];
  ok(Lslow.lease && !r[1].leases, 'no `pieces`: the single answer as always');
  eq(pool.report(rep(Lslow, Math.pow(2, CB) * 4 / 30), 'farm', '')[0], 200, 'the slow card credited');
  r = await lease({ who: w2, pieces: 16 });
  eq(r[1].leases.length, 4, 'a slow card: what it proved in 30 s (4)');
  // a run of reports: good, bad, done, missing, not an object
  const run = r[1].leases;
  r = pool.reports({ reports: [rep(run[0], 1e3), { lease: run[1].lease, keys: [], rate: 1e3 }, rep(run[0], 1e3), { lease: 'ff'.repeat(16), keys: [] }, 7] }, 'farm', '');
  eq(r[0], 200, 'a mixed run of reports: 200');
  eq(r[1].results.map((x) => x[0]).join(','), '200,422,409,404,400', 'each answered as its own report, in order');
  eq(r[1].credited, Math.pow(2, CB), 'credited: the one good piece');
  eq(row(run[1].lease).status, 'failed', 'the bad one failed');
  // too many reports, or none
  eq(pool.reports({ reports: [] }, 'farm', '')[0], 400, 'no reports: 400');
  eq(pool.reports({ reports: new Array(17).fill({}) }, 'farm', '')[0], 400, 'over PIECES_MAX reports: 400');
  // the old single report form unchanged through reports()
  eq(pool.reports(rep(run[2], 1e3), 'farm', '')[0], 200, 'a single report through reports(): as always');

  // ---- a run of releases: the pieces held ahead given back in one request
  r = await lease({ who: w1, pieces: 3 });
  const held = r[1].leases.map((x) => x.lease);
  r = pool.releases({ leases: held.concat(['ee'.repeat(16)]) });
  eq(r[0], 200, 'a run of releases: 200');
  eq(r[1].results.map((x) => x[0]).join(','), '200,200,200,404', 'each answered as its own release');
  ok(held.every((id) => row(id).status === 'released'), 'the three released');
  eq(pool.releases({ leases: [] })[0], 400, 'no leases: 400');
  eq(pool.releases({ lease: 'dd'.repeat(16) })[0], 404, 'the single form as always');

  // ---- a slice request ignores `pieces` (a run of slices has its own `slices`)
  r = await lease({ who: who(), size: 'slice', pieces: 8 }, 'cpu');
  eq(r[0], 200, 'a slice asked for with pieces: 200');
  ok(r[1].size === 'slice' && !r[1].leases, 'a slice lease, not a run of pieces');

  // ---- the open limit: a network holding runs past MAX_OPEN keeps going while it earns it
  {
    const { pool: p2, db: db2 } = makePool(Object.assign({}, base, { POOL_MAX_OPEN: '4', POOL_MAX_OPEN_CAP: '4', POOL_CHUNK_BITS: '14' }));
    // #24 in pieces of 2^14: 512 pieces
    const chk = (L) => { const l = db2.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), { from } = p2.piece(l); return JSON.parse(db2.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    const w = who();
    const ask = async (n) => { clock += 1; return p2.lease({ addr: A(601), slots: 256, who: w, pieces: n }, 'net2'); };
    let a = await ask(2);
    eq(a[1].leases.length, 1, 'unproven: one');
    eq(p2.report({ lease: a[1].leases[0].lease, keys: chk(a[1].leases[0]), rate: 1e6 }, 'net2', '')[0], 200, 'credited');
    a = await ask(16);
    eq(a[0], 200, 'proven: a run');
    eq(a[1].leases.length, 5, 'the run stops at MAX_OPEN (4) plus what one credited piece earned (ceil(2*30*1/300) = 1)');
    for (const L of a[1].leases) p2.report({ lease: L.lease, keys: chk(L), rate: 1e6 }, 'net2', '');
    let open = 0;
    for (let i = 0; i < 6; i++) {
      a = await ask(16);
      for (const L of a[1].leases) eq(p2.report({ lease: L.lease, keys: chk(L), rate: 1e6 }, 'net2', '')[0], 200, 'run piece credited');
    }
    const credited = db2.prepare("SELECT COUNT(*) AS n FROM leases WHERE client = 'net2' AND status = 'done'").get().n;
    clock += 11; // provenOf() keeps a network's figures 10 s
    a = await ask(16);
    open = a[1].leases ? a[1].leases.length : 0;
    const earned = Math.ceil(2 * 30 * credited / 300);
    eq(open, Math.min(16, 4 + earned), 'open at once: MAX_OPEN plus what ' + credited + ' credited pieces earned (' + earned + ')');
    // a lease asked for with pieces: 1 has the same allowance; one without `pieces` is held to MAX_OPEN (one of the
    // run credited first: the network is at its allowance)
    p2.report({ lease: a[1].leases[0].lease, keys: chk(a[1].leases[0]), rate: 1e6 }, 'net2', '');
    clock += 1;
    eq((await p2.lease({ addr: A(601), slots: 256, who: w, pieces: 1 }, 'net2'))[0], 200, 'pieces: 1 past MAX_OPEN: earned, 200');
    clock += 1;
    eq((await p2.lease({ addr: A(601), slots: 256, who: w }, 'net2'))[0], 429, 'no `pieces` past MAX_OPEN: 429 as before');
    p2.stop && p2.stop();
  }

  // ---- a Shuffle boundary whose block hash does not come: only the run's first piece waits for it
  {
    const keep = process.env.POOL_SHUFFLE_WAIT_MS;
    process.env.POOL_SHUFFLE_WAIT_MS = '300';
    const box = { tip: 900000 };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pieces-sh-'));
    for (const k of Object.keys(base)) process.env[k] = base[k];
    const p3 = require('../api/pool.js').createPool({
      dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 24, targets: () => [24], solved: () => false, address: (n) => PZ.address(n), tip: () => box.tip,
      // the first boundary's hash comes, a later one's never
      blockHash: (h) => (h <= 900000 ? Promise.resolve(h.toString(16).padStart(64, '0')) : new Promise(() => {})),
    });
    if (keep === undefined) delete process.env.POOL_SHUFFLE_WAIT_MS; else process.env.POOL_SHUFFLE_WAIT_MS = keep;
    const db3 = p3.db, w = who();
    const chk = (L) => { const l = db3.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), { from } = p3.piece(l); return JSON.parse(db3.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    clock += 1;
    let a = await p3.lease({ addr: A(602), slots: 256, who: w }, 'net3');
    eq(a[0], 200, 'a first piece');
    p3.report({ lease: a[1].lease, keys: chk(a[1]), rate: 1e6 }, 'net3', '');
    box.tip = 900000 + 210;
    clock += 1;
    const t0 = process.hrtime.bigint();
    a = await p3.lease({ addr: A(602), slots: 256, who: w, pieces: 16 }, 'net3');
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    eq(a[0], 200, 'a run at a pending boundary: 200');
    eq(a[1].leases.length, 1, 'the run ends after its first piece (the one that waited)');
    ok(ms < 1000, 'one wait only (' + Math.round(ms) + ' ms, the wait 300)');
  }

  // ---- the live speed: a card's run waiting its turn counts as one tab, not one for every two leases
  {
    const { pool: p4, db: db4 } = makePool(Object.assign({}, base, { POOL_CHUNK_BITS: '14' }));
    const chk = (L) => { const l = db4.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), { from } = p4.piece(l); return JSON.parse(db4.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    const w = who();
    clock += 1;
    let a = await p4.lease({ addr: A(603), slots: 256, who: w }, 'net4');
    p4.report({ lease: a[1].lease, keys: chk(a[1]), rate: 1e6 }, 'net4', '');
    clock += 1;
    a = await p4.lease({ addr: A(603), slots: 256, who: w, pieces: 16 }, 'net4');
    eq(a[1].leases.length, 16, 'a run of 16');
    clock += 1;
    const st = p4.stats();
    eq(st.active, 1, 'one card searching, not 8');
    ok(st.speed <= 1e6 + 1, 'its speed: its proven one, not 8 times it (' + st.speed + ')');
    // pinged, the one being searched counts; the rest still one tab at most
    p4.ping({ lease: a[1].leases[0].lease, rate: 1e6 });
    clock += 3;
    eq(p4.stats().active, 1, 'still one card with its piece pinged');
  }

  pool.stop && pool.stop();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
