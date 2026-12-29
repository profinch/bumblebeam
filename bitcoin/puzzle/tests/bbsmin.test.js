// The oldest bbsearch and 3BMiner firmware the pool takes (POOL_BBSEARCH_MIN, POOL_3BMINER_MIN, api/pool.js tooOld):
// over HTTP through pool.handle, no network.
// An older bbsearch gets 426 on a lease and a report; newer ones, browsers, boards and anything else are not looked at;
// a find is never refused for the version; unset, nothing is refused. Run: node bitcoin/puzzle/tests/bbsmin.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { S, T, K, PZ, FINDER, POOL, ok, eq, done } = require('./engine.js');
const SEAL = require('../web/engine/seal.js');

(async () => {
  Object.assign(process.env, { POOL_CHUNK_BITS: '16', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '22'.repeat(32) });
  const dirs = [];
  function mk(min, board) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bbsmin-'));
    dirs.push(dir);
    if (min === undefined) delete process.env.POOL_BBSEARCH_MIN; else process.env.POOL_BBSEARCH_MIN = min;
    if (board !== undefined) process.env.POOL_3BMINER_MIN = board;
    try {
      return require('../api/pool.js').createPool({
        dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); },
        target: () => 24, targets: () => [24], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
      });
    } finally { delete process.env.POOL_BBSEARCH_MIN; delete process.env.POOL_3BMINER_MIN; }
  }
  async function serve(pool) {
    const srv = http.createServer((q, s) => pool.handle(q, s, new URL(q.url, 'http://x'), (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    let ip = 0;
    // each request from its own address: the per-network limits stay out of the way
    const post = async (p, body, ua) => {
      const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua, 'cf-connecting-ip': '10.9.' + (ip >> 8 & 255) + '.' + (ip++ & 255) }, body: JSON.stringify(body) });
      return [r.status, await r.json()];
    };
    const get = async (p) => { const r = await fetch(base + p); return [r.status, await r.json()]; };
    return { srv, post, get };
  }
  const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const lease = (post, ua) => post('/api/pool/lease', { addr: FINDER, slots: 65536, who: 'w' + Math.random() }, ua);

  console.log('POOL_BBSEARCH_MIN=0.3.3');
  {
    const pool = mk('0.3.3'), { srv, post, get } = await serve(pool);
    for (const v of ['0.3.2', '0.3.0', '0.2.2', '0.2.10', '0.3.2.9']) {
      const r = await lease(post, 'bbsearch/' + v + ' (linux)');
      ok(r[0] === 426 && r[1].error.includes('bbsearch ' + v) && r[1].error.includes('0.3.3') && r[1].error.includes('https://github.com/profinch/bumblebeam/releases') && r[1].min === '0.3.3', 'bbsearch ' + v + ': its lease refused, 426 with the minimum and where to get it', r);
    }
    const leases = db(pool);
    eq(leases(), 0, 'no lease written for a refused client');
    for (const v of ['0.3.3', '0.3.4', '0.3.10', '0.4', '1.0.0', '0.3.3.1']) {
      const r = await lease(post, 'bbsearch/' + v + ' (windows)');
      ok(r[0] === 200 && r[1].lease, 'bbsearch ' + v + ': a lease', r[0]);
      if (r[0] === 200) await post('/api/pool/release', { lease: r[1].lease }, 'bbsearch/' + v);
    }
    for (const ua of [BROWSER, '3BMiner/1.3.3 (ESP32 DevKit)', '3BMiner/v1.0.0', 'bbsearch/dev', 'curl/8.0', '', 'something bbsearch/0.1.0']) {
      const r = await lease(post, ua);
      ok(r[0] === 200 && r[1].lease, 'not looked at: ' + JSON.stringify(ua), r[0]);
      if (r[0] === 200) await post('/api/pool/release', { lease: r[1].lease }, ua);
    }
    // a report of an old client: refused before its body is read (also with no lease, or no body at all)
    const L = (await lease(post, 'bbsearch/0.3.3'))[1];
    let r = await post('/api/pool/report', { lease: L.lease, keys: [], rate: 1000 }, 'bbsearch/0.3.2 (linux)');
    ok(r[0] === 426 && /update to 0\.3\.3 or newer/.test(r[1].error), 'bbsearch 0.3.2: its report refused, 426', r);
    r = await post('/api/pool/report', { lease: 'nope' }, 'bbsearch/0.2.2');
    eq(r[0], 426, 'an old client\'s report of no lease: 426 all the same (no database read first)');
    r = await post('/api/pool/report', { lease: L.lease, keys: [], rate: 1000 }, 'bbsearch/0.3.3 (linux)');
    ok(r[0] !== 426, 'bbsearch 0.3.3: its report is taken in (judged on its keys: ' + r[0] + ')', r);
    // pings and releases are not refused: an old client's piece in progress goes back as usual
    const L2 = (await lease(post, 'bbsearch/0.3.3'))[1];
    r = await post('/api/pool/ping', { lease: L2.lease, rate: 1000 }, 'bbsearch/0.3.2');
    eq(r[0], 200, 'an old client\'s ping: answered');
    r = await post('/api/pool/release', { lease: L2.lease }, 'bbsearch/0.3.2');
    eq(r[0], 200, 'an old client\'s release: answered');
    // a find is never refused for the version: it reaches the find's own checks (a key out of range: 400)
    const s = await SEAL.seal('/api/pool/found', { lease: L.lease, key: '0x0', salt: '00'.repeat(32), payout: FINDER, commitment: '00'.repeat(32) }, pool.transportPub);
    r = await post('/api/pool/found', s.body, 'bbsearch/0.2.2 (linux)');
    ok(r[0] === 400 && /out of range/.test(r[1].error), 'a find sent by bbsearch 0.2.2: not refused for the version (the find\'s own checks answer)', r);
    const c = await SEAL.seal('/api/pool/found/check', { commitment: '00'.repeat(32), salt: '00'.repeat(32) }, pool.transportPub);
    r = await post('/api/pool/found/check', c.body, 'bbsearch/0.3.2');
    ok(r[0] === 200 && r[1].error === undefined, 'found/check from bbsearch 0.3.2: answered', r);
    const st = await get('/api/pool');
    ok(st[0] === 200 && st[1].bbsearch_min === '0.3.3', 'GET /api/pool tells bbsearch_min', st[1].bbsearch_min);
    srv.close(); pool.stop(); pool.db.close();
  }

  console.log('POOL_3BMINER_MIN=1.4.0, with bbsearch 0.4.0 and alone');
  for (const bb of ['0.4.0', undefined]) {
    const pool = mk(bb, '1.4.0'), { srv, post, get } = await serve(pool), leases = db(pool);
    for (const ua of ['3BMiner/1.3.2', '3BMiner/1.3.3 (ESP32 DevKit)', '3BMiner/v1.0.0', '3BMiner-head/1.3.7']) {
      const r = await lease(post, ua), [name, v] = ua.split(/[\/ ]/);
      // (a board shows ~95 characters: the version to update to must be in them)
      ok(r[0] === 426 && r[1].min === '1.4.0' && r[1].error.slice(0, 95).includes(name + ' ' + v.replace('v', '')) && r[1].error.slice(0, 95).includes('update to 1.4.0 or newer'), ua + ': 426, the words fit a board', r);
      eq((await post('/api/pool/report', { lease: 'nope' }, ua))[0], 426, '... its report too');
    }
    eq(leases(), 0, 'no lease written for them');
    for (const ua of ['3BMiner/1.4.0', '3BMiner/1.10.0', '3BMiner-head/1.4.0', '3BMiner-swarm', 'BumbleBeam-head/1', BROWSER, 'bbsearch/0.4.0', 'bbsearch/0.4.1']) {
      const r = await lease(post, ua);
      ok(r[0] === 200 && r[1].lease, ua.slice(0, 40) + ': a lease', r[0]);
    }
    eq((await lease(post, 'bbsearch/0.3.5'))[0], bb ? 426 : 200, 'bbsearch 0.3.5: ' + (bb ? 'refused by its own minimum' : 'taken, the boards\' minimum is not its'));
    const L = (await lease(post, '3BMiner/1.4.0'))[1];
    eq((await post('/api/pool/release', { lease: L.lease }, '3BMiner/1.3.3'))[0], 200, 'an old board\'s release: answered');
    const s = await SEAL.seal('/api/pool/found', { lease: L.lease, key: '0x0', salt: '00'.repeat(32), payout: FINDER, commitment: '00'.repeat(32) }, pool.transportPub);
    eq((await post('/api/pool/found', s.body, '3BMiner/1.3.3'))[0], 400, 'an old board\'s find: not refused for the version');
    const st = (await get('/api/pool'))[1];
    ok(st.board_min === '1.4.0' && st.bbsearch_min === (bb || null), 'GET /api/pool tells board_min', [st.board_min, st.bbsearch_min]);
    srv.close(); pool.stop(); pool.db.close();
  }
  { let threw = ''; try { mk(undefined, 'latest'); } catch (e) { threw = e.message; } ok(/POOL_3BMINER_MIN/.test(threw), 'POOL_3BMINER_MIN "latest": refused at the start', threw); }

  console.log('unset (the default) and empty: nothing refused');
  for (const min of [undefined, '', '  ']) {
    const pool = mk(min), { srv, post, get } = await serve(pool);
    const r = await lease(post, 'bbsearch/0.2.2 (linux)');
    ok(r[0] === 200 && r[1].lease, 'POOL_BBSEARCH_MIN ' + JSON.stringify(min) + ': bbsearch 0.2.2 gets a lease', r[0]);
    const rp = await post('/api/pool/report', { lease: r[1].lease, keys: [], rate: 1000 }, 'bbsearch/0.2.2 (linux)');
    ok(rp[0] !== 426, '... and its report is not refused for the version (' + rp[0] + ')');
    eq((await get('/api/pool'))[1].bbsearch_min, null, '... GET /api/pool: bbsearch_min null');
    srv.close(); pool.stop(); pool.db.close();
  }

  console.log('a value that is not a version: the pool does not start');
  for (const bad of ['0.3', 'v0.3.3', '0.3.3-beta', 'latest']) {
    let threw = '';
    try { const p = mk(bad); if (bad === '0.3') { p.stop(); p.db.close(); } } catch (e) { threw = e.message; }
    if (bad === '0.3') eq(threw, '', '"0.3" is a version (0.3.0)');
    else ok(/POOL_BBSEARCH_MIN/.test(threw), JSON.stringify(bad) + ': refused at the start', threw);
  }

  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  done();
})();

// the number of leases in a pool's database
function db(pool) { return () => pool.db.prepare('SELECT COUNT(*) AS n FROM leases').get().n; }
