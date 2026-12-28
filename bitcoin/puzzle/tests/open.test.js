// Unit test of the open leases kept in memory (api/pool.js, openLeases): after every kind of write, by the pool, by
// hand and rolled back, they are the rows of the database; and the check keys worked out on a thread are the same.
// Run: node bitcoin/puzzle/tests/open.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');
const CB = 14;
let clock = 1_800_000_000, tip = 900000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
Object.assign(process.env, { POOL_CHUNK_BITS: String(CB), POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '66'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_SLICES: '1', POOL_RANGES: '1',
  POOL_MAX_OPEN: '100000', POOL_LEASES_PER_MINUTE: '1000000', POOL_MAX_BACK_ADDR: '100000', POOL_MAX_BACK_NET: '100000' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-open-'));
const mk = () => require('../api/pool.js').createPool({
  dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
  target: () => 40, targets: () => [40], solved: () => false, address: (x) => PZ.address(x), tip: () => tip, blockHash: async (h) => h.toString(16).padStart(64, '0'),
});
(async () => {
  let pool = mk(), { db } = pool;
  const cols = pool._test.openCols.join(', ');
  const same = () => {
    const r = new Map(db.prepare(`SELECT ${cols} FROM leases WHERE status = 'open'`).all().map((x) => [x.id, JSON.stringify(x)])), m = pool._test.openLeases();
    return r.size === m.size && [...m].every(([id, x]) => r.get(id) === JSON.stringify(x));
  };
  const checks = (id) => { const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(id), { from } = pool.piece(l); return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
  const held = [], whos = Array.from({ length: 12 }, () => crypto.randomBytes(16).toString('hex'));
  const steps = { lease: 0, slice: 0, ping: 0, idle: 0, report: 0, fail: 0, release: 0, sweep: 0, find: 0, rolled: 0, hand: 0, restart: 0 };
  let wrong = 0, first = null;
  for (let i = 0; i < 1500; i++) {
    clock += crypto.randomInt(20);
    const k = crypto.randomInt(100), w = crypto.randomInt(12), at = crypto.randomInt(Math.max(1, held.length)), id = held[at];
    let what = 'lease';
    if (k < 35 || !id) { what = k % 3 ? 'lease' : 'slice'; const r = await pool.lease({ addr: A(700 + w), who: whos[w], worker: 'w' + w, slots: 256, size: k % 3 ? undefined : 'slice', slices: 4 }, 'n' + (w % 5), 'bbsearch/0.4.0'); if (r[0] === 200) held.push(r[1].lease); }
    else if (k < 55) { what = k < 50 ? 'ping' : 'idle'; pool.ping({ lease: id, rate: 1000, idle: k >= 50 }); }
    else if (k < 78) { what = k < 75 ? 'report' : 'fail'; if (pool._test.openLeases().has(id)) pool.report({ lease: id, keys: k < 75 ? checks(id) : [], rate: 5 }, 'n0', 'bbsearch/0.4.0'); held.splice(at, 1); }
    else if (k < 88) { what = 'release'; pool.release({ lease: id }); held.splice(at, 1); }
    else if (k < 91) { what = 'sweep'; clock += k === 90 ? 7000 : 0; pool.sweep(); }
    else if (k < 93) { what = 'find'; const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(id); if (l) pool._test.close(l, pool.piece(l).from + 1n); held.splice(at, 1); }
    else if (k < 96) { what = 'rolled'; db.exec('BEGIN'); db.prepare("UPDATE leases SET status = 'released' WHERE id = ?").run(id); db.prepare("INSERT INTO leases (id, puzzle, chunk, status) VALUES ('x', 40, '1', 'open')").run(); if (!same()) wrong++; db.exec('ROLLBACK'); }
    else if (k < 99) { what = 'hand'; if (k === 96) db.prepare('UPDATE leases SET expires = expires + 1, worker = NULL WHERE id = ?').run(id); else if (k === 97) db.prepare('DELETE FROM leases WHERE id = ?').run(id); else db.prepare("UPDATE leases SET status = 'open' WHERE id = (SELECT id FROM leases WHERE status = 'released' LIMIT 1)").run(); }
    else { what = 'restart'; pool.stop(); db.close(); pool = mk(); db = pool.db; }
    steps[what]++;
    if (!same()) { wrong++; first = first || what; }
  }
  ok(!wrong && Object.values(steps).every((n) => n > 0), 'after each of 1500 steps the leases in memory are the database\'s (' + JSON.stringify(steps) + ')', { wrong, first });
  // a write on its own that fails (a full disk): the copy is read again
  {
    const L = (await pool.lease({ addr: A(722), who: crypto.randomBytes(16).toString('hex'), slots: 256 }, 'disk', ''))[1];
    db.exec("CREATE TEMP TRIGGER zz_fail AFTER UPDATE OF expires ON main.leases BEGIN SELECT RAISE(ABORT, 'disk'); END");
    clock += 5000; let threw = false;
    try { pool.ping({ lease: L.lease, rate: 1 }); } catch (e) { threw = /disk/.test(e.message); }
    db.exec('DROP TRIGGER zz_fail');
    ok(threw && same(), 'a ping whose write fails: the leases in memory are still the database\'s');
    // a restart: a lease that was searched counts before its first ping
    pool.ping({ lease: L.lease, rate: 1 }); const n = pool.stats().active;
    pool.stop(); db.close(); clock += 20; pool = mk(); db = pool.db;
    const at0 = pool.stats().active; clock += 60; const at60 = pool.stats().active;
    ok(n > 0 && at0 >= 1 && at60 === 0, 'after a restart it counts as searching until its ping is overdue', { n, at0, at60 });
  }
  // a crowd's first pings in one second: written together, before anything that counts them; also when a lease waiting
  // for a new Shuffle asks for its limits again inside its transaction
  {
    const L = [];
    for (let i = 0; i < 120; i++) { const r = await pool.lease({ addr: A(720), who: crypto.randomBytes(16).toString('hex'), slots: 256 }, 'crowd', ''); L.push(r[1].lease); }
    const at2 = () => db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE pinged = 2 AND id IN (${L.map((x) => "'" + x + "'").join(',')})`).get().n;
    clock += 5;
    for (const id of L.slice(0, 80)) pool.ping({ lease: id, rate: 1000 });
    eq(at2(), 50, '80 first pings in a second: 50 written at once');
    tip += 210;
    const waiting = pool.lease({ addr: A(720), who: whos[0], slots: 256 }, 'crowd', '');
    for (const id of L.slice(80)) pool.ping({ lease: id, rate: 1000 });   // while it waits for the block's hash
    eq(at2(), 80, 'the other 30 written before its limits are asked');
    const r = await waiting.catch((e) => [e.message]);
    ok(r[0] === 200 && at2() === 120, 'a lease over a new Shuffle: given, the 40 that came while it waited written with it', { r: r[0] === 200 || r, n: at2() });
    ok(same(), 'and the leases in memory are the database\'s');
  }
  // how often to ping: told in the lease and in each ping's answer; a lease counts as searched for 2.5 times that
  {
    clock += 200;   // everything before is out of the count
    const l = (await pool.lease({ addr: A(721), who: crypto.randomBytes(16).toString('hex'), slots: 256 }, 'pinger', ''))[1], ask = () => pool.ping({ lease: l.lease, rate: 1000 })[1].ping_s;
    eq([l.ping_s, ask()].join(), '20,20', 'a few leases open: a ping every 20 s');
    const on = () => pool.stats(true).active;
    clock += 49; const at49 = on(); clock += 2; const at51 = on();
    eq([at49, at51].join(), '1,0', 'silent for 49 s it still counts as searching, for 51 s no more');
    const m = pool._test.openLeases(), row = m.get(l.lease), add = (n) => { for (let i = 0; i < n; i++) m.set('x' + i, Object.assign({}, row, { id: 'x' + i, expires: 0 })); };
    add(12000); const s12 = ask(); add(60000); const s60 = ask();
    ok(s12 > 30 && s12 <= 32 && s60 === 50, 'more leases open: rarer, at most every 50 s', { s12, s60 });
    for (let i = 0; i < 60000; i++) m.delete('x' + i);
    eq(ask(), 20, '... the crowd gone: every 20 s again');
    clock += 100; ok(on() === 1, '... and one told 50 s before still counts 100 s after its ping');
  }
  ok(!db.prepare("SELECT 1 FROM main.sqlite_master WHERE sql LIKE '%bb_open%'").get(), 'nothing of it is in the file');
  pool.stop();
  // check keys
  const R = require('../api/ringers.js'), here = R.makeRingers(S), two = R.makeRingerPool(S, 2), none = R.makeRingerPool(S, 0);
  const jobs = Array.from({ length: 20 }, (_, i) => [(1n << 70n) + (BigInt(i) << 40n), Array.from({ length: 255 }, () => BigInt(crypto.randomInt(2 ** 40)))]);
  const got = await Promise.all(jobs.map((j) => two.hashes(...j)));
  ok(got.every((g, i) => g.join() === here.hashes(...jobs[i]).join()), '20 leases\' check keys on two threads: the same, each its own');
  eq((await none.hashes(...jobs[0])).join(), got[0].join(), 'with no thread: the same');
  // no thread to be had (memory, a pids limit): every lease still gets its keys, and a thread is tried again
  {
    const wt = require('worker_threads'), W = wt.Worker; let left = 1, made = 0;
    wt.Worker = function (...x) { if (left-- > 0) throw new Error('no thread'); made++; return new W(...x); };
    const P = R.makeRingerPool(S, 1), a = await Promise.all(jobs.slice(0, 3).map((j) => P.hashes(...j)));
    ok(a.every((g, i) => g.join() === got[i].join()) && made === 1, 'the first thread refused: its lease is answered, the next ones by a thread');
    left = 99; const Q = R.makeRingerPool(S, 1), b = []; for (const j of jobs.slice(0, 5)) b.push(await Q.hashes(...j));
    ok(b.every((g, i) => g.join() === got[i].join()) && left === 96, 'refused every time: all answered on the main one, after three tries no more', left);
    wt.Worker = W;
  }
  let refused = false; try { await two.hashes(1n, [1n << 44n]); } catch (_) { refused = true; }
  ok(refused, 'an offset too large is refused as before');
  done();
})().catch((e) => { console.error(e); process.exit(1); });
