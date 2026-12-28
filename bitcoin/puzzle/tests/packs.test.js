// Unit tests of ranges and packs in api/pool.js (POOL_RANGES=1), in-process, no network: who gets a pack and how large,
// its credit in every count, given back, failed and redone, a find in it, merged and recounted; and a database from
// before ranges taken over with its credited, open and given-back pieces. api/ranges.js alone: ranges.test.js.
// Run: node bitcoin/puzzle/tests/packs.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, ok, eq, done } = require('./engine.js');

// pieces of 2^14 keys; #30 has 32768 pieces: 8 ranges
const CB = 14, PIECE = 2 ** CB, PZL = 30, ALL = 32768;
let clock = 1_800_000_000;
Date.now = () => clock * 1000;
const A = (k) => require('./engine.js').p2wpkh(k);
const who = () => crypto.randomBytes(16).toString('hex');
const base = { POOL_CHUNK_BITS: String(CB), POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '55'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_SLICES: '1', POOL_MAX_OPEN: '100000', POOL_LEASES_PER_MINUTE: '1000000', POOL_MAX_BACK_ADDR: '100000', POOL_MAX_BACK_NET: '100000' };
const BB = 'bbsearch/0.4.0', FAST = 128 * PIECE / 300 * 1.01;

function makePool(env, dir, n = PZL) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-packs-'));
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
    target: () => n, targets: () => [n], solved: () => false, address: (x) => PZ.address(x), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  const db = pool.db;
  const row = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  const checks = (L) => { const l = row(L.lease), { from } = pool.piece(l); return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16)); };
  const lease = async (o, ua = BB) => { clock += 1; const r = await pool.lease(Object.assign({ addr: A(600), slots: 256 }, o), 'net', ua); return r; };
  const good = (L, rate = FAST) => { clock += 300; return pool.report({ lease: L.lease, keys: checks(L), rate }, 'net', BB); };
  // a card that proved it searches 128 pieces in PACK_S: its row written as its reports would have
  const prove = (w, rate = FAST) => {
    const h = crypto.createHmac('sha256', Buffer.from('55'.repeat(32), 'hex')).update('who|' + w).digest('hex').slice(0, 16);
    db.prepare("INSERT INTO leases (id, puzzle, chunk, client, issued, expires, status, done_at, rate, who) VALUES (?, 1, '0', 'x', ?, ?, 'done', ?, ?, ?)").run(crypto.randomBytes(16).toString('hex'), clock, clock, clock, rate, h);
    return w;
  };
  return { pool, db, dir, row, checks, lease, good, prove };
}
const range = (L) => [Number((BigInt(L.from) - 2n ** BigInt(PZL - 1)) / BigInt(PIECE)), Number(L.keys) / PIECE];

(async () => {
  console.log('who gets a pack');
  const on = Object.assign({ POOL_RANGES: '1' }, base);
  const p = makePool(on), { db } = p;
  let r = await p.lease({ who: who() });
  ok(r[0] === 200 && r[1].pieces === undefined && r[1].keys === PIECE, 'an unproven card: one piece, the answer as before', r[1] && r[1].keys);
  const w = p.prove(who());
  r = await p.lease({ who: w });
  const L = r[1];
  ok(r[0] === 200 && L.pieces === 128 && L.keys === 128 * PIECE && L.size === 'piece' && L.targets.length === 256, 'a fast card with bbsearch 0.4.0: a pack of 128', [L.pieces, L.keys]);
  eq(BigInt(L.to) - BigInt(L.from) + 1n, BigInt(128 * PIECE), 'its keys are 128 pieces in a row');
  ok(range(L)[0] % 128 === 0, 'aligned to 128 pieces');
  for (const [ua, name] of [['bbsearch/0.3.5', 'bbsearch 0.3.5'], ['bbsearch/0.4.0 (cpu)', 'the processor build'], ['Mozilla/5.0 Chrome/140.0', 'a page'], ['3BMiner/1.4.0', 'a board'], ['', 'no name']]) {
    r = await p.lease({ who: w }, ua);
    ok(r[0] === 200 && r[1].pieces === undefined && r[1].keys === PIECE, name + ': one piece');
  }
  r = await p.lease({ who: p.prove(who(), 5 * PIECE / 300) });
  eq(r[1].pieces, 4, '5 pieces in PACK_S: a pack of 4');
  r = await p.lease({ who: w, pieces: 16 });
  ok(r[1].leases && r[1].leases.length === 1 && r[1].leases[0].pieces === 128, 'asked for a run: one pack in the run\'s form', r[1].leases && r[1].leases.map((x) => x.pieces));

  console.log('credited in every count');
  const before = db.prepare('SELECT chunks, keys FROM totals WHERE puzzle = ?').get(PZL) || { chunks: 0, keys: 0 };
  r = p.good(L);
  ok(r[0] === 200 && r[1].credited === 128 * PIECE, 'credited: the keys of 128 pieces', r);
  const count = (a) => {
    const t = db.prepare('SELECT chunks, keys FROM totals WHERE puzzle = ?').get(PZL), pl = db.prepare('SELECT chunks, keys FROM players WHERE addr = ?').get(a) || { chunks: 0, keys: 0 }, pp = db.prepare('SELECT chunks, keys FROM puzzle_players WHERE addr = ? AND puzzle = ?').get(a, PZL) || { chunks: 0, keys: 0 };
    const dv = db.prepare('SELECT COALESCE(SUM(pieces), 0) AS n, COALESCE(SUM(keys), 0) AS keys FROM addr_devices WHERE addr = ?').get(a), h = db.prepare('SELECT COALESCE(SUM(keys), 0) AS k FROM addr_1h WHERE addr = ?').get(a);
    return { total: t.chunks, tkeys: t.keys, player: pl.chunks, pkeys: pl.keys, puzzle: pp.chunks, dev: dv.n, dkeys: dv.keys, hours: Math.round(h.k) };
  };
  let c = count(A(600));
  eq(JSON.stringify(c), JSON.stringify({ total: before.chunks + 128, tkeys: before.keys + 128 * PIECE, player: 128, pkeys: 128 * PIECE, puzzle: 128, dev: 128, dkeys: 128 * PIECE, hours: 128 * PIECE }), 'totals, searcher, puzzle, device and hours: 128 pieces');
  eq(p.pool.ranges.stats(PZL).pieces_done, 128, 'and 128 pieces in the ranges');
  { const g = p.pool.stats().ranges, s = p.pool.ranges.stats(PZL); ok(g && g.keys === 4096 * PIECE && g.total === s.total && g.opened >= 1 && g.done === 0, '/api/pool tells the ranges: a range\'s keys, how many, opened, done', g); }
  eq(p.pool.dashStats().pieces.done, before.chunks + 128, 'the dash counts 128 pieces');

  console.log('given back, failed, redone');
  const free = () => p.pool.ranges.stats(PZL).free;
  const w3 = p.prove(who());
  r = await p.lease({ who: w3 });
  let f = free();
  eq(p.pool.release({ lease: r[1].lease })[0], 200, 'a pack given back');
  ok(free() === f + 128 && !db.prepare('SELECT COUNT(*) AS n FROM retry').get().n, 'its 128 pieces are free again in their range, none in `retry`');
  const addr3 = A(603), packs = [];
  for (let i = 0; i < 3; i++) { r = await p.lease({ who: w3, addr: addr3 }); eq(r[1].pieces, 128, 'pack ' + (i + 1)); eq(p.good(r[1])[0], 200, '... credited'); packs.push(r[1]); }
  r = await p.lease({ who: w3, addr: addr3 });
  f = free();
  clock += 10;
  r = p.pool.report({ lease: r[1].lease, keys: [], rate: FAST }, 'net', BB);
  ok(r[0] === 422 && r[1].back === 128, 'a failed pack takes back the last credited one (64 pieces or more), not 64 packs', r);
  ok(free() === f + 256, 'the failed and the redone one are free again', free() - f);
  c = count(addr3);
  ok(c.player === 256 && c.puzzle === 256 && c.pkeys === 256 * PIECE && c.dev === 256 && c.hours === 256 * PIECE, 'the searcher keeps the other two, in every count', c);
  eq(p.row(packs[2].lease).status + ' ' + p.row(packs[1].lease).status, 'redo done', 'the last one is `redo`');
  // expired
  r = await p.lease({ who: w3, addr: addr3 });
  f = free(); clock += 30 * 86400; p.pool.sweep();
  ok(p.row(r[1].lease).status === 'expired' && free() >= f + 128, 'a pack run out: free again');

  console.log('a find in a pack');
  r = await p.lease({ who: p.prove(who()) });
  const [c0] = range(r[1]), key = BigInt(r[1].from) + 77n * BigInt(PIECE) + 5n;
  p.pool._test.close(p.row(r[1].lease), key);
  ok(p.row(r[1].lease).status === 'found' && !!db.prepare('SELECT 1 FROM keyed WHERE puzzle = ? AND chunk = ?').get(PZL, String(c0 + 77)), 'the piece with the key is closed');
  p.pool._test.giveBack(p.row(r[1].lease), 'released');
  const st = p.pool.ranges;
  let hit = 0, got = 0, q;
  db.exec('BEGIN');
  while ((q = st.take(PZL, 128))) { got += q.n; if (Number(q.chunk) <= c0 + 77 && c0 + 77 < Number(q.chunk) + q.n) hit++; }
  db.exec('ROLLBACK');
  ok(got > 127 && !hit, 'given back, its other pieces go out again and that one never does', { got, hit });

  console.log('every piece of the puzzle once, whoever asks');
  {
    const x = makePool(on), seen = new Uint8Array(ALL), fast = x.prove(who()), mid = x.prove(who(), 20 * PIECE / 300), slow = who();
    let twice = 0, n = 0, i = 0;
    for (;;) {
      const a = await x.lease({ who: [fast, mid, slow, fast][i++ & 3] });
      if (a[0] !== 200) break;
      const [s, k] = range(a[1]);
      for (let j = s; j < s + k; j++) { if (seen[j]) twice++; seen[j] = 1; n++; }
      if (x.good(a[1])[0] !== 200) break;
    }
    ok(n === ALL && !twice, 'all ' + ALL + ' pieces, none twice (' + i + ' leases)', { n, twice });
    const s = x.pool.ranges.stats(PZL);
    ok(s.done === 8 && s.working === 0 && x.db.prepare('SELECT COUNT(*) AS n FROM issued').get().n === 0, 'eight ranges done; nothing written to `issued`', s);
    eq(x.db.prepare('SELECT chunks FROM totals WHERE puzzle = ?').get(PZL).chunks, ALL, 'credited: every piece once');
    x.pool.stop();
  }

  console.log('slices of a piece out of a range');
  {
    const x = makePool(on), cw = who();
    let last = null, n = 0;
    while (n < 512) { const a = await x.lease({ who: cw, size: 'slice', slices: 64 }); if (a[0] !== 200 || a[1].size !== 'slice') break; n += a[1].slices; if (x.good(a[1], 1)[0] !== 200) break; last = a[1]; }
    eq(n, 512, 'a piece in 512 slices, credited');
    eq(x.pool.ranges.stats(PZL).pieces_done, 1, 'the piece is done in its range');
    const l = x.row(last.lease);
    x.db.exec("UPDATE leases SET rate = 1");
    const b = await x.lease({ who: cw, size: 'slice' });
    const rr = x.pool.report({ lease: b[1].lease, keys: [], rate: 1 }, 'net', '');
    ok(rr[0] === 422 && x.row(l.id).status === 'redo' && x.pool.ranges.stats(PZL).pieces_done === 0, 'a redo of its slices: not done any more', rr);
    x.pool.stop();
  }

  console.log('a database from before ranges');
  {
    const x = makePool(base), held = [], fin = [], given = [];
    for (let i = 0; i < 600; i++) {
      const a = await x.lease({ who: who() });
      if (i % 3 === 0) { clock -= 300; x.good(a[1], 1); fin.push(range(a[1])[0]); } else (i % 3 === 1 ? held : given).push(a[1]);
    }
    for (const g of given) x.pool.release({ lease: g.lease });
    ok(!x.pool.ranges && x.db.prepare('SELECT COUNT(*) AS n FROM issued').get().n > 0, 'made without ranges');
    const back = new Set(x.db.prepare('SELECT chunk FROM retry').all().map((v) => Number(v.chunk)));
    const issued = x.db.prepare('SELECT COUNT(*) AS n FROM issued').get().n;
    x.pool.stop(); x.db.close();
    const y = makePool(on, x.dir), seen = new Uint8Array(ALL), fast = y.prove(who());
    for (const c of fin) seen[c] = 1;
    for (const h of held) seen[range(h)[0]] = 1;
    let twice = 0, n = 0, i = 0;
    // an old open lease is given back after its range was opened, the others are reported
    for (;;) {
      const a = await y.lease({ who: i % 5 ? fast : who() });
      if (a[0] !== 200) break;
      const [s, k] = range(a[1]);
      for (let j = s; j < s + k; j++) { if (seen[j]) twice++; seen[j] = 1; n++; }
      if (y.good(a[1])[0] !== 200) { twice = -1; break; }
      if (++i === 3) { seen[range(held[0])[0]] = 0; eq(y.pool.release({ lease: held[0].lease })[0], 200, 'an old open piece given back later'); }
      if (i === 4) for (const h of held.slice(1)) if (y.row(h.lease).status === 'open') { const e = y.pool.report({ lease: h.lease, keys: y.checks(h), rate: 1 }, 'net', BB); if (e[0] !== 200) { twice = -2; console.log(e); break; } }
    }
    ok(twice === 0 && seen.every((v) => v === 1), 'every other piece goes out once: credited and open ones not again, given-back ones (' + back.size + ') yes', { twice, n, left: seen.filter((v) => !v).length });
    const s = y.pool.ranges.stats(PZL);
    ok(s.done === 8, 'all ranges done, the old pieces counted in', s);
    eq(y.db.prepare('SELECT COUNT(*) AS n FROM issued').get().n, issued, '`issued` as it was');
    y.pool.stop(); y.db.close();
    const z = makePool(base, x.dir);
    ok(!!z.pool.ranges, 'without POOL_RANGES the ranges stay on: their pieces are in no other table');
    eq(z.db.prepare("SELECT v AS v FROM meta WHERE k = 'fingerprint'").get().v.split('/').slice(1).join('/'), CB + '/ranges', 'the fingerprint a build from before ranges checks is not the one it knows: it refuses to start');
    z.pool.stop();
  }

  console.log('a find from before the switch, its piece credited to another lease that is redone after it');
  {
    let x = makePool(Object.assign({}, base, { POOL_RANGES: '' }));
    const w = who(), L = (await x.lease({ who: w }))[1], chunk = x.row(L.lease).chunk;
    eq(x.good(L)[0], 200, 'the piece credited');
    x.db.prepare("INSERT INTO leases (id, puzzle, chunk, client, issued, expires, status, done_at) VALUES ('found1', ?, ?, 'x', ?, ?, 'found', ?)").run(PZL, chunk, clock, clock, clock);
    x.pool.stop(); x.db.close(); x = makePool(on, x.dir);
    ok(!!x.db.prepare('SELECT 1 FROM keyed WHERE puzzle = ? AND chunk = ?').get(PZL, chunk), 'at the switch the found piece is written down as one never to hand out');
    let hit = 0; const fast = x.prove(who());
    const take = async () => { const q = await x.lease({ who: fast }); if (q[0] !== 200) return false; const [s, k] = range(q[1]); if (Number(chunk) >= s && Number(chunk) < s + k) hit++; return true; };
    for (let i = 0; i < 20; i++) await take();
    const F = (await x.lease({ who: w }))[1];
    clock += 5;
    const f = x.pool.report({ lease: F.lease, keys: [], rate: 1 }, 'net', BB);
    ok(f[0] === 422 && x.row(L.lease).status === 'redo', 'the other lease of it redone', f);
    while (await take());
    eq(hit, 0, 'its piece never goes out again');
    x.pool.stop(); x.db.close();
  }

  console.log('a second failed report: all of a device\'s pieces, a batch with the report and the rest after it');
  {
    let x = makePool(Object.assign({ POOL_REDO_BATCH: '3' }, on));
    const w = x.prove(who()), other = x.prove(who()), a = A(640), b = A(641), sum = (q, ...v) => x.db.prepare(q).get(...v);
    for (let i = 0; i < 20; i++) x.good((await x.lease({ who: w, addr: i % 2 ? a : b }))[1]);
    const keep = (await x.lease({ who: other, addr: a }))[1]; x.good(keep);
    const fail = async () => { const L = (await x.lease({ who: w, addr: a }))[1]; clock += 5; return x.pool.report({ lease: L.lease, keys: [], rate: 1 }, 'net', BB); };
    let r = await fail();
    eq(r[1].back, 128, 'the first one: a pack');
    r = await fail();
    ok(r[0] === 422 && r[1].back === 3 * 128 && /all the pieces this browser was credited for in the last 30 days/.test(r[1].error), 'the second: three packs with the answer, and told that all go', r);
    eq(sum("SELECT COUNT(*) AS n FROM leases WHERE status = 'done' AND puzzle = ?", PZL).n, 17, '16 of its packs wait, the other card\'s stays');
    x.pool.stop(); x.db.close();
    x = makePool(Object.assign({ POOL_REDO_BATCH: '3' }, on), x.dir);   // a restart in the middle
    for (let i = 0; i < 200 && x.db.prepare('SELECT 1 FROM redo_due').get(); i++) await new Promise((z) => setTimeout(z, 20));
    const left = x.db.prepare("SELECT id FROM leases WHERE status = 'done' AND puzzle = ?").all(PZL);
    ok(left.length === 1 && left[0].id === keep.lease, 'after a restart the rest goes back, the other card\'s stays', left.length);
    const pa = sum('SELECT chunks, keys FROM players WHERE addr = ?', a), qa = sum('SELECT chunks, keys FROM puzzle_players WHERE addr = ?', a);
    ok(pa.chunks === 128 && pa.keys === 128 * PIECE && qa.chunks === 128 && qa.keys === 128 * PIECE && !sum('SELECT 1 FROM players WHERE addr = ?', b) && !sum('SELECT 1 FROM puzzle_players WHERE addr = ?', b), 'the counts: one pack left of one address, none of the other', { pa, qa });
    const g = x.pool.ranges.stats(PZL);
    ok(sum('SELECT chunks FROM totals WHERE puzzle = ?', PZL).chunks === 128 && g.pieces_done + 4096 * g.done === 128, 'the totals and the ranges too', g);
    x.pool.stop(); x.db.close();
  }

  console.log('fold and recount');
  {
    const x = makePool(on), a = A(610), wf = x.prove(who());
    for (let i = 0; i < 2; i++) x.good((await x.lease({ who: wf, addr: a }))[1]);
    clock += 40 * 86400;
    fs.writeFileSync(path.join(x.dir, 'fold-ok'), clock + '\n');
    ok(await x.pool.fold() >= 2 && x.db.prepare('SELECT pieces FROM slice_folds WHERE addr = ?').get(a).pieces === 256, 'two old packs fold as 256 pieces');
    const w5 = x.prove(who());
    const b = await x.lease({ who: w5, addr: a }); x.good(b[1]);
    const bad = await x.lease({ who: w5, addr: a });
    x.pool.report({ lease: bad[1].lease, keys: [], rate: 1 }, 'net', BB);
    const pl = x.db.prepare('SELECT chunks, keys FROM players WHERE addr = ?').get(a);
    ok(pl.chunks === 256 && pl.keys === 256 * PIECE, 'after a redo the searcher is recounted in pieces, not leases', pl);
    x.pool.stop();
  }
  p.pool.stop();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
