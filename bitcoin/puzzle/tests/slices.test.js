// Unit tests of the slices in api/pool.js, in-process, no network: a piece cut into 512 slices for slow devices.
// The shape of a slice lease, the order (given back first, then the open split, then a new piece), every way a slice
// goes back (release, run out, silent, a failed report, a redo), credit and recount, a find in a slice and a whole
// lease's find in a split piece, the limit on slices given back, the slice lease rate, folding old slices, the stats.
// A churn of random steps checks the coverage after each one: every slice of every split is in exactly one state.
// Run: node bitcoin/puzzle/tests/slices.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');

// pieces of 2^18 keys, slices of 2^9; #24 has 2^(23 - 18) = 32 pieces, #18 none whole (not sliceable)
const CB = 18, SB = 9, NS = 512;
let clock = 1_800_000_000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
const who = () => crypto.randomBytes(16).toString('hex');

function makePool(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-slices-'));
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  const box = { targets: [24] };
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
    target: () => box.targets[0], targets: () => box.targets, solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  // a kept backup's time, as the monthly backup writes it; the fold it lets run
  const foldAt = (t) => { fs.writeFileSync(path.join(dir, 'fold-ok'), t + '\n'); return pool.fold(); };
  return { pool, box, db: pool.db, dir, foldAt };
}

(async () => {
  const base = { POOL_CHUNK_BITS: String(CB), POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '33'.repeat(32), FOUND_CHECK_SECONDS: '3600' };
  const { pool, box, db, dir, foldAt } = makePool(Object.assign({ POOL_SLICES: '1', POOL_FOLD_BATCH: '2' }, base)); // (folds in several batches)
  const row = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  const checks = (L) => { const l = row(L.lease), { from } = pool.piece(l); return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
  let net = 0;
  const lease = async (o = {}) => { clock += 1; return pool.lease(Object.assign({ addr: A(500), slots: 256, who: o.who || who() }, o.size ? { size: o.size } : {}, o.addr ? { addr: o.addr } : {}), o.client || 'n' + (net++ % 50)); };
  const good = (L, rate = 10) => { clock += 1; return pool.report({ lease: L.lease, keys: checks(L), rate }, 'x', ''); };
  const bad = (L) => { clock += 1; return pool.report({ lease: L.lease, keys: [], rate: 10 }, 'x', ''); };

  // every split's every slice in exactly one state (a slice holding a find's key may be in any), no split piece in
  // retry or held whole, and the counters equal what the leases and folds say
  function cover(tag) {
    const bad = [];
    for (const sp of db.prepare('SELECT * FROM splits').all()) {
      const ls = db.prepare('SELECT sub, subn, status FROM leases WHERE puzzle = ? AND chunk = ? AND sub IS NOT NULL').all(sp.puzzle, sp.chunk);
      const by = new Map();
      // a run of slices (subn) stands for each of its slices
      for (const l of ls) for (let k = l.sub; k < l.sub + (l.subn || 1); k++) { const a = by.get(k) || []; a.push(l.status); by.set(k, a); }
      const sr = new Set(db.prepare('SELECT sub FROM subretry WHERE puzzle = ? AND chunk = ?').all(sp.puzzle, sp.chunk).map((r) => r.sub));
      const sk = new Set(db.prepare('SELECT sub FROM subkeyed WHERE puzzle = ? AND chunk = ?').all(sp.puzzle, sp.chunk).map((r) => r.sub));
      let doneBits = 0;
      for (let s = 0; s < NS; s++) {
        const st = by.get(s) || [], bit = (sp.map[s >> 3] & (1 << (s & 7))) !== 0;
        if (bit) doneBits++;
        const nDone = st.filter((x) => x === 'done').length, nOpen = st.filter((x) => x === 'open').length, found = st.includes('found');
        if (nDone > 1) bad.push(`${sp.chunk}/${s}: credited ${nDone} times`);
        if (nDone === 1 && !bit) bad.push(`${sp.chunk}/${s}: done lease without its bit`);
        if (sk.has(s) && sr.has(s)) bad.push(`${sp.chunk}/${s}: holds a key and waits in subretry`);
        if (sk.has(s) || found) continue;
        const states = (bit ? 1 : 0) + nOpen + (sr.has(s) ? 1 : 0) + (s >= sp.next ? 1 : 0);
        if (states !== 1) bad.push(`${sp.chunk}/${s}: ${states} states (credited ${bit}, open ${nOpen}, subretry ${sr.has(s)}, next ${sp.next})`);
      }
      if (doneBits !== sp.done) bad.push(`${sp.chunk}: done ${sp.done}, bits ${doneBits}`);
      if (db.prepare('SELECT 1 FROM retry WHERE puzzle = ? AND chunk = ?').get(sp.puzzle, sp.chunk)) bad.push(`${sp.chunk}: a split piece in retry`);
      if (db.prepare("SELECT 1 FROM leases WHERE puzzle = ? AND chunk = ? AND sub IS NULL AND status = 'open'").get(sp.puzzle, sp.chunk)) bad.push(`${sp.chunk}: a split piece held whole`);
      if (!db.prepare('SELECT 1 FROM issued WHERE puzzle = ? AND chunk = ?').get(sp.puzzle, sp.chunk)) bad.push(`${sp.chunk}: a split piece not in issued`);
    }
    const t = db.prepare('SELECT COALESCE(SUM(slices), 0) AS s, COALESCE(SUM(chunks), 0) AS c FROM totals').get();
    const ds = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS NOT NULL").get().n + db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM slice_folds').get().n;
    const dc = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS NULL").get().n + db.prepare('SELECT COALESCE(SUM(pieces), 0) AS n FROM slice_folds').get().n;
    if (t.s !== ds) bad.push(`totals.slices ${t.s}, done slices ${ds}`);
    if (t.c !== dc) bad.push(`totals.chunks ${t.c}, done pieces ${dc}`);
    const p = db.prepare('SELECT COALESCE(SUM(slices), 0) AS s, COALESCE(SUM(chunks), 0) AS c FROM players').get();
    if (p.s !== ds || p.c !== dc) bad.push(`players: slices ${p.s}, pieces ${p.c}`);
    const keys = db.prepare('SELECT COALESCE(SUM(keys), 0) AS k FROM totals').get().k;
    if (keys !== dc * 2 ** CB + ds * 2 ** SB) bad.push(`totals.keys ${keys}`);
    if (bad.length) console.log('   ', tag, bad.slice(0, 5));
    return bad.length === 0;
  }

  console.log('shape');
  const L1 = (await lease({ size: 'slice' }))[1];
  ok(L1.lease && L1.size === 'slice' && L1.keys === NS, 'size: slice gives a slice of 2^9 keys, told as such');
  const l1 = row(L1.lease), p1 = pool.piece(l1);
  eq(l1.sub, 0, 'the first slice of a new split is slice 0');
  eq(BigInt(L1.from), (1n << 23n) + BigInt(l1.chunk) * (1n << 18n), 'it starts at its piece\'s start');
  eq(BigInt(L1.to) - BigInt(L1.from), BigInt(NS - 1), 'and ends 2^9 - 1 keys on');
  ok(p1.from === BigInt(L1.from) && p1.to === BigInt(L1.to), 'piece(lease) says the same');
  ok(db.prepare('SELECT 1 FROM issued WHERE puzzle = 24 AND chunk = ?').get(l1.chunk), 'the split piece is in issued');
  eq(l1.checks === null && JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l1.id).checks).length >= 1 && JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l1.id).checks).every((x) => BigInt('0x' + x) < BigInt(NS)), true, 'its check keys lie inside the slice (kept in lease_checks, not in its row)');
  const P1 = (await lease())[1];
  ok(P1.size === 'piece' && P1.keys === 2 ** CB && row(P1.lease).sub === null, 'no size: a whole piece, as before');
  ok(row(P1.lease).chunk !== l1.chunk, 'never the split piece');
  const L2 = (await lease({ size: 'slice' }))[1];
  ok(row(L2.lease).chunk === l1.chunk && row(L2.lease).sub === 1, 'the next slice lease: the same split, slice 1');
  const Lw = (await lease({ size: 'wrong' }))[1];
  eq(Lw.size, 'piece', 'any other size: a piece');
  box.targets = [18];
  const L18 = (await lease({ size: 'slice' }))[1];
  ok(L18.size === 'piece' && L18.puzzle === 18, 'a puzzle whose pieces are not whole (#18): a piece');
  pool.release({ lease: L18.lease });
  box.targets = [24];
  // a fast browser: a whole piece credited proves far more than a piece in 30 min
  const fast = who();
  const Pf = (await lease({ who: fast }))[1];
  clock += 2; eq(pool.report({ lease: Pf.lease, keys: checks(Pf), rate: 1e9 }, 'x', '')[0], 200, 'a fast browser finishes a piece');
  const Lf = (await lease({ who: fast, size: 'slice' }))[1];
  eq(Lf.size, 'piece', 'then asks for a slice: gets a piece (it proved it searches one in 30 min)');
  pool.release({ lease: Lf.lease });
  {
    const off = makePool(Object.assign({}, base, { POOL_SECRET: '44'.repeat(32) }));
    eq((await off.pool.lease({ addr: A(501), slots: 256, who: who(), size: 'slice' }, 'z'))[1].size, 'piece', 'POOL_SLICES unset: a piece, whatever was asked');
    off.pool.stop();
  }
  ok(cover('shape'), 'coverage holds');

  console.log('credit');
  let r = good(L1);
  ok(r[0] === 200 && r[1].credited === NS, 'a slice credited: 2^9 keys');
  let t = db.prepare('SELECT * FROM totals WHERE puzzle = 24').get(), pl = db.prepare('SELECT * FROM players WHERE addr = ?').get(A(500));
  eq(t.slices, 1, 'totals: 1 slice');
  eq(t.chunks, 1, 'totals: whole pieces apart (the fast browser\'s 1)');
  ok(pl.slices === 1 && pl.chunks === 1, 'the searcher: 1 piece and 1 slice');
  let sp = db.prepare('SELECT * FROM splits WHERE chunk = ?').get(l1.chunk);
  ok(sp.done === 1 && (sp.map[0] & 1) === 1, 'the split: 1 done, bit 0 set');
  ok(cover('credit'), 'coverage holds');

  console.log('every way a slice goes back');
  pool.release({ lease: L2.lease });
  ok(db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = 1').get(l1.chunk), 'released: the slice waits in subretry');
  ok(!db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(l1.chunk), 'its piece not in retry');
  const L3 = (await lease({ size: 'slice' }))[1];
  ok(row(L3.lease).chunk === l1.chunk && row(L3.lease).sub === 1, 'the next slice lease takes it first');
  // run out: 90 min + grace
  clock += 90 * 60 + 601; pool.sweep();
  eq(row(L3.lease).status, 'expired', 'run out');
  ok(db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = 1').get(l1.chunk) && !db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(l1.chunk), 'swept: the slice in subretry, not its piece in retry');
  // silent: pinged, then quiet past 300 s
  const L4 = (await lease({ size: 'slice' }))[1];
  pool.ping({ lease: L4.lease, rate: 10 });
  clock += 400; pool.sweep();
  ok(row(L4.lease).status === 'expired' && row(L4.lease).silent === 1, 'gone silent: swept');
  ok(db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = ?').get(l1.chunk, row(L4.lease).sub) && !db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(l1.chunk), 'the slice in subretry, not its piece in retry');
  let threw = false;
  try { pool._test.giveBack({ id: L4.lease, puzzle: 24, chunk: l1.chunk }, 'expired'); } catch (e) { threw = /sub/.test(e.message); }
  ok(threw, 'giveBack of a row read without `sub` throws');
  ok(cover('back'), 'coverage holds');

  console.log('a failed report and the redo');
  {
    const w = who(), mine = [];
    for (let i = 0; i < 3; i++) { const L = (await lease({ size: 'slice', who: w })); mine.push(L[1]); eq(good(L[1])[0], 200, 'slice ' + i + ' credited'); }
    const Lp = (await lease({ who: w }))[1]; eq(good(Lp, 10)[0], 200, 'and a whole piece of the same browser');
    const Lx = (await lease({ size: 'slice', who: w }))[1];
    const before = db.prepare('SELECT * FROM players WHERE addr = ?').get(A(500));
    r = bad(Lx);
    ok(r[0] === 422 && r[1].back === 4, 'a failed report: the browser\'s 4 credited (3 slices, 1 piece) go back');
    ok(mine.every((L) => db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = ?').get(row(L.lease).chunk, row(L.lease).sub)), 'its slices in subretry');
    ok(db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(row(Lp.lease).chunk), 'its piece in retry');
    const after = db.prepare('SELECT * FROM players WHERE addr = ?').get(A(500));
    ok(after.slices === before.slices - 3 && after.chunks === before.chunks - 1 && after.keys === before.keys - 3 * NS - 2 ** CB, 'recount: 3 slices and a piece fewer, keys to match');
    ok(cover('redo'), 'coverage holds');
  }

  console.log('a find in a slice');
  {
    const Lk = (await lease({ size: 'slice' }))[1], lk = row(Lk.lease);
    const key = BigInt(Lk.from) + 7n;
    pool._test.close(lk, key);
    eq(row(Lk.lease).status, 'found', 'the finder\'s lease is found');
    ok(db.prepare('SELECT 1 FROM subkeyed WHERE chunk = ? AND sub = ?').get(lk.chunk, lk.sub), 'its slice never handed out again (subkeyed)');
    const nextSp = db.prepare('SELECT * FROM splits WHERE chunk = ?').get(lk.chunk);
    const Ln = (await lease({ size: 'slice' }))[1];
    ok(row(Ln.lease).chunk === lk.chunk || nextSp.next >= NS, 'the split goes on with its next slice (it does not move on early)');
    pool.release({ lease: Ln.lease });
    // a whole lease's key that lies in the split piece (its piece went back and was cut since)
    const sp0 = db.prepare(`SELECT * FROM splits WHERE next < ${NS} ORDER BY made LIMIT 1`).get();
    const ks = sp0.next + 3, key2 = (1n << 23n) + BigInt(sp0.chunk) * (1n << 18n) + BigInt(ks) * BigInt(NS) + 5n;
    pool._test.close({ id: 'x', puzzle: 24, chunk: '0', sub: null }, key2);
    ok(db.prepare('SELECT 1 FROM subkeyed WHERE chunk = ? AND sub = ?').get(sp0.chunk, ks), 'a whole lease\'s key in a split piece: that slice is subkeyed');
    const got = [];
    for (let i = 0; i < 6; i++) { const L = (await lease({ size: 'slice' }))[1]; got.push(row(L.lease)); }
    ok(!got.some((l) => l.chunk === sp0.chunk && l.sub === ks), 'and is passed over when the split reaches it');
    for (const l of got) pool.release({ lease: l.id });
    ok(cover('find'), 'coverage holds');
    // a find cut off whose slice lease ran out before its piece was closed (finds.js closeCut): closed from the
    // expired lease, its slice out of subretry and never handed out again
    const Le = (await lease({ size: 'slice' }))[1], le = row(Le.lease);
    pool._test.giveBack(le, 'expired');
    ok(db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = ?').get(le.chunk, le.sub), 'a slice lease ran out: its slice in subretry');
    pool._test.close(row(Le.lease), BigInt(Le.from) + 11n);
    ok(row(Le.lease).status === 'found' && !db.prepare('SELECT 1 FROM subretry WHERE chunk = ? AND sub = ?').get(le.chunk, le.sub)
      && db.prepare('SELECT 1 FROM subkeyed WHERE chunk = ? AND sub = ?').get(le.chunk, le.sub), '... closed after it ran out: found, out of subretry, subkeyed');
    const got2 = [];
    for (let i = 0; i < 6; i++) { const L = (await lease({ size: 'slice' }))[1]; got2.push(row(L.lease)); }
    ok(!got2.some((l) => l.chunk === le.chunk && l.sub === le.sub), '... and not handed out again');
    for (const l of got2) pool.release({ lease: l.id });
    ok(cover('find expired'), 'coverage holds');
  }

  console.log('the limit on slices given back (1/32 of a piece each)');
  {
    const addr = A(777);
    let n = 0, refusedAt = 0;
    for (let i = 0; i < 800; i++) {
      clock += 1;
      const L = await pool.lease({ addr, slots: 256, who: who(), size: 'slice' }, 'lim' + (i % 40));
      if (L[0] !== 200) { refusedAt = i; ok(/given back/.test(L[1].error), 'refused for slices given back'); break; }
      pool.release({ lease: L[1].lease }); n++;
    }
    eq(n, 21 * 32, '21 pieces\' worth: 672 slices given back unsearched, the 673rd refused');
    ok(refusedAt === 672, 'at the 673rd');
    ok(Math.abs(pool._test.back('addr', addr) - 21) < 1e-9, 'back() in pieces: 21');
    clock += 86400 + 60;
    ok(cover('limit'), 'coverage holds');
  }

  console.log('the slice lease rate per network');
  {
    let n = 0;
    for (let i = 0; i < 200; i++) {
      const L = await pool.lease({ addr: A(800 + i), slots: 256, who: who(), size: 'slice' }, 'rate1');
      if (L[0] !== 200) { ok(/slow down/.test(L[1].error), 'refused: slow down'); break; }
      pool.release({ lease: L[1].lease }); n++;
    }
    eq(n, 120, '120 slice leases a minute from a network with nothing credited');
    eq((await pool.lease({ addr: A(999), slots: 256, who: who() }, 'rate1'))[0], 200, 'a whole piece still: the slice limit is its own');
    clock += 3600;
  }

  // #24 has 32 pieces only: the churn on #28 (512)
  box.targets = [28];
  console.log('churn: random steps, the coverage after each');
  {
    const rnd = (() => { let x = 12345; return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; }; })();
    const open = [];
    let okAll = true, steps = 0;
    const codes = {};
    for (let i = 0; i < 5000; i++) {
      const u = rnd();
      clock += 1 + Math.floor(rnd() * 5);
      if (u < 0.45 || !open.length) {
        const L = await pool.lease({ addr: A(1000 + Math.floor(rnd() * 20)), slots: 256, who: who(), size: rnd() < 0.85 ? 'slice' : undefined }, 'c' + Math.floor(rnd() * 30));
        codes[L[0] + (L[0] === 200 ? L[1].size : L[1].error.slice(0, 20))] = (codes[L[0] + (L[0] === 200 ? L[1].size : L[1].error.slice(0, 20))] || 0) + 1;
        if (L[0] === 200) open.push(L[1]);
      } else {
        const k = Math.floor(rnd() * open.length), L = open.splice(k, 1)[0], st = row(L.lease).status;
        if (st !== 'open') continue;
        const v = rnd();
        if (v < 0.6) good(L);
        else if (v < 0.63) bad(L);
        else if (v < 0.8) pool.release({ lease: L.lease });
        else if (v < 0.9) { pool.ping({ lease: L.lease, rate: 10 }); open.push(L); }
        else if (v < 0.92) pool._test.close(row(L.lease), BigInt(L.from) + BigInt(Math.floor(rnd() * Number(L.keys))));
        else open.push(L);
      }
      if (rnd() < 0.02) { clock += 400 + Math.floor(rnd() * 6000); pool.sweep(); }
      if (!cover('step ' + i)) { okAll = false; break; }
      steps++;
    }
    console.log('    leases:', JSON.stringify(codes), 'splits', db.prepare('SELECT COUNT(*) AS n, SUM(done) AS d, MAX(next) AS x FROM splits').get());
    ok(okAll, 'coverage held after every one of ' + steps + ' steps');
    // the end: everything given back is searched, the open split finished
    clock += 7 * 3600; pool.sweep();
    let guard = 0;
    const left = () => db.prepare('SELECT COUNT(*) AS n FROM subretry WHERE puzzle = 28').get().n + db.prepare(`SELECT COUNT(*) AS n FROM splits WHERE puzzle = 28 AND next < ${NS}`).get().n;
    while (left() && guard++ < 5000) {
      const L = await pool.lease({ addr: A(2000), slots: 256, who: who(), size: 'slice' }, 'end' + (guard % 100));
      if (L[0] !== 200) { clock += 60; continue; }
      good(L[1]);
    }
    clock += 7 * 3600; pool.sweep();
    while (db.prepare('SELECT COUNT(*) AS n FROM subretry WHERE puzzle = 28').get().n && guard++ < 6000) {
      const L = await pool.lease({ addr: A(2000), slots: 256, who: who(), size: 'slice' }, 'end' + (guard % 100));
      if (L[0] === 200) good(L[1]); else clock += 60;
    }
    ok(cover('end'), 'coverage holds at the end');
    const unfinished = [];
    for (const sp of db.prepare('SELECT * FROM splits WHERE puzzle = 28').all()) {
      const sk = db.prepare('SELECT COUNT(*) AS n FROM subkeyed WHERE puzzle = ? AND chunk = ?').get(sp.puzzle, sp.chunk).n;
      const found = db.prepare("SELECT COUNT(DISTINCT sub) AS n FROM leases WHERE puzzle = ? AND chunk = ? AND status = 'found' AND sub IS NOT NULL AND sub NOT IN (SELECT sub FROM subkeyed WHERE puzzle = ? AND chunk = ?)").get(sp.puzzle, sp.chunk, sp.puzzle, sp.chunk).n;
      if (sp.done + sk + found !== NS) unfinished.push(sp.chunk + ': ' + sp.done + ' + ' + sk + ' + ' + found);
    }
    ok(!unfinished.length, 'every split: each slice credited once or holding a find\'s key (' + db.prepare('SELECT COUNT(*) AS n FROM splits WHERE puzzle = 28').get().n + ' splits of #28)', unfinished.slice(0, 3));
  }

  console.log('credited slices do not buy back pieces given back');
  {
    const addr = A(4000);
    for (let i = 0; i < 64; i++) { const L = (await pool.lease({ addr, slots: 256, who: who(), size: 'slice' }, 'm1-' + (i % 8)))[1]; good(L); }
    let n = 0;
    for (let i = 0; i < 40; i++) {
      clock += 1;
      const L = await pool.lease({ addr, slots: 256, who: who() }, 'm1-' + (i % 8));
      if (L[0] !== 200) { ok(/given back/.test(L[1].error), 'refused for pieces given back'); break; }
      pool.release({ lease: L[1].lease }); n++;
    }
    eq(n, 21, '64 slices credited (1/8 of a piece), then pieces given back: still 21, the 22nd refused');
    clock += 86400 + 60;
  }

  console.log('stats and lists');
  {
    const s = pool.stats();
    ok(s.slices_done === db.prepare('SELECT slices FROM totals WHERE puzzle = 28').get().slices && s.slice_keys === NS, '/api/pool: slices_done, slice_keys');
    ok(s.keys_done === db.prepare('SELECT keys FROM totals WHERE puzzle = 28').get().keys, 'keys_done holds both');
    const top = pool.handle ? null : null; void top;
    const me = pool.me(A(2000))[1];
    ok(me.slices > 0 && me.chunks === 0 && me.rank, 'me: a searcher with slices only is ranked');
    const d = pool.dashStats();
    ok(d.slices && d.slices.done === db.prepare('SELECT SUM(slices) AS n FROM totals').get().n && typeof d.slices.splits_open === 'number', 'dash: slices apart (every puzzle)');
    ok(BigInt(d.keys_done) === BigInt(db.prepare('SELECT SUM(chunks) AS c FROM totals').get().c) * (1n << 18n) + BigInt(db.prepare('SELECT SUM(slices) AS c FROM totals').get().c) * (1n << 9n), 'dash keys_done exact: pieces and slices');
    const per = pool.dashPeriod(clock - 86400);
    ok(per.slices && typeof per.slices.back === 'number', 'dashPeriod: slices apart');
  }

  console.log('a report\'s speed: capped at twice the slice over the time it ran');
  {
    const R = await lease({ size: 'slice', addr: A(3000), client: 'speed' }), L = R[1];
    ok(R[0] === 200, 'a slice lease', R);
    clock += 10;
    pool.report({ lease: L.lease, keys: checks(L), rate: 1e9 }, 'x', '');
    ok(row(L.lease).rate <= 2 * NS / 10 + 1e-9, 'rate ≤ 2·2^9 / 10 s', row(L.lease).rate);
  }

  console.log('folding old slices');
  {
    const tb = db.prepare('SELECT SUM(slices) AS slices, SUM(keys) AS keys FROM totals').get(), pb = db.prepare('SELECT slices, chunks, keys FROM players WHERE addr = ?').get(A(2000));
    const n0 = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS NOT NULL").get().n;
    clock += 31 * 86400;
    pool.prune();
    const done = (w) => db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS ${w}`).get().n, p0 = done('NULL');
    eq(await pool.fold(), 0, 'no backup kept yet: nothing folds');
    for (const t of ['', 'soon', '-1', String(clock + 3600)]) eq(await foldAt(t), 0, `fold-ok "${t}": not a past time, nothing folds`);
    eq(await foldAt(clock - 31 * 86400), 0, 'a backup of a month ago: nothing was 30 days old then');
    eq(done('NOT NULL') + '/' + done('NULL'), n0 + '/' + p0, '... every row still there');
    // a run of slices stands for each of its slices
    const run = A(2051), src = db.prepare("SELECT * FROM leases WHERE status = 'done' AND sub IS NOT NULL LIMIT 1").get();
    db.prepare("INSERT INTO leases (id, puzzle, chunk, sub, subn, addr, issued, done_at, status) VALUES ('run', ?, 'x', 0, 5, ?, ?, ?, 'done')").run(src.puzzle, run, src.issued, src.done_at);
    eq(await foldAt(clock), n0 + p0 + 1, 'the backup kept: every slice (' + n0 + ') and piece (' + p0 + ') older than 30 days folded together');
    const fr = db.prepare('SELECT n, pieces FROM slice_folds WHERE addr = ?').get(run);
    ok(fr && fr.n === 5 && fr.pieces === 0, '... a run of five as five slices', fr);
    db.prepare('DELETE FROM slice_folds WHERE addr = ?').run(run);
    fs.unlinkSync(path.join(dir, 'fold-ok'));
    eq(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS NOT NULL").get().n, 0, 'their rows gone');
    const ta = db.prepare('SELECT SUM(slices) AS slices, SUM(keys) AS keys FROM totals').get(), pa = db.prepare('SELECT slices, chunks, keys FROM players WHERE addr = ?').get(A(2000));
    ok(ta.slices === tb.slices && ta.keys === tb.keys, 'totals the same');
    ok(pa.slices === pb.slices && pa.keys === pb.keys, 'the searcher the same');
    ok(cover('fold'), 'coverage holds (from the splits\' bits)');
    // a redo after the fold recounts from leases and folds
    const w = who(), Ls = (await lease({ size: 'slice', who: w, addr: A(2000) }))[1];
    good(Ls);
    const Lb = (await lease({ size: 'slice', who: w, addr: A(2000) }))[1];
    bad(Lb);
    const pc = db.prepare('SELECT slices, keys FROM players WHERE addr = ?').get(A(2000));
    ok(pc.slices === pb.slices && pc.keys === pb.keys, 'a redo after the fold: the folded slices stay credited, the new one taken back');
    ok(cover('fold redo'), 'coverage holds');
    const Ln = (await lease({ size: 'slice' }))[1];
    ok(!db.prepare("SELECT 1 FROM leases WHERE id = ? AND sub IN (SELECT sub FROM leases l2 WHERE l2.chunk = leases.chunk AND l2.status = 'done')").get(Ln.lease), 'no credited slice handed out again after the fold');
  }

  console.log('folding old whole pieces');
  {
    const addr = A(2050), w = who(), P = [];
    const pl = () => db.prepare('SELECT slices, chunks, keys, first, joined FROM players WHERE addr = ?').get(addr);
    const doneRows = (a) => db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND sub IS NULL AND addr = ?").get(a).n;
    for (let i = 0; i < 5; i++) { clock += 61; const L = (await lease({ who: w, addr }))[1]; clock += 2; good(L); P.push(L); }
    const pb = pl(), tb = db.prepare('SELECT SUM(chunks) AS chunks, SUM(keys) AS keys FROM totals').get();
    const pzb = db.prepare('SELECT puzzle, chunks, keys FROM puzzle_players WHERE addr = ? ORDER BY puzzle').all(addr);
    eq(pb.chunks, 5, 'five whole pieces credited');
    const s0 = row(P[0].lease); db.prepare('INSERT INTO suspects (puzzle, chunk, lease, done_at, flagged_at) VALUES (?, ?, ?, ?, ?)').run(s0.puzzle, s0.chunk, s0.id, s0.done_at, clock);
    clock += 29 * 86400;
    await foldAt(clock);
    eq(doneRows(addr), 5, 'at 29 days: none folded (a redo may still reach them)');
    clock += 2 * 86400;
    clock += 61; const Lnew = (await lease({ who: w, addr }))[1]; clock += 2; good(Lnew);
    await pool.fold();
    eq(doneRows(addr), 6, 'at 31 days, no newer backup: still none (the same one never folds twice)');
    // cut short by a stop, it must go on: the backup is marked done only with the last row
    const due = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND done_at < ? AND sub IS NULL AND id <> ?"), mark = db.prepare("SELECT v FROM meta WHERE k = 'folded'");
    let over = false, early = 0, turns = 0;
    const p = foldAt(clock).then((x) => { over = true; return x; });
    while (!over) { if (due.get(clock - 30 * 86400, s0.id).n) { turns++; if (mark.get().v === String(clock)) early++; } await new Promise((r) => setImmediate(r)); }
    ok(turns >= 2 && early === 0, 'the backup is not marked done while rows are left (' + turns + ' turns)');
    const n = await p;
    ok(n >= 4, 'at 31 days: folded (' + n + ')');
    ok(doneRows(addr) === 2 && row(P[0].lease) && row(Lnew.lease), 'left: the piece on the suspects list and the new one');
    const f = db.prepare('SELECT SUM(pieces) AS p, SUM(n) AS n FROM slice_folds WHERE addr = ?').get(addr);
    ok(f.p === 4 && !f.n, 'the fold holds the four, no slices', f);
    eq(await foldAt(clock + 1), 0, 'a second run finds nothing');
    const ta = db.prepare('SELECT SUM(chunks) AS chunks, SUM(keys) AS keys FROM totals').get();
    ok(ta.chunks === tb.chunks + 1, 'totals untouched by the fold');
    // a failed report takes back the new one only and recounts from rows and folds.
    clock += 61; const Lb = (await lease({ who: w, addr }))[1]; clock += 2; bad(Lb);
    const pa = pl();
    ok(pa.chunks === pb.chunks && pa.keys === pb.keys && pa.first === pb.first && pa.joined === pb.joined, 'a redo after the fold: the folded pieces stay credited, dates too', { pa, pb });
    eq(JSON.stringify(db.prepare('SELECT puzzle, chunks, keys FROM puzzle_players WHERE addr = ? ORDER BY puzzle').all(addr)), JSON.stringify(pzb), '... per puzzle too (the payout shares)');
    const gone = P.slice(1).map((L) => L.lease);
    ok(gone.every((id) => !row(id)), 'the folded rows are gone');
    ok(P.every((L) => db.prepare('SELECT 1 FROM issued WHERE puzzle = ? AND chunk = ?').get(s0.puzzle, String((BigInt(L.from) - (1n << BigInt(L.puzzle - 1))) / (BigInt(L.to) - BigInt(L.from) + 1n)))), 'their coverage stays in `issued`');
  }

  console.log('a run of slices: as many as asked, at most what the browser proved in 15 min, one row for them all');
  {
    const P2 = makePool(Object.assign({ POOL_SLICES: '1' }, base)), p2 = P2.pool, d2 = P2.db;
    const row2 = (id) => d2.prepare('SELECT * FROM leases WHERE id = ?').get(id);
    const checks2 = (L) => { const l = row2(L.lease), { from } = p2.piece(l); return JSON.parse(d2.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    const W = who(), ad = A(3000), l2 = async (o) => { clock += 1; return p2.lease(Object.assign({ addr: ad, slots: 256, size: 'slice', who: W }, o || {}), 'cpu-net'); };
    const tot = () => d2.prepare('SELECT COALESCE(SUM(slices), 0) AS s, COALESCE(SUM(keys), 0) AS k FROM totals').get();
    // unproven: one slice, whatever it asks
    const L1 = (await l2({ slices: 64 }))[1];
    ok(L1.size === 'slice' && L1.slices === 1 && L1.keys === NS && row2(L1.lease).subn === null, 'a browser that proved nothing: one slice though it asks for 64');
    clock += 60; eq(p2.report({ lease: L1.lease, keys: checks2(L1), rate: 10 }, 'x', '')[0], 200, 'searched in 60 s (~10 keys/s here): credited');
    // proved 10 keys/s: 10 * 900 / 512 = 17 slices
    const L2 = (await l2({ slices: 64 }))[1], r2 = row2(L2.lease);
    eq(L2.slices, 17, 'then a run of 17 slices (what it proved, 10 keys/s, searches in 15 min), not the 64 asked');
    ok(L2.keys === 17 * NS && BigInt(L2.to) - BigInt(L2.from) + 1n === BigInt(17 * NS) && r2.subn === 17 && r2.sub === 1, '... 17 slices in a row (from slice 1), their keys, one lease row');
    const L3 = (await l2({ slices: 4 }))[1];
    ok(L3.slices === 4 && row2(L3.lease).sub === 18, 'asking for 4: 4, right after the run before');
    const t0 = tot();
    clock += 60; eq(p2.report({ lease: L2.lease, keys: checks2(L2), rate: 10 }, 'x', '')[0], 200, 'the run reported: credited');
    const t1 = tot(), pl = d2.prepare('SELECT slices, keys FROM players WHERE addr = ?').get(ad), sp = d2.prepare('SELECT done, map FROM splits').get();
    ok(t1.s - t0.s === 17 && t1.k - t0.k === 17 * NS && pl.slices === 18 && sp.done === 18, 'credited as 17 slices: the totals, the searcher (18 in all) and the split\'s count');
    const rec = await new Promise((res) => p2.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('http://x/api/pool/recent'), (_, code, body) => res(body)));
    const run = rec.events.find((e) => e.kind === 'run'), one = rec.events.find((e) => e.kind === 'slices');
    ok(run && run.n === 17 && run.keys === 17 * NS && run.addr === ad && run.rate > 0 && one && one.n === 1, 'the Live list: the run an event of its own (17 slices, its speed), the single slice in its hour\'s row');
    // given back: each of its slices back alone, counted as 4 in the limit on slices given back
    const us0 = d2.prepare("SELECT COALESCE(SUM(us), 0) AS n FROM back_counts WHERE col = 'addr'").get().n;
    p2.release({ lease: L3.lease });
    ok(d2.prepare('SELECT COUNT(*) AS n FROM subretry').get().n === 4 && d2.prepare("SELECT COALESCE(SUM(us), 0) AS n FROM back_counts WHERE col = 'addr'").get().n - us0 === 4, 'a run given back: its 4 slices back one by one, counted as 4 given back');
    const R = (await p2.lease({ addr: A(3001), slots: 256, size: 'slice', who: who(), slices: 64 }, 'other'))[1];
    ok(R.slices === 1 && row2(R.lease).sub >= 18 && row2(R.lease).sub < 22, 'a given-back slice comes back alone (another browser, unproven)');
    // a failed report of the browser: its runs taken back, slice by slice
    const L4 = (await l2({ slices: 64 }))[1];
    clock += 5; eq(p2.report({ lease: L4.lease, keys: [], rate: 10 }, 'x', '')[0], 422, 'a failed report');
    const t2 = tot(), pl2 = d2.prepare('SELECT slices FROM players WHERE addr = ?').get(ad);
    ok(t2.s === t1.s - 18 && !pl2 || (pl2 && pl2.slices === 0), 'its credited run and slice taken back (' + (t1.s - t2.s) + ' slices)');
    ok(d2.prepare('SELECT done FROM splits').get().done === 0 && d2.prepare('SELECT COUNT(*) AS n FROM subretry').get().n >= 17 + 1, '... the split\'s bits cleared, the slices back to search again');
    // a board (no `slices`): one, as before
    const B = (await p2.lease({ addr: A(3002), slots: 256, size: 'slice', who: who() }, 'board'))[1];
    ok(B.slices === 1, 'a lease that asks no number (a board): one slice');
    p2.stop();
  }

  pool.stop();
  done();
})();
