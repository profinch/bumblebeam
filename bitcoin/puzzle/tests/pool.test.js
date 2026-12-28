// Unit tests of api/pool.js in-process, no network: leases and limits, pings, grace, silence, invites, moving on past
// a mined find, live-stream limits, query speed with many searchers. Run: node bitcoin/puzzle/tests/pool.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { S, T, K, PZ, FINDER, POOL, ok, eq, done } = require('./engine.js');

const BOARDS = require('./engine.js').p2wpkh(9071);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
  Object.assign(process.env, { POOL_EARLY_BIRD_PIECES: '3', POOL_CHUNK_BITS: '16', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '22'.repeat(32), FOUND_CHECK_SECONDS: '3600' });
  let clock = 1_800_000_000, targets = [24, 25];
  const solved = new Set(); // the radar's solved puzzles
  const realNow = Date.now;
  Date.now = () => clock * 1000; // the coordinator's clock, moved by the tests
  // #24 has 128 pieces here: an open-piece limit of 32 to see it work (the default's numbers: 'a farm of 8 x RTX 5090')
  process.env.POOL_LIVE_MAX = '5000'; process.env.POOL_MAX_OPEN = '32';
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
    target: () => targets[0], targets: () => targets, solved: (n) => solved.has(n), address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  delete process.env.POOL_MAX_OPEN;
  const db = pool.db;
  const leaseOf = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  // an open lease's check keys' offsets (JSON), from any pool's database
  const checksOf = (d, id) => d.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(id).checks;
  const A = (k) => require('./engine.js').p2wpkh(k);
  function checks(L) {
    const l = leaseOf(L.lease), size = 1n << 16n, from = (1n << BigInt(l.puzzle - 1)) + BigInt(l.chunk) * size;
    return JSON.parse(checksOf(db, l.id)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
  }

  console.log('leases');
  let r0;
  const L1 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c1'))[1];
  ok(L1.lease && L1.puzzle === 24, 'a lease of the first target (#24)');
  const open = [];
  for (let i = 0; i < 31; i++) { clock += 3; open.push((await pool.lease({ addr: A(100 + i), slots: 256 }, 'c2'))[1]); }
  ok(open.every((L) => L.lease), '31 pieces open for one client (an office behind one IP)');
  clock += 3; eq((await pool.lease({ addr: A(200), slots: 256 }, 'c2'))[0], 200, 'the 32nd too');
  clock += 3; r0 = await pool.lease({ addr: A(201), slots: 256 }, 'c2');
  ok(r0[0] === 429 && /too many pieces open/.test(r0[1].error), 'the 33rd: too many open at once');
  const lg = db.prepare("SELECT * FROM limit_log WHERE kind = 'open'").all();
  ok(lg.length === 1 && lg[0].client === 'c2' && lg[0].open_client === 32 && lg[0].addr === A(201), 'the refusal is logged: the client, the address, 32 open');
  const counts = open.map((L) => leaseOf(L.lease).open_client);
  ok(counts[0] === 1 && counts[30] === 31, 'each lease keeps how many its client held at that moment (1 … 31)');
  for (const L of open) pool.release({ lease: L.lease });

  console.log('the per-network counters: past 20000 networks the oldest goes, never all at once');
  {
    let n = 0;
    while (!pool._test.limited('hv')) { pool._test.counted('hv'); n++; }
    ok(n > 0 && pool._test.limited('hv'), 'a network at its limit (' + n + ' a minute) is refused');
    let free = 0;
    for (let i = 0; i < 20500; i++) {
      pool._test.counted('many' + i);
      if (i % 1000 === 999 && !pool._test.limited('hv')) free++;
    }
    ok(!free && pool._test.limited('hv'), 'asks from 20500 other networks in the same minute: it is still refused (the counters were all cleared at 20000: its limit started again)', free);
  }

  console.log('a lease is written with its chunk in one go');
  const before = db.prepare('SELECT counter FROM shuffles').get().counter;
  const orig = db.prepare.bind(db);
  db.prepare = (q) => { if (/^INSERT INTO leases/.test(q)) throw new Error('crash'); return orig(q); };
  let threw = false;
  try { await pool.lease({ addr: FINDER, slots: 256 }, 'c3'); } catch (_) { threw = true; }
  db.prepare = orig;
  eq(db.prepare('SELECT counter FROM shuffles').get().counter, before, 'a crash while writing the lease leaves the Shuffle\'s counter where it was (the chunk is not lost)');
  ok(threw, '(the crash was real)');

  console.log('a lease run out past its grace and not swept yet is not kept alive by a ping');
  {
    const Lx = (await pool.lease({ addr: FINDER, slots: 256 }, 'c5'))[1];
    clock += 90 * 60 + 601;
    const x = pool.ping({ lease: Lx.lease, rate: 1e8 });
    ok(x[0] === 410 && /expired/.test(x[1].error) && leaseOf(Lx.lease).expires === Lx.expires, 'a ping 10 minutes past its end, before the sweep: 410 "the lease expired", its end not moved (it was kept alive again)', x);
    const xr = pool.report({ lease: Lx.lease, keys: checks(Lx), rate: 1e8 });
    ok(xr[0] === 410 && /the lease expired/.test(xr[1].error) && leaseOf(Lx.lease).status === 'open', '... its report with every check key: 410 "the lease expired" too, not credited', xr);
    pool.sweep();
    eq(leaseOf(Lx.lease).status, 'expired', '... and the sweep gives it back');
  }

  console.log('pings keep a lease alive; a late report within the grace counts');
  const L2 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c4'))[1];
  clock += 85 * 60; // 5 minutes before its end
  let r = pool.ping({ lease: L2.lease, rate: 1e8 });
  ok(r[1].expires && r[1].expires >= clock + 600, 'a ping near the end gives ten more minutes (' + (r[1].expires - clock) + ' s)');
  clock += 9 * 60; pool.ping({ lease: L2.lease, rate: 1e8 });
  clock += 9 * 60; pool.ping({ lease: L2.lease, rate: 1e8 });
  pool.sweep();
  eq(leaseOf(L2.lease).status, 'open', 'searched past its 90 minutes: still open');
  // the piece is done; its report was lost to the network and goes again two minutes after the last ping
  clock += 120;
  pool.sweep();
  eq(leaseOf(L2.lease).status, 'open', 'two minutes after its last ping: still open');
  r = pool.report({ lease: L2.lease, keys: checks(L2), rate: 1e8 });
  eq(r[0], 200, 'the report sent again is credited');
  // a lease that never heard a ping (the server restarted meanwhile) ran out 5 minutes ago: the grace still takes it
  const L2b = (await pool.lease({ addr: FINDER, slots: 256 }, 'c4'))[1];
  clock = leaseOf(L2b.lease).expires + 300;
  pool.sweep();
  eq(leaseOf(L2b.lease).status, 'open', 'ran out 5 min ago, no ping heard: not swept yet (the grace)');
  eq(pool.report({ lease: L2b.lease, keys: checks(L2b), rate: 1e8 })[0], 200, 'its late report is credited');
  const L3 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c4'))[1];
  clock = leaseOf(L3.lease).expires + 700;
  pool.sweep();
  eq(leaseOf(L3.lease).status, 'expired', 'past the grace: swept, its chunk goes back');
  ok(!!db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(leaseOf(L3.lease).chunk), 'the chunk is on the retry list');
  const L4 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c4'))[1];
  for (let i = 0; i < 80; i++) { clock += 5 * 60; pool.ping({ lease: L4.lease, rate: 1e8 }); }
  ok(leaseOf(L4.lease).expires <= leaseOf(L4.lease).issued + 4 * 90 * 60, 'pings extend a lease to at most four times its length');
  ok(leaseOf(L4.lease).ext > 0 && leaseOf(L2.lease).ext >= 2, 'how often pings stretched a lease is kept');
  pool.release({ lease: L4.lease });

  console.log('a silent browser\'s piece goes back early; a kept one does not');
  const L5 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c5'))[1], L6 = (await pool.lease({ addr: FINDER, slots: 256 }, 'c5'))[1];
  pool.ping({ lease: L5.lease, rate: 1e8 }); pool.ping({ lease: L6.lease, idle: true });
  clock += 6 * 60; pool.sweep();
  eq(leaseOf(L5.lease).status, 'expired', 'pinged, then silent for 6 minutes: back to the pool');
  eq(leaseOf(L5.lease).silent, 1, '... marked as gone silent (for the limits\' log)');
  eq(leaseOf(L6.lease).status, 'open', 'stopped and kept for later (idle): still yours');
  pool.release({ lease: L6.lease });

  console.log('invites are written down with the first credited piece');
  const NEW = A(300), INV = A(301);
  const L7 = (await pool.lease({ addr: NEW, ref: INV, slots: 256 }, 'c6'))[1];
  r = pool.finds && db.prepare('SELECT ref FROM players WHERE addr = ?').get(NEW);
  ok(!r, 'a piece asked for: the searcher is not written down yet (only with a finished piece), nor the inviter');
  pool.release({ lease: L7.lease });
  eq(db.prepare('SELECT COUNT(*) AS n FROM players WHERE ref = ?').get(INV).n, 0, 'released without a piece: the invite does not count');
  const L8 = (await pool.lease({ addr: NEW, ref: INV, slots: 256 }, 'c6'))[1];
  pool.ping({ lease: L8.lease, rate: 1e8 });
  eq(pool.report({ lease: L8.lease, keys: checks(L8), rate: 1e8 })[0], 200, 'the first piece credited');
  eq(db.prepare('SELECT ref FROM players WHERE addr = ?').get(NEW).ref, INV, 'now the inviter is written down');
  const L9 = (await pool.lease({ addr: NEW, ref: A(302), slots: 256 }, 'c6'))[1];
  pool.report({ lease: L9.lease, keys: checks(L9), rate: 1e8 });
  eq(db.prepare('SELECT ref FROM players WHERE addr = ?').get(NEW).ref, INV, 'a later link changes nothing');
  // someone asks for pieces in a stranger's name with their own link: it does not stick
  const STRANGER = A(303), SQUAT = A(304);
  pool.release({ lease: (await pool.lease({ addr: STRANGER, ref: SQUAT, slots: 256 }, 'c7'))[1].lease });
  const L10 = (await pool.lease({ addr: STRANGER, slots: 256 }, 'c8'))[1];
  pool.report({ lease: L10.lease, keys: checks(L10), rate: 1e8 });
  eq(db.prepare('SELECT ref FROM players WHERE addr = ?').get(STRANGER).ref, null, 'a link used in a stranger\'s name before they searched: not theirs');

  console.log('a find whose claim is in a block: the pool moves on at once, before the radar calls the puzzle solved');
  const findRow = (puzzle, status, shown) => db.prepare('INSERT INTO finds (commitment, puzzle, status, shown, created) VALUES (?, ?, ?, ?, ?)').run(require('crypto').randomBytes(32).toString('hex'), puzzle, status, shown, clock);
  const noFinds = () => db.prepare('DELETE FROM finds').run();
  findRow(24, 'pending', null);
  eq(pool.target(), 24, 'a find of #24 whose claim is not in a block yet: #24 as before (nothing shows)');
  noFinds(); findRow(24, 'pending', clock);
  eq(pool.target(), 25, 'its claim in a block: the radar still lists #24, the pool is on #25 all the same');
  r = await pool.lease({ addr: FINDER, slots: 256 }, 'c9');
  ok(r[0] === 200 && r[1].puzzle === 25 && !r[1].found, 'pieces of #25 handed out, no pause', r[1]);
  pool.release({ lease: r[1].lease });
  for (const st of ['claimed', 'taken']) {
    noFinds(); findRow(24, st, clock);
    eq(pool.target(), 25, 'the find ' + st + ', the radar not yet read the spend: still #25 (it went back to #24)');
  }
  noFinds(); findRow(26, 'claimed', clock);
  eq(pool.target(), 24, 'a /play find of another puzzle mined: #24 as before');
  noFinds();
  eq(pool.target(), 24, 'no find: #24');

  console.log('ping and report for a puzzle that is over: 410; for one that is only no longer the target: as before');
  {
    const La = (await pool.lease({ addr: FINDER, slots: 256 }, 'c10'))[1], Lb = (await pool.lease({ addr: FINDER, slots: 256 }, 'c10'))[1], Lc = (await pool.lease({ addr: FINDER, slots: 256 }, 'c10'))[1];
    ok(La.puzzle === 24 && Lb.puzzle === 24 && Lc.puzzle === 24, 'three pieces of #24');
    targets = [25]; // the radar moved on for a while (an exposed key, say), #24 not solved
    eq(pool.ping({ lease: La.lease, rate: 1e8 })[0], 200, 'the target moved but #24 is not solved: a ping as before (honest work is not taken away)');
    eq(pool.report({ lease: La.lease, keys: checks(La), rate: 1e8 })[0], 200, '... and its report credited');
    findRow(24, 'pending', clock);
    let x = pool.ping({ lease: Lb.lease, rate: 1e8 });
    ok(x[0] === 410 && /#24 is solved/.test(x[1].error), 'a find of #24 with its claim in a block: a ping 410 (the page ends the piece)', x);
    x = pool.report({ lease: Lb.lease, keys: checks(Lb), rate: 1e8 });
    ok(x[0] === 410 && /#24 is solved/.test(x[1].error), '... a report 410, not credited', x);
    noFinds(); solved.add(24);
    x = pool.ping({ lease: Lc.lease, rate: 1e8 });
    ok(x[0] === 410, 'the radar reads #24 spent: a ping 410', x);
    eq(pool.report({ lease: Lc.lease, keys: checks(Lc), rate: 1e8 })[0], 410, '... and a report');
    eq(leaseOf(Lc.lease).status, 'open', '... the lease left as it was (it runs out, as any)');
    solved.delete(24); targets = [24, 25];
    eq(pool.ping({ lease: Lc.lease, rate: 1e8 })[0], 200, 'not solved after all (a reorganisation): pings again');
    pool.release({ lease: Lb.lease }); pool.release({ lease: Lc.lease });
  }

  console.log('the live stream: at most 16 per client');
  const srv = http.createServer((q, s) => pool.handle(q, s, new URL(q.url, 'http://x'), (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }));
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port, reqs = [];
  function stream(ip) {
    return new Promise((res) => {
      const q = http.get({ host: '127.0.0.1', port, path: '/api/pool/live', headers: { 'cf-connecting-ip': ip } }, (s) => { res(s.statusCode); if (s.statusCode !== 200) s.resume(); });
      reqs.push(q);
    });
  }
  const codes = [];
  for (let i = 0; i < 17; i++) codes.push(await stream('10.0.0.1'));
  eq(codes.filter((c) => c === 200).length, 16, '16 streams from one IP open');
  eq(codes[16], 503, 'the 17th is turned away (the page polls instead)');
  eq(await stream('10.0.0.2'), 200, 'another IP still gets one');
  reqs[0].destroy(); await new Promise((res) => setTimeout(res, 100));
  eq(await stream('10.0.0.1'), 200, 'one closed: the first IP gets one again');
  reqs.forEach((q) => q.destroy()); srv.close();
  {
    // 5000 streams in all, whatever the networks (16 each from 313): the next one turned away too (the streams
    // above gone first)
    await new Promise((r) => setTimeout(r, 300));
    const on = (o) => { o.ev = {}; o.on = (e, f) => { (o.ev[e] = o.ev[e] || []).push(f); return o; }; return o; };
    const open5 = (ip) => {
      const req = on({ method: 'GET', headers: { 'cf-connecting-ip': ip }, socket: { remoteAddress: '' } });
      const res = on({ writableLength: 0, code: 0, writeHead(c) { this.code = c; }, write() {}, end() {}, destroy() {} });
      pool.handle(req, res, new URL('http://x/api/pool/live'), () => {});
      return { req, res };
    };
    const all = [];
    // (POOL_LIVE_MAX set to 5000 at the top)
    for (let i = 0; all.length < 5000; i++) for (let k = 0; k < 16 && all.length < 5000; k++) all.push(open5('198.18.' + (i >> 8) + '.' + (i & 255)));
    await new Promise((r) => setImmediate(r));
    eq(all.filter((x) => x.res.code === 200).length, 5000, '5000 streams from 313 networks: all open');
    const more = open5('198.19.0.1');
    await new Promise((r) => setImmediate(r));
    eq(more.res.code, 503, 'the 5001st, from a network with none: turned away (5000 in all; the page polls instead)');
    ok(db.prepare("SELECT 1 FROM limit_log WHERE kind = 'live_all'").get(), '... logged as live_all');
    all[0].req.ev.close.forEach((f) => f());
    const again = open5('198.19.0.1');
    await new Promise((r) => setImmediate(r));
    eq(again.res.code, 200, 'one closed: the next one gets it');
    for (const x of all.concat([again])) (x.req.ev.close || []).forEach((f) => f());
  }
  {
    // the pool page's stream (?feed=1) carries the Live list as an event of its own; the home page's does not
    const on = (o) => { o.ev = {}; o.on = (e, f) => { (o.ev[e] = o.ev[e] || []).push(f); return o; }; return o; };
    const openL = (url) => {
      const req = on({ method: 'GET', url, headers: { 'cf-connecting-ip': '198.20.0.1' }, socket: { remoteAddress: '' } });
      const res = on({ writableLength: 0, code: 0, text: '', writeHead(c) { this.code = c; }, write(x) { this.text += x; }, end() {}, destroy() {} });
      pool.handle(req, res, new URL('http://x' + url), () => {});
      return { req, res };
    };
    const f = openL('/api/pool/live?feed=1'), n = openL('/api/pool/live');
    await new Promise((r) => setImmediate(r));
    const m = /event: recent\ndata: (.*)\n\n/.exec(f.res.text);
    ok(f.res.code === 200 && m && Array.isArray(JSON.parse(m[1]).events) && JSON.parse(m[1]).events.length <= 30, '?feed=1: the Live list at once (event recent, at most 30 events)');
    ok(n.res.code === 200 && !/event: recent/.test(n.res.text) && /^retry: 5000\n\ndata: /.test(n.res.text), 'without it: the numbers only');
    for (const x of [f, n]) (x.req.ev.close || []).forEach((g) => g());
  }
  {
    const fake = (waiting) => ({ writableLength: waiting, wrote: 0, gone: false, write() { this.wrote++; }, destroy() { this.gone = true; } });
    const slow = fake(300 * 1024), fine = fake(1000);
    pool.liveWrite(slow, 'data: x\n\n'); pool.liveWrite(fine, 'data: x\n\n');
    ok(slow.gone && !slow.wrote, 'a page that stopped reading (300 KB waiting): its stream is closed, nothing more kept for it');
    ok(!fine.gone && fine.wrote === 1, 'one that reads: written to');
  }

  console.log('made-up speeds, IPv6 networks, form posts, a changed secret');
  {
    const L = (await pool.lease({ addr: A(400), slots: 256 }, 'speedy'))[1];
    pool.ping({ lease: L.lease, rate: 1e13 });
    const sp = pool.stats();
    ok(sp.speed <= 3e10, 'a ping claiming 10^13 keys/s counts for at most 3 cards\' worth (' + sp.speed.toExponential(1) + ')');
    pool.release({ lease: L.lease });
    // what a ping counts for: 5e9 before the client finished a piece, then twice its last piece's proven speed
    clock += 3; const N1 = (await pool.lease({ addr: A(401), slots: 256 }, 'fresh-client'))[1];
    pool.ping({ lease: N1.lease, rate: 1e13 }); clock += 2;
    ok(pool.stats().speed <= 5e9 + 1, 'a client with no finished piece: its ping counts for at most 5e9 (' + pool.stats().speed.toExponential(1) + ')');
    eq(pool.report({ lease: N1.lease, keys: checks(N1), rate: 1e8 })[0], 200, 'it finishes a piece');
    clock += 3; const N2 = (await pool.lease({ addr: A(401), slots: 256 }, 'fresh-client'))[1];
    pool.ping({ lease: N2.lease, rate: 1e13 }); clock += 2;
    const proven = db.prepare('SELECT rate FROM leases WHERE id = ?').get(N1.lease).rate;
    ok(pool.stats().speed <= 2 * proven + 1, 'then at most twice what its piece proved (' + proven.toExponential(1) + ' -> ' + pool.stats().speed.toExponential(1) + ')');
    pool.release({ lease: N2.lease });
    // the speed a report leaves (stats only: the pool's speed, a ping's cap, the events) is at most twice the server's
    // own measure, the piece's keys over the time it can have been searched, in ms (honest speeds not cut)
    const W = (n) => String(n).padStart(32, 'a');
    clock += 3; const R1 = (await pool.lease({ addr: A(403), slots: 256 }, 'inflate'))[1];
    clock += 4; eq(pool.report({ lease: R1.lease, keys: checks(R1), rate: 1e10 })[0], 200, 'a piece reported 4 s after its lease, claiming 1e10 keys/s: credited');
    eq(leaseOf(R1.lease).rate, 2 * 65536 / 4, '... its speed kept at twice the server\'s measure: 2 x 2^16 keys in 4 s (it was the claimed 1e10)');
    clock += 3; const R2 = (await pool.lease({ addr: A(403), slots: 256 }, 'inflate'))[1];
    clock += 0.001; pool.report({ lease: R2.lease, keys: checks(R2), rate: 1e10 });
    eq(Math.round(leaseOf(R2.lease).rate), Math.round(2 * 65536 / 0.001), 'one reported 1 ms after its lease: over 1 ms (no division by 0)');
    clock = Math.ceil(clock) + 3; const R3 = (await pool.lease({ addr: A(403), slots: 256 }, 'inflate'))[1];
    clock += 8; pool.report({ lease: R3.lease, keys: checks(R3), rate: 5000 });
    eq(leaseOf(R3.lease).rate, 5000, 'a page claiming less than the server measured: its own figure');
    // a tab asks for its next piece at half the current one: that piece's time runs from the report before it
    clock += 3; const P1 = (await pool.lease({ addr: A(404), slots: 256, who: W(1) }, 'ahead'))[1];
    clock += 2; const P2 = (await pool.lease({ addr: A(404), slots: 256, who: W(1) }, 'ahead'))[1];
    clock += 2; pool.report({ lease: P1.lease, keys: checks(P1), rate: 16384 });
    clock += 4; pool.report({ lease: P2.lease, keys: checks(P2), rate: 16384 });
    eq(leaseOf(P2.lease).rate, 16384, 'a piece asked for ahead (2 s into the one before), searched 4 s after its report at 2^16 / 4 keys/s: kept as the page said (it was cut to 2^16 / 6)');
    // a fast card: ~1 s pieces, measured in ms (whole seconds would make 1.02 s 2)
    clock += 2.99; const F1 = (await pool.lease({ addr: A(405), slots: 256, who: W(2) }, 'fast'))[1];
    clock += 1.02; pool.report({ lease: F1.lease, keys: checks(F1), rate: 64251 });
    eq(leaseOf(F1.lease).rate, 64251, 'a piece of 1.02 s across a second\'s edge (x.99 to x+2.01) at 2^16 / 1.02 keys/s: kept as the page said (whole seconds: 2 s, cut to half)');
    clock = Math.ceil(clock);
    // a piece kept over a Stop: its time held is all it can be measured by; it does not cap the network's pings
    clock += 3; const Q1 = (await pool.lease({ addr: A(406), slots: 256, who: W(3) }, 'resume'))[1];
    clock += 4; pool.report({ lease: Q1.lease, keys: checks(Q1), rate: 16384 });
    clock += 1; const Q2 = (await pool.lease({ addr: A(406), slots: 256, who: W(3) }, 'resume'))[1];
    clock += 2; pool.ping({ lease: Q2.lease, idle: true });
    clock += 3600; pool.ping({ lease: Q2.lease, rate: 0 });
    clock += 2; pool.report({ lease: Q2.lease, keys: checks(Q2), rate: 16384 });
    ok(leaseOf(Q2.lease).rate < 100, 'a piece stopped for an hour and then finished: its speed kept as measured over the hour (' + leaseOf(Q2.lease).rate.toFixed(1) + ')');
    clock += 1; const Q3 = (await pool.lease({ addr: A(406), slots: 256, who: W(3) }, 'resume'))[1];
    pool.ping({ lease: Q3.lease, rate: 30000 }); clock += 2;
    eq(pool.stats().speed, 30000, '... the next piece\'s ping at 30000 keys/s counts in full: the cap is twice the most of the network\'s last pieces (2 x 16384), not the stopped one\'s');
    pool.release({ lease: Q3.lease });
    // a tab's two open pieces (its piece and the next) counted once, not ~2 x proven
    clock += 3; const T1 = (await pool.lease({ addr: A(407), slots: 256, who: W(4) }, 'tabs'))[1];
    clock += 4; pool.report({ lease: T1.lease, keys: checks(T1), rate: 16384 });
    clock += 1; const T2 = (await pool.lease({ addr: A(407), slots: 256, who: W(4) }, 'tabs'))[1];
    clock += 1; const T3 = (await pool.lease({ addr: A(407), slots: 256, who: W(4) }, 'tabs'))[1];
    clock += 2; let st = pool.stats();
    ok(st.speed === 16384 && st.active === 1, 'a tab of a fast card (no ping yet: pieces under 5 s) holding its piece and the next: one tab at its proven speed (' + st.speed + ', ' + st.active + ' active)');
    pool.ping({ lease: T2.lease, rate: 20000 }); clock += 2; st = pool.stats();
    ok(st.speed === 20000 && st.active === 1, '... its piece pinged at 20000, the next not yet: 20000, one tab (' + st.speed + ', ' + st.active + ')');
    pool.release({ lease: T2.lease }); pool.release({ lease: T3.lease });
    // two pieces of one `who` searched side by side, reported a moment apart: still bounded
    clock += 3; const S1 = (await pool.lease({ addr: A(408), slots: 256, who: W(5) }, 'side'))[1], S2 = (await pool.lease({ addr: A(408), slots: 256, who: W(5) }, 'side'))[1];
    clock += 10; pool.report({ lease: S1.lease, keys: checks(S1), rate: 1e10 });
    clock += 0.001; pool.report({ lease: S2.lease, keys: checks(S2), rate: 1e10 });
    ok(leaseOf(S2.lease).rate <= 8 * 65536 / 10 + 1, 'two pieces of one browser side by side for 10 s, reported 1 ms apart, claiming 1e10: the second at most 8 x 2^16 / 10 s (' + Math.round(leaseOf(S2.lease).rate) + ')');
    clock = Math.ceil(clock);
    clock += 3; const U = (await pool.lease({ addr: A(402).toUpperCase(), slots: 256 }, 'upper'))[1];
    ok(U.lease && leaseOf(U.lease).addr === A(402), 'a bech32 address in capitals: kept in small letters (one address, one searcher)');
    eq(pool.me(A(402).toUpperCase())[0], 200, '... and its numbers asked for in capitals too');
    pool.release({ lease: U.lease });
    eq(pool.clientNet('2001:db8:1:2:3:4:5:6'), pool.clientNet('2001:db8:1:7:ffff::1'), 'two IPv6 addresses of one /48: one client (a /48 is one site: 65,536 /64s)');
    ok(pool.clientNet('2001:db8:2::1') !== pool.clientNet('2001:db8:1::1'), 'another /48: another client');
    eq(pool.clientNet('::ffff:10.0.0.7'), '10.0.0.7', 'an IPv4 address as it is');
    const form = await new Promise((res) => pool.handle({ method: 'POST', headers: { 'content-type': 'text/plain' }, socket: {}, resume() {} }, null, new URL('http://x/api/pool/lease'), (_, code) => res(code)));
    eq(form, 400, 'a POST that is not application/json (a form from another site): refused');
    const was = process.env.POOL_SECRET;
    process.env.POOL_SECRET = '33'.repeat(32);
    let threw = '';
    try { require('../api/pool.js').createPool({ dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no'); }, target: () => 24, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async () => '00' }); } catch (e) { threw = e.message; }
    ok(/secret or POOL_CHUNK_BITS is not the one/.test(threw), 'another secret on the same database: the pool will not start', threw);
    process.env.POOL_SECRET = 'xyz';
    threw = '';
    try { require('../api/pool.js').createPool({ dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no'); }, target: () => 24, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async () => '00' }); } catch (e) { threw = e.message; }
    ok(/must be hex/.test(threw), 'a secret that is not hex: refused (it was cut short silently before)');
    process.env.POOL_SECRET = was;
  }

  console.log('the numbers from the env (POOL_*, FOUND_*): a typo stops the start, naming the variable (it was NaN: a limit off without a word)');
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-env-'));
    const mk = () => require('../api/pool.js').createPool({ dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no'); }, target: () => 24, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async () => '00' });
    const tryEnv = (name, v) => {
      const was = process.env[name];
      process.env[name] = v;
      let threw = '', p = null;
      try { p = mk(); } catch (e) { threw = e.message; } finally { if (was === undefined) delete process.env[name]; else process.env[name] = was; }
      if (p) { p.stop(); p.db.close(); }
      return threw;
    };
    const NUMS = ['POOL_CHUNK_BITS', 'POOL_CHECKS_MEAN', 'POOL_TARGETS', 'POOL_REDO_WINDOW', 'POOL_REDO_DAYS', 'POOL_STRIKE_DAYS', 'POOL_LEASE_MINUTES', 'POOL_MAX_OPEN', 'POOL_MAX_OPEN_CAP', 'POOL_LEASES_PER_MINUTE', 'POOL_MAX_BACK_ADDR', 'POOL_MAX_BACK_NET', 'POOL_SHUFFLE_WAIT_MS', 'POOL_KEEP_DAYS', 'POOL_DB_VACUUM_MB', 'POOL_SWEEP_MS', 'POOL_PING_S', 'POOL_TEST_PUZZLE',
      'FOUND_CHECK_SECONDS', 'FOUND_RESEND_SECONDS', 'FOUND_CONFIRMATIONS', 'FOUND_KEYS_PER_MINUTE', 'FOUND_UNSIGNED_ALERT_MINUTES', 'FOUND_SMALL_HOLD_HOURS', 'LUCKY_HOURS'];
    const bad = NUMS.filter((n) => !new RegExp('^' + n + ' must be .* not "2O"$').test(tryEnv(n, '2O')));
    ok(!bad.length, 'each of the ' + NUMS.length + ' numbers set to "2O" (a letter O): refused, the message naming it', bad);
    const t1 = tryEnv('POOL_MAX_OPEN', '-5'), t2 = tryEnv('POOL_MAX_BACK_NET', '1.5'), t3 = tryEnv('POOL_SWEEP_MS', '10'), t4 = tryEnv('POOL_LEASE_MINUTES', '0');
    ok(/^POOL_MAX_OPEN must be a whole number from 1 to/.test(t1) && /^POOL_MAX_BACK_NET must be a whole number/.test(t2) && /^POOL_SWEEP_MS must be a whole number from 1000 to/.test(t3) && /^POOL_LEASE_MINUTES must be a whole number from 1/.test(t4), 'out of range: negative, a fraction where a count, a sweep under a second, a lease of 0 minutes: refused', [t1, t2, t3, t4]);
    eq([tryEnv('POOL_MAX_OPEN', ''), tryEnv('POOL_MAX_BACK_ADDR', '0'), tryEnv('POOL_SHUFFLE_WAIT_MS', '0'), tryEnv('FOUND_SMALL_HOLD_HOURS', '0'), tryEnv('POOL_MAX_BACK_NET', '1e9'), tryEnv('POOL_KEEP_DAYS', ' 30 ')].join('|'), '|||||', '... empty is the default; 0 where it means something (no pieces given back beyond those finished, no wait for a Shuffle\'s hash, no hold for small coins), 1e9 and spaces taken');
    fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('each puzzle\'s own count (puzzle_players), the lifetime count (players), and the work part\'s shares now');
  {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    // #24's work part is 0: a kit with 3 BTC of work for these
    const KX = Object.assign({}, K, { workSats: (n) => (n >= 20 ? 300000000 : 0) });
    let tg = [24, 25];
    const mk = () => require('../api/pool.js').createPool({
      dataDir: d2, secp: S, tx: T, kit: KX, node: async () => { throw new Error('no node in these tests'); },
      target: () => tg[0], targets: () => tg, solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let p2 = mk();
    const ck = (L) => { const l = p2.db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), from = (1n << BigInt(l.puzzle - 1)) + BigInt(l.chunk) * (1n << 16n); return JSON.parse(checksOf(p2.db, l.id)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    const B1 = A(711), B2 = A(712);
    const work = async (a, n, c) => { for (let i = 0; i < n; i++) { clock += 3; const L = (await p2.lease({ addr: a, slots: 256 }, c))[1]; eq(p2.report({ lease: L.lease, keys: ck(L), rate: 1e8 })[0], 200, a.slice(-6) + ' #' + L.puzzle + ': a piece credited'); } };
    await work(B1, 3, 'w1'); await work(B2, 1, 'w2');
    const q = (pz, a) => p2.db.prepare('SELECT * FROM puzzle_players WHERE puzzle = ? AND addr = ?').get(pz, a);
    ok(q(24, B1).chunks === 3 && q(24, B1).keys === 3 * 65536 && q(24, B2).chunks === 1, 'a credited piece counts for its puzzle', [q(24, B1), q(24, B2)]);
    let [, tp] = await new Promise((res) => p2.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool/top', 'http://x'), (_, c, b) => res([c, b])));
    ok(tp.puzzle === 24 && tp.work_btc === 3 && tp.players[0].addr === B1 && tp.players[0].share_sats === 225000000 && tp.players[1].share_sats === 75000000, '/api/pool/top: the current puzzle\'s top with what a find now pays each', tp);
    // a row an early version's lease left (a puzzle's own address, a string no claim can pay): never a share
    p2.db.prepare('INSERT INTO puzzle_players (puzzle, addr, chunks, keys) VALUES (?, ?, ?, ?)').run(24, PZ.address(30), 50, 1e9);
    p2.db.prepare('INSERT INTO puzzle_players (puzzle, addr, chunks, keys) VALUES (?, ?, ?, ?)').run(24, 'not-an-address', 50, 1e9);
    clock += 11;
    [, tp] = await new Promise((res) => p2.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool/top', 'http://x'), (_, c, b) => res([c, b])));
    const sh = Object.fromEntries(tp.players.map((x) => [x.addr, x.share_sats]));
    ok(sh[B1] === 225000000 && sh[B2] === 75000000 && !sh[PZ.address(30)] && !sh['not-an-address'], '... a puzzle\'s address or one no claim can pay gets no share, the others theirs as before', sh);
    // the pool moves on to #25 (#24 found and its claim mined: here the targets change): it starts from zero
    tg = [25, 26];
    await work(B2, 1, 'w3');
    ok(q(25, B2).chunks === 1 && !q(25, B1), '#25 counted on its own');
    const pl = (a) => p2.db.prepare('SELECT * FROM players WHERE addr = ?').get(a);
    ok(pl(B1).chunks === 3 && pl(B2).chunks === 2 && pl(B2).keys === 65536 + Number(1n << 16n), 'players keeps every address\'s count over all puzzles (the lifetime rating)', [pl(B1), pl(B2)]);
    [, tp] = await new Promise((res) => p2.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool/top', 'http://x'), (_, c, b) => res([c, b])));
    ok(tp.puzzle === 25 && tp.players.length === 1 && tp.players[0].addr === B2 && tp.players[0].share_sats === 300000000 && tp.players[0].keys_all === pl(B2).keys, '... the top is #25\'s alone (B2 all of its work part), keys_all over all puzzles', tp);
    const [, me1] = await new Promise((res) => p2.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool/me?addr=' + encodeURIComponent(B1), 'http://x'), (_, c, b) => res([c, b])));
    ok(me1.puzzle === 25 && me1.puzzle_keys === 0 && me1.puzzle_rank === null && me1.share_sats === 0 && me1.rank === 1, '/me: #25\'s own count and share (none for B1), the lifetime rank kept', me1);
    // a database from before the table: filled from the credited pieces at the start
    p2.stop(); p2.db.exec('DELETE FROM puzzle_players'); p2.db.close();
    p2 = mk();
    ok(q(24, B1).keys === 3 * 65536 && q(24, B2).chunks === 1 && q(25, B2).chunks === 1 && !q(25, B1), 'filled from the credited pieces on the first start with it', p2.db.prepare('SELECT * FROM puzzle_players').all());
    p2.stop(); p2.db.close();
    fs.rmSync(d2, { recursive: true, force: true });
  }

  console.log('the pages\' queries with 20,000 searchers and 300,000 pieces');
  db.exec('BEGIN');
  const ip = db.prepare('INSERT INTO players (addr, ref, first, last, chunks, keys) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 20000; i++) ip.run('x' + i, i % 10 ? 'x' + (i % 50) : null, i, i, 5, 1e10 + i);
  // the current puzzle's own counts (/api/pool/top and /me read them; players: over all puzzles)
  const TP = (await new Promise((res) => pool.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool', 'http://x'), (_, code, body) => res(body)))).puzzle;
  const iq = db.prepare('INSERT OR REPLACE INTO puzzle_players (puzzle, addr, chunks, keys) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 20000; i++) iq.run(TP, 'x' + i, 5, 1e10 + i);
  const il = db.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, expires, checks, status, rate, done_at) VALUES (?, 24, '1', ?, ?, ?, ?, '[]', 'done', 1e8, ?)");
  for (let i = 0; i < 300000; i++) il.run('y' + i, 'x' + (i % 20000), 'k' + (i % 20000), clock - 3e6 + i * 10, clock + i, clock - 3e6 + i * 10 + 100);
  db.exec('COMMIT');
  const http2 = (u) => new Promise((res) => pool.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL(u, 'http://x'), (_, code, body) => res([code, body])));
  for (const u of ['/api/pool', '/api/pool/top', '/api/pool/recent', '/api/pool/me?addr=' + FINDER, '/api/pool/history?range=30d']) {
    const t0 = performance.now(); const [code] = await http2(u); const ms = performance.now() - t0;
    ok(code === 200 && ms < (/history/.test(u) ? 2000 : 400), u + ': ' + ms.toFixed(0) + ' ms');
  }
  {
    // ranked by keys, not pieces (pieces differ in size between puzzles); ties (same keys, same pieces): the top and
    // each searcher's rank agree, place by place
    const [t1, t2] = [A(901), A(902)].sort(), t3 = A(903), t4 = A(904);
    ip.run(t2, null, 1, 1, 9999, 5e12); ip.run(t1, null, 1, 1, 9999, 5e12); ip.run(t3, null, 1, 1, 9000, 5e12); ip.run(t4, null, 1, 1, 99999, 4e12);
    iq.run(TP, t2, 9999, 5e12); iq.run(TP, t1, 9999, 5e12); iq.run(TP, t3, 9000, 5e12); iq.run(TP, t4, 99999, 4e12);
    const [, tp] = await http2('/api/pool/top'), ranks = [];
    for (const p of tp.players.slice(0, 4)) { const m = (await http2('/api/pool/me?addr=' + encodeURIComponent(p.addr)))[1]; ranks.push(m.rank === m.puzzle_rank ? m.rank : -1); }
    ok(tp.players.slice(0, 4).map((p) => p.addr).join() === [t1, t2, t3, t4].join() && ranks.every((r, i) => r === i + 1), 'ranks: the top by keys, pieces, then the address (more pieces, fewer keys ranks lower), and /me gives each the same place', [tp.players.slice(0, 4).map((p) => p.addr), ranks]);
  }

  console.log('the speed history, kept between minutes, is the one worked out anew');
  {
    // incremental history against a full recount (a second pool on the same database)
    const hist = (pl, r) => new Promise((res) => pl.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL('/api/pool/history?range=' + r, 'http://x'), (_, code, body) => res(body)));
    for (const r of ['24h', '7d', '30d', 'all']) await hist(pool, r);
    for (const step of [61, 3600, 86400 + 7]) {
      clock += step;
      for (let i = 0; i < 50; i++) { const d = clock - 1 - Math.floor(i * (step - 2) / 50); il.run('h' + clock + '_' + i, 'x' + i, 'k' + i, d - 3000 - i * 37, clock + 600, d); }
      const fresh = require('../api/pool.js').createPool({
        dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
        target: () => targets[0], targets: () => targets, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      });
      for (const r of ['24h', '7d', '30d', 'all']) {
        const a = await hist(pool, r), b = await hist(fresh, r);
        ok(a.points.length === b.points.length && a.points.every((pt, i) => pt[0] === b.points[i][0] && Math.abs(pt[1] - b.points[i][1]) <= 1e-9 * Math.max(1, b.points[i][1])), r + ', ' + step + ' s later: the same ' + a.points.length + ' points');
      }
      fresh.stop(); fresh.db.close();
    }
  }

  console.log('pieces given back unsearched: at most 21 a day per payout address, 210 per network');
  {
    const give = async (addr, client) => { clock += 3; const x = await pool.lease({ addr, slots: 256 }, client); if (x[0] === 200) pool.release({ lease: x[1].lease }); return x; };
    let x;
    for (let i = 0; i < 21; i++) { x = await give(A(300), 'g1'); if (x[0] !== 200) break; }
    eq(x[0], 200, '21 pieces taken and given back by one payout address: all given');
    x = await give(A(300), 'g1');
    ok(x[0] === 429 && /given back unsearched/.test(x[1].error), 'the 22nd: refused, it says why', x);
    eq((await give(A(300), 'g2'))[0], 429, '... from another network too (the address counts)');
    eq((await give(A(301), 'g1'))[0], 200, 'another address on the same network (an office): served');
    // the network: 210 a day, whatever the addresses
    for (let i = 0; i < 190; i++) { x = await give(A(400 + (i % 10)), 'g4'); if (x[0] !== 200) break; }
    eq(x[0], 200, '190 more from one network, 10 addresses: all given');
    for (let i = 0; i < 20; i++) x = await give(A(410 + i), 'g4');
    eq(x[0], 200, '... up to 210');
    x = await give(A(450), 'g4');
    eq(x[0], 429, 'the 211th from that network: refused, even for a new address');
    // a searcher who finishes pieces may give back as many more (Stop gives back the piece asked for ahead)
    for (let i = 0; i < 5; i++) { clock += 3; const L = (await pool.lease({ addr: A(500), slots: 256 }, 'g5'))[1]; eq(pool.report({ lease: L.lease, keys: checks(L) })[0], 200, 'a piece of A500 searched to the end (' + (i + 1) + ')'); }
    for (let i = 0; i < 26; i++) { x = await give(A(500), 'g5'); if (x[0] !== 200) break; }
    eq(x[0], 200, '5 pieces finished: 21 + 5 = 26 may go back');
    eq((await give(A(500), 'g5'))[0], 429, 'the 27th: refused');
    eq((await pool.lease({ addr: A(302), slots: 256 }, 'g3'))[0], 200, 'anyone else: served');
    clock += 86400 + 60;
    eq((await give(A(300), 'g1'))[0], 200, 'a day later: served again');
    // pieces a page ended because their puzzle is solved (410) run out or are given back, as the page leaves
    // them: not given back unsearched by the searcher's choice, so not counted
    const Ls = [];
    for (let i = 0; i < 21; i++) { clock += 3; Ls.push(await pool.lease({ addr: A(900), slots: 256 }, 'o1')); }
    ok(Ls.every((y) => y[0] === 200 && y[1].puzzle === 24), '21 pieces of #24 for one payout address');
    solved.add(24);
    Ls.forEach((y, i) => eq((i % 3 ? pool.ping({ lease: y[1].lease, rate: 1e8 }) : pool.report({ lease: y[1].lease, keys: [] }))[0], 410, '#24 solved: ' + (i % 3 ? 'a ping' : 'a report') + ' of piece ' + (i + 1) + ': 410'));
    pool.release({ lease: Ls[1][1].lease });
    clock += 2 * 3600; pool.sweep();
    ok(Ls.slice(2).every((y) => leaseOf(y[1].lease).status === 'expired') && leaseOf(Ls[1][1].lease).status === 'released', '... they run out (one given back)');
    solved.delete(24);
    clock += 3; x = await pool.lease({ addr: A(900), slots: 256 }, 'o1');
    ok(x[0] === 200, 'the next lease of that address: served (they do not count as given back unsearched)', x);
    if (x[0] === 200) pool.release({ lease: x[1].lease });
  }

  console.log('a piece given back before its first ping (the page\'s piece asked for ahead) does not count as given back unsearched');
  {
    // a searcher who Stops 22 times after half a piece: the piece searched (pinged with its speed) kept open by the
    // Stop, the one asked for ahead given back before its first ping. 22 given back, more than MAX_BACK
    let x;
    const kept = [];
    for (let i = 0; i < 22; i++) {
      clock += 3; const cur = await pool.lease({ addr: A(1200), slots: 256 }, 'st1');
      eq(pool.ping({ lease: cur[1].lease, rate: 1e8 })[0], 200, 'piece ' + (i + 1) + ': pinged');
      clock += 3; const nx = await pool.lease({ addr: A(1200), slots: 256 }, 'st1');
      pool.release({ lease: nx[1].lease }); kept.push(cur[1].lease);
    }
    eq(leaseOf(kept[0]).pinged, 2, '(a lease pinged with a speed: pinged 2)');
    clock += 3; x = await pool.lease({ addr: A(1200), slots: 256 }, 'st1');
    ok(x[0] === 200, '22 Stops (22 pieces given back before their first ping, the 22 searched kept): the next lease is served (it was 429)', x);
    for (const k of kept) pool.release({ lease: k });
    if (x[0] === 200) {
      eq(leaseOf(x[1].lease).pinged, null, '(a lease not pinged yet: pinged NULL)');
      pool.ping({ lease: x[1].lease, idle: true });
      eq(leaseOf(x[1].lease).pinged, 1, '... an idle ping marks it too');
      pool.release({ lease: x[1].lease });
    }
    // a ping costs nothing: one with no speed (rate 0) marks no piece searched, and a piece pinged and given back (or
    // over, done) offsets nothing. Taking a piece, pinging it with rate 0, taking another, giving both back: every
    // one counts (else MAX_BACK would double)
    for (let i = 0; i < 11; i++) {
      clock += 3; const a = await pool.lease({ addr: A(1202), slots: 256 }, 'st3'); if (a[0] !== 200) break;
      pool.ping({ lease: a[1].lease, rate: 0 });
      clock += 3; const b = await pool.lease({ addr: A(1202), slots: 256 }, 'st3'); if (b[0] !== 200) break;
      pool.release({ lease: b[1].lease }); pool.release({ lease: a[1].lease });
    }
    clock += 3; x = await pool.lease({ addr: A(1202), slots: 256 }, 'st3');
    ok(x[0] === 429, 'pinged with rate 0 and given back, every other one unpinged: 22 given back, refused (it was served: 11 counted)', x);
    // nor with a speed, once given back: only an open piece offsets one given back unpinged
    for (let i = 0; i < 11; i++) {
      clock += 3; const a = await pool.lease({ addr: A(1203), slots: 256 }, 'st4'); if (a[0] !== 200) break;
      pool.ping({ lease: a[1].lease, rate: 1e8 });
      clock += 3; const b = await pool.lease({ addr: A(1203), slots: 256 }, 'st4'); if (b[0] !== 200) break;
      pool.release({ lease: b[1].lease }); pool.release({ lease: a[1].lease });
    }
    clock += 3; x = await pool.lease({ addr: A(1203), slots: 256 }, 'st4');
    ok(x[0] === 429, '... the same with a speed in its ping: refused', x);
    // pieces kept open, pinged only with rate 0: they offset nothing
    const open0 = [];
    for (let i = 0; i < 5; i++) { clock += 3; const a = await pool.lease({ addr: A(1204), slots: 256 }, 'st5'); pool.ping({ lease: a[1].lease, rate: 0 }); open0.push(a[1].lease); }
    for (let i = 0; i < 21; i++) { clock += 3; x = await pool.lease({ addr: A(1204), slots: 256 }, 'st5'); if (x[0] !== 200) break; pool.release({ lease: x[1].lease }); }
    clock += 3; x = await pool.lease({ addr: A(1204), slots: 256 }, 'st5');
    ok(x[0] === 429, '5 pieces open, pinged with rate 0 only, 21 given back unpinged: refused (it was served: 16 counted)', x);
    for (const k of open0) pool.release({ lease: k });
    // never pinged: every one counts (else leasing and giving back would be free)
    for (let i = 0; i < 21; i++) { clock += 3; x = await pool.lease({ addr: A(1201), slots: 256 }, 'st2'); if (x[0] !== 200) break; pool.release({ lease: x[1].lease }); }
    clock += 3; x = await pool.lease({ addr: A(1201), slots: 256 }, 'st2');
    ok(x[0] === 429, 'a client that never pings: 21 given back, the 22nd refused as before', x);
  }

  console.log('an invite from a puzzle\'s own address is dropped');
  {
    clock += 3; const x = await pool.lease({ addr: A(1300), ref: PZ.address(66), slots: 256 }, 'rf1');
    ok(x[0] === 200 && leaseOf(x[1].lease).ref === null, 'the lease served, its ref left empty', leaseOf(x[1].lease).ref);
    pool.release({ lease: x[1].lease });
  }

  Date.now = realNow;
  console.log('the report of what the limits did (api/limits.js)');
  const rep = require('child_process').execFileSync(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'api', 'limits.js'), dir, '100000']).toString();
  ok(/Per day/.test(rep) && /What a limit of N would have refused/.test(rep) && /per address 3/.test(rep) && /refused: open/.test(rep), 'it runs on the pool\'s database and answers each question');
  ok(/per IP\s+\d+\s+\d+\s+\d+\s+32/.test(rep), 'it sees the 32 pieces one IP held at once', rep.split('\n').filter((l) => /^per IP /.test(l))[0]);
  console.log('check keys: at least one, 1 + Poisson(191) among 255 slots; a page with fewer slots is told to reload');
  {
    const draw = async (slots, n, tag, keep) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        clock += 3;
        const L = (await pool.lease(Object.assign({ addr: A(600 + (i % 30)) }, slots ? { slots } : {}), tag + (i % 30)))[1];
        if (!L || !L.lease) continue;
        out.push({ targets: L.targets.length, checks: JSON.parse(checksOf(db, L.lease)).length, L });
        if (!keep) pool.release({ lease: L.lease });
      }
      return out;
    };
    const now = await draw(256, 300, 'pz');
    const mean = now.reduce((a, b) => a + b.checks, 0) / now.length, kinds = new Set(now.map((x) => x.checks));
    ok(now.length >= 250 && now.every((x) => x.targets === 256), 'every lease has 256 targets (the puzzle, then checks and decoys): ' + now.length + ' leases');
    ok(mean > 186 && mean < 198, 'on average about 192 checks (' + mean.toFixed(1) + ')');
    ok(now.every((x) => x.checks >= 1 && x.checks <= 254) && kinds.size >= 20, 'never none, never past 254, and widely spread (' + kinds.size + ' counts, ' + Math.min(...kinds) + '-' + Math.max(...kinds) + ')');
    const empty = (await draw(256, 60, 'pe', true)).map((x) => pool.report({ lease: x.L.lease, keys: [], rate: 1e8 })[0]);
    ok(empty.every((c) => c === 422), 'an empty report is refused, every time (' + empty.length + ' of ' + empty.length + ')');
    eq(pool.stats().checks_mean, 192, '/api/pool tells the mean, no range to aim for');
    // a page whose engine holds fewer than 256 targets (an old page, or a client that names fewer slots
    // to get fewer check keys) is told to reload
    const issued0 = db.prepare('SELECT COUNT(*) AS n FROM leases').get().n;
    for (const slots of [undefined, 0, 2, 32, 255, '255', 'x']) {
      clock += 3;
      const r = await pool.lease(Object.assign({ addr: A(650) }, slots === undefined ? {} : { slots }), 'ms1');
      ok(r[0] === 426 && /reload/.test(r[1].error), 'slots ' + JSON.stringify(slots) + ': 426, reload (an old page got a piece with about 20 checks)', r);
    }
    eq(db.prepare('SELECT COUNT(*) AS n FROM leases').get().n, issued0, '... and no piece handed out for them');
    clock += 3; const rNew = await pool.lease({ addr: A(651), slots: 256 }, 'ms2');
    clock += 3; const rMore = await pool.lease({ addr: A(651), slots: 1024 }, 'ms2');
    ok(rNew[0] === 200 && rNew[1].targets.length === 256 && rMore[0] === 200 && rMore[1].targets.length === 256, 'slots 256 (and more): a piece with 256 targets');
    pool.release({ lease: rNew[1].lease }); pool.release({ lease: rMore[1].lease });
    const st = pool.stats();
    ok(st.finder_btc === K.finderSats(st.puzzle) / 1e8 && st.work_btc === K.workSats(st.puzzle) / 1e8 && st.finder_btc + st.work_btc === Math.floor(st.puzzle / 10) - 1 && st.work_top === 50, '/api/pool tells the finder\'s bonus and the work part as the server pays them (claimkit): ' + st.finder_btc + ' + ' + st.work_btc + ' BTC on #' + st.puzzle, st);
    eq(st.lucky_hours, Number(process.env.LUCKY_HOURS || 24), '/api/pool tells how long a /play or lucky key kept without an address waits for one (LUCKY_HOURS)');
  }

  console.log('a failed report sends back the pieces that browser was credited for lately (its own token only)');
  {
    const tA = 'a1'.repeat(16), tB = 'b2'.repeat(16), tC = 'c3'.repeat(16), addr = A(700);
    let k = 0;
    const take = async (who, a) => { clock += 3; k++; return (await pool.lease(Object.assign({ addr: a || addr, slots: 256 }, who ? { who } : {}), 'rd' + (k % 25)))[1]; };
    const credit = async (who, n) => { for (let i = 0; i < n; i++) { const L = await take(who); eq(pool.report({ lease: L.lease, keys: checks(L), rate: 1e8 })[0], 200, null); } };
    const fail = async (who, a) => { const L = await take(who, a); return pool.report({ lease: L.lease, keys: [], rate: 1e8 }); };
    const doneOf = (who) => db.prepare("SELECT COUNT(*) AS n FROM leases WHERE who = ? AND status = 'done'").get(who).n;
    const whoA = () => db.prepare("SELECT who FROM leases WHERE who IS NOT NULL ORDER BY rowid DESC LIMIT 1").get().who;
    // (earlier cases wrote rows of their own: the difference between the two counts must stay what it was)
    const gap = () => db.prepare('SELECT SUM(chunks) AS n FROM totals').get().n - db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n;
    const gap0 = gap(), sumOk = () => gap() === gap0;
    await credit(tA, 80);
    const hA = whoA();
    ok(/^[0-9a-f]{16}$/.test(hA) && hA !== tA.slice(0, 16), 'the server keeps a keyed hash of the token, not the token');
    eq(doneOf(hA), 80, 'browser A: 80 pieces credited');
    const pBefore = db.prepare('SELECT chunks FROM players WHERE addr = ?').get(addr).chunks;
    let r = await fail(tB);
    eq(r[0] + '/' + r[1].back, '422/0', "another browser's failed report under the same address sends back none of A's");
    r = await fail(null);
    eq(r[0] + '/' + r[1].back, '422/0', 'a page with no token: its failure sends back nothing (no history to name)');
    eq(doneOf(hA), 80, "A's 80 pieces untouched by both");
    r = await fail(tA);
    eq(r[0] + '/' + r[1].back, '422/64', "A's own first failed report: its last 64 pieces go back");
    ok(/64 pieces this browser was credited for/.test(r[1].error), 'and the page is told so: ' + r[1].error);
    eq(doneOf(hA), 16, 'A keeps the 16 older ones');
    eq(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE who = ? AND status = 'redo'").get(hA).n, 64, 'the 64 marked redo');
    eq(db.prepare('SELECT chunks FROM players WHERE addr = ?').get(addr).chunks, pBefore - 64, "the address's credit lowered by them");
    ok(sumOk(), 'the totals still equal the pieces credited');
    await credit(tA, 5);
    clock += 86400;
    r = await fail(tA);
    eq(r[0] + '/' + r[1].back, '422/21', 'a second failure within a week: all of its pieces of the last 30 days go back (16 + 5)');
    eq(doneOf(hA), 0, 'A has none credited left');
    ok(sumOk(), 'the totals still equal the pieces credited');
    const back = new Set(db.prepare("SELECT puzzle || ':' || chunk AS c FROM leases WHERE who = ? AND status = 'redo'").all(hA).map((x) => x.c));
    const waiting = db.prepare('SELECT COUNT(*) AS n FROM retry').get().n;
    let again = 0, refused = 0;
    for (let i = 0; i < waiting; i++) { const L = await take(tC, A(701 + (i % 7))); const l = leaseOf(L.lease); if (back.has(l.puzzle + ':' + l.chunk)) again++; if (pool.report({ lease: L.lease, keys: checks(L), rate: 1e8 })[0] !== 200) refused++; }
    eq(again + '/' + refused, back.size + '/0', 'the retry list handed out (' + waiting + ' pieces): every one of the ' + back.size + ' sent back among them, each credited to its new searcher');
    ok(sumOk(), 'the totals still equal the pieces credited');
    ok(!db.prepare("SELECT 1 FROM leases WHERE who IS NOT NULL AND status IN ('done', 'failed', 'redo') AND checks IS NOT NULL").get(), 'a reported piece keeps no check places');
  }

  console.log('a redo takes the credit back whole: the searcher as if those pieces had never been credited');
  {
    // on the tests' clock again (past every piece written so far), so these pieces are the latest
    Date.now = () => clock * 1000;
    let k = 0;
    const SZ = 1 << 16;
    const take = async (who, addr, ref) => { clock += 7; k++; return (await pool.lease(Object.assign({ addr, slots: 256, who }, ref ? { ref } : {}), 'rw' + (k % 25)))[1]; };
    const credit = async (who, addr, n, ref) => { for (let i = 0; i < n; i++) { const L = await take(who, addr, ref); clock += 40; eq(pool.report({ lease: L.lease, keys: checks(L), rate: 1e8 })[0], 200, null); } };
    const fail = async (who, addr) => { const L = await take(who, addr); return pool.report({ lease: L.lease, keys: [], rate: 1e8 }); };
    const gaps = () => { const t = db.prepare('SELECT SUM(chunks) AS c, SUM(keys) AS k FROM totals').get(), d = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n; return [t.c - d, t.k - d * SZ].join('/'); };
    const g0 = gaps();
    const get = (pl, u) => new Promise((res) => pl.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL(u, 'http://x'), (_, code, body) => res(body)));
    const sameHistory = async () => {
      const fresh = require('../api/pool.js').createPool({
        dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
        target: () => targets[0], targets: () => targets, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      });
      let all = true;
      for (const r of ['24h', '7d', '30d', 'all']) {
        const a = await get(pool, '/api/pool/history?range=' + r), b = await get(fresh, '/api/pool/history?range=' + r);
        all = all && a.points.length === b.points.length && a.points.every((pt, i) => pt[0] === b.points[i][0] && Math.abs(pt[1] - b.points[i][1]) <= 1e-9 * Math.max(1, b.points[i][1]));
      }
      fresh.stop(); fresh.db.close();
      return all;
    };
    // some of an address's pieces: another browser's three stay, this one's four go back
    const X = A(800), tD = 'd4'.repeat(16), tE = 'e5'.repeat(16);
    await credit(tE, X, 3);
    await credit(tD, X, 4);
    for (const r of ['24h', '7d', '30d', 'all']) await get(pool, '/api/pool/history?range=' + r); // the buckets kept, the four pieces in them
    clock += 5;
    eq((await fail(tD, X))[1].back, 4, "a failed report: this browser's four pieces go back");
    const p = db.prepare('SELECT * FROM players WHERE addr = ?').get(X);
    const w = db.prepare("SELECT COUNT(*) AS n, MIN(issued) AS first, MAX(done_at) AS last, MIN(done_at) AS joined FROM leases WHERE addr = ? AND status = 'done'").get(X);
    eq([p.chunks, p.keys, p.first, p.last, p.joined].join(), [3, 3 * SZ, w.first, w.last, w.joined].join(), 'the searcher: 3 pieces, their keys, first, last and joined from the pieces left');
    ok(await sameHistory(), 'the speed history: the same as worked out anew');
    eq(gaps(), g0, 'the totals equal the pieces credited');
    const Y = A(801), INV = A(802), tF = 'f6'.repeat(16);
    await credit(tF, Y, 3, INV);
    eq(pool.me(INV)[1].refs, 1, 'invited by INV, three pieces credited');
    // Early bird (POOL_EARLY_BIRD, on by default): given with the first credited piece, kept; off: nobody new
    ok(pool.me(Y)[1].early === clock, 'Early bird: given at the credit that brings its keys to POOL_EARLY_BIRD_PIECES pieces\' worth (3 here)', pool.me(Y)[1].early);
    { const W = A(804), Lw = await take('b8'.repeat(16), W); pool.ping({ lease: Lw.lease, rate: 1e8 });
      clock += 3; const sw = pool.me(W)[1].speed, sp = pool.stats().speed; pool.release({ lease: Lw.lease }); clock += 3;
      ok(Math.abs(sw - 1e8) < 1 && sw <= sp + 1 && pool.me(W)[1].speed === 0, "an address's live speed: its tab's pinged rate while it searches, 0 once it stops", sw); }
    { const Z = A(803); await credit('a7'.repeat(16), Z, 2); ok(pool.me(Z)[1].chunks === 2 && pool.me(Z)[1].early === null && (await get(pool, '/api/pool')).early_bird_keys === 3 * 65536, '... not with 2 pieces of 3'); }
    { const tp = (await get(pool, '/api/pool/top')).players;
      ok(tp.length && tp.every((x) => 'early' in x && Number.isFinite(x.speed) && x.speed >= 0) && typeof pool.me(Y)[1].speed === 'number' && tp.some((x) => x.early > 0) && (await get(pool, '/api/pool')).early_bird === true, '... the top carries it (and each address\'s live speed), and /api/pool says it is still given'); }
    {
      const mkE = (on) => { process.env.POOL_EARLY_BIRD = on; const f = require('../api/pool.js').createPool({
        dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
        target: () => targets[0], targets: () => targets, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      }); delete process.env.POOL_EARLY_BIRD; return f; };
      const had = db.prepare('SELECT early FROM players WHERE addr = ?').get(Y).early;
      db.prepare('UPDATE players SET early = NULL WHERE addr = ?').run(X);
      const off = mkE('0');
      ok(off.me(X)[1].early === null && off.me(Y)[1].early === had && (await get(off, '/api/pool')).early_bird === false, 'POOL_EARLY_BIRD=0: an address without it gets none at start, one with it keeps it; /api/pool says it is no longer given');
      off.stop(); off.db.close();
      const on = mkE('1');
      ok(on.me(X)[1].early > 0 && on.me(A(803))[1].early === null, 'on again: every searcher with the work and without it gets it at start, one short of it does not');
      on.stop(); on.db.close();
    }
    ok((await get(pool, '/api/pool/recent')).events.some((e) => e.addr === Y && e.kind === 'joined'), '... a "joined" line in the recent list');
    for (const r of ['24h', '7d', '30d', 'all']) await get(pool, '/api/pool/history?range=' + r);
    clock += 5;
    eq((await fail(tF, Y))[1].back, 3, 'a failed report: all three go back');
    ok(!db.prepare('SELECT 1 FROM players WHERE addr = ?').get(Y), 'no searcher row left');
    const m = pool.me(Y)[1];
    ok(m.chunks === 0 && m.keys === 0 && m.rank === null, 'me: no pieces, no keys, no rank');
    eq(pool.me(INV)[1].refs + '/' + pool.me(INV)[1].ref_keys, '0/0', "the inviter's link: gone, with its keys");
    ok(!(await get(pool, '/api/pool/top')).players.some((x) => x.addr === Y), 'not in the top');
    ok(!(await get(pool, '/api/pool/recent')).events.some((e) => e.addr === Y && e.kind !== 'failed'), 'in the recent list only its failed report: no piece, no "joined"');
    ok(await sameHistory(), 'the speed history: the same as worked out anew');
    eq(gaps(), g0, 'the totals equal the pieces credited');
    Date.now = realNow;
  }

  console.log('housekeeping: pieces given back, run out or failed dropped after 30 days');
  {
    const kept = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n;
    const back = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status IN ('released', 'expired', 'failed', 'redo')").get().n;
    ok(back > 0, 'some given back today (' + back + ')');
    let x = pool.prune();
    eq(x.leases, 0, 'none of them older than 30 days: none dropped');
    const saved = clock; clock += 31 * 86400; Date.now = () => clock * 1000;
    x = pool.prune();
    eq(x.leases, back, 'a month later: all ' + back + ' dropped');
    eq(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n, kept, 'the finished pieces all kept (' + kept + ')');
    ok(!db.prepare('SELECT 1 FROM players WHERE chunks = 0').get(), 'no searcher without a finished piece left');
    clock = saved; Date.now = realNow;
  }

  console.log('the order of the pieces: the Feistel rounds with precomputed HMAC pads give createHmac\'s order');
  {
    // #40: 2^23 pieces of 2^16 (a 23-bit Feistel, unbalanced halves), two Shuffles; the lease order against the
    // permutation worked out here with plain crypto.createHmac. Must stay bit-identical
    const crypto = require('crypto'), d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-f-'));
    let tip = 210 * 4000;
    const fp = require('../api/pool.js').createPool({
      dataDir: d2, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
      target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => tip, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    const secret = Buffer.from(process.env.POOL_SECRET, 'hex'), count = 1n << 23n, w = 23;
    const refPerm = (idx, hash) => {
      const key = crypto.createHmac('sha256', secret).update(['shuffle', 40, idx, hash].join('|')).digest();
      const h = Math.ceil(w / 2), lo = BigInt(w - h), hi = BigInt(h), mL = (1n << lo) - 1n, mH = (1n << hi) - 1n;
      const F = (r, x, bits) => BigInt('0x' + crypto.createHmac('sha256', key).update(r + ':' + x.toString(16)).digest('hex').slice(0, 16)) & ((1n << bits) - 1n);
      const enc = (x) => { let L = x >> lo, R = x & mL; for (let r = 0; r < 4; r++) { if (r % 2 === 0) L = (L ^ F(r, R, hi)) & mH; else R = (R ^ F(r, L, lo)) & mL; } return (L << lo) | R; };
      const dec = (y) => { let L = y >> lo, R = y & mL; for (let r = 3; r >= 0; r--) { if (r % 2 === 0) L = (L ^ F(r, R, hi)) & mH; else R = (R ^ F(r, L, lo)) & mL; } return (L << lo) | R; };
      return { fwd(x) { let y = enc(x); while (y >= count) y = enc(y); return y; }, inv(y) { let x = dec(y); while (x >= count) x = dec(x); return x; } };
    };
    const hashAt = (h) => h.toString(16).padStart(64, '0');
    const got = async (n, tag) => { const out = []; for (let i = 0; i < n; i++) { const r = await fp.lease({ addr: FINDER, slots: 256 }, tag + i); out.push((BigInt(r[1].from) - (1n << 39n)) >> 16n); } return out; };
    const P1 = refPerm(1, hashAt(210 * 4000)), first = await got(150, 'fa');
    eq(first.map(String).join(), Array.from({ length: 150 }, (_, i) => P1.fwd(BigInt(i))).map(String).join(), 'the first Shuffle: 150 pieces, each the one createHmac\'s network gives');
    tip += 210;
    const P2 = refPerm(2, hashAt(210 * 4001)), want = [];
    for (let c = 0n; want.length < 150; c++) { const x = P2.fwd(c); if (P1.inv(x) >= 150n) want.push(x); }
    const second = await got(150, 'fb');
    eq(second.map(String).join(), want.map(String).join(), 'the second: 150 more, the first one\'s pieces skipped through the inverse, the same');
    const issued = () => fp2.db.prepare('SELECT chunk FROM issued WHERE puzzle = 40').all().map((r) => r.chunk).sort().join();
    let fp2 = fp;
    const all = first.concat(second).map(String).sort().join();
    eq(issued(), all, 'the pieces handed out are written down, each once (' + (first.length + second.length) + ')');
    // a database from before the table: built from the Shuffles' counters and the leases, then the same order goes on
    fp.stop(); fp.db.close();
    {
      const { DatabaseSync } = require('node:sqlite'), raw = new DatabaseSync(path.join(d2, 'pool.db'));
      raw.exec("DROP TABLE issued; DELETE FROM meta WHERE k = 'issued'; DELETE FROM leases WHERE rowid % 3 = 0");
      raw.close();
    }
    fp2 = require('../api/pool.js').createPool({
      dataDir: d2, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
      target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => tip, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    eq(issued(), all, 'an old database (a third of its leases gone): the same pieces written down, from the Shuffles\' counters');
    const want3 = [];
    for (let c = BigInt(fp2.db.prepare('SELECT counter FROM shuffles WHERE idx = 2').get().counter); want3.length < 100; c++) { const x = P2.fwd(c); if (P1.inv(x) >= 150n && !second.includes(x)) want3.push(x); }
    const third = []; for (let i = 0; i < 100; i++) { const r = await fp2.lease({ addr: FINDER, slots: 256 }, 'fc' + i); third.push((BigInt(r[1].from) - (1n << 39n)) >> 16n); }
    eq(third.map(String).join(), want3.map(String).join(), '... and the next 100 the ones the old way gave (none handed out twice)');
    tip += 210;
    const P3 = refPerm(3, hashAt(210 * 4002)), want4 = [], had = new Set(first.concat(second, third).map(String));
    for (let c = 0n; want4.length < 100; c++) { const x = P3.fwd(c); if (P1.inv(x) >= 150n && P2.inv(x) >= BigInt(fp2.db.prepare('SELECT counter FROM shuffles WHERE idx = 2').get().counter)) want4.push(x); }
    const fourth = []; for (let i = 0; i < 100; i++) { const r = await fp2.lease({ addr: FINDER, slots: 256 }, 'fd' + i); fourth.push((BigInt(r[1].from) - (1n << 39n)) >> 16n); }
    eq(fourth.map(String).join(), want4.map(String).join(), 'a third Shuffle: the pieces of both before skipped, as through their inverses');
    ok(fourth.every((x) => !had.has(String(x))), '... none of them handed out before');
    fp2.stop(); fp2.db.close();
    fs.rmSync(d2, { recursive: true, force: true });
  }

  console.log('per-network limits for fast cards: a farm of 8 x RTX 5090 behind one IP and an office of 200 browsers get no 429; a flood with no reports is still held');
  {
    // #40 in pieces of 2^16 (plenty); a clock in milliseconds
    let ms = clock * 1000;
    Date.now = () => ms;
    const made = [];
    const mk = (env) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
      Object.assign(process.env, env || {});
      const p = require('../api/pool.js').createPool({
        dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
        target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      });
      for (const k of Object.keys(env || {})) delete process.env[k];
      made.push([p, d]);
      return p;
    };
    const keysOf = (p, id) => {
      const l = p.db.prepare('SELECT * FROM leases WHERE id = ?').get(id), from = (1n << 39n) + BigInt(l.chunk) * (1n << 16n);
      return JSON.parse(checksOf(p.db, id)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
    };
    const openOf = (p, c) => p.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE client = ? AND status = 'open'").get(c).n;
    const who = (i) => (i + 1).toString(16).padStart(32, '0');

    // a 3090 searches ~1.7 G keys/s, a piece of 2^33 in ~5 s; a 5090 ~3x: a piece every 1.7 s. Each tab holds its piece
    // and the next (asked for ahead); a refusal would stop a tab for 30 s
    const pf = mk();
    const tabs = Array.from({ length: 8 }, (_, i) => ({ who: who(i), q: [], at: ms + i * 200 }));
    let given = 0, no = [], peak = 0, bad = 0;
    const take = async (tb) => {
      const r = await pf.lease({ addr: A(800), slots: 256, who: tb.who }, 'farm');
      if (r[0] === 200) { given++; tb.q.push(r[1].lease); } else no.push(r[1].error);
    };
    for (const tb of tabs) { await take(tb); await take(tb); }
    const end = ms + 5 * 60000;
    while (true) {
      const tb = tabs.reduce((a, b) => (a.at <= b.at ? a : b));
      if (tb.at > end) break;
      ms = tb.at;
      const id = tb.q.shift();
      if (id && pf.report({ lease: id, keys: keysOf(pf, id), rate: 5e9 })[0] !== 200) bad++;
      while (tb.q.length < 2) { const n0 = tb.q.length; await take(tb); if (tb.q.length === n0) break; }
      peak = Math.max(peak, openOf(pf, 'farm'));
      tb.at += 1700;
    }
    ok(!no.length && !bad && given > 1400, '8 x RTX 5090 behind one IP for 5 minutes: ' + given + ' pieces (~' + Math.round(given / 5) + ' a minute), not one refused (30 a minute were: 8 cards idled 30 s at each 429)', no.slice(0, 3));
    ok(peak <= 16, '... holding ' + peak + ' open at most');

    // an office or a CGNAT: 200 browsers behind one IP start at once, each its piece and the next (two leases a second)
    const po = mk();
    let oNo = 0;
    for (let i = 0; i < 200; i++) for (let k = 0; k < 2; k++) { ms += 500; const r = await po.lease({ addr: A(900 + i), slots: 256, who: who(i) }, 'office'); if (r[0] !== 200) oNo++; }
    ok(oNo > 0 && openOf(po, 'office') === 256, '200 browsers from a cold start: 256 open at first (' + oNo + ' asks refused)');
    // the first pieces come in (a slow card: a few minutes each): each browser with a piece credited may hold 3 more
    const first = po.db.prepare("SELECT id FROM leases WHERE rowid IN (SELECT MIN(rowid) FROM leases WHERE client = 'office' AND status = 'open' GROUP BY who) ORDER BY rowid LIMIT 60").all();
    ms += 3 * 60000;
    eq(first.filter((l) => po.report({ lease: l.id, keys: keysOf(po, l.id), rate: 5e8 })[0] === 200).length, 60, '... 60 of them credited a piece (a slow card: minutes each)');
    let late = 0;
    for (let i = 0; i < 200; i++) {
      const held = po.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE client = 'office' AND status = 'open' AND addr = ?").get(A(900 + i)).n;
      for (let k = held; k < 2; k++) { ms += 500; const r = await po.lease({ addr: A(900 + i), slots: 256, who: who(i) }, 'office'); if (r[0] !== 200) late++; }
    }
    ok(!late && openOf(po, 'office') === 400, '... 60 browsers credited a piece: room for 180 more, every browser holds its two (' + openOf(po, 'office') + ' open, ' + late + ' refused)');

    // a flood: one network asking nonstop, no report
    const pz = mk();
    let fl = 0, r;
    for (;;) { ms += 50; r = await pz.lease({ addr: A(950), slots: 256 }, 'flood'); if (r[0] !== 200) break; fl++; }
    ok(fl === 256 && r[0] === 429 && /too many pieces open/.test(r[1].error), 'a flood with no reports: held at 256 open (' + fl + '), then 429', r);
    for (const l of pz.db.prepare("SELECT id FROM leases WHERE client = 'flood' AND status = 'open'").all()) pz.release({ lease: l.id });
    ms += 50; r = await pz.lease({ addr: A(951), slots: 256 }, 'flood');
    ok(r[0] === 429 && /given back unsearched/.test(r[1].error), '... all given back unsearched: refused for the day (the pieces given back count)', r);

    // `who` is the page's own token: one made anew for each piece credited counts as a browser each, 3 more open for
    // every piece. Capped at 4 x POOL_MAX_OPEN (8 here: 32)
    const pw = mk({ POOL_MAX_OPEN: '8' });
    let wn = 0, wheld = 0;
    for (let i = 0; i < 20; i++) { ms += 1000; const x = await pw.lease({ addr: A(970), slots: 256, who: who(100 + i) }, 'rot'); if (x[0] === 200 && pw.report({ lease: x[1].lease, keys: keysOf(pw, x[1].lease), rate: 1e9 })[0] === 200) wn++; }
    for (;;) { ms += 200; const x = await pw.lease({ addr: A(971), slots: 256, who: who(200 + wheld) }, 'rot'); if (x[0] !== 200) { r = x; break; } wheld++; }
    ok(wn === 20 && wheld === 32 && /too many pieces open/.test(r[1].error), '20 pieces credited, each under a new token (20 "browsers": 8 + 60 = 68 open): held at 32 open (' + wheld + ')', r);
    const pw2 = mk({ POOL_MAX_OPEN: '8' });
    let wheld2 = 0;
    for (let i = 0; i < 4; i++) { ms += 1000; const x = await pw2.lease({ addr: A(972), slots: 256, who: who(300 + i) }, 'few'); pw2.report({ lease: x[1].lease, keys: keysOf(pw2, x[1].lease), rate: 1e9 }); }
    for (;;) { ms += 200; const x = await pw2.lease({ addr: A(973), slots: 256, who: who(400) }, 'few'); if (x[0] !== 200) break; wheld2++; }
    eq(wheld2, 20, '... 4 browsers credited: 8 + 12 = 20 open, as before (under the cap)');

    // the rate: only leases given count. A limit of 30 a minute to see it
    const pr = mk({ POOL_LEASES_PER_MINUTE: '30', POOL_MAX_BACK_NET: '1e9', POOL_MAX_BACK_ADDR: '1e9' });
    ms = Math.ceil(ms / 60000) * 60000;
    const t0 = ms, rq = async (c) => { const x = await pr.lease({ addr: A(960), slots: 256, who: who(1) }, c); if (x[0] === 200) pr.release({ lease: x[1].lease }); return x; };
    let g = 0;
    for (let i = 0; i < 30; i++) { ms += 100; if ((await rq('rt'))[0] === 200) g++; }
    ms += 100; r = await rq('rt');
    ok(g === 30 && r[0] === 429 && /too many requests/.test(r[1].error), '30 given in a minute, the 31st: 429', r);
    let back = -1;
    while (ms < t0 + 125000) { ms += 1000; if ((await rq('rt'))[0] === 200) { back = ms - t0; break; } }
    ok(back > 0 && back <= 121000, 'asked every second while refused: given again ' + Math.round(back / 1000) + ' s after the first (the refusals counted too: never again while it kept asking)');
    // a network that reports what it takes may take more than the base
    ms = Math.ceil(ms / 60000) * 60000 + 120000;
    const per = [];
    for (let m = 0; m < 6; m++) {
      let n = 0;
      for (let i = 0; i < 60; i++) {
        ms += 1000;
        const x = await pr.lease({ addr: A(961), slots: 256, who: who(2) }, 'rp');
        if (x[0] === 200) { n++; pr.report({ lease: x[1].lease, keys: keysOf(pr, x[1].lease), rate: 1e9 }); }
      }
      per.push(n);
    }
    ok(per[0] < 50 && per[5] >= 55 && per.every((n, i) => !i || n >= per[i - 1]), 'a piece a second, each reported: ' + per.join(', ') + ' a minute (the base 30, then 2 for each piece credited a minute)');

    // a network's live speed: at most the floor on its pings' word alone, past it twice what its credited pieces
    // brought over the last 5 min (a farm of any size behind one router shows whole once it reports)
    {
      const pn = mk({ POOL_NET_SPEED_FLOOR: '2000' });
      const sp = () => pn.stats().speed;
      const tabs3 = [0, 1, 2].map((i) => who(50 + i));
      const held = [];
      for (const w of tabs3) { const r = await pn.lease({ addr: A(850), slots: 256, who: w }, 'bigfarm'); held.push(r[1].lease); pn.ping({ lease: r[1].lease, rate: 5000 }); }
      ms += 2000;
      eq(sp(), 2000, 'three tabs pinging 5000 keys/s each, nothing credited yet: shown at the floor (2000)');
      // 12 pieces credited from another tab of the network: twice 12 x 2^16 keys over 300 s = 5243
      const w4 = who(60);
      for (let i = 0; i < 12; i++) { const r = await pn.lease({ addr: A(850), slots: 256, who: w4 }, 'bigfarm'); ms += 1000; pn.report({ lease: r[1].lease, keys: keysOf(pn, r[1].lease), rate: 65536 }); }
      for (const id of held) pn.ping({ lease: id, rate: 5000 });
      ms += 1000;
      eq(Math.round(sp()), Math.round(2 * 12 * 65536 / 300), '12 pieces credited in 5 min: shown at twice what they brought (2 x 12 x 2^16 / 300)');
      eq(Math.round(pn.me(A(850))[1].speed), Math.round(sp()), "... and the address's live speed is the network's");
      for (let i = 0; i < 30; i++) { const r = await pn.lease({ addr: A(850), slots: 256, who: w4 }, 'bigfarm'); ms += 1000; pn.report({ lease: r[1].lease, keys: keysOf(pn, r[1].lease), rate: 65536 }); }
      for (const id of held) pn.ping({ lease: id, rate: 5000 });
      ms += 1000;
      eq(sp(), 15000, '42 pieces credited: the three tabs shown whole (15000)');
      ms += 400000;
      for (const id of held) pn.ping({ lease: id, rate: 5000 });
      eq(sp(), 2000, 'no piece credited in the last 5 min: back to the floor');
    }

    // a searcher's own chart and devices (its page): from the pieces credited, whoever searched them
    {
      const pd = mk();
      // (/me/devices is kept 10 s: each read here a little later)
      const ad = A(860), get2 = (u) => { if (/devices/.test(u)) ms += 11000; return get2now(u); }, get2now = (u) => new Promise((res) => pd.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL(u, 'http://x'), (_, code, body) => res([code, body])));
      const w1 = who(70), w2 = who(71);
      for (let i = 0; i < 6; i++) {
        const r1 = await pd.lease({ addr: ad, slots: 256, who: w1, worker: 'rig-1' }, 'devnet');
        const r2 = await pd.lease({ addr: ad, slots: 256, who: w2, worker: '<b>bad</b>' }, 'devnet');
        ms += 2000;
        pd.report({ lease: r1[1].lease, keys: keysOf(pd, r1[1].lease), rate: 32768 });
        pd.report({ lease: r2[1].lease, keys: keysOf(pd, r2[1].lease), rate: 32768 });
      }
      const open1 = (await pd.lease({ addr: ad, slots: 256, who: w1, worker: 'rig-1' }, 'devnet'))[1];
      pd.ping({ lease: open1.lease, rate: 30000 });
      ms += 1000;
      let [code, dv] = await get2('/api/pool/me/devices?addr=' + ad);
      eq(code, 200, '/api/pool/me/devices answers');
      const d1 = dv.devices.find((d) => d.worker === 'rig-1'), d2 = dv.devices.find((d) => d.worker !== 'rig-1');
      ok(dv.devices.length === 2 && d1 && d2 && d1.pieces === 6 && d2.pieces === 6 && d1.keys === 6 * 65536, 'two devices of one address, 6 pieces each (' + JSON.stringify(dv.devices) + ')');
      ok(d2.worker === '-b-bad--b-' && d1.speed === 30000 && d2.speed === 0, '... a worker name\'s other characters made dashes (' + d2.worker + '); the searching one at its pinged speed, the other 0');
      ok(/^[0-9a-f]{8}$/.test(d1.id) && !JSON.stringify(dv).includes(w1) && !JSON.stringify(dv).includes(pd.db.prepare('SELECT who FROM leases WHERE worker = ?').get('rig-1').who), '... each shown by an id of its own: neither the token nor its stored hash');
      let [c2, hs] = await get2('/api/pool/me/history?addr=' + ad + '&range=24h');
      const sum = hs.points.reduce((a, x) => a + x[1] * hs.step, 0);
      ok(c2 === 200 && hs.step === 300 && hs.now[1] === 30000 && sum > 0, '/api/pool/me/history: 5-minute buckets, the live speed now (' + hs.now[1] + ')');
      const last = hs.points[hs.points.length - 1], b0 = last[0] - 150, gone = Math.floor(ms / 1000) - b0;
      ok(Math.abs(last[1] * Math.min(300, gone) - 12 * 65536) < 1, '... the 12 pieces\' keys all in the running bucket, over the part of it gone by (' + last[1].toFixed(1) + ' keys/s)');
      const [c3, h7] = await get2('/api/pool/me/history?addr=' + ad + '&range=7d');
      ok(c3 === 200 && h7.step === 3600 && Math.abs(h7.points.reduce((a, x) => a + x[1] * Math.min(h7.step, Math.floor(ms / 1000) - (x[0] - h7.step / 2)), 0) - 12 * 65536) < 1, '7d: hours, the same keys');
      eq((await get2('/api/pool/me/history?addr=nope'))[0], 400, 'a bad address: 400');
      // what searched, from the User-Agent: the native client and a board with their versions, a board's model
      {
        const w3 = who(72), w4 = who(73);
        const rb = (await pd.lease({ addr: ad, slots: 256, who: w3 }, 'devnet'))[1]; ms += 1000;
        pd.report({ lease: rb.lease, keys: keysOf(pd, rb.lease), rate: 32768, gpu: 'NVIDIA GeForce RTX 3090' }, 'devnet', 'bbsearch/0.3.2 (linux)');
        const rm = (await pd.lease({ addr: ad, slots: 256, who: w4, worker: 'desk board' }, 'devnet'))[1]; ms += 1000;
        pd.report({ lease: rm.lease, keys: keysOf(pd, rm.lease), rate: 32768, gpu: '3BMiner ESP32 <DevKit>' }, 'devnet', '3BMiner/1.3.3');
        const ac = A(869), rc = (await pd.lease({ addr: ac, slots: 256, who: who(74), worker: 'cpu box' }, 'devnet'))[1]; ms += 1000;
        pd.report({ lease: rc.lease, keys: keysOf(pd, rc.lease), rate: 32768, gpu: 'AMD Ryzen 9 5900X 12-Core Processor' }, 'devnet', 'bbsearch/0.3.4 (cpu)');
        const cb = (await get2('/api/pool/me/devices?addr=' + ac))[1].devices.find((d) => d.worker === 'cpu box');
        const dl = (await get2('/api/pool/me/devices?addr=' + ad))[1].devices;
        ok(cb && cb.app === 'bbsearch-cpu 0.3.4' && cb.gpu === 'CPU', 'bbsearch\'s processor build: bbsearch-cpu 0.3.4, model CPU (never a card read from its processor\'s name: ' + JSON.stringify(cb) + ')');
        const nb = dl.find((d) => d.app === 'bbsearch 0.3.2'), bd = dl.find((d) => d.worker === 'desk board');
        ok(nb && bd && bd.app === '3BMiner 1.3.3' && bd.gpu === 'ESP32 DevKit', 'the client named from its User-Agent (bbsearch 0.3.2, 3BMiner 1.3.3) and a board\'s model from its report (' + JSON.stringify([nb, bd]) + ')');
        // every board the firmware is built for, on its own Wi-Fi and behind a head (whose name the requests carry)
        const titles = fs.readFileSync(path.join(__dirname, '../../3bminer/firmware/main/Kconfig.projbuild'), 'utf8').split('config BOARD_TITLE')[1].split('\nconfig ')[0].match(/default "[^"]+"/g).map((x) => x.slice(9, -1));
        const seen = [];
        for (const [i, t] of titles.entries()) for (const [ua, app] of [['3BMiner/1.3.7', '3BMiner 1.3.7'], ['3BMiner-head/1.3.7', '3BMiner (USB head)'], ['BumbleBeam-head/1', '3BMiner (USB head)']]) {
          clock += 61;
          const w = 'board-' + i + '-' + ua.replace(/\W/g, ''), L = (await pd.lease({ addr: BOARDS, slots: 256, who: (seen.length + 0xb0).toString(16).padStart(32, '0'), worker: w }, 'boards' + i))[1];
          clock += 1;
          pd.report({ lease: L.lease, keys: keysOf(pd, L.lease), rate: 32768, gpu: '3BMiner ' + t }, 'boards' + i, ua);
          const d = pd.db.prepare('SELECT app, gpu FROM addr_devices WHERE worker = ?').get(w);
          seen.push(!!d && d.app === app && d.gpu === t);
        }
        eq(pd.db.prepare('SELECT COUNT(DISTINCT dev) AS n FROM addr_devices WHERE addr = ?').get(BOARDS).n, seen.length, '... each a device of its own');
        ok(titles.length >= 10 && ['WT0132P4-A1', 'ESP32-S3 Mini', 'WeAct ESP32-S31'].every((t) => titles.includes(t)) && seen.every(Boolean), 'all ' + titles.length + ' boards of the firmware known by their model, behind a head too (they were "unknown card")', seen);
        ok(dl.filter((d) => d.app == null).length === 2, '... a page that sent no User-Agent: no app');
      }
      // a failed report of rig-1's card: its pieces sent back come out of the chart and the device too
      pd.release({ lease: open1.lease });
      const bad = (await pd.lease({ addr: ad, slots: 256, who: w1, worker: 'rig-1' }, 'devnet'))[1];
      ms += 31000;
      eq(pd.report({ lease: bad.lease, keys: [], rate: 1 })[0], 422, 'a failed report');
      [code, dv] = await get2('/api/pool/me/devices?addr=' + ad);
      const d1b = dv.devices.find((d) => d.worker === 'rig-1');
      ok(!d1b || d1b.pieces === 0, '... rig-1\'s pieces taken back from its device (' + JSON.stringify(d1b) + ')');
      [c2, hs] = await get2('/api/pool/me/history?addr=' + ad + '&range=7d');
      const kept = hs.points.reduce((a, x) => a + x[1] * Math.min(hs.step, Math.floor(ms / 1000) - (x[0] - hs.step / 2)), 0);
      ok(Math.abs(kept - 8 * 65536) < 1, '... and from its chart: the other devices\' 8 pieces left (' + kept + ')');
      // a pool from before the tables: filled once from the credited pieces
      pd.db.exec("DELETE FROM addr_5m; DELETE FROM addr_1h; DELETE FROM addr_devices; DELETE FROM meta WHERE k = 'addr_tables'");
      pd.stop();
      const pe = require('../api/pool.js').createPool({
        dataDir: made[made.length - 1][1], secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
        target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      });
      const g3 = (u) => new Promise((res) => pe.handle({ method: 'GET', headers: {}, socket: {} }, null, new URL(u, 'http://x'), (_, code, body) => res(body)));
      const hb = await g3('/api/pool/me/history?addr=' + ad + '&range=7d'), db2 = await g3('/api/pool/me/devices?addr=' + ad);
      ok(Math.abs(hb.points.reduce((a, x) => a + x[1] * Math.min(hb.step, Math.floor(ms / 1000) - (x[0] - hb.step / 2)), 0) - 8 * 65536) < 1 && db2.devices.some((d) => d.pieces === 6), 'a database from before: the tables filled from its credited pieces');
      pe.stop(); pe.db.close();
    }
    for (const [p, d] of made) { p.stop(); p.db.close(); fs.rmSync(d, { recursive: true, force: true }); }
    Date.now = realNow;
  }

  console.log('an outage in front of the API: minutes with no ping from anyone take no lease; one searcher gone silent while others ping goes as before');
  {
    Date.now = () => clock * 1000;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    let tg = [40];
    const sv = new Set();
    const mkpo = () => require('../api/pool.js').createPool({
      dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => tg[0], targets: () => tg, solved: (n) => sv.has(n), address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let po = mkpo();
    const st = (id) => po.db.prepare('SELECT status FROM leases WHERE id = ?').get(id).status;
    const take = async (n, tag) => { const out = []; for (let i = 0; i < n; i++) out.push((await po.lease({ addr: A(1000 + i), slots: 256 }, tag + i))[1].lease); return out; };
    const logs = [], log0 = console.log;
    // every page pings every 5 s (those `pinging` at that second); the sweep runs once a minute. Pings answered other
    // than 200 are counted
    let tick = 0, not200 = 0;
    const run = (secs, pinging) => {
      for (let k = 0; k < secs; k += 5) {
        clock += 5; tick++;
        for (const id of pinging(clock)) if (po.ping({ lease: id, rate: 1e9 })[0] !== 200) not200++;
        if (tick % 12 === 0) { console.log = (...a) => { logs.push(a.join(' ')); }; try { po.sweep(); } finally { console.log = log0; } }
      }
    };
    const L = await take(40, 'net');
    run(120, () => L);
    ok(L.every((id) => st(id) === 'open'), '40 searchers, each pinging: 40 open');
    run(360, () => []);
    ok(L.every((id) => st(id) === 'open') && !po.db.prepare('SELECT 1 FROM retry').get(), '6 minutes with no ping reaching the API (the front down, the API up): all 40 still open, nothing on the retry list (it was 40 of 40 gone silent, their pieces handed out first)', L.map(st).filter((x) => x !== 'open').length);
    ok(logs.some((l) => /no ping from 40 searching pages since .*: their silence is not counted/.test(l)), '... said in the log');
    // the front is back: the pages ping again within a minute (they backed off while failing); one never does (its tab
    // was closed meanwhile)
    const gone = L[0], at = new Map(L.slice(1).map((id, i) => [id, clock + 5 + Math.floor(i * 55 / 39)]));
    run(60, (t) => L.slice(1).filter((id) => t >= at.get(id)));
    ok(!not200 && L.every((id) => st(id) === 'open'), 'the pages come back over a minute: every ping answered 200, the first sweep after takes none (not even the page that never came back: its silence counts on from here)', { not200, gone: st(gone) });
    run(180, () => L.slice(1));
    eq(st(gone), 'open', '... 4 minutes after: still open');
    run(120, () => L.slice(1));
    ok(st(gone) === 'expired' && L.slice(1).every((id) => st(id) === 'open'), '... and once silent for 5 minutes while the others are heard: back to the pool, as any silent piece; the 39 that came back keep theirs');
    for (const id of L.slice(1)) po.release({ lease: id });

    // one searcher goes silent while the others ping: back after 5 minutes
    const M = await take(10, 'one');
    run(120, () => M);
    run(300, () => M.slice(1));
    eq(st(M[0]), 'open', 'one of 10 silent for 5 minutes while 9 ping: still open (SILENT is 300 s)');
    run(60, () => M.slice(1));
    ok(st(M[0]) === 'expired' && po.db.prepare('SELECT silent FROM leases WHERE id = ?').get(M[0]).silent === 1 && M.slice(1).every((id) => st(id) === 'open'), '... silent for 6: back to the pool as before (marked silent); the 9 keep theirs');
    // an attacker can't make that quiet: his own pings only make the API hear someone (as above); nor can a single
    // page alone hold the others (it is under 2% only with 50 times as many silent)
    for (const id of M.slice(1)) po.release({ lease: id });

    // an outage that goes on: a lease is held at most 30 minutes (6 x SILENT) longer, then goes
    const N = await take(10, 'long');
    run(120, () => N);
    run(2100, () => []);
    ok(N.every((id) => st(id) === 'open'), 'no ping from anyone for 35 minutes: still open (5 min of silence + 30 let off)');
    run(60, () => []);
    ok(N.every((id) => st(id) === 'expired'), '... 36 minutes: back to the pool all the same (an outage never holds a piece for good)', N.map(st));

    // too few to tell an outage (at least 10 pages from 3 networks): one searcher, or one farm, going quiet with nobody
    // else searching is no outage: their leases go after SILENT (one page alone must not hold its own lease 35 minutes)
    const one = await take(2, 'lone');
    run(120, () => one);
    run(360, () => []);
    ok(one.every((id) => st(id) === 'expired'), 'the only searcher (2 pages) closes the laptop: back to the pool after 5 minutes of silence, as before', one.map(st));
    const farm = [];
    for (let i = 0; i < 12; i++) farm.push((await po.lease({ addr: A(1100 + i), slots: 256 }, i < 8 ? 'farm1' : 'farm2'))[1].lease);
    run(120, () => farm);
    run(360, () => []);
    ok(farm.every((id) => st(id) === 'expired'), 'a farm (8 pages) and an office (4) on two networks, the only ones searching, go quiet at once: back after 5 minutes too (two networks are not an outage)', farm.map(st));

    // a solved puzzle's pages: answered 410, they end their pieces and ping no more. Their beats go at the 410, so the
    // API waits for nobody: they make no quiet window (40 silent at once) that would hold every lease 35 minutes
    const S40 = await take(40, 'solve');
    tg = [41];
    const X = (await po.lease({ addr: A(1300), slots: 256 }, 'other'))[1].lease;
    run(60, () => S40.concat([X]));
    sv.add(40);
    ok(S40.every((id) => po.ping({ lease: id, rate: 1e9 })[0] === 410), '#40 solved: its 40 pages are answered 410');
    run(360, () => []);
    eq(st(X), 'expired', '... and stop; the one searcher of #41 closes his laptop then: his lease goes after 5 minutes (the 410 pages, not counted as expected any more, made it an outage)');
    sv.delete(40); tg = [40];

    // a restart of the API during an outage: the quiet time is kept over it, else the first sweep after gives away
    // every lease held past its end by the outage. 12 pages search for 85 minutes, their leases then end 10 minutes
    // after their last ping; the front goes down for 22 minutes (past that end and its 10 minutes of grace)
    const R = await take(12, 'rs');
    run(85 * 60, () => R);
    run(22 * 60, () => []);
    ok(R.every((id) => st(id) === 'open'), '12 leases, 22 minutes of outage, past their end and grace: open (held)');
    const one2 = (await po.lease({ addr: A(1400), slots: 256 }, 'rs0'))[1].lease;
    eq(po.db.prepare('SELECT open_client FROM leases WHERE id = ?').get(one2).open_client, 2, '... a lease held so counts as open for its network (a new one there is its second: it was the first)');
    po.release({ lease: one2 });
    const restart = () => { po.stop(); po.db.close(); console.log = (...a) => { logs.push(a.join(' ')); }; try { po = mkpo(); } finally { console.log = log0; } };
    restart();
    run(60, () => []);
    ok(R.every((id) => st(id) === 'open'), 'the API restarted (down 0 s), the outage goes on: the first sweep after takes none of them (it gave all 12 away)', R.map(st));
    clock += 120; restart();
    run(60, () => []);
    ok(R.every((id) => st(id) === 'open'), '... restarted again after 2 minutes down (its own downtime is quiet too: no page could reach it): still open', R.map(st));
    run(60, () => R);
    run(240, () => R);
    ok(R.every((id) => st(id) === 'open') && !not200, '... the front is back: every page\'s ping answered 200, and they keep their pieces', { not200 });
    // an outage that goes on over a restart is let off 30 minutes at most, as any: with no beat over a restart a lease
    // waits out its end and grace (20 minutes from its last ping here), then those 30
    run(5, () => R);
    restart();
    run(49 * 60, () => []);
    ok(R.every((id) => st(id) === 'open'), '... down again, a restart in it: 49 minutes with no ping, still open (20 + 30 let off)', R.map(st));
    run(120, () => []);
    ok(R.every((id) => st(id) === 'expired'), '... 51 minutes: back to the pool (an outage over a restart holds a piece no longer than HOLD_MAX past its end either)', R.map(st));

    // a lease at its cap (4 x its length) held past its end by an outage: the first ping after it must keep the hold
    // and move the end and cap on by it, so the report and the piece are not lost. 12 pages from 12 networks ping for
    // 6 hours; the front goes down 5 minutes before their cap, for 20 minutes (past their end and grace by 5)
    const row = (id) => po.db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
    const keysOf = (id) => { const l = row(id), from = (1n << BigInt(l.puzzle - 1)) + BigInt(l.chunk) * (1n << 16n); return JSON.parse(checksOf(po.db, id)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
    const take2 = async (n, tag, at) => { const out = []; for (let i = 0; i < n; i++) out.push((await po.lease({ addr: A(at + i), slots: 256 }, tag + i))[1]); return out; };
    const sweepQuiet = () => { console.log = (...a) => { logs.push(a.join(' ')); }; try { po.sweep(); } finally { console.log = log0; } };
    const CL = await take2(12, 'cap', 2000), C = CL.map((x) => x.lease);
    eq(CL[0].hold, 1800, 'a lease says how long an outage may hold it past its end and grace (HOLD_MAX, 30 minutes)');
    const HOLD_S = Number(/var HOLD_S = (\d+);/.exec(fs.readFileSync(path.join(__dirname, '..', 'web', 'pool.js'), 'utf8'))[1]);
    eq(HOLD_S, CL[0].hold, '... the page\'s own HOLD_S, for a piece kept before it was told, is the same');
    run(6 * 3600 - 300, () => C);
    const cap = row(C[0]).issued + 4 * 90 * 60;
    ok(C.every((id) => row(id).expires === row(id).issued + 4 * 90 * 60), '12 pages pinging for 6 hours: every lease at its cap (4 x 90 minutes)');
    not200 = 0;
    run(20 * 60, () => []);
    ok(C.every((id) => st(id) === 'open'), 'the front down 20 minutes from 5 before their cap: all 12 held', C.map(st));
    const r0 = po.report({ lease: C[0], keys: keysOf(C[0]), rate: 1e6 });
    ok(r0[0] === 200 && r0[1].credited, 'page 0: its report first after the outage: credited', r0);
    const p1 = po.ping({ lease: C[1], rate: 1e6 }), l1 = row(C[1]);
    ok(p1[0] === 200 && p1[1].expires === l1.expires && l1.expires > clock && l1.held > 0 && l1.expires === cap + l1.held && p1[1].hold === 1800 - l1.held, 'page 1 pings first: 200, its end and cap moved on by the time the outage held it past the cap (' + l1.held + ' s), both told (the answer had no end: the page dropped the piece)', { p1, expires: l1.expires - clock, held: l1.held });
    clock += 30;
    const r1 = po.report({ lease: C[1], keys: keysOf(C[1]), rate: 1e6 });
    ok(r1[0] === 200 && r1[1].credited, '... its report 30 s later: credited (it was 410 "the lease expired")', r1);
    eq(po.ping({ lease: C[2], rate: 1e6 })[0], 200, 'page 2 pings after the outage');
    clock += 60; sweepQuiet();
    eq(st(C[2]), 'open', '... the next sweep leaves its piece (it gave it back)');
    const e2 = row(C[2]).expires;
    run(e2 + 600 - clock - 5, () => [C[2]]);
    eq(st(C[2]), 'open', '... pinging on, it holds the piece up to its new end and grace');
    run(65, () => [C[2]]);
    ok(st(C[2]) === 'expired' && row(C[2]).held <= 1800, '... and not past them: back to the pool (held at most HOLD_MAX in all)', { st: st(C[2]), held: row(C[2]).held });

    // an outage is counted into `held` once: after a ping wrote it in, an idle ping (a hidden tab) or a restart (beats
    // are memory only) must not make the next ping count the quiet time from the lease's issue again
    const HL = await take2(12, 'hto', 2400), H = HL.map((x) => x.lease);
    run(6 * 3600 - 300, () => H);
    run(20 * 60, () => []);
    ok(H.every((id) => st(id) === 'open'), 'another 12 at their cap, the front down 20 minutes: all held', H.map(st));
    eq(po.ping({ lease: H[0], rate: 1e6 })[0], 200, 'page 0 pings after the outage');
    const q0 = row(H[0]);
    ok(q0.held > 0 && q0.held < 1800, '... the outage written into its lease (' + q0.held + ' s held)', q0.held);
    clock += 5; eq(po.ping({ lease: H[0], idle: true })[0], 200, '... its tab hidden: an idle ping');
    clock += 5; const p0 = po.ping({ lease: H[0], rate: 1e6 });
    ok(p0[0] === 200 && row(H[0]).held === q0.held && row(H[0]).expires === q0.expires && p0[1].hold === 1800 - q0.held, '... shown again, its next ping: the outage not counted a second time (held ' + row(H[0]).held + ' s, was ' + q0.held + ')', { held: row(H[0]).held, was: q0.held, p0 });
    eq(po.ping({ lease: H[1], rate: 1e6 })[0], 200, 'page 1 pings after the outage');
    const q1 = row(H[1]);
    ok(q1.held > 0 && q1.held < 1800, '... the outage written into its lease (' + q1.held + ' s held)', q1.held);
    restart(); clock += 5;
    const p1b = po.ping({ lease: H[1], rate: 1e6 });
    ok(p1b[0] === 200 && row(H[1]).held === q1.held && row(H[1]).expires === q1.expires, '... the API restarts, its next ping: the outage not counted a second time (held ' + row(H[1]).held + ' s, was ' + q1.held + ')', { held: row(H[1]).held, was: q1.held, p1b });
    for (const id of H) if (st(id) === 'open') po.release({ lease: id });

    // the API's own process stands still for 7 minutes (a paused VM or container, a host asleep): no sweep
    // ran meanwhile, no ping was read, and the overdue sweep comes first: it must not give back the pinging leases
    const FL = await take2(12, 'frz', 2100), FZ = FL.map((x) => x.lease);
    run(120, () => FZ);
    clock += 420;
    sweepQuiet();
    ok(FZ.every((id) => st(id) === 'open'), 'the API stood still 7 minutes, then its overdue sweep: all 12 pinging leases still open (it gave all 12 back as silent)', FZ.map(st));
    ok(logs.some((l) => /no sweep for 4\d\d s \(this process stood still, or the clock jumped on\)/.test(l)), '... said in the log');
    eq(po.ping({ lease: FZ[0], rate: 1e6 })[0], 200, '... the next ping: 200 (it was 404 "no such open lease")');
    run(300, () => FZ);
    ok(FZ.every((id) => st(id) === 'open'), '... and the pages go on pinging: theirs');
    for (const id of FZ) po.release({ lease: id });
    // too few pages to tell (2 of one searcher): no outage rule for a pool so small, the freeze no different
    const LZ = (await take2(2, 'frl', 2200)).map((x) => x.lease);
    run(120, () => LZ);
    clock += 420; sweepQuiet();
    ok(LZ.every((id) => st(id) === 'expired'), '... a lone searcher\'s 2 pages over such a freeze: back to the pool as silent, as before', LZ.map(st));

    // the beats of `idle` pings (a Stop, a hidden tab) are dropped once their lease is not open, whatever closed it
    const li = (await take2(1, 'idl', 2300))[0].lease;
    po.ping({ lease: li, idle: true });
    const nb = po._test.beats();
    po._test.dropIdle();
    eq(po._test.beats(), nb, 'an idle beat of an open lease is kept (every 5 minutes: dropIdle)');
    po.db.prepare("UPDATE leases SET status = 'expired' WHERE id = ?").run(li);
    po._test.dropIdle();
    eq(po._test.beats(), nb - 1, '... dropped once its lease is not open');
    po.stop(); po.db.close(); fs.rmSync(d, { recursive: true, force: true });
    Date.now = realNow;
  }

  console.log('no piece left to hand out (the retry list empty, the Shuffle used up): 503, until one comes back');
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    // #17 in pieces of 2^16: one piece
    const p17 = require('../api/pool.js').createPool({
      dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 17, targets: () => [17], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    const a = await p17.lease({ addr: A(3000), slots: 256 }, 'n1');
    eq(a[0], 200, '#17 (one piece): the piece leased');
    const b = await p17.lease({ addr: A(3001), slots: 256 }, 'n2');
    ok(b[0] === 503 && /no chunk available right now/.test(b[1].error), 'the next lease: 503 "no chunk available right now" (the page asks again in 30 s)', b);
    eq(p17.db.prepare('SELECT COUNT(*) AS n FROM leases').get().n, 1, '... nothing written for it');
    p17.release({ lease: a[1].lease });
    const c = await p17.lease({ addr: A(3001), slots: 256 }, 'n2');
    ok(c[0] === 200 && c[1].from === a[1].from, 'the piece given back: handed out again from the retry list');
    p17.stop(); p17.db.close(); fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('churn over many Shuffles: every piece handed out from the Shuffles once, credited once, none lost');
  {
    // #24 in 128 pieces of 2^16: leases, honest reports, releases, failed reports, a new Shuffle every few steps and
    // restarts on a database from before `issued` (built again from the counters); then everything searched
    const d5 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    Object.assign(process.env, { POOL_MAX_OPEN: '100000', POOL_MAX_BACK_ADDR: '1e9', POOL_MAX_BACK_NET: '1e9' });
    let tip = 210 * 6000, seed = 12345;
    const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
    const mk = () => require('../api/pool.js').createPool({
      dataDir: d5, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 24, targets: () => [24], address: (n) => PZ.address(n), tip: () => tip, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let p5 = mk();
    const ck = (id) => {
      const l = p5.db.prepare('SELECT * FROM leases WHERE id = ?').get(id), from = (1n << 23n) + BigInt(l.chunk) * (1n << 16n);
      return JSON.parse(checksOf(p5.db, id)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
    };
    const open = [];
    let fresh = 0, leases = 0, restarts = 0, twice = 0, refused = 0;
    const lease = async () => {
      clock += 3;
      const r = await p5.lease({ addr: A(7000 + Math.floor(rnd() * 20)), slots: 256, who: 'ab'.repeat(16) }, 'z' + Math.floor(rnd() * 1e6));
      if (r[0] !== 200) return;
      leases++;
      const c = p5.db.prepare('SELECT chunk FROM leases WHERE id = ?').get(r[1].lease).chunk;
      if (open.some((o) => o.c === c)) twice++;
      open.push({ id: r[1].lease, c });
    };
    for (let step = 0; step < 1500; step++) {
      const x = rnd();
      if (x < 0.45) await lease();
      else if (open.length && x < 0.75) { const o = open.splice(Math.floor(rnd() * open.length), 1)[0]; if (p5.report({ lease: o.id, keys: ck(o.id), rate: 1e6 })[0] !== 200) refused++; }
      else if (open.length && x < 0.85) { const o = open.splice(Math.floor(rnd() * open.length), 1)[0]; p5.release({ lease: o.id }); }
      else if (open.length && x < 0.88) { const o = open.splice(Math.floor(rnd() * open.length), 1)[0]; p5.report({ lease: o.id, keys: [], rate: 1e6 }); }
      else if (x < 0.96) tip += 210;
      else { p5.stop(); p5.db.exec("DROP TABLE issued; DELETE FROM meta WHERE k = 'issued'"); p5.db.close(); p5 = mk(); restarts++; }
    }
    // the redo of a failed report takes back credited pieces of the same browser: count from the table at the end
    for (let guard = 0; guard < 2000; guard++) {
      while (open.length) { const o = open.pop(); p5.report({ lease: o.id, keys: ck(o.id), rate: 1e6 }); }
      await lease();
      if (!open.length) { tip += 210; await lease(); if (!open.length) break; }
    }
    const db5 = p5.db, done = db5.prepare("SELECT chunk, COUNT(*) AS n FROM leases WHERE puzzle = 24 AND status = 'done' GROUP BY chunk").all();
    fresh = db5.prepare('SELECT COUNT(*) AS n FROM issued WHERE puzzle = 24').get().n;
    ok(done.length === 128 && done.every((r) => r.n === 1) && db5.prepare('SELECT chunks FROM totals WHERE puzzle = 24').get().chunks === 128,
      `every one of the 128 pieces credited once (${leases} leases over ${db5.prepare('SELECT COUNT(*) AS n FROM shuffles').get().n} Shuffles, ${restarts} restarts on an old database)`, done.length);
    ok(!twice && !refused, '... no piece open twice at once, no honest report refused', { twice, refused });
    eq(fresh, 128, '... each written down once as handed out from the Shuffles');
    ok(!db5.prepare('SELECT 1 FROM retry').get() && !db5.prepare("SELECT 1 FROM leases WHERE status = 'open'").get(), '... no piece on the retry list or open');
    for (const k of ['POOL_MAX_OPEN', 'POOL_MAX_BACK_ADDR', 'POOL_MAX_BACK_NET']) delete process.env[k];
    p5.stop(); p5.db.close();
    fs.rmSync(d5, { recursive: true, force: true });
    Date.now = () => clock * 1000;
  }

  console.log('parallel leases at a Shuffle\'s boundary: the open-piece limit holds, one Shuffle');
  {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    process.env.POOL_MAX_OPEN = '8';
    let tip = 210 * 5000 + 3;
    const p3 = require('../api/pool.js').createPool({
      dataDir: d3, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 30, targets: () => [30], address: (n) => PZ.address(n), tip: () => tip,
      // the block's hash takes a while, as the node's would: every request waits on it together
      blockHash: async (h) => { await new Promise((r) => setTimeout(r, 50)); return h.toString(16).padStart(64, '0'); },
    });
    delete process.env.POOL_MAX_OPEN;
    eq((await p3.lease({ addr: FINDER, slots: 256 }, 'shuf'))[0], 200, 'one lease at the first Shuffle');
    tip += 210; // a new Shuffle is due
    const logs = [], log0 = console.log;
    console.log = (...a) => { logs.push(a.join(' ')); };
    const res = await Promise.all(Array.from({ length: 20 }, () => p3.lease({ addr: FINDER, slots: 256 }, 'shuf')));
    console.log = log0;
    const okN = res.filter((r) => r[0] === 200).length, open = p3.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE client = 'shuf' AND status = 'open'").get().n;
    ok(okN === 7 && open === 8, '20 at once from one network with 1 open and a limit of 8: 7 more given, 8 open (it was all 20)', { okN, open });
    ok(res.filter((r) => r[0] === 429).every((r) => /too many pieces open/.test(r[1].error)) && res.every((r) => r[0] === 200 || r[0] === 429), '... the rest refused: too many open');
    eq(logs.filter((l) => /Shuffle \d+\/1000/.test(l)).length, 1, '... and one new Shuffle (it was one per request)');
    eq(p3.db.prepare('SELECT COUNT(*) AS n FROM shuffles WHERE puzzle = 30').get().n, 2, '... two Shuffles in the table');
    p3.stop(); p3.db.close();
    fs.rmSync(d3, { recursive: true, force: true });
  }

  console.log('a slow block hash at a Shuffle\'s boundary: the lease waits at most POOL_SHUFFLE_WAIT_MS, then takes the Shuffle before');
  {
    const d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    process.env.POOL_SHUFFLE_WAIT_MS = '200';
    let tip = 210 * 5000 + 3, slow = false;
    const p4 = require('../api/pool.js').createPool({
      dataDir: d4, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 30, targets: () => [30], address: (n) => PZ.address(n), tip: () => tip,
      blockHash: async (h) => { if (slow) await new Promise((r) => setTimeout(r, 1500)); return h.toString(16).padStart(64, '0'); },
    });
    delete process.env.POOL_SHUFFLE_WAIT_MS;
    eq((await p4.lease({ addr: FINDER, slots: 256 }, 'sw1'))[0], 200, 'a lease at the first Shuffle');
    tip += 210; slow = true; // a new Shuffle is due, and the node takes 1.5 s for its block's hash
    const log0 = console.log; console.log = () => {};
    const t0 = Date.now(), x = await p4.lease({ addr: FINDER, slots: 256 }, 'sw1'), ms = Date.now() - t0;
    console.log = log0;
    ok(x[0] === 200 && ms < 1000, 'the lease answered in ' + ms + ' ms (it waited the whole 1.5 s: past nginx\'s 30 s with a slow node)', x[0]);
    eq(p4.db.prepare('SELECT COUNT(*) AS n FROM shuffles WHERE puzzle = 30').get().n, 1, '... from the Shuffle before');
    console.log = () => {};
    await new Promise((r) => setTimeout(r, 1600));
    console.log = log0;
    eq(p4.db.prepare('SELECT COUNT(*) AS n FROM shuffles WHERE puzzle = 30').get().n, 2, '... the new Shuffle in once the hash came');
    p4.stop(); p4.db.close();
    fs.rmSync(d4, { recursive: true, force: true });
  }

  console.log('a report of #160 with 254 check keys gets through (32 KB)');
  {
    const d6 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    const p6 = require('../api/pool.js').createPool({
      dataDir: d6, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 160, targets: () => [160], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let L = null;
    for (let i = 0; i < 40 && !L; i++) { const x = await p6.lease({ addr: FINDER, slots: 256 }, 'big' + i); if (x[0] === 200 && JSON.parse(checksOf(p6.db, x[1].lease)).length >= 200) L = x[1]; }
    ok(!!L, 'a lease of #160 with 200 or more check keys');
    const l = p6.db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), from = BigInt(L.from);
    const keys = JSON.parse(checksOf(p6.db, L.lease)).map((c) => '0x' + (from + BigInt('0x' + c)).toString(16));
    while (keys.length < 254) keys.push('0x' + (from + BigInt(keys.length) * 977n).toString(16)); // as many as a page may send
    const stats = { checks: 0, repairs: 0, faults: 0, pauses: 0, relapses: 0, steps: 0 };
    const body = JSON.stringify({ lease: L.lease, keys, rate: 2e9, stats, gpu: 'NVIDIA GeForce RTX 4090' });
    ok(body.length > 8192 && body.length < 32768, 'the body is ' + body.length + ' bytes (over the old 8 KB)');
    const srv6 = http.createServer((q, s) => p6.handle(q, s, new URL(q.url, 'http://x'), (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); }));
    await new Promise((res) => srv6.listen(0, '127.0.0.1', res));
    const rr = await fetch('http://127.0.0.1:' + srv6.address().port + '/api/pool/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then(async (x) => [x.status, await x.json()]).catch((e) => [0, e.message]);
    ok(rr[0] === 200 && rr[1].credited, 'the report over HTTP: credited (it was 400 "JSON body")', rr);
    const huge = await fetch('http://127.0.0.1:' + srv6.address().port + '/api/pool/ping', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lease: 'x', pad: 'a'.repeat(10000) }) }).then((x) => x.status).catch(() => 'closed');
    ok(huge === 400 || huge === 'closed', 'a ping over 8 KB: refused as before', huge);
    srv6.close(); p6.stop(); p6.db.close();
    fs.rmSync(d6, { recursive: true, force: true });
  }

  console.log('fault counters: kept from credited reports only, clamped, per card, browser and network; statistics only');
  {
    const d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    {
      // a database from before the relapses: its table without them, one row in it
      const { DatabaseSync } = require('node:sqlite'), raw = new DatabaseSync(path.join(d4, 'pool.db'));
      raw.exec(`CREATE TABLE fault_stats (day TEXT, gpu TEXT, browser TEXT, client TEXT, pieces INTEGER DEFAULT 0, checks INTEGER DEFAULT 0, repairs INTEGER DEFAULT 0,
        faults INTEGER DEFAULT 0, steps INTEGER DEFAULT 0, pauses INTEGER DEFAULT 0, PRIMARY KEY (day, gpu, browser, client));
        INSERT INTO fault_stats (day, gpu, browser, client, pieces, faults) VALUES ('${new Date(clock * 1000).toISOString().slice(0, 10)}', 'old', 'Chrome', 'f0', 3, 2)`);
      raw.close();
    }
    const p4 = require('../api/pool.js').createPool({
      dataDir: d4, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 30, targets: () => [30], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      gpuName: (raw) => (/RTX 3090/.test(raw) ? { name: 'NVIDIA RTX 3090', sure: true } : null),
    });
    const ck = (L) => {
      const l = p4.db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), size = 1n << 16n, from = (1n << BigInt(l.puzzle - 1)) + BigInt(l.chunk) * size;
      return JSON.parse(checksOf(p4.db, L.lease)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
    };
    const old = p4.db.prepare("SELECT * FROM fault_stats WHERE client = 'f0'").get();
    ok(old && old.relapses === 0 && old.faults === 2, 'an old database: the relapses column added, its row kept (relapses 0)', old);
    p4.db.prepare("DELETE FROM fault_stats WHERE client = 'f0'").run();
    const rows = () => p4.db.prepare('SELECT * FROM fault_stats ORDER BY gpu').all();
    const CHROME = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0 Safari/537.36';
    const F1 = (await p4.lease({ addr: FINDER, slots: 256 }, 'f1'))[1];
    eq(p4.report({ lease: F1.lease, keys: ck(F1), rate: 1e8, stats: { checks: 2, repairs: 1, faults: 1, steps: 1, pauses: 0, relapses: 1 }, gpu: 'NVIDIA GeForce RTX 3090 (nvidia, ampere)' }, 'f1', CHROME)[0], 200, 'a credited report with counters');
    const F2 = (await p4.lease({ addr: FINDER, slots: 256 }, 'f1'))[1];
    p4.report({ lease: F2.lease, keys: ck(F2), rate: 1e8, stats: { checks: 1e9, repairs: -5, faults: 'x', steps: 1.9, pauses: null, relapses: 1e9 }, gpu: 'NVIDIA GeForce RTX 3090' }, 'f1', CHROME);
    let r = rows();
    ok(r.length === 1 && r[0].gpu === 'NVIDIA RTX 3090' && r[0].browser === 'Chrome' && r[0].client === 'f1' && r[0].pieces === 2, 'one row: the card named by gpuname, the browser from its user agent, the network, 2 pieces', r);
    ok(r[0].checks === 102 && r[0].repairs === 1 && r[0].faults === 1 && r[0].steps === 2 && r[0].pauses === 0 && r[0].relapses === 101, '... counts summed, each clamped to 0..100 and whole (1e9 → 100, -5 and junk → 0, 1.9 → 1; relapses too: 1 + 100)', r[0]);
    const F3 = (await p4.lease({ addr: FINDER, slots: 256 }, 'f2'))[1];
    eq(p4.report({ lease: F3.lease, keys: [], rate: 1e8, stats: { faults: 50, relapses: 5 }, gpu: 'NVIDIA GeForce RTX 3090' }, 'f2', CHROME)[0], 422, 'a failed report');
    ok(!rows().some((x) => x.client === 'f2'), '... keeps no counters');
    const F4 = (await p4.lease({ addr: FINDER, slots: 256 }, 'f3'))[1];
    eq(p4.report({ lease: F4.lease, keys: ck(F4), rate: 1e8 }, 'f3', 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0')[0], 200, 'a report from an old page: no counters, no card');
    ok(rows().some((x) => x.client === 'f3' && x.gpu === 'unknown' && x.browser === 'Firefox' && x.pieces === 1 && x.faults === 0 && x.relapses === 0), '... still counted as a piece of an unknown card');
    const saved = clock; clock += 31 * 86400; Date.now = () => clock * 1000;
    ok(p4.prune().faultStats === 2, 'a month later the rows are dropped');
    clock = saved; Date.now = realNow;
    p4.stop(); p4.db.close();
    fs.rmSync(d4, { recursive: true, force: true });
  }

  console.log('suspect pieces: a report of wrong results lists the pieces its network and card were credited for lately; nothing acts on them');
  {
    Date.now = () => clock * 1000;
    const d5 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    const p5 = require('../api/pool.js').createPool({
      dataDir: d5, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 30, targets: () => [30], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      gpuName: (raw) => (/RTX 3090/.test(raw) ? { name: 'NVIDIA RTX 3090', sure: true } : /RX 6800/.test(raw) ? { name: 'AMD RX 6800', sure: true } : null),
    });
    const q = (sql, ...a) => p5.db.prepare(sql).all(...a);
    const count = (sql) => p5.db.prepare(sql).get().n;
    const ck = (L) => {
      const l = p5.db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), from = (1n << 29n) + BigInt(l.chunk) * (1n << 16n);
      return JSON.parse(checksOf(p5.db, L.lease)).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
    };
    const R3090 = 'NVIDIA GeForce RTX 3090', RX = 'AMD Radeon RX 6800';
    // a piece leased and credited: the report's answer and the lease
    async function piece(client, gpu, stats) {
      clock += 3;
      const L = (await p5.lease({ addr: FINDER, slots: 256 }, client))[1];
      return [p5.report({ lease: L.lease, keys: ck(L), rate: 1e8, stats, gpu }, client, 'Chrome/150'), L.lease];
    }
    const flagged = (client) => q('SELECT * FROM suspects WHERE client = ? ORDER BY done_at', client);
    const a = [];
    for (let i = 0; i < 3; i++) a.push((await piece('s1', R3090))[1]);
    const rx = (await piece('s1', RX))[1];
    await piece('s2', R3090);
    eq(p5.db.prepare('SELECT gpu FROM leases WHERE id = ?').get(a[0]).gpu, 'NVIDIA RTX 3090', 'a credited lease keeps its card, named by gpuname');
    // one of the same network and card credited 25 hours ago (written in by hand)
    p5.db.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, status, done_at, gpu) VALUES ('old1', 30, '999999', ?, 's1', ?, 'done', ?, 'NVIDIA RTX 3090')").run(FINDER, clock - 25 * 3600, clock - 25 * 3600);
    let r = await piece('s1', R3090, { steps: 5, pauses: 2 });
    eq(r[0][0], 200, 'a report with step-downs and pauses only: credited');
    a.push(r[1]);
    eq(count('SELECT COUNT(*) AS n FROM suspects') + count('SELECT COUNT(*) AS n FROM suspect_events'), 0, '... and lists nothing (no wrong result in it)');
    const before = { totals: q('SELECT * FROM totals'), players: q('SELECT addr, chunks FROM players') };
    clock += 60;
    r = await piece('s1', R3090, { faults: 1, pauses: 1 });
    eq(r[0][0], 200, 'a report with a hard fault: credited as any');
    a.push(r[1]);
    let s = flagged('s1');
    ok(s.length === 5 && s.every((x, i) => x.lease === a[i] && x.gpu === 'NVIDIA RTX 3090' && x.faults === 1 && x.checks === 0 && x.events === 1 && x.flagged_at === clock && x.puzzle === 30), '... lists the 5 pieces of that network and card of the last 24 hours, the reported one among them (with the counts that listed them)', s);
    ok(!s.some((x) => x.lease === rx || x.lease === 'old1') && !flagged('s2').length, '... not another card of the network, nor one 25 hours old, nor another network\'s piece of the same card');
    const ev = q('SELECT * FROM suspect_events');
    ok(ev.length === 1 && ev[0].client === 's1' && ev[0].gpu === 'NVIDIA RTX 3090' && ev[0].lease === a[4] && ev[0].faults === 1 && ev[0].listed === 5, '... and the report is written down', ev);
    ok(q('SELECT * FROM totals')[0].chunks === before.totals[0].chunks + 1 && !count('SELECT COUNT(*) AS n FROM retry') && count("SELECT COUNT(*) AS n FROM leases WHERE status <> 'done'") === 0
      && JSON.stringify(q('SELECT addr, chunks FROM players')) === JSON.stringify(before.players.map((p) => ({ addr: p.addr, chunks: p.chunks + 1 }))), '... nothing else changes: the piece credited as any, none sent back or taken back');
    clock += 600;
    a.push((await piece('s1', R3090))[1]);
    clock += 60;
    r = await piece('s1', R3090, { relapses: 1, checks: 300 });
    a.push(r[1]);
    s = flagged('s1');
    ok(s.length === 7 && s[5].lease === a[5] && s[6].lease === a[6] && s[6].relapses === 1 && s[6].checks === 100 && s[6].faults === 0 && s[0].events === 1, 'the next one lists only what came since the last (counts clamped to 100)', s.slice(4));
    eq(s[4].events, 2, '... and the last one\'s own piece again (credited in its second): one row a piece, its counts added');
    clock += 60;
    r = await piece('s1', undefined, { repairs: 2 });
    s = flagged('s1');
    ok(s.length === 9 && s.some((x) => x.lease === rx) && s.some((x) => x.lease === r[1] && x.gpu === null && x.repairs === 2) && !s.some((x) => x.lease === 'old1'), 'an unnamed card: every card of the network within 24 hours (the RX 6800\'s piece too)', s.map((x) => [x.lease === rx, x.gpu, x.events]));
    await piece('s1', undefined, { faults: 3 });
    eq(q('SELECT listed FROM suspect_events ORDER BY rowid DESC LIMIT 1')[0].listed, 2, '... its next lists only since that one');
    const n0 = count('SELECT COUNT(*) AS n FROM suspects');
    clock += 3;
    const F = (await p5.lease({ addr: FINDER, slots: 256 }, 's1'))[1];
    eq(p5.report({ lease: F.lease, keys: [], rate: 1e8, stats: { faults: 50 }, gpu: R3090 }, 's1', 'Chrome/150')[0], 422, 'a failed report with counters');
    eq(count('SELECT COUNT(*) AS n FROM suspects'), n0, '... lists nothing');
    // a failure writing them does not fail the report, and leaves nothing half done
    const orig = p5.db.prepare;
    p5.db.prepare = (sql) => { if (/INSERT INTO suspects/.test(sql)) throw new Error('disk full'); return orig(sql); };
    const err = console.error; console.error = () => {};
    clock += 60;
    r = await piece('s1', R3090, { faults: 1 });
    console.error = err; p5.db.prepare = orig;
    ok(r[0][0] === 200 && r[0][1].credited === 65536 && p5.db.prepare('SELECT status FROM leases WHERE id = ?').get(r[1]).status === 'done', 'a failure listing them: the report credited all the same');
    ok(!flagged('s1').some((x) => x.lease === r[1]) && count('SELECT COUNT(*) AS n FROM suspect_events') === 4, '... nothing listed, the report not written down');
    // at most 20000 a report, the newest first
    clock += 60;
    p5.db.exec('BEGIN');
    const ins = p5.db.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, status, done_at, gpu) VALUES (?, 30, ?, ?, 's3', ?, 'done', ?, 'NVIDIA RTX 3090')");
    for (let i = 0; i < 20005; i++) ins.run('m' + i, String(100000 + i), FINDER, clock - 30000, clock - 30000 + i);
    p5.db.exec('COMMIT');
    const t0 = realNow();
    r = await piece('s3', R3090, { checks: 1 });
    const ms = realNow() - t0;
    const s3 = q("SELECT MIN(chunk) AS lo, COUNT(*) AS n FROM suspects WHERE client = 's3'")[0];
    ok(s3.n === 20000 && s3.lo === '100006' && flagged('s3').some((x) => x.lease === r[1]), 'at most 20000 a report, the newest (the reported one among them; the oldest 6 left out)', s3);
    ok(ms < 3000, '... in ' + ms + ' ms');
    // the report: per puzzle and per card, in retry, credited again or neither
    const f1 = flagged('s1');
    p5.db.prepare('INSERT INTO retry (puzzle, chunk) VALUES (30, ?)').run(f1[1].chunk);
    p5.db.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, status, done_at) VALUES ('again1', 30, ?, ?, 's9', ?, 'done', ?)").run(f1[0].chunk, FINDER, clock, clock + 10);
    const rep = require('child_process').execFileSync(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'api', 'faults.js'), d5]).toString();
    const total = count('SELECT COUNT(*) AS n FROM suspects');
    ok(total === 20010 && /Suspect pieces: .*\(5 such reports\)/.test(rep) && /\n +30 +20010 +2 +1 +1 +20008\n/.test(rep), 'faults.js: the suspect pieces per puzzle (2 networks, 1 in retry, 1 credited again)', rep);
    ok(/\nNVIDIA RTX 3090 +20007 +2 +1 +1 +20005\n/.test(rep) && /\nunknown +2 +1 +0 +0 +2\n/.test(rep) && /\nAMD RX 6800 +1 +1 +0 +0 +1\n/.test(rep), '... and per card', rep);
    eq(count('SELECT COUNT(*) AS n FROM retry'), 1, '... and changes nothing (the one retry row is the test\'s)');
    // a piece searched again by another and credited, then listed by that one: the row is the newer credit's
    await piece('s9', undefined, { faults: 1 });
    const re = q('SELECT * FROM suspects WHERE puzzle = 30 AND chunk = ?', f1[0].chunk)[0];
    const ag = p5.db.prepare("SELECT done_at FROM leases WHERE id = 'again1'").get().done_at;
    ok(re.lease === 'again1' && re.client === 's9' && re.gpu === null && re.done_at === ag && re.events === f1[0].events + 1 && re.faults === f1[0].faults + 1, 'a piece credited again and listed by its new searcher: the row takes the newer lease, network, card and time (its counts added)', re);
    p5.stop(); p5.db.close();
    fs.rmSync(d5, { recursive: true, force: true });
    Date.now = realNow;
  }

  console.log('the dash stats (api/dash.js): the pool\'s numbers as its tables hold them, never a key, salt, commitment, address, lease or network');
  {
    Date.now = () => clock * 1000;
    const d6 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    const p6 = require('../api/pool.js').createPool({
      dataDir: d6, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 30, targets: () => [30], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      gpuName: (raw) => (/RTX 3090/.test(raw) ? { name: 'NVIDIA RTX 3090', sure: true } : null),
    });
    const ck = (L) => JSON.parse(checksOf(p6.db, L.lease)).map((x) => '0x' + (BigInt(L.from) + BigInt('0x' + x)).toString(16));
    const leases = [], take = async (client, addr) => { clock += 3; const L = (await p6.lease({ addr: addr || FINDER, slots: 256, who: 'ab'.repeat(16) }, client))[1]; leases.push(L.lease); return L; };
    // 3 credited (one with a hard fault: its pieces listed as suspect), 1 failed (the 3 sent back by a redo), then 2
    // credited, 1 released, 1 open; refusals by hand in the limit log
    for (let i = 0; i < 3; i++) { const L = await take('n1'); p6.report({ lease: L.lease, keys: ck(L), rate: 1e8, gpu: 'NVIDIA GeForce RTX 3090', stats: i === 2 ? { faults: 1 } : {} }, 'n1', 'Chrome/150'); }
    const Lf = await take('n1');
    eq(p6.report({ lease: Lf.lease, keys: [], rate: 1e8 }, 'n1', 'Chrome/150')[0], 422, '(a failed report: its browser\'s 3 pieces sent back)');
    for (let i = 0; i < 2; i++) { const L = await take('n2', A(7)); p6.report({ lease: L.lease, keys: ck(L), rate: 1e8, gpu: 'NVIDIA GeForce RTX 3090' }, 'n2', 'Firefox/150'); }
    p6.release({ lease: (await take('n2', A(7))).lease });
    await take('n3', A(8));
    const lg = p6.db.prepare('INSERT INTO limit_log (t, kind, client, addr, open_client, open_addr) VALUES (?, ?, ?, ?, 1, 1)');
    for (const [kind, client] of [['open', 'n4'], ['open', 'n4'], ['open', 'n5'], ['rate', 'n4'], ['back', 'n5'], ['live', 'n6'], ['live_all', 'n6']]) lg.run(clock, kind, client, FINDER);
    lg.run(clock - 2 * 86400, 'open', 'n7', FINDER); // two days old: not counted
    // secrets where the stats read (on #31: a find of #30 would move the pool on): a pending find with its claim
    // mined, a claimed one, the same key again, vault rows
    const H = (c) => c.repeat(64), relays = JSON.stringify({ slipstream: { txid: H('c'), ok: true, status: 200, said: H('c'), t: clock - 40 }, rest: { ok: false, status: 503, said: 'down ' + H('d'), t: clock - 20 } });
    const fi = p6.db.prepare('INSERT INTO finds (commitment, lease, puzzle, payout, created, status, key, salt, relays, txids, mined, spend_time, source, watch, claim_hex) VALUES (?, ?, 31, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    fi.run(H('1'), leases[0], FINDER, clock - 300, 'pending', null, null, relays, JSON.stringify([H('c')]), clock - 100, null, 'pool', JSON.stringify({ unconfHeld: clock - 50 }), 'ff'.repeat(100));
    fi.run(H('2'), null, POOL, clock - 9000, 'claimed', '0x' + H('3'), H('4'), null, JSON.stringify([H('5')]), clock - 8000, clock - 7000, 'lucky', null, null);
    p6.db.prepare('INSERT INTO also_found (commitment, lease, puzzle, payout, created, receipt) VALUES (?, ?, 31, ?, ?, ?)').run(H('6'), leases[1], A(7), clock - 200, H('7'));
    const va = p6.db.prepare('INSERT INTO vault (address, puzzle, key, source, payout, lease, commitment, created, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    va.run(PZ.address(30), 30, '0x' + H('8'), 'pool', FINDER, leases[0], H('1'), clock - 300, 'find');
    va.run(PZ.address(31), 31, '0x' + H('9'), 'refused', A(7), leases[5], null, clock - 100, 'held');
    va.run(PZ.address(32), 32, '0x' + H('a'), 'play', null, null, H('b'), clock - 100, 'held');
    va.run(PZ.address(33), 33, '0x' + H('e'), 'lucky', null, null, null, clock - 100, 'spent');
    const health = { node: { last_ok_s: 5, unread: 0 }, telegram: { owner_set: true, sent_1h: { critical: 0, info: 1, radar: 0 }, dropped_1h: 0, last_error: null }, started_at: clock - 1000, version: 'abcd1234' };
    clock += 61; // the searchers are counted once a minute
    const dash = require('../api/dash.js').createDash({ token: 'x'.repeat(40), pool: p6, health: () => health });
    const b = dash.build(), text = JSON.stringify(b);
    const n = (sql) => p6.db.prepare(sql).get().n;
    ok(b.v === 1 && b.at === clock && b.pool.puzzle === 30 && b.pool.searchers === 1, 'v 1, the server\'s time, the target, 1 searcher credited (the other\'s pieces all taken back by the redo)', [b.v, b.at, b.pool.puzzle, b.pool.searchers]);
    ok(b.pool.pieces.done === n("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'") && b.pool.pieces.done === 2 && b.pool.keys_done === String(2 * 65536), 'pieces.done: the credited leases (2: the first 3 sent back by the redo), keys_done "131072" exact, as a string', b.pool);
    ok(b.pool.pieces.issued === 4 && b.pool.pieces.open === 1 && b.pool.pieces.failed_24h === 1 && b.pool.pieces.redo_24h === 3 && b.pool.pieces.back_24h === 1, 'pieces: issued 4 (the pieces sent back handed out again), open 1, failed 1, sent back by the redo 3, given back 1 (the last day)', b.pool.pieces);
    ok(b.pool.history.length >= 168 && b.pool.history.length <= 169 && b.pool.history.every((x, i, h) => !i || x[0] - h[i - 1][0] === 3600) && b.pool.history.reduce((a, x) => a + x[2], 0) === 2, 'history: 7 days by the hour, in order, the 2 credited pieces in it', b.pool.history.slice(-1));
    ok(!b.pool.history.some((x) => x[1] > 0) || b.pool.history[b.pool.history.length - 1][1] > 0, 'history: the hour now carries the last settled speed (no dip to 0 while pieces are under way)', b.pool.history.slice(-3));
    const f3090 = b.faults.filter((r) => r.gpu === 'NVIDIA RTX 3090');
    ok(f3090.reduce((a, r) => a + r.pieces, 0) === 5 && f3090.reduce((a, r) => a + r.faults, 0) === 1 && f3090.every((r) => ['browser', 'checks', 'repairs', 'relapses', 'networks'].every((k) => k in r)), 'faults: faults.js\'s rows of the week (5 pieces credited on the 3090, 1 hard fault)', b.faults);
    ok(b.suspects.pieces_24h === 3 && b.suspects.events_24h === 1 && b.suspects.by_gpu.length === 1 && b.suspects.by_gpu[0].gpu === 'NVIDIA RTX 3090' && b.suspects.by_gpu[0].pieces === 3, 'suspects of the day: 3 pieces, 1 report, by card', b.suspects);
    ok(JSON.stringify(b.limits) === JSON.stringify({ refused: { open: 3, minute: 1, slices: 0, back: 1, keys: null, busy: 2 }, networks_at_cap: 2 }), 'limits of the day: open 3, a minute 1, slices 0, given back 1, live pages 2; 2 networks at their open cap (the one of two days ago not counted)', b.limits);
    ok(b.finds.length === 3 && b.finds[0].status === 'claimed' && b.finds[0].source === 'lucky' && b.finds[0].published_at === clock - 61 - 7000 && b.finds[1].status === 'mined' && b.finds[1].mined_at === clock - 61 - 100 && b.finds[1].held_by_unconfirmed === true && b.finds[2].status === 'already_found'
      && b.finds.every((f) => JSON.stringify(Object.keys(f)) === JSON.stringify(['puzzle', 'source', 'status', 'found_at', 'mined_at', 'published_at', 'held_by_unconfirmed'])), 'finds: each with its status (claimed, mined and held by an unconfirmed coin, already found), times, nothing else', b.finds);
    ok(JSON.stringify(b.vault) === JSON.stringify({ rows: 4, awaiting_owner: 2, kinds: { find: 1, refused: 1, failed: 0, pruned: 0, held: 1, spent: 1 } }), 'vault: 4 rows, 2 held for the owner, by kind', b.vault);
    ok(b.health.slipstream.last_ok_s === 101 && b.health.slipstream.last_error === 'unreachable (503)' && b.health.node === health.node && b.health.version === 'abcd1234', 'health: Slipstream took the claim 101 s ago, the later send failed (503: no words of its answer); server.js\'s part as given', b.health);
    const leaks = [/[0-9a-f]{64}/i, /\b(bc1|tb1)[02-9ac-hj-np-z]{8,87}\b/i, /\b[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}\b/, /\b(?=[0-9]*[a-f])[0-9a-f]{16,}\b/i].filter((re) => re.test(text)).map(String)
      .concat([POOL, FINDER, A(7), A(8), PZ.address(30), 'n1', 'n2', 'ab'.repeat(16)].concat(leases).filter((x) => text.includes(x)));
    eq(leaks.join(' '), '', 'the body: no 64-hex (keys, salts, commitments, txids, receipts were all in the tables), no Bitcoin address (the payouts, the puzzles\'), no lease id, network or browser token');
    p6.stop(); p6.db.close();
    fs.rmSync(d6, { recursive: true, force: true });
    Date.now = realNow;
  }

  console.log('the limit on pieces given back costs little at any history: a farm\'s 400,000 pieces of a day');
  {
    // 8 x RTX 5090 behind one IP: ~290 pieces a minute, ~420k a day, counted on every lease asked for (refused ones
    // too): whole minutes from back_counts, the one the day begins in too, not a scan of every piece
    Date.now = () => clock * 1000;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    const mkp = () => require('../api/pool.js').createPool({
      dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let pb = mkp();
    // written with the counts dropped (much faster), so the next start builds them from the leases
    pb.db.exec('DROP TABLE back_counts; DROP TRIGGER leases_back_ins; DROP TRIGGER leases_back_upd; DROP TRIGGER leases_back_del');
    const ins = pb.db.prepare("INSERT INTO leases (id, puzzle, chunk, addr, client, issued, expires, status, done_at, who, pinged, over, rate) VALUES (?, 40, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1e9)");
    const ST = ['done', 'done', 'done', 'done', 'released', 'expired', 'failed', 'open', 'redo', 'found'];
    let seed = 7;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
    const N = 400000, t1 = performance.now();
    pb.db.exec('BEGIN');
    for (let i = 0; i < N; i++) {
      // 26 hours back, so the day's edge falls among them; a few of every kind, the farm's own mostly done
      const iss = clock - Math.floor(93600 * i / N), farm = i % 10 !== 0, st = farm ? (i % 1000 ? 'done' : ST[rnd(10)]) : ST[rnd(10)];
      ins.run('b' + i, String(i), farm ? A(1500) : A(1501 + rnd(20)), farm ? 'farm' : 'n' + rnd(30), iss, iss + 5400, st, st === 'open' ? null : iss + 3, 'w' + (i % 8), [null, 1, 2][rnd(3)], rnd(20) ? null : 1);
    }
    pb.db.exec('COMMIT');
    pb.stop(); pb.db.close();
    pb = mkp();
    const fill = performance.now() - t1;
    // back() against a full scan, for the farm, its address, the others; and after a restart (counts
    // built again from the leases)
    const full = (col, v) => {
      const r = pb.db.prepare(`SELECT SUM(status IN ('released', 'failed', 'expired') AND over IS NULL AND (pinged IS NOT NULL OR status = 'failed')) AS b,
        SUM(status IN ('released', 'expired') AND over IS NULL AND pinged IS NULL) AS u, SUM(status = 'open' AND pinged = 2 AND over IS NULL) AS p,
        SUM(status = 'done') AS d FROM leases WHERE ${col} = ? AND issued >= ?`).get(v, 60 * Math.floor((clock - 86400) / 60));
      return (r.b || 0) + Math.max(0, (r.u || 0) - (r.p || 0)) - (r.d || 0);
    };
    const keys = [['client', 'farm'], ['addr', A(1500)]].concat(Array.from({ length: 30 }, (_, i) => ['client', 'n' + i]), Array.from({ length: 20 }, (_, i) => ['addr', A(1501 + i)]));
    const same = () => keys.filter(([c, v]) => pb._test.back(c, v) !== full(c, v));
    eq(same().length, 0, '400,000 pieces written, the counts built from them at the start (' + Math.round(fill) + ' ms in all): back() is the full count for all ' + keys.length + ' networks and addresses');
    // changes of every kind: pings, ends, an over, pieces dropped, at any second (the edge minute moves)
    const ids = pb.db.prepare("SELECT id FROM leases WHERE id LIKE 'b%' AND rowid % 997 = 0").all().map((r) => r.id);
    for (const [i, id] of ids.entries()) {
      const k = i % 5;
      if (k === 0) pb.db.prepare('UPDATE leases SET pinged = 2 WHERE id = ?').run(id);
      else if (k === 1) pb.db.prepare("UPDATE leases SET status = 'expired' WHERE id = ?").run(id);
      else if (k === 2) pb.db.prepare('UPDATE leases SET over = 1 WHERE id = ?').run(id);
      else if (k === 3) pb.db.prepare('DELETE FROM leases WHERE id = ?').run(id);
      else pb.db.prepare("UPDATE leases SET status = 'done', issued = issued - 7 WHERE id = ?").run(id);
    }
    let bad = 0;
    for (let s2 = 0; s2 < 5; s2++) { clock += 17; bad += same().length; }
    eq(bad, 0, '... after ' + ids.length + ' changes (pinged, ended, over, dropped, issued moved) and the clock moved on: still the full count');
    pb.stop(); pb.db.close();
    pb = mkp();
    eq(same().length, 0, '... and after a restart');
    // a lease decision of the farm: under a few ms (refused or given); a full count's time beside it
    const tm = (f) => { const a = []; for (let i = 0; i < 15; i++) { const t0 = performance.now(); f(); a.push(performance.now() - t0); } return a.sort((x, y) => x - y)[7]; };
    const decide = tm(() => pb._test.back('client', 'farm') + pb._test.back('addr', A(1500))), scan = tm(() => full('client', 'farm') + full('addr', A(1500)));
    ok(decide < 3, 'the farm\'s limit read in ' + decide.toFixed(2) + ' ms (the full count of its day: ' + scan.toFixed(1) + ' ms)');
    const lt = [];
    for (let i = 0; i < 15; i++) { clock += 1; const t0 = performance.now(); const r = await pb.lease({ addr: A(1500), slots: 256 }, 'farm'); lt.push(performance.now() - t0); if (r[0] === 200) pb.release({ lease: r[1].lease }); }
    const empty = [];
    for (let i = 0; i < 15; i++) { clock += 1; const t0 = performance.now(); const r = await pb.lease({ addr: A(1600), slots: 256 }, 'fresh'); empty.push(performance.now() - t0); if (r[0] === 200) pb.release({ lease: r[1].lease }); }
    lt.sort((x, y) => x - y); empty.sort((x, y) => x - y);
    ok(lt[7] < empty[7] + 3, 'a lease for the farm takes ' + lt[7].toFixed(1) + ' ms, one for a network with no history ' + empty[7].toFixed(1) + ' ms');
    pb.stop(); pb.db.close();
    fs.rmSync(d, { recursive: true, force: true });
    Date.now = realNow;
  }

  console.log('back_counts: built from the last 2 days only, old pieces dropped at no cost to them, a version of their triggers');
  {
    Date.now = () => clock * 1000;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pool-'));
    const mkp = () => require('../api/pool.js').createPool({
      dataDir: d, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); },
      target: () => 40, targets: () => [40], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    let pb = mkp();
    const changes = () => pb.db.prepare('SELECT total_changes() AS n').get().n;
    const ins = (db2, id, addr, client, iss, st, pinged) => db2.prepare('INSERT INTO leases (id, puzzle, chunk, addr, client, issued, expires, status, done_at, pinged) VALUES (?, 40, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, id, addr, client, iss, iss + 5400, st, st === 'open' ? null : iss + 3, pinged);
    const full = (col, v) => {
      const r = pb.db.prepare(`SELECT SUM(status IN ('released', 'failed', 'expired') AND over IS NULL AND (pinged IS NOT NULL OR status = 'failed')) AS b,
        SUM(status IN ('released', 'expired') AND over IS NULL AND pinged IS NULL) AS u, SUM(status = 'open' AND pinged = 2 AND over IS NULL) AS p,
        SUM(status = 'done') AS d FROM leases WHERE ${col} = ? AND issued >= ?`).get(v, 60 * Math.floor((clock - 86400) / 60));
      return (r.b || 0) + Math.max(0, (r.u || 0) - (r.p || 0)) - (r.d || 0);
    };
    const keys = [['client', 'bk1'], ['client', 'bk2'], ['addr', A(1700)], ['addr', A(1701)]];
    const exact = () => keys.every(([c, v]) => pb._test.back(c, v) === full(c, v));
    // 3000 pieces given back 40 days ago (pruned next), 3000 done 10 days ago (kept), 300 of every kind in the last day
    const ST = ['done', 'released', 'expired', 'failed', 'open'];
    pb.db.exec('BEGIN');
    for (let i = 0; i < 3000; i++) ins(pb.db, 'o' + i, A(1700 + i % 2), 'bk' + (1 + i % 2), clock - 40 * 86400 + i * 60, 'released', 1);
    for (let i = 0; i < 3000; i++) ins(pb.db, 'm' + i, A(1700 + i % 2), 'bk' + (1 + i % 2), clock - 10 * 86400 + i * 60, 'done', null);
    for (let i = 0; i < 300; i++) ins(pb.db, 'n' + i, A(1700 + i % 2), 'bk' + (1 + i % 2), clock - 80000 + i * 250, ST[i % 5], [null, 1, 2][i % 3]);
    pb.db.exec('COMMIT');
    ok(exact(), 'back() is the full count with pieces of 40 days, 10 days and the last day');
    const old = Math.floor((clock - 2 * 86400) / 60);
    eq(pb.db.prepare('SELECT COUNT(*) AS n FROM back_counts WHERE m < ?').get(old).n, 0, 'pieces written older than 2 days: no minutes counted for them (never read)');
    const c0 = changes(), x = pb.prune(), dc = changes() - c0;
    ok(x.leases === 3000 && dc < 3000 + 50, 'prune drops the 3000 pieces of 40 days with ' + dc + ' row changes in all (the triggers wrote 2 rows each for them, then dropped them)');
    ok(exact(), '... back() still the full count');
    pb.stop(); pb.db.close();
    // the counts made again from the leases at a start: only the last 2 days' (the 3000 done pieces of 10 days ago are
    // not counted into minutes nobody reads), in one go
    pb = mkp(); pb.stop(); pb.db.close();
    { const { DatabaseSync } = require('node:sqlite'); const raw = new DatabaseSync(path.join(d, 'pool.db')); raw.exec('DROP TRIGGER leases_back_ins; DROP TRIGGER leases_back_upd; DROP TRIGGER leases_back_del; DROP TABLE back_counts'); raw.close(); }
    pb = mkp();
    const built = changes();
    ok(built < 700, 'the counts built again at a start from the last 2 days only: ' + built + ' row changes (3000 pieces of 10 days ago left out)');
    ok(exact(), '... back() the full count');
    // another version of the triggers (BACK_OF changed, or a database from before the version): made again
    pb.db.exec("UPDATE back_counts SET d = d + 5; UPDATE meta SET v = 'old' WHERE k = 'back_version'");
    ok(!exact(), '(the counts spoilt, under another version)');
    pb.stop(); pb.db.close();
    pb = mkp();
    ok(exact() && pb.db.prepare("SELECT v FROM meta WHERE k = 'back_version'").get().v !== 'old', 'a start with another version of the counts makes them again: back() the full count, the version written');
    // a clock set back past the counts' window: back() counts the leases themselves
    const saved = clock; clock += 5 * 86400; pb.prune(); clock = saved;
    ok(exact(), 'after a prune with the clock 5 days on and set back: back() still the full count');
    pb.stop(); pb.db.close();
    fs.rmSync(d, { recursive: true, force: true });
    Date.now = realNow;
  }

  fs.rmSync(dir, { recursive: true, force: true });
  done();
})();
