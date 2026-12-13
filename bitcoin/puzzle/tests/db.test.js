// Unit tests of pool.db's storage (api/pool.js, api/db.js), in-process, no network: a lease's check keys live in
// lease_checks only while the lease is open (every way out of `open` drops the row, a report is still checked
// against them), a database from the build that kept them in the lease rows is moved over at the start (again and
// again without harm), its file rewritten small once, and api/db.js: what the file holds, a copy taken while the
// pool runs, a vacuum only with the pool stopped. Run: node bitcoin/puzzle/tests/db.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');

// pieces of 2^16 keys: #24 has 128, #25 256
let clock = 1_800_000_000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
const token = () => crypto.randomBytes(16).toString('hex');
const DBJS = path.join(__dirname, '..', 'api', 'db.js');
const BASE = { POOL_CHUNK_BITS: '16', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '44'.repeat(32), FOUND_CHECK_SECONDS: '3600' };

// a pool on `dir` (a new one without); box.solved: the radar's solved puzzles; box.log: what it printed at its start
function makePool(dir, env = {}) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-db-'));
  const all = Object.assign({}, BASE, env), keep = {};
  for (const k of Object.keys(all)) { keep[k] = process.env[k]; process.env[k] = all[k]; }
  const box = { targets: [24, 25], solved: new Set(), log: [] };
  const out = console.log, err = console.error;
  console.log = console.error = (...a) => box.log.push(a.join(' '));
  let pool;
  try {
    pool = require('../api/pool.js').createPool({
      dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
      target: () => box.targets[0], targets: () => box.targets, solved: (n) => box.solved.has(n), address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
  } finally {
    console.log = out; console.error = err;
    for (const k of Object.keys(all)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  }
  return { pool, box, db: pool.db, dir };
}
const stop = (p) => { p.pool.stop(); p.db.close(); };

(async () => {
  let P = makePool();
  let { pool, db } = P;
  const row = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  const kept = (id) => db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(id);
  const keys = (L) => JSON.parse(kept(L.lease).checks).map((x) => '0x' + (BigInt(L.from) + BigInt('0x' + x)).toString(16));
  let net = 0;
  const lease = async (o = {}) => { clock += 2; const r = await pool.lease(Object.assign({ addr: A(7), slots: 256 }, o), o.client || 'n' + (net++ % 40)); if (r[0] !== 200) throw new Error('lease: ' + JSON.stringify(r)); return r[1]; };
  // the rule: lease_checks holds exactly the open leases, and no lease row holds check keys
  const ids = (sql) => db.prepare(sql).all().map((r) => r.id).sort().join();
  const sound = () => ids('SELECT id FROM lease_checks') === ids("SELECT id FROM leases WHERE status = 'open'") && db.prepare('SELECT COUNT(*) AS n FROM leases WHERE checks IS NOT NULL').get().n === 0;
  const inRetry = (l) => !!db.prepare('SELECT 1 FROM retry WHERE puzzle = ? AND chunk = ?').get(l.puzzle, l.chunk);

  console.log('a lease: its check keys in lease_checks, not in its row');
  const L1 = await lease();
  const c1 = kept(L1.lease);
  ok(!!c1 && row(L1.lease).checks === null, 'the row of `leases` holds none; lease_checks has the lease\'s row');
  const off = JSON.parse(c1.checks);
  ok(off.length >= 1 && off.length <= 254 && off.every((x) => /^[0-9a-f]+$/.test(x) && BigInt('0x' + x) < 65536n) && new Set(off).size === off.length, `${off.length} offsets inside the piece, each once`);
  ok(keys(L1).every((k) => L1.targets.includes(S.hash160OfKey(BigInt(k)))), 'each is one of the targets the page got (a check key\'s hash)');
  ok(sound(), 'lease_checks holds exactly the open leases');

  console.log('a report is checked against them');
  {
    const k = keys(L1);
    const La = await lease({ who: token() }), ka = keys(La);
    clock += 5;
    const miss = pool.report({ lease: La.lease, keys: ka.slice(1), rate: 1e6 }, 'x', '');
    ok(miss[0] === 422 && row(La.lease).status === 'failed' && !kept(La.lease) && inRetry(row(La.lease)), 'one check key missing: 422, failed, the piece back in retry, its lease_checks row gone', miss);
    const Lb = await lease();
    clock += 5;
    const other = pool.report({ lease: Lb.lease, keys: k, rate: 1e6 }, 'x', '');
    ok(other[0] === 422 && !kept(Lb.lease), 'another lease\'s check keys: 422, its row gone', other);
    clock += 5;
    const good = pool.report({ lease: L1.lease, keys: k.concat(['0x' + (BigInt(L1.from) + 3n).toString(16)]), rate: 1e6 }, 'x', '');
    const l = row(L1.lease);
    ok(good[0] === 200 && good[1].credited === 65536 && l.status === 'done' && l.checks === null && !kept(L1.lease), 'every check key (and one more): credited, done, its row gone', good);
    eq(pool.report({ lease: L1.lease, keys: k, rate: 1e6 }, 'x', '')[0], 409, 'the same report again: 409, the lease is done');
    ok(sound(), 'lease_checks holds exactly the open leases');
  }

  console.log('every other way out of `open` drops the row');
  {
    const Lr = await lease();
    eq(pool.release({ lease: Lr.lease })[0], 200, 'released');
    ok(row(Lr.lease).status === 'released' && !kept(Lr.lease), '... its row gone');

    const Le = await lease(), Ls = await lease(), Li = await lease();
    clock += 10; pool.ping({ lease: Ls.lease, rate: 1e6 }); pool.ping({ lease: Li.lease, idle: true });
    clock += 400; pool.sweep();
    ok(row(Ls.lease).status === 'expired' && row(Ls.lease).silent === 1 && !kept(Ls.lease), 'pinged, then silent for 6 minutes: expired, its row gone');
    ok(row(Le.lease).status === 'open' && !!kept(Le.lease) && row(Li.lease).status === 'open' && !!kept(Li.lease), 'a lease not yet run out and an idle one: open, their rows kept');
    clock += 90 * 60 + 700; pool.sweep();
    ok(row(Le.lease).status === 'expired' && !kept(Le.lease) && row(Li.lease).status === 'expired' && !kept(Li.lease), 'past their end and grace: expired, their rows gone');

    // a redo: two pieces credited to a browser, then its failed report
    const w = token();
    const d = [];
    for (let i = 0; i < 2; i++) { const L = await lease({ who: w, client: 'redo' }); clock += 5; d.push(L); eq(pool.report({ lease: L.lease, keys: keys(L), rate: 1e6 }, 'redo', '')[0], 200, 'a browser\'s piece ' + (i + 1) + ' credited'); }
    const Lf = await lease({ who: w, client: 'redo' });
    clock += 5;
    const bad = pool.report({ lease: Lf.lease, keys: [], rate: 1e6 }, 'redo', '');
    ok(bad[0] === 422 && bad[1].back === 2 && d.every((L) => row(L.lease).status === 'redo' && inRetry(row(L.lease))) && row(Lf.lease).status === 'failed', 'its failed report: 422, its two credited pieces sent back for a redo', bad);
    ok(!kept(Lf.lease) && d.every((L) => !kept(L.lease)) && sound(), '... no row of any of the three');
    const Ln = await lease({ who: w, client: 'redo' });
    clock += 5;
    eq(pool.report({ lease: Ln.lease, keys: keys(Ln), rate: 1e6 }, 'redo', '')[0], 200, 'the browser\'s next piece (one handed out again): credited with its own check keys');

    // a find closes its lease's piece; one from a lease that ran out too
    const Lx = await lease();
    pool._test.close(row(Lx.lease), null);
    ok(row(Lx.lease).status === 'found' && !kept(Lx.lease), 'a find\'s lease: found, its row gone');
    pool._test.close(row(Le.lease), null);
    ok(row(Le.lease).status === 'found' && sound(), 'a find from a lease that had run out: found, nothing left behind');

    // a solved puzzle: the lease stays open (marked over) until it ends, and so does its row
    const Lo = await lease();
    P.box.solved.add(24);
    const ov = pool.report({ lease: Lo.lease, keys: keys(Lo), rate: 1e6 }, 'x', '');
    ok(ov[0] === 410 && row(Lo.lease).status === 'open' && row(Lo.lease).over === 1 && !!kept(Lo.lease), 'a report for a solved puzzle: 410, the lease open and marked over, its row still there', ov);
    eq(pool.release({ lease: Lo.lease })[0], 200, '... released');
    ok(!kept(Lo.lease) && sound(), '... its row gone');
    P.box.solved.delete(24);

    // a lease deleted, by prune or by hand
    const Ld = await lease();
    db.prepare('DELETE FROM leases WHERE id = ?').run(Ld.lease);
    ok(!kept(Ld.lease), 'a lease row deleted: its lease_checks row goes with it (the trigger)');
    const Lp = await lease();
    pool.release({ lease: Lp.lease });
    clock += 31 * 86400;
    const pr = pool.prune();
    ok(pr.leases >= 5 && !row(Lp.lease) && sound(), `a month on, prune drops the ${pr.leases} pieces given back, run out or failed: nothing left behind`);
    ok(row(L1.lease).status === 'done', 'the credited piece stays');
  }

  console.log('a slice lease: the same, on every way out');
  {
    const sl = makePool(null, { POOL_SLICES: '1' });
    const sk = (L) => JSON.parse(sl.db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(L.lease).checks).map((x) => '0x' + (BigInt(L.from) + BigInt('0x' + x)).toString(16));
    const has = (L) => !!sl.db.prepare('SELECT 1 FROM lease_checks WHERE id = ?').get(L.lease), srow = (L) => sl.db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease);
    const take = async (w) => { clock += 2; const r = await sl.pool.lease({ addr: A(8), slots: 256, size: 'slice', who: w }, 's'); if (r[0] !== 200 || r[1].size !== 'slice') throw new Error('slice lease: ' + JSON.stringify(r)); return r[1]; };
    const w = token();
    const S1 = await take(w), S2 = await take(w), S3 = await take(w), S4 = await take(w);
    const o1 = JSON.parse(sl.db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(S1.lease).checks);
    ok(srow(S1).sub !== null && srow(S1).checks === null && o1.length >= 1 && o1.every((x) => BigInt('0x' + x) < BigInt(S1.keys)), `a slice lease's check keys (${o1.length}, inside its ${S1.keys} keys) are in lease_checks, not in its row`);
    clock += 5;
    ok(sl.pool.report({ lease: S1.lease, keys: sk(S1), rate: 10 }, 's', '')[0] === 200 && srow(S1).status === 'done' && !has(S1), 'credited: its row gone');
    ok(sl.pool.release({ lease: S2.lease })[0] === 200 && !has(S2), 'released: gone');
    const bad = sl.pool.report({ lease: S3.lease, keys: [], rate: 10 }, 's', '');
    ok(bad[0] === 422 && srow(S3).status === 'failed' && !has(S3) && srow(S1).status === 'redo', 'a failed report: gone, the credited slice sent back for a redo', bad);
    clock += 90 * 60 + 700; sl.pool.sweep();
    ok(srow(S4).status === 'expired' && !has(S4) && sl.db.prepare('SELECT COUNT(*) AS n FROM lease_checks').get().n === 0, 'run out: gone; lease_checks is empty');
    stop(sl);
  }

  console.log('the sweep that sets right what the triggers could not');
  {
    eq(JSON.stringify(pool._test.checksSweep()), '{"rows":0,"leases":0}', 'nothing to do after all of the above');
    const Lb = await lease(), Lc = await lease(), Lk = await lease();
    const kb = keys(Lb), before = db.prepare('SELECT chunks FROM totals WHERE puzzle = 24').get().chunks;
    db.prepare('DELETE FROM lease_checks WHERE id IN (?, ?)').run(Lb.lease, Lc.lease); // by hand: an open lease with no check keys
    clock += 5;
    const r = pool.report({ lease: Lb.lease, keys: kb, rate: 1e6 }, 'x', '');
    ok(r[0] === 410 && /expired/.test(r[1].error) && row(Lb.lease).status === 'expired' && inRetry(row(Lb.lease)), 'an open lease without check keys, reported: 410 "the lease expired", the piece back in retry', r);
    eq(db.prepare('SELECT chunks FROM totals WHERE puzzle = 24').get().chunks, before, '... no credit (a report cannot be checked against nothing)');
    db.prepare("INSERT INTO lease_checks (id, checks) VALUES ('feed', '[\"1\"]'), (?, '[\"1\"]')").run(L1.lease); // rows of no lease and of a done one
    const out = console.error, said = [];
    console.error = (...a) => said.push(a.join(' '));
    const sw = pool._test.checksSweep();
    console.error = out;
    ok(sw.rows === 2 && sw.leases === 1 && row(Lc.lease).status === 'expired' && inRetry(row(Lc.lease)) && !kept('feed') && !kept(L1.lease), 'the sweep: the two rows without an open lease dropped, the other bare lease given back', sw);
    ok(said.length === 1 && /lease_checks set right: 2 rows .* 1 open leases/.test(said[0]), '... and said in the log', said);
    ok(row(Lk.lease).status === 'open' && !!kept(Lk.lease) && sound(), 'a sound open lease is left alone');
    clock += 5;
    eq(pool.report({ lease: Lk.lease, keys: keys(Lk), rate: 1e6 }, 'x', '')[0], 200, '... and credited as ever');
  }

  // ---------- a database from the build before: the check keys in the lease rows ----------
  // made from this one's: the open leases' check keys put back into their rows, a given-back row with its own (that
  // build kept them until pruned), and no lease_checks, triggers or index
  const toOld = (dir, more) => {
    const raw = new DatabaseSync(path.join(dir, 'pool.db'));
    raw.exec(`UPDATE leases SET checks = (SELECT checks FROM lease_checks c WHERE c.id = leases.id) WHERE status = 'open';
      DROP TRIGGER leases_checks_upd; DROP TRIGGER leases_checks_del; DROP INDEX leases_checks_old; DROP TABLE lease_checks; DELETE FROM meta WHERE k = 'vacuum';`);
    if (more) more(raw);
    raw.close();
  };
  console.log('a database from the build before: moved over at the start');
  {
    const open = [];
    for (let i = 0; i < 6; i++) open.push(await lease({ who: token() }));
    const want = new Map(open.map((L) => [L.lease, keys(L)]));
    const Lg = await lease();
    pool.release({ lease: Lg.lease });
    const counts = () => JSON.stringify(db.prepare('SELECT status, COUNT(*) AS n FROM leases GROUP BY status ORDER BY status').all());
    const was = counts(), players = JSON.stringify(db.prepare('SELECT addr, chunks, keys FROM players ORDER BY addr').all());
    stop(P);
    toOld(P.dir, (raw) => raw.prepare('UPDATE leases SET checks = ? WHERE id = ?').run('["a","b"]', Lg.lease));
    {
      const raw = new DatabaseSync(path.join(P.dir, 'pool.db'), { readOnly: true });
      ok(raw.prepare('SELECT COUNT(*) AS n FROM leases WHERE checks IS NOT NULL').get().n === 7 && !raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'lease_checks'").get(), 'the old layout: 6 open leases and one given back hold their check keys, no lease_checks');
      raw.close();
    }
    P = makePool(P.dir); ({ pool, db } = P);
    ok(P.box.log.some((l) => /6 open leases' moved to lease_checks, 7 rows cleared/.test(l)), 'the start says: 6 open leases\' moved, 7 rows cleared', P.box.log);
    ok(sound() && counts() === was && JSON.stringify(db.prepare('SELECT addr, chunks, keys FROM players ORDER BY addr').all()) === players, 'lease_checks holds exactly the open leases, no row holds check keys, the leases and the searchers as they were');
    ok(open.every((L) => JSON.stringify(keys(L)) === JSON.stringify(want.get(L.lease))), 'each open lease has the check keys it was given');
    eq(db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v, 'no need', 'a small file is not rewritten (meta vacuum: no need)');
    clock += 5;
    eq(pool.report({ lease: open[0].lease, keys: want.get(open[0].lease), rate: 1e6 }, 'x', '')[0], 200, 'a lease from before, reported with its check keys: credited');
    const short = pool.report({ lease: open[1].lease, keys: want.get(open[1].lease).slice(0, -1), rate: 1e6 }, 'x', '');
    ok(short[0] === 422, '... one reported with a check key missing: 422', short);

    // again and again: nothing more to do
    stop(P);
    P = makePool(P.dir); ({ pool, db } = P);
    ok(!P.box.log.some((l) => /moved to lease_checks|lease_checks set right|rewrit/.test(l)) && sound(), 'the next start moves nothing, sets nothing right, rewrites nothing', P.box.log);
    ok(open.slice(2).every((L) => JSON.stringify(keys(L)) === JSON.stringify(want.get(L.lease))), 'the open leases\' check keys untouched');
    eq(pool.report({ lease: open[2].lease, keys: want.get(open[2].lease), rate: 1e6 }, 'x', '')[0], 200, '... credited');

    // rows written the old way in between (the move itself is one transaction: it cannot stop halfway). One whose
    // lease_checks row is there already (kept, the lease row's cleared) and one with its check keys in its row only
    stop(P);
    {
      const raw = new DatabaseSync(path.join(P.dir, 'pool.db'));
      raw.prepare('UPDATE leases SET checks = (SELECT checks FROM lease_checks c WHERE c.id = leases.id) WHERE id = ?').run(open[3].lease);
      raw.prepare('UPDATE leases SET checks = (SELECT checks FROM lease_checks c WHERE c.id = leases.id) WHERE id = ?').run(open[4].lease);
      raw.prepare('DELETE FROM lease_checks WHERE id = ?').run(open[4].lease);
      raw.close();
    }
    P = makePool(P.dir); ({ pool, db } = P);
    ok(P.box.log.some((l) => /1 open leases' moved to lease_checks, 2 rows cleared/.test(l)) && sound(), 'rows written the old way in between (one moved already, one not): set right at the start', P.box.log);
    for (const i of [3, 4]) eq(pool.report({ lease: open[i].lease, keys: want.get(open[i].lease), rate: 1e6 }, 'x', '')[0], 200, 'lease ' + i + ' credited with the check keys it was given');
  }

  // ---------- the file rewritten small ----------
  // done pieces written as the build before wrote them: ~2 KB of check keys at the insert, cut out at the report
  const oldPieces = (dir, n) => {
    const raw = new DatabaseSync(path.join(dir, 'pool.db'));
    const ins = raw.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, expires, checks, status, who, issued_ms) VALUES (?, 25, ?, ?, 'old', ?, ?, ?, 'open', 'w', ?)");
    const fin = raw.prepare("UPDATE leases SET status = 'done', done_at = ?, done_ms = ?, rate = 1e9, checks = NULL WHERE id = ?");
    const ck = JSON.stringify(Array.from({ length: 192 }, (_, i) => (0x100000000 + i * 7919).toString(16)));
    raw.exec('BEGIN');
    // 50 open at a time, as leases are: a row is cut down only after the rows that came after it took the next pages
    const q = [];
    for (let i = 0; i < n + 50; i++) {
      const t = clock - 86400 + i;
      if (i < n) { const id = crypto.randomBytes(16).toString('hex'); ins.run(id, String(1000000 + i), A(9), t, t + 5400, ck, t * 1000); q.push(id); }
      if (i >= 50) fin.run(t, t * 1000, q.shift());
    }
    raw.exec('COMMIT'); raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    raw.close();
  };
  const fileSize = (dir) => fs.statSync(path.join(dir, 'pool.db')).size;
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', DBJS, ...args], { encoding: 'utf8' });
  console.log('the file of a database from before, rewritten once at the start');
  {
    const open = [await lease(), await lease()], want = new Map(open.map((L) => [L.lease, keys(L)]));
    stop(P);
    toOld(P.dir);
    oldPieces(P.dir, 3000);
    const big = fileSize(P.dir);
    ok(big > 6e6, `3000 pieces written the old way: a file of ${(big / 1048576).toFixed(1)} MB`);

    // POOL_DB_VACUUM_MB=0: moved, never rewritten at a start
    P = makePool(P.dir, { POOL_DB_VACUUM_MB: '0' }); ({ pool, db } = P);
    ok(sound() && pool._test.compacted === null && db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v === 'due' && P.box.log.some((l) => /POOL_DB_VACUUM_MB=0: left as it is/.test(l)), 'POOL_DB_VACUUM_MB=0: the check keys moved, the file left as it is and said so (meta vacuum: due)');
    const leasesWas = JSON.stringify(db.prepare('SELECT id, status, addr, done_at FROM leases ORDER BY id').all());

    // api/db.js while the pool has the database open
    const st = run(P.dir);
    ok(st.status === 0 && /pool\.db: [\d.]+ MB in the file/.test(st.stdout) && /leases\s+table/.test(st.stdout) && new RegExp('check keys kept \\(lease_checks\\): ' + db.prepare('SELECT COUNT(*) AS n FROM lease_checks').get().n + ' rows; of a lease no longer open 0, open leases without 0, lease rows still holding theirs the old way 0').test(st.stdout), 'node api/db.js <dir>: the sizes, each table and index, lease_checks sound', st.stdout + st.stderr);
    const fill = Number((/^leases\s+table\s+[\d.]+\s+\d+\s+(\d+)/m.exec(st.stdout) || [])[1]);
    ok(fill > 0 && fill < 25, `... the lease rows' pages are ${fill}% full`);
    const vr = run(P.dir, 'vacuum');
    ok(vr.status === 1 && /another process has the database open/.test(vr.stderr) && fileSize(P.dir) >= big, 'node api/db.js <dir> vacuum with the pool running: refused, nothing touched', vr.stderr);
    const copy = path.join(P.dir, 'copy.db');
    const L2 = await lease(); // a write between: the copy is of one moment all the same
    const bk = run(P.dir, 'backup', copy);
    ok(bk.status === 0 && fs.existsSync(copy) && !fs.existsSync(copy + '.part') && (fs.statSync(copy).mode & 0o077) === 0, 'node api/db.js <dir> backup <file> with the pool running: a copy, for its owner only', bk.stdout + bk.stderr);
    {
      const c = new DatabaseSync(copy, { readOnly: true });
      ok(c.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' && JSON.stringify(c.prepare('SELECT id, status, addr, done_at FROM leases ORDER BY id').all()) === JSON.stringify(db.prepare('SELECT id, status, addr, done_at FROM leases ORDER BY id').all())
        && JSON.stringify(c.prepare('SELECT id, checks FROM lease_checks ORDER BY id').all()) === JSON.stringify(db.prepare('SELECT id, checks FROM lease_checks ORDER BY id').all()) && !!c.prepare('SELECT 1 FROM lease_checks WHERE id = ?').get(L2.lease), 'the copy is whole: every lease, the open ones\' check keys');
      c.close();
      ok(fs.statSync(copy).size * 3 < big, `... and compact (${(fs.statSync(copy).size / 1048576).toFixed(1)} MB)`);
    }
    eq(run(P.dir, 'backup', copy).status, 0, 'a second backup over the first: replaced');
    eq(run(P.dir, 'backup').status, 1, 'backup with no file: refused');
    pool.release({ lease: L2.lease });
    fs.rmSync(copy);

    // no room in the data directory for the rewrite: the start goes on, says so, and the next one tries again
    stop(P);
    {
      const DBM = require('../api/db.js'), freeIn = DBM.freeIn, sizes = DBM.sizes;
      DBM.freeIn = () => 100 * 1048576; // under 2.5 x the data + 128 MB, whatever the data
      P = makePool(P.dir, { POOL_DB_VACUUM_MB: '1' }); ({ pool, db } = P);
      DBM.freeIn = freeIn;
      ok(pool._test.compacted === null && fileSize(P.dir) >= big && db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v === 'due' && P.box.log.some((l) => /100 MB free in its directory is too little to rewrite it \(\d+ MB\): left as it is, tried again at the next start/.test(l)) && sound(),
        '100 MB free in the data directory: not rewritten, said so, still due; the pool runs', P.box.log);
      eq(DBM.vacuumRoom(200 * 1048576), 628 * 1048576, 'the room asked: two and a half times the data plus 128 MB (628 MB for 200 MB)');
      // the measure itself failing (dbstat): the start goes on all the same
      stop(P);
      DBM.sizes = () => { throw new Error('disk I/O error'); };
      // (POOL_DB_VACUUM_MB under the file's size, so the measure is asked for)
      P = makePool(P.dir, { POOL_DB_VACUUM_MB: '1' }); ({ pool, db } = P);
      DBM.sizes = sizes;
      ok(pool._test.compacted === null && db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v === 'due' && P.box.log.some((l) => /pool\.db not rewritten \(disk I\/O error\): left as it was/.test(l)) && sound(), 'the file\'s measure failing: the start goes on, said so, still due', P.box.log);
    }

    // the next start with the default (here 1 MB to win): rewritten
    stop(P);
    P = makePool(P.dir, { POOL_DB_VACUUM_MB: '1' }); ({ pool, db } = P);
    const c = pool._test.compacted;
    ok(!!c && c.now * 3 < c.was && fileSize(P.dir) === c.now && P.box.log.some((l) => /pool\.db rewritten: \d+ MB -> \d+ MB in/.test(l)), `the start rewrites the file: ${(big / 1048576).toFixed(1)} MB -> ${(fileSize(P.dir) / 1048576).toFixed(1)} MB`, { c, log: P.box.log });
    ok(db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v === 'done' && db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'meta vacuum: done; the database passes its check');
    ok(!fs.existsSync(path.join(P.dir, 'pool.db-wal')) || fs.statSync(path.join(P.dir, 'pool.db-wal')).size < 1048576, 'the WAL it was written back through is cut off after it');
    ok(fs.readdirSync(P.dir).every((f) => !/etilqs|\.part$/.test(f)), 'no temporary file left in the data directory');
    ok(JSON.stringify(db.prepare('SELECT id, status, addr, done_at FROM leases ORDER BY id').all().filter((l) => l.id !== L2.lease)) === JSON.stringify(JSON.parse(leasesWas).filter((l) => l.id !== L2.lease)) && sound(), 'every lease as it was, lease_checks sound');
    eq(db.prepare('SELECT chunks FROM players WHERE addr = ?').get(A(7)).chunks > 0, true, 'the searchers too');
    clock += 5;
    eq(pool.report({ lease: open[0].lease, keys: want.get(open[0].lease), rate: 1e6 }, 'x', '')[0], 200, 'a lease from before the rewrite, reported: credited');
    const Ln = await lease();
    clock += 5;
    eq(pool.report({ lease: Ln.lease, keys: keys(Ln), rate: 1e6 }, 'x', '')[0], 200, 'a new lease: credited');
    stop(P);
    const size1 = fileSize(P.dir);
    P = makePool(P.dir, { POOL_DB_VACUUM_MB: '1' }); ({ pool, db } = P);
    ok(pool._test.compacted === null && !P.box.log.some((l) => /rewrit/.test(l)) && fileSize(P.dir) === size1, 'the start after: not rewritten again');

    // the same by hand, with the pool stopped
    stop(P);
    toOld(P.dir);
    oldPieces(P.dir, 1500);
    const big2 = fileSize(P.dir);
    P = makePool(P.dir, { POOL_DB_VACUUM_MB: '0' });
    stop(P);
    const v2 = run(P.dir, 'vacuum');
    ok(v2.status === 0 && /pool\.db rewritten: [\d.]+ MB -> [\d.]+ MB/.test(v2.stdout) && fileSize(P.dir) * 2 < big2, 'node api/db.js <dir> vacuum with the pool stopped: rewritten', v2.stdout + v2.stderr);
    P = makePool(P.dir, { POOL_DB_VACUUM_MB: '1' }); ({ pool, db } = P);
    ok(pool._test.compacted === null && db.prepare("SELECT v FROM meta WHERE k = 'vacuum'").get().v === 'done' && sound(), '... and the next start has nothing left to do (meta vacuum: done)');
    eq(run(P.dir, 'nonsense').status, 1, 'an unknown command: refused');
    eq(run(path.join(P.dir, 'none')).status, 1, 'no database there: refused');
  }

  console.log('this layout stays small: a row of `leases` is small from its first write');
  {
    // 4000 pieces leased and credited through the pool itself, a few hundred open at a time
    const fresh = makePool(null, { POOL_MAX_OPEN: '100000', POOL_LEASES_PER_MINUTE: '1000000', POOL_MAX_BACK_ADDR: '1000000', POOL_MAX_BACK_NET: '1000000' });
    const q = [], N = 4000;
    const k2 = (L) => JSON.parse(fresh.db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(L.lease).checks).map((x) => '0x' + (BigInt(L.from) + BigInt('0x' + x)).toString(16));
    fresh.box.targets = [40]; // 2^23 pieces
    let peak = 0;
    for (let i = 0; i < N; i++) {
      clock += 1;
      const r = await fresh.pool.lease({ addr: A(20 + (i % 50)), slots: 256, who: token() }, 'f' + (i % 200));
      if (r[0] !== 200) throw new Error('lease: ' + JSON.stringify(r));
      q.push(r[1]);
      if (q.length > 200) { const L = q.shift(); fresh.pool.report({ lease: L.lease, keys: k2(L), rate: 1e9 }, 'x', ''); }
      if (i % 500 === 0) peak = Math.max(peak, fresh.db.prepare('SELECT COUNT(*) AS n FROM lease_checks').get().n);
    }
    while (q.length) { const L = q.shift(); fresh.pool.report({ lease: L.lease, keys: k2(L), rate: 1e9 }, 'x', ''); }
    fresh.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const stat = (name) => fresh.db.prepare('SELECT SUM(pgsize) AS size, SUM(pgsize - unused) AS used, COUNT(*) AS pages FROM dbstat WHERE name = ?').get(name);
    const le = stat('leases'), lc = stat('lease_checks'), all = fileSize(fresh.dir);
    eq(fresh.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n, N, N + ' pieces credited');
    ok(le.size / N < 400 && le.used / le.size > 0.6, `the lease rows take ${Math.round(le.size / N)} bytes of file each, their pages ${Math.round(100 * le.used / le.size)}% full (the old way: ~2000 to ~4000 bytes, under 10% full)`, le);
    ok(all / N < 1500, `the whole file: ${Math.round(all / N)} bytes a credited piece, with its indexes, issued and the last days' back_counts`);
    ok(fresh.db.prepare('SELECT COUNT(*) AS n FROM lease_checks').get().n === 0 && peak <= 201, `lease_checks is empty again (it held at most ${peak} rows, the leases open at once)`);
    ok(lc.size < 300 * 4096, `... its pages (${lc.pages}) are free for the next rows or still its own: no more than the open leases needed`, lc);
    stop(fresh);
  }
  stop(P);
  done();
})().catch((e) => { console.error(e); process.exit(1); });
