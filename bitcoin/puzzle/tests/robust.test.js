// Unit tests of api/pool.js under trouble, in-process, no network: a timer's write that fails does not end the process,
// a body with an object where a word belongs is a 400, a long retry list (pieces or slices) costs a lease nothing, a find on a piece
// credited already is counted once in its shares, a farm of cards on packs keeps its allowance of open leases, and a
// pack on the suspects list counts as all of its pieces.
// Run: node bitcoin/puzzle/tests/robust.test.js
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), http = require('http');
const { DatabaseSync } = require('node:sqlite');
const { S, T, K, PZ, POOL, KEY, p2wpkh, ok, eq, done } = require('./engine.js');
const BB = 'bbsearch/0.4.0', wait = (ms) => new Promise((r) => setTimeout(r, ms));
const base = { POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '55'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_MAX_OPEN: '100000', POOL_LEASES_PER_MINUTE: '1000000', POOL_RINGER_THREADS: '0' };

function makePool(env, puzzle, kit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-robust-')), all = Object.assign({}, base, env), keep = {};
  for (const k of Object.keys(all)) { keep[k] = process.env[k]; process.env[k] = all[k]; }
  const pool = require('../api/pool.js').createPool({ dataDir: dir, secp: S, tx: T, kit: kit || K, node: async () => { throw new Error('no node in these tests'); },
    target: () => puzzle, targets: () => [puzzle], solved: () => false, address: (x) => PZ.address(x), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0') });
  for (const k of Object.keys(all)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  const db = pool.db;
  const report = (L, more) => { const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(L.lease), { from } = pool.piece(l);
    return pool.report(Object.assign({ lease: L.lease, rate: 1e6, keys: JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((k) => '0x' + (from + BigInt('0x' + k)).toString(16)) }, more), 'net', BB); };
  // a card that proved `rate` keys/s
  const prove = (rate) => { const w = crypto.randomBytes(16).toString('hex'), h = crypto.createHmac('sha256', Buffer.from('55'.repeat(32), 'hex')).update('who|' + w).digest('hex').slice(0, 16), n = Math.floor(Date.now() / 1000);
    db.prepare("INSERT INTO leases (id, puzzle, chunk, client, issued, expires, status, done_at, rate, who) VALUES (?, 1, '0', 'x', ?, ?, 'done', ?, ?, ?)").run(crypto.randomBytes(16).toString('hex'), n, n, n, rate, h); return w; };
  const end = () => { pool.stop(0); db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { pool, db, dir, report, prove, end };
}

(async () => {
  const say = console.error, told = [];
  console.log('a timer whose write fails');
  {
    const uncaught = []; const on = (e) => uncaught.push(e.message);
    process.on('uncaughtException', on);
    const x = makePool({}, 71), L = [];
    for (let i = 0; i < 120; i++) L.push((await x.pool.lease({ addr: p2wpkh(5), slots: 256 }, 'n' + (i % 20), 'x'))[1].lease);
    console.error = (...a) => told.push(a.join(' '));
    for (const id of L) x.pool.ping({ lease: id, rate: 1e6 });
    const other = new DatabaseSync(path.join(x.dir, 'pool.db')), at = Date.now();
    other.exec('BEGIN IMMEDIATE');
    while (!told.some((t) => /timer/.test(t)) && !uncaught.length && Date.now() - at < 20000) await wait(100);
    other.exec('COMMIT');
    await wait(1300);
    console.error = say;
    ok(told.some((t) => /timer .*locked/.test(t)) && !uncaught.length, 'the database locked by another process: told in the log, the process goes on', { told, uncaught });
    eq(other.prepare("SELECT COUNT(*) AS n FROM leases WHERE pinged = 2").get().n, 120, 'and every waiting ping is written after it');
    other.close(); x.end(); process.off('uncaughtException', on);
  }

  console.log('an object where a word belongs');
  {
    const x = makePool({}, 71), send = (res, c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const srv = http.createServer((q, r) => x.pool.handle(q, r, new URL('http://x' + q.url), send)).listen(0, '127.0.0.1');
    await new Promise((r) => srv.on('listening', r));
    const u = 'http://127.0.0.1:' + srv.address().port + '/api/pool/', post = async (p, b) => (await fetch(u + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).status;
    told.length = 0; console.error = (...a) => told.push(a.join(' '));
    const codes = [await post('lease', { addr: { toString: 1 }, slots: 256 }), await post('ping', { lease: { toString: 1 } }), await post('report', { lease: { toString: 1 }, keys: [] }), await post('release', { lease: { toString: 1 } })];
    const page = (await fetch(u + 'merges?page=1e30')).status;
    console.error = say;
    ok(codes.every((c) => c === 400) && !told.length, 'lease, ping, report and release: 400, nothing in the log', { codes, told });
    eq(page, 200, 'a page of merges far past the last: an empty page');
    srv.close(); srv.closeAllConnections(); x.end();
  }

  console.log('a long retry list');
  {
    const x = makePool({}, 71), N = 300000;
    x.db.exec(`BEGIN; WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${N - 1}) INSERT INTO retry (puzzle, chunk) SELECT 71, CAST(i * 7 AS TEXT) FROM n; COMMIT;`);
    // (what one read of every row costs on this machine, to measure against)
    const t0 = performance.now(); for (let i = 0; i < 20; i++) x.db.prepare('SELECT MIN(rowid) AS a, MAX(rowid) AS b FROM retry').get(); const scan = (performance.now() - t0) / 20;
    const orig = x.db.prepare.bind(x.db); let ms = 0, n = 0;
    x.db.prepare = (sql) => { const s = orig(sql); if (!/FROM retry/.test(sql) || !/^SELECT/.test(sql)) return s; return { get: (...a) => { const t = performance.now(); try { return s.get(...a); } finally { ms += performance.now() - t; n++; } } }; };
    const got = []; for (let i = 0; i < 10; i++) got.push((await x.pool.lease({ addr: p2wpkh(5), slots: 256 }, 'net', 'x'))[0]);
    x.db.prepare = orig;
    ok(got.every((c) => c === 200) && n >= 20 && ms / 10 < scan / 10, `${N} pieces to search again: a lease reads a few of them, not all`, { ms: ms / 10, scan, n });
    eq(x.db.prepare('SELECT COUNT(*) AS n FROM retry').get().n, N - 10, 'and takes its piece from there');
    x.end();
  }

  console.log('a long list of slices to search again');
  {
    const x = makePool({ POOL_SLICES: '1' }, 71), N = 300000, ask = () => x.pool.lease({ addr: p2wpkh(5), slots: 256, size: 'slice' }, 'net', 'x');
    const first = await ask();
    // (pieces of their own, so none of their slices is out already)
    x.db.exec(`BEGIN; WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${N - 1}) INSERT INTO subretry (puzzle, chunk, sub) SELECT 71, CAST(1000 + i / 512 AS TEXT), i % 512 FROM n; COMMIT;`);
    const t0 = performance.now(); for (let i = 0; i < 20; i++) x.db.prepare('SELECT MIN(rowid) AS a, MAX(rowid) AS b FROM subretry').get(); const scan = (performance.now() - t0) / 20;
    const orig = x.db.prepare.bind(x.db); let ms = 0, n = 0;
    x.db.prepare = (sql) => { const s = orig(sql); if (!/FROM subretry/.test(sql) || !/^SELECT/.test(sql)) return s; return { get: (...a) => { const t = performance.now(); try { return s.get(...a); } finally { ms += performance.now() - t; n++; } } }; };
    const got = []; for (let i = 0; i < 10; i++) got.push((await ask())[0]);
    x.db.prepare = orig;
    ok(first[1].size === 'slice' && got.every((c) => c === 200) && n >= 20 && ms / 10 < scan / 10, `${N} slices: a lease reads a few of them, not all`, { ms: ms / 10, scan, n });
    eq(x.db.prepare('SELECT COUNT(*) AS n FROM subretry').get().n, N - 10, 'and takes its slice from there');
    x.end();
  }

  console.log('the open pages told of a change while the database cannot be read');
  {
    const uncaught = [], on = (e) => uncaught.push(e.message); process.on('uncaughtException', on);
    const x = makePool({}, 71), send = (res, c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const srv = http.createServer((q, r) => x.pool.handle(q, r, new URL('http://x' + q.url), send)).listen(0, '127.0.0.1');
    await new Promise((r) => srv.on('listening', r));
    const u = 'http://127.0.0.1:' + srv.address().port + '/api/pool', page = new AbortController();
    const live = await fetch(u + '/live', { signal: page.signal });
    await wait(1200);
    told.length = 0; console.error = (...a) => told.push(a.join(' '));
    const code = (await fetch(u + '/lease', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addr: p2wpkh(5), slots: 256 }) })).status;
    const orig = x.db.prepare; x.db.prepare = () => { throw new Error('disk I/O error'); };
    // (less than the 5 s timer's turn: this is the push after a change)
    for (let i = 0; i < 20 && !told.length && !uncaught.length; i++) await wait(100);
    x.db.prepare = orig; console.error = say;
    ok(live.status === 200 && code === 200 && told.some((t) => /timer push: disk I\/O error/.test(t)) && !uncaught.length, 'told in the log, the process goes on', { live: live.status, code, told, uncaught });
    page.abort(); srv.close(); srv.closeAllConnections(); x.end(); process.off('uncaughtException', on);
  }

  console.log('a find on a piece credited before it came');
  for (const [name, card] of [['a piece', false], ['a pack', true]]) for (const first of [true, false]) {
    const x = makePool({ POOL_CHUNK_BITS: '14', POOL_RANGES: '1' }, 20, Object.assign({}, K, { workSats: () => 5e8 })), a = p2wpkh(701);
    const w = card ? x.prove(1e6) : crypto.randomBytes(16).toString('hex');
    let F = null, keys = 0;
    for (let i = 0; i < 64 && !F; i++) {
      const L = (await x.pool.lease({ addr: a, who: w, slots: 256 }, 'net', card ? BB : 'x'))[1];
      if (BigInt(L.from) <= KEY && KEY <= BigInt(L.to)) F = L;
      if (!F || first) x.report(L);
      keys += L.keys;
    }
    const salt = crypto.randomBytes(32).toString('hex'), log = console.log; console.log = () => {};
    const r = await x.pool.finds.found({ lease: F.lease, key: '0x' + KEY.toString(16), salt, payout: a, commitment: K.commitment(KEY, a, salt) }, null);
    console.log = log;
    const s = JSON.parse(x.db.prepare('SELECT shares FROM finds').get().shares);
    ok(r[0] === 200 && s.length === 1 && s[0].keys === keys && (!card || F.keys > 16384), `${name}, ${first ? 'its report first' : 'the find first'}: its keys once in the shares`, { r: r[0], s, keys });
    x.end();
  }

  console.log('the open leases of a farm on packs, and its suspects');
  {
    const x = makePool({ POOL_RANGES: '1', POOL_MAX_OPEN: '4', POOL_MAX_OPEN_CAP: '6' }, 71), w = x.prove(4e9), a = p2wpkh(5);
    const ask = (more) => x.pool.lease(Object.assign({ addr: a, who: w, slots: 256 }, more), 'net', BB);
    const L = (await ask())[1];
    eq(L.pieces, 128, 'a card on packs of 128');
    eq(x.report(L, { gpu: 'NVIDIA RTX 5090', stats: { checks: 1 } })[0], 200, 'one credited, with a wrong result told');
    const open = async (more) => { let n = 0; for (; n < 40 && (await ask(more))[0] === 200; n++); return n; };
    const alone = await open(), run = alone + await open({ pieces: 1 });
    ok(alone <= 6 && run - alone >= 20, 'asked ahead, the pack earns what its 128 pieces would (over 20 more open), not one piece\'s', { alone, run });
    const { suspectsBy, suspectsSince } = require('../api/report.js');
    const by = suspectsBy(x.db, 'gpu')[0], since = suspectsSince(x.db, 0);
    ok(by && by.n === 128 && by.rest === 128 && since.pieces === 128, 'the suspects list counts 128 pieces', { by, since });
    x.end();
  }
  done();
})().catch((e) => { console.error(e); process.exit(1); });
