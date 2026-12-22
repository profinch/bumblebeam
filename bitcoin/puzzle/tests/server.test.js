// api/server.js in its own process against a small stand-in node: the node client's timeout (a body that stalls),
// /api/health, state.json (written whole, a bad one kept), a stop (SIGTERM) and an uncaught exception (state and the
// database written down, then out), the vault's key, the owner's Telegram notices (a stand-in for Telegram: their
// limits, kept across restarts). Ports 22000-22499. Run: node bitcoin/puzzle/tests/server.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { PZ, FINDER, POOL, ok, eq, done } = require('./engine.js');
const { sealedPost, freePort, seedState, startApi, VAULT_KEY } = require('./stack.js');

const { sleep } = require('./browser.js');
// a port in 22000-22499 nothing listens on
const port = () => freePort(22000, 22500);

// the node: every address empty, any block's hash one made up; the tip as `mode` says: 'ok', 'stall' (headers, then a body that never ends), 'down' (every address too);
// `badAddr`: one address (or several, an array) whose reads always fail; the price only with `prices`
const node = { mode: 'ok', asks: 0, badAddr: null, prices: true, feeAsks: 0 };
const stalled = new Set();
const nodeSrv = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  node.asks++;
  if (p === '/node/blocks/tip/height') {
    if (node.mode === 'down') { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('bad gateway'); }
    if (node.mode === 'stall') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('9'); stalled.add(res); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('900000');
  }
  if (node.mode === 'down' && p.startsWith('/node/address/')) { res.writeHead(502); return res.end('bad gateway'); }
  if (node.badAddr && [].concat(node.badAddr).some((a) => p === '/node/address/' + a)) { res.writeHead(500); return res.end('history too long'); }
  if (/^\/node\/address\/[^/]+$/.test(p)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } })); }
  // a Shuffle's block hash (the pool's first lease)
  if (/^\/node\/block-height\/\d+$/.test(p)) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ab'.repeat(32)); }
  if (p === '/node/v1/fees/recommended') { node.feeAsks++; res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"fastestFee":7}'); }
  if (p === '/node/v1/prices' && node.prices) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"USD":90000}'); }
  res.writeHead(404); res.end();
});

// Telegram: every post kept; one to a chat in `refuse` answered 400 (chat not found), not kept
const tg = { posts: [], fail: 0, failed: 0, refuse: new Set(), refused: 0 };
const tgSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    // `fail`: the next posts answered 502, not kept
    if (tg.fail > 0) { tg.fail--; tg.failed++; res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('bad gateway'); }
    let to = null; try { to = String(JSON.parse(b).chat_id); } catch (_) { /* kept below */ }
    if (tg.refuse.has(to)) { tg.refused++; res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}'); }
    try { tg.posts.push(JSON.parse(b)); } catch (_) { tg.posts.push({ text: b }); } res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
});
const TG_ENV = () => ({ TG_BOT_TOKEN: 'test-token', TG_OWNER_CHAT_ID: '4242', TG_API_URL: 'http://127.0.0.1:' + tg.port });
const told = (re) => tg.posts.filter((x) => re.test(x.text || ''));

function dataDir(stateText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
  if (stateText != null) fs.writeFileSync(path.join(dir, 'state.json'), stateText); else seedState(dir);
  return dir;
}
async function start(dir, env, args) {
  const p = await port();
  const { proc, log } = startApi(Object.assign({
    PORT: String(p), NODE_API: 'http://127.0.0.1:' + node.port + '/node', DATA_DIR: dir,
    RELAY_SLIPSTREAM_URL: 'http://127.0.0.1:9/slip', FOUND_CHECK_SECONDS: '3600', POLL_SECONDS: '1', NODE_TIMEOUT_SECONDS: '1',
    EXPLORER_URL: 'http://explorer.invalid', PUZZLE_WEB_URL: 'http://127.0.0.1:9', TG_BOT_TOKEN: '', TG_OWNER_CHAT_ID: '',
  }, env || {}), args);
  const exited = new Promise((r) => proc.once('exit', (code) => r(code)));
  const base = 'http://127.0.0.1:' + p;
  const get = async (u) => { const r = await fetch(base + u); return [r.status, await r.json()]; };
  // up once it answers anything
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (_) { if (proc.exitCode !== null) break; await sleep(100); } }
  return { proc, log, exited, get, base, text: () => log.join('') };
}
async function until(f, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(100); } return false; }

(async () => {
  await new Promise((r) => nodeSrv.listen(0, '127.0.0.1', r));
  node.port = nodeSrv.address().port;
  await new Promise((r) => tgSrv.listen(0, '127.0.0.1', r));
  tg.port = tgSrv.address().port;

  console.log('the node\'s answer: a body that stalls ends at the timeout (return await), the poll goes on');
  {
    node.mode = 'stall';
    const dir = dataDir(), s = await start(dir);
    // the tip's body never ends: the poll must not wait for it for good (the API would stay "starting")
    const read = await until(async () => (await s.get('/api/puzzles'))[0] === 200, 6000);
    ok(read, 'the poll is over within seconds (NODE_TIMEOUT_SECONDS=1), the puzzles are served');
    ok(/poll: 1 errors, first: (This operation was aborted|.*abort)/i.test(s.text()), '... the stalled read logged as an error', s.text().slice(-300));
    const h = await s.get('/api/health');
    ok(h[0] === 503 && h[1].ok === false && h[1].error === true && h[1].last_ok === null && h[1].last_poll > 0, '/api/health: 503 while the tip can\'t be read, no good round yet (last_poll: the rounds go on, for the pill)', h);
    ok(!JSON.stringify(h[1]).includes('abort') && !JSON.stringify(h[1]).includes('/node') && !JSON.stringify(h[1]).includes('127.0.0.1'), '... no error text, no node address in it (the log has them)', h[1]);

    console.log('/api/health: the last good read and its age');
    node.mode = 'ok';
    ok(await until(async () => (await s.get('/api/health'))[0] === 200, 5000), 'the node answers again: 200 at the next round');
    const h2 = await s.get('/api/health');
    ok(h2[1].ok === true && h2[1].error === false && h2[1].tip === 900000 && Math.abs(h2[1].last_poll - Date.now() / 1000) < 5, '... ok, the tip, the last good read just now', h2[1]);
    node.mode = 'down';
    await sleep(2500);
    eq((await s.get('/api/health'))[0], 200, 'the node down for two rounds: still 200 (five rounds allowed)');
    ok(await until(async () => (await s.get('/api/health'))[0] === 503, 6000), 'down for more than five rounds: 503 (it said 200 for good before: every round finished)');
    const h3 = await s.get('/api/health');
    ok(h3[1].ok === false && h3[1].error === true && h3[1].last_ok <= Date.now() / 1000 - 5 && h3[1].last_poll >= Date.now() / 1000 - 3, '... the last good round more than five rounds old; the last round just now (the pill shows stale, not offline)', h3[1]);
    eq((await s.get('/api/puzzles'))[0], 200, '... the puzzles still served from the last read');
    node.mode = 'ok';

    console.log('/api/health is soft: the price, or one address, failing for good is for the log');
    node.prices = false; node.badAddr = PZ.address(66);
    await sleep(6500); // more than five rounds
    const h4 = await s.get('/api/health');
    ok(h4[0] === 200 && h4[1].ok === true && h4[1].error === true && h4[1].last_ok >= Date.now() / 1000 - 3, 'no price and one address failing for six rounds: still 200 (error true; the reason in the log)', h4);
    ok(/poll: 1 errors, first: .*node answered 500/.test(s.text()), '... and the log says which read failed');
    node.prices = true; node.badAddr = null;

    console.log('a stop (SIGTERM): state.json written whole, the database closed, exit 0');
    s.proc.kill('SIGTERM');
    const code = await s.exited;
    eq(code, 0, 'exit 0');
    let st = null; try { st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch (_) { /* below */ }
    ok(st && st.addr.length === 160, 'state.json parses: the whole state');
    ok(!fs.existsSync(path.join(dir, 'state.json.tmp')), '... no temp file left (written to it, then renamed)');
    ok(!fs.existsSync(path.join(dir, 'pool.db-wal')) || fs.statSync(path.join(dir, 'pool.db-wal')).size === 0, '... the database closed (its write-ahead log folded in)');
    ok(/stopping \(SIGTERM\)/.test(s.text()), '... and it said why it stopped');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('the owner told of a long node outage and of one address failing for long (once each, and when over)');
  {
    const dir = dataDir();
    tg.posts.length = 0;
    const s = await start(dir, Object.assign(TG_ENV(), { NODE_ALERT_MINUTES: '0.05', ADDRESS_ALERT_MINUTES: '0.05' }));
    ok(await until(async () => (await s.get('/api/health'))[0] === 200, 5000), 'running, the node fine');
    node.mode = 'down';
    ok(await until(() => told(/no good read of the Bitcoin node for/).length === 1, 8000), 'the node down for longer than NODE_ALERT_MINUTES: the owner told', tg.posts.map((x) => x.text));
    await sleep(2500);
    eq(told(/no good read of the Bitcoin node/).length, 1, '... once');
    node.mode = 'ok';
    ok(await until(() => told(/the Bitcoin node reads well again/).length === 1, 5000), '... and when it is over');
    eq(told(/address/).length, 0, '... and not one notice more for its 160 addresses, failing as long (one each before: past the hourly limit)');
    node.badAddr = PZ.address(66);
    ok(await until(() => told(/puzzle #66's address has not been read for/).length === 1, 8000), 'one address failing for longer than ADDRESS_ALERT_MINUTES: told, by its number', tg.posts.map((x) => x.text));
    ok(!tg.posts.some((x) => x.text.includes(PZ.address(66))), '... never its address');
    await sleep(2500);
    eq(told(/puzzle #66's address has not been read/).length, 1, '... once');
    node.badAddr = null;
    ok(await until(() => told(/puzzle #66's address reads again/).length === 1, 5000), '... and when it reads again');
    node.badAddr = [66, 67, 68, 71].map((n) => PZ.address(n));
    ok(await until(() => told(/4 puzzles' addresses have not been read for up to \d+ min .*: #66-#68, #71\./).length === 1, 8000), 'four addresses failing: one notice with their numbers', tg.posts.map((x) => x.text));
    await sleep(2500);
    eq(told(/not been read/).length, 2, '... once');
    node.badAddr = null;
    ok(await until(() => told(/4 puzzles' addresses read again: #66-#68, #71$/).length === 1, 5000), '... and one when they read again');

    console.log('/solo: a key for a solved puzzle refused before any check (the radar here: every puzzle but #20 solved)');
    const r1 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 21, source: 'play', key: '0x100000' });
    ok(r1[0] === 409 && /puzzle #21 is solved: its key is public, there is no prize/.test(r1[1].error), 'puzzle #21, solved: 409, a plain answer (the key not even checked: it is a wrong one)', r1);
    const r2 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 20, source: 'play', key: '0x80001' });
    ok(r2[0] === 422 && /does not open/.test(r2[1].error), 'puzzle #20 (open here): the key checked as ever (a wrong one: 422)', r2);
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('a first start (no state.json) with one open puzzle\'s address failing: unknown, never solved, never passed over');
  {
    // the node as the radar sees it: #1-#160 funded by one tx each, #1-#70 spent (solved); `fail`: an address that
    // answers 500; `slow`: address reads held this long (ms); `extra[n]`: a second tx on #n's address; `swap`: the
    // puzzle transaction with #5's and #6's outputs swapped. `slowFrom`: only addresses from this puzzle on are held;
    // `extra[n]` may be { id, value, height }: that tx instead (a recent one, in place of another: a reorganisation).
    // `pageFail`: an address whose newest page (/txs) answers 500; `spend`: an address with a spend in the mempool;
    // `empty`: an address the node answers with no tx at all (a node's bad answer): #73 at this first start
    // `knock`: an address with coins coming in through the mempool (nothing spent); `noMempool`: the node has no
    // /txs/mempool route (404, its backend in electrum mode: mempool_stats sums one net number); `spendOnPage`: its /txs
    // page lists the spend (unconfirmed, first), else the list comes from MEMPOOL_API (/mpdown answers 503, then /mp,
    // holding the knock and the spend; `mpNoSpend`: not the spend, as if the public mempools had not got it)
    const N = { fail: 71, slow: 0, slowFrom: 0, extra: {}, swap: false, pageFail: 0, spend: 0, empty: 73, knock: 0, noMempool: false, spendOnPage: false, mpNoSpend: false };
    const addrs = []; for (let n = 1; n <= 160; n++) addrs.push(PZ.address(n));
    const js = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const first = http.createServer(async (req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p.startsWith('/node/tx/08389f34')) {
        const outs = addrs.slice(); if (N.swap) [outs[4], outs[5]] = [outs[5], outs[4]];
        return js(res, 200, { status: { block_time: 1421100000 }, vout: outs.map((a) => ({ scriptpubkey_address: a })) });
      }
      if (p === '/node/blocks/tip/height') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('900000'); }
      if (p.startsWith('/node/block-height/')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('00'.repeat(32)); }
      if (p === '/node/v1/prices') return js(res, 200, { USD: 90000 });
      if (/^\/mpdown\//.test(p)) return js(res, 503, { error: 'down' });
      const mp = /^\/mp\/address\/([^/]+)\/txs\/mempool$/.exec(p);
      if (mp) {
        const k = addrs.indexOf(mp[1]) + 1, list = [];
        if (k === N.knock) list.push({ txid: 'ac'.repeat(32), vin: [{ prevout: { scriptpubkey_address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH' } }], vout: [{ scriptpubkey_address: mp[1], value: 666 }] });
        if (k === N.spend && !N.mpNoSpend) list.push({ txid: 'ef'.repeat(32), vin: [{ prevout: { scriptpubkey_address: mp[1] } }], vout: [] });
        return js(res, 200, list);
      }
      const m = /^\/node\/address\/([^/]+)(\/txs(\/mempool)?)?$/.exec(p);
      if (!m) { res.writeHead(404); return res.end(); }
      if (m[3] && N.noMempool) { res.writeHead(404); return res.end('Cannot GET'); }
      const n = addrs.indexOf(m[1]) + 1, open = n >= 71;
      if (N.slow && n >= N.slowFrom) await sleep(N.slow);
      if (n === N.fail) return js(res, 500, { error: 'history too long' });
      if (n === N.empty) return js(res, 200, m[2] ? [] : { chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } });
      if (m[3]) return js(res, 200, n === N.spend ? [{ txid: 'ee'.repeat(32), vin: [{ prevout: { scriptpubkey_address: m[1] } }], vout: [] }] : []);
      if (m[2] && n === N.pageFail) return js(res, 500, { error: 'busy' });
      const x = N.extra[n] === true ? { id: 'bb', value: 5e7, height: 800000 } : N.extra[n];
      const more = x ? [{ txid: x.id.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1700000000, block_height: x.height }, vin: [], vout: [{ scriptpubkey_address: m[1], value: x.value }] }] : [];
      // every address funded by the puzzle transaction; #1-#70 spent by their solvers since
      const fund = { txid: 'aa'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1421100000, block_height: 339085 }, vin: [], vout: [{ scriptpubkey_address: m[1], value: n * 1e7 }] };
      const solve = open ? [] : [{ txid: 'ab'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1600000000, block_height: 650000 }, vin: [{ prevout: { scriptpubkey_address: m[1], value: n * 1e7 } }], vout: [] }];
      const pend = N.noMempool && N.spendOnPage && n === N.spend ? [{ txid: 'ed'.repeat(32), status: { confirmed: false }, vin: [{ prevout: { scriptpubkey_address: m[1] } }], vout: [] }] : [];
      if (m[2]) return js(res, 200, pend.concat(more, solve, [fund]));
      // net, as in electrum mode: a 334-sat spend under the 666-sat knock shows as 332 coming in
      const mstats = n === N.spend && n === N.knock ? { tx_count: 2, funded_txo_sum: 332, spent_txo_sum: 0 } : n === N.spend ? { tx_count: 1, funded_txo_sum: 0, spent_txo_sum: 334 } : n === N.knock ? { tx_count: 1, funded_txo_sum: 666, spent_txo_sum: 0 } : { tx_count: 0 };
      return js(res, 200, { chain_stats: { tx_count: 1 + solve.length + more.length }, mempool_stats: mstats });
    });
    await new Promise((r) => first.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    const env = { NODE_API: 'http://127.0.0.1:' + first.address().port + '/node', MEMPOOL_API: 'http://127.0.0.1:' + first.address().port + '/mpdown,http://127.0.0.1:' + first.address().port + '/mp', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '2' };
    const lease = async (s) => { const r = await fetch(s.base + '/api/pool/lease', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addr: 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', slots: 256, who: '0'.repeat(32) }) }); return [r.status, await r.json()]; };
    const k71 = '0x' + ((1n << 70n) + 1n).toString(16), k30 = '0x' + ((1n << 29n) + 1n).toString(16);
    let s = await start(dir, env);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 8000), 'the first round over: the puzzles served');
    let pz = (await s.get('/api/puzzles'))[1];
    ok(pz.puzzles[70].unread === true && pz.target === null && pz.targets.length === 0, '#71\'s address not read: unread, and no target (it was #72: the unread address looked solved)', { n71: pz.puzzles[70], target: pz.target, unread: pz.unread });
    ok(pz.puzzles[72].unread === true && pz.unread === 2, '#73\'s address answered with no tx at its first read (tx_count 0): unread, not "read, empty" (it was solved, balance 0)', { n73: pz.puzzles[72], unread: pz.unread });
    ok(pz.puzzles[71].status === 'open' && !pz.puzzles[71].unread && !pz.puzzles[29].unread, '... #72 read, open; #30 read', pz.puzzles[71]);
    eq((await s.get('/api/pool'))[1].puzzle, null, '/api/pool: no puzzle to search yet');
    const l0 = await lease(s);
    ok(l0[0] === 503, 'a lease: 503 (sent again), never a piece of #72', l0);
    const r71 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 71, source: 'play', key: k71 });
    // (the key is checked first, as for an open puzzle: a real one is kept in the vault and answered 503, finds.test.js)
    ok(r71[0] === 422 && /does not open/.test(r71[1].error), '/solo for #71 with a key not its own: checked as for an open puzzle, 422 (it was 409 "solved": keep.js gave up)', r71);
    const r30 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 30, source: 'play', key: k30 });
    ok(r30[0] === 409 && /is solved/.test(r30[1].error), '/solo for #30 (read: funded, then spent): 409 solved as before', r30);
    N.fail = 0; N.empty = 0;
    ok(await until(async () => (await s.get('/api/puzzles'))[1].target === 71, 8000), '#71 read at a later round: the target is #71');
    pz = (await s.get('/api/puzzles'))[1];
    ok(pz.unread === 0 && !pz.puzzles[70].unread && pz.puzzles[70].status === 'open', '... nothing unread, #71 open', pz.puzzles[70]);
    ok(pz.puzzles[72].status === 'open' && pz.puzzles[72].balance === 7.3, '... #73 read once the node answers it: open, 7.3 BTC', pz.puzzles[72]);
    // (the pool takes the radar's view at the end of a round: /api/puzzles may show the target a moment before)
    ok(await until(async () => (await s.get('/api/pool'))[1].puzzle === 71, 8000), '/api/pool: #71');
    const l1 = await lease(s);
    ok(l1[0] === 200 && l1[1].puzzle === 71, 'a lease: a piece of #71', l1);
    const ev = (await s.get('/api/events'))[1].events;
    ok(!ev.some((e) => e.n === 71 || e.kind === 'target'), '... and no event made of the address read late (no top-up of #71, no target move)', ev);
    N.extra[72] = { id: 'bb', value: 5e7, height: 899950 };
    ok(await until(async () => (await s.get('/api/puzzles/72'))[1].txs === 2, 8000), 'a second tx on #72\'s address: read');
    delete N.extra[72];
    ok(await until(async () => { const x = (await s.get('/api/puzzles/72'))[1]; return x.txs === 1 && x.balance === 7.2; }, 8000), '... gone from the chain (a reorganisation, tx_count lower): the history read again, the balance as before (the tx stayed)');
    // a reorganisation that put another tx in the place of a recent one (the count the same)
    N.extra[72] = { id: 'cc', value: 5e7, height: 899990 };
    ok(await until(async () => { const x = (await s.get('/api/puzzles/72'))[1]; return x.txs === 2 && x.balance === 7.7; }, 8000), 'a recent tx on #72\'s address: read (7.7 BTC)');
    N.extra[72] = { id: 'dd', value: 6e7, height: 899990 };
    ok(await until(async () => { const x = (await s.get('/api/puzzles/72'))[1]; return x.txs === 2 && x.balance === 7.8; }, 8000), '... replaced by another in a reorganisation, the count the same: the history read again (7.8 BTC; it kept the gone tx)');
    // the newest page failing does not keep the address from being read (its spend in the mempool seen)
    N.pageFail = 72; N.spend = 72;
    ok(await until(async () => !!(await s.get('/api/puzzles/72'))[1].claiming, 8000), 'the newest page of #72 failing (500): its spend in the mempool is still seen (the reorganisation check left for the next round)');
    N.pageFail = 0; N.spend = 0;
    ok(await until(async () => !(await s.get('/api/puzzles/72'))[1].claiming, 8000), '... and gone from the mempool');
    // a node without /txs/mempool (404): a knock not on its /txs page (sorted last) is listed by MEMPOOL_API, no spend;
    // a spend on the page is taken from there; one not on it from MEMPOOL_API
    const healthy = async (what) => { const p0 = (await s.get('/api/health'))[1].last_poll; return until(async () => { const h = (await s.get('/api/health'))[1]; return h.last_poll > p0 + 2 && h.error === false; }, 8000); };
    N.noMempool = true; N.knock = 72;
    ok(await healthy() && !(await s.get('/api/puzzles/72'))[1].claiming, 'the node without /txs/mempool, coins coming in to #72 through the mempool, not on its /txs page: a round with no error, no claim', (await s.get('/api/health'))[1]);
    N.spend = 72;
    ok(await until(async () => ((await s.get('/api/puzzles/72'))[1].claiming || {}).txid === 'ef'.repeat(32), 8000), '... a spend smaller than the knock (the net sum shows coins coming in), not on the page: seen through MEMPOOL_API');
    N.knock = 0; N.spend = 0;
    ok(await until(async () => !(await s.get('/api/puzzles/72'))[1].claiming, 8000), '... and gone');
    N.spend = 72; N.mpNoSpend = true;
    const e0 = (await s.get('/api/health'))[1].last_poll;
    ok(await until(async () => { const h = (await s.get('/api/health'))[1]; return h.last_poll > e0 + 2 && h.error === true; }, 8000) && !(await s.get('/api/puzzles/72'))[1].claiming, '... coins leaving #72 (net spent) and no list shows the spend: an error of the round (the address alert), not "no spend"');
    N.mpNoSpend = false; N.spendOnPage = true;
    ok(await until(async () => ((await s.get('/api/puzzles/72'))[1].claiming || {}).txid === 'ed'.repeat(32), 8000), '... a spend from it on the node\'s /txs page (unconfirmed, first): seen there, not asked elsewhere');
    N.spendOnPage = false;
    ok(await until(async () => ((await s.get('/api/puzzles/72'))[1].claiming || {}).txid === 'ef'.repeat(32), 8000), '... a spend not on that page (it spends an unconfirmed coin too: last in the node\'s list): seen through MEMPOOL_API (the first one down, the second answering)');
    N.spend = 0; N.noMempool = false;
    ok(await until(async () => !(await s.get('/api/puzzles/72'))[1].claiming, 8000), '... and gone from the mempool');
    delete N.extra[72];
    ok(await until(async () => (await s.get('/api/puzzles/72'))[1].txs === 1, 8000), '... and gone (tx_count lower)');
    // the node answering #72's address with no tx at all (an empty history): its funding tx, far deeper than
    // REORG_DEPTH, cannot have left the chain. An error of the round, the address as it was: never solved (balance 0),
    // so /solo still checks the key and the target stays
    const t72 = (await s.get('/api/puzzles'))[1].target;
    N.empty = 72;
    ok(await until(() => /puzzle #72: the node's history of its address lacks 1 tx\(s\) deeper than 100 blocks/.test(s.text()), 8000), 'an empty history for #72: not taken, said in the log', s.text().slice(-400));
    await sleep(2500);
    let x72 = (await s.get('/api/puzzles/72'))[1];
    ok(x72.status === 'open' && x72.txs === 1 && x72.balance === 7.2, '... #72 kept as it was: open, its tx, 7.2 BTC (it turned solved with nothing on it)', x72);
    eq((await s.get('/api/puzzles'))[1].target, t72, '... the target the same');
    const r72 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 72, source: 'play', key: '0x' + ((1n << 71n) + 1n).toString(16) });
    ok(r72[0] === 422 && /does not open/.test(r72[1].error), '... /solo for #72: the key checked as for an open puzzle, 422 (not 409 "solved")', r72);
    N.empty = 0;
    s.proc.kill('SIGTERM'); await s.exited;

    console.log('a restart: the pool\'s target and the solved puzzles from state.json before the first round is over');
    N.slow = 1500; // a round takes a minute now
    s = await start(dir, Object.assign({}, env, { NODE_TIMEOUT_SECONDS: '30', POLL_SECONDS: '600' }));
    const l2 = await lease(s);
    ok(l2[0] === 200 && l2[1].puzzle === 71, 'a lease at once: a piece of #71 (it was 503 "no open puzzle" until the round was over)', l2);
    const r30b = await sealedPost(s.base, '/api/pool/solo', { puzzle: 30, source: 'play', key: k30 });
    ok(r30b[0] === 409, '/solo for #30 at once: 409 solved (it went on to the checks)', r30b);
    eq((await s.get('/api/puzzles'))[0], 503, '... while the pages still wait for the first round (503 starting)');
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });

    console.log('the node\'s copy of the puzzle transaction checked against the 160 built-in addresses');
    N.slow = 0; N.swap = true;
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    s = await start(dir2, env);
    ok(await until(() => /does not list puzzle #5's address in its place: not used/.test(s.text()), 6000), 'two outputs swapped: not used, said in the log', s.text().slice(-300));
    eq((await s.get('/api/puzzles'))[0], 503, '... no puzzle served from it');
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir2, { recursive: true, force: true });

    console.log('an address above the target read at last: until that round is over its puzzle is not solved for /solo');
    N.swap = false; N.fail = 75;
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    s = await start(dir3, env);
    ok(await until(async () => { const x = await s.get('/api/puzzles'); return x[0] === 200 && x[1].target === 71; }, 8000), 'the first round over: #71 the target, #75 not read');
    ok((await s.get('/api/puzzles'))[1].puzzles[74].unread === true, '... #75 unread');
    N.fail = 0; N.slow = 400; N.slowFrom = 76; // the rest of the round takes seconds
    ok(await until(async () => !(await s.get('/api/puzzles/75'))[1].unread, 15000), '#75 read in a later round');
    ok((await s.get('/api/puzzles'))[1].puzzles[74].unread === true, '... the round not over yet (the published list still has #75 unread)');
    const k75 = '0x' + ((1n << 74n) + 1n).toString(16);
    const r75 = await sealedPost(s.base, '/api/pool/solo', { puzzle: 75, source: 'play', key: k75 });
    ok(r75[0] === 422 && /does not open/.test(r75[1].error), '/solo for #75 meanwhile: the key checked as for an open puzzle, 422 (it was 409 "solved" by the list from before)', r75);
    ok(await until(async () => !(await s.get('/api/puzzles'))[1].puzzles[74].unread, 30000), 'the round over: #75 read in the list too');
    eq((await sealedPost(s.base, '/api/pool/solo', { puzzle: 75, source: 'play', key: k75 }))[0], 422, '... /solo for #75 (open): 422 for a wrong key');
    N.slow = 0; N.slowFrom = 0;
    s.proc.kill('SIGTERM'); await s.exited;
    first.close();
    fs.rmSync(dir3, { recursive: true, force: true });
  }

  console.log('the radar: knock notes shown only when approved (knock-notes.json), the others in the dash stats; its Telegram posts capped at 30 an hour');
  {
    // #1-#70 solved, #71-#160 open; a knock (0.0005 BTC) on #71 whose txid knock-notes.json approves, one on #72 it
    // does not, each with an OP_RETURN text; one on #76, not approved, 10 blocks later, its note already in state.json
    // (a hostile one: markup, quotes, newlines, 400+ characters); `top`: puzzles given 0.02 BTC more (a radar post each)
    const APPROVED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'api', 'knock-notes.json'), 'utf8')).approved;
    // #77: a knock without a note (its tx has no OP_RETURN); #78, #79: notes with a bidi override (U+202E) and a
    // zero-width space (U+200B), dropped as read (never stored, so never waiting nor shown)
    const KNOCK = { 71: APPROVED[0], 72: 'cd'.repeat(32), 76: 'ef'.repeat(32), 77: '12'.repeat(32), 78: '34'.repeat(32), 79: '56'.repeat(32) }, top = new Set();
    const NOTE = { 78: 'pay \u202eredli\u202c here', 79: 'hello\u200bfrom 79' }, txAsked = new Set();
    const HOSTILE = '<script>alert("x")</script> it\'s "quoted" & </td>\nline two\r\n' + 'A'.repeat(400);
    const addrs = []; for (let n = 1; n <= 160; n++) addrs.push(PZ.address(n));
    const js = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const hex = (t) => Buffer.from(t, 'utf8').toString('hex');
    const radar = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p.startsWith('/node/tx/08389f34')) return js(res, 200, { status: { block_time: 1421100000 }, vout: addrs.map((a) => ({ scriptpubkey_address: a })) });
      const kt = /^\/node\/tx\/([0-9a-f]{64})$/.exec(p);
      if (kt) {
        const n = Object.keys(KNOCK).find((k) => KNOCK[k] === kt[1] && k !== '76');
        if (n) txAsked.add(n);
        return n === '77' ? js(res, 200, { txid: kt[1], vout: [] }) : n ? js(res, 200, { txid: kt[1], vout: [{ scriptpubkey_type: 'op_return', scriptpubkey_asm: 'OP_RETURN OP_PUSHBYTES_13 ' + hex(NOTE[n] || 'hello from ' + n) }] }) : js(res, 404, {});
      }
      if (p === '/node/blocks/tip/height') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('900000'); }
      if (p.startsWith('/node/block-height/')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('00'.repeat(32)); }
      if (p === '/node/v1/prices') return js(res, 200, { USD: 90000 });
      const m = /^\/node\/address\/([^/]+)(\/txs(\/mempool)?)?$/.exec(p);
      if (!m) { res.writeHead(404); return res.end(); }
      const n = addrs.indexOf(m[1]) + 1, open = n >= 71;
      if (m[3]) return js(res, 200, []);
      const tx = (id, height, value) => ({ txid: id, status: { confirmed: true, block_time: 1700000000 + height, block_height: height }, vin: [], vout: [{ scriptpubkey_address: m[1], value }] });
      const more = (top.has(n) ? [tx('ee'.repeat(31) + n.toString(16).padStart(2, '0'), 899990, 2e6)] : []).concat(KNOCK[n] ? [tx(KNOCK[n], n === 76 ? 800010 : 800000, 50000)] : []);
      const fund = { txid: 'aa'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1421100000, block_height: 339085 }, vin: [], vout: [{ scriptpubkey_address: m[1], value: n * 1e7 }] };
      const solve = open ? [] : [{ txid: 'ab'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1600000000, block_height: 650000 }, vin: [{ prevout: { scriptpubkey_address: m[1], value: n * 1e7 } }], vout: [] }];
      if (m[2]) return js(res, 200, more.concat(solve, [fund]));
      return js(res, 200, { chain_stats: { tx_count: 1 + solve.length + more.length }, mempool_stats: { tx_count: 0 } });
    });
    await new Promise((r) => radar.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ notes: { [KNOCK[76]]: HOSTILE } }));
    // the site's templates, for the home page as the API fills it in
    const web = await require('./serve.js').serve(0, 1);
    const TOKEN = 'dash-test-token-' + 'y'.repeat(24), dashPort = await port();
    // 29 radar posts in the last hour already (kept across restarts)
    fs.writeFileSync(path.join(dir, 'telegram.json'), JSON.stringify({ sent: { radar: Array(29).fill(Date.now() - 60000), info: [], critical: [] }, dropped: 0, once: {} }));
    tg.posts.length = 0;
    const s = await start(dir, Object.assign(TG_ENV(), { TG_CHAT_ID: '777', NODE_API: 'http://127.0.0.1:' + radar.address().port + '/node', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '1',
      PUZZLE_WEB_URL: 'http://127.0.0.1:' + web.address().port, DASH_PORT: String(dashPort), DASH_TOKEN: TOKEN }));
    ok(await until(async () => { const x = await s.get('/api/puzzles'); return x[0] === 200 && x[1].target === 71; }, 10000), 'the first round over: #71 the target');
    const kn = async () => { const x = (await s.get('/api/knocks'))[1].knocks; return { a: x.find((k) => k.n === 71), b: x.find((k) => k.n === 72) }; };
    ok(await until(async () => { const k = await kn(); return k.a && k.a.note === 'hello from 71'; }, 8000), 'the knock on #71, its txid approved: its OP_RETURN text shown ("hello from 71")', await kn());
    const k2 = await kn();
    ok(k2.b && k2.b.sats === 50000 && !('note' in k2.b), 'the knock on #72, not approved: listed, its text not shown', k2.b);
    ok(/knock note waiting for approval: (cd){32} "hello from 72"/.test(s.text()), '... the text in the log for the owner to approve');
    const h71 = (await s.get('/api/puzzles/71'))[1].history || [];
    ok(h71.some((t) => t.txid === KNOCK[71] && t.note === 'hello from 71') && !((await s.get('/api/puzzles/72'))[1].history || []).some((t) => t.note), '... the same on the puzzles\' own pages');
    // the bidi and zero-width notes read (and dropped) before the dash stats are asked
    ok(await until(() => txAsked.has('78') && txAsked.has('79'), 8000), 'the knocks on #78 and #79 read from the node');
    await sleep(300);
    // the dash stats: the notes not approved, for the owner to read; the approved one counted only
    const dr = await fetch('http://127.0.0.1:' + dashPort + '/dash/stats', { headers: { authorization: 'Bearer ' + TOKEN } }), dtext = await dr.text();
    const dk = dr.status === 200 ? JSON.parse(dtext).knocks : null;
    console.log('  (knocks in the dash stats: ' + JSON.stringify(dk) + ')');
    const w72 = dk && dk.waiting.find((k) => k.puzzle === 72), w76 = dk && dk.waiting.find((k) => k.puzzle === 76);
    ok(dk && dk.approved === 1 && dk.total_with_text === 3 && dk.waiting.length === 2 && !dk.waiting.some((k) => k.txid === KNOCK[71]),
      'dash stats knocks: the two notes not approved waiting, the approved one (#71) not among them, approved 1, total_with_text 3', dk);
    ok(w72 && JSON.stringify(w72) === JSON.stringify({ txid: KNOCK[72], puzzle: 72, time: 1700800000, sats: 50000, text: 'hello from 72' }),
      '... #72\'s: txid, puzzle, time, sats and its text, nothing else (no payer address)', w72);
    ok(w76 && dk.waiting[0] === w76 && typeof w76.text === 'string' && w76.text === HOSTILE.slice(0, 300) && w76.text.length === 300,
      '... #76\'s hostile note: newest first, a plain JSON string as it was (markup, quotes, newlines), cut at 300 characters', w76 && w76.text.length);
    ok(!/<script>|\n/.test(dtext.replace(/"text":"(\\.|[^"\\])*"/g, '')) && dtext.includes('\\"x\\"') && dtext.includes('\\n'), '... escaped in the JSON text (quotes and newlines as \\" and \\n)');
    const pubK = JSON.stringify((await s.get('/api/knocks'))[1]);
    ok(!pubK.includes('hello from 72') && !pubK.includes('alert') && pubK.includes('hello from 71'), '/api/knocks: still no text of a note not approved', pubK.slice(0, 300));
    const home = await (await fetch(s.base + '/api/page/index')).text();
    ok(home.includes('hello from 71') && !home.includes('hello from 72') && !home.includes('alert') && !home.includes('AAAAAAAAAA'), 'the home page (filled in by the API): the approved note only', home.length);

    // the owner's decision from the dashboard: POST /dash/knocks/approve on the dash listener only
    const D = 'http://127.0.0.1:' + dashPort + '/dash/knocks/approve', JH = { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN };
    const decide = async (body, headers, method) => { const r = await fetch(D, { method: method || 'POST', headers: headers || JH, body: method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }); return { status: r.status, text: await r.text() }; };
    const pubText = async () => JSON.stringify((await s.get('/api/knocks'))[1]);
    const homeText = async () => (await fetch(s.base + '/api/page/index')).text();
    let dd = await decide({ txid: KNOCK[72], approve: true });
    let db = dd.status === 200 ? JSON.parse(dd.text) : {};
    ok(dd.status === 200 && db.approved === 2 && !db.waiting.some((k) => k.txid === KNOCK[72]) && db.approved_recent.some((k) => k.txid === KNOCK[72] && k.text === 'hello from 72'),
      'approve #72 from the dash: 200, the knocks block: approved 2, #72 in approved_recent, not waiting', dd);
    ok((await pubText()).includes('hello from 72') && (await homeText()).includes('hello from 72'), '... /api/knocks and the home page show its text at once');
    ok(/knock note approved by the owner \(dash\): (cd){32}/.test(s.text()) && !/approved by the owner[^\n]*hello/.test(s.text()), '... logged with the txid, without the text');
    dd = await decide({ txid: KNOCK[71], approve: false });
    db = dd.status === 200 ? JSON.parse(dd.text) : {};
    ok(dd.status === 200 && db.waiting.some((k) => k.txid === KNOCK[71] && k.hidden === true) && db.approved === 1, 'hide #71 (approved in knock-notes.json): 200, back among waiting, marked hidden', dd);
    ok(!(await pubText()).includes('hello from 71') && !(await homeText()).includes('hello from 71') && !((await s.get('/api/puzzles/71'))[1].history || []).some((t) => t.note), '... gone from /api/knocks, the home page and #71\'s history');
    dd = await decide({ txid: KNOCK[76], approve: true });
    const home76 = await homeText(), pub76 = (await s.get('/api/knocks'))[1].knocks.find((k) => k.n === 76);
    ok(dd.status === 200 && pub76 && pub76.note === HOSTILE && home76.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;') && !home76.includes('<script>alert') && !home76.includes('</td>\nline'),
      'the hostile note approved: a plain string on /api/knocks (as stored), escaped on the home page (no markup of its own)', pub76 && pub76.note.length);
    const file = path.join(dir, 'knock-approvals.json');
    ok(JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify({ approved: [KNOCK[72], KNOCK[76]].sort(), hidden: [KNOCK[71]] }) && (fs.statSync(file).mode & 0o777) === 0o600,
      'knock-approvals.json: {approved, hidden}, 0600', fs.readFileSync(file, 'utf8'));
    // bad requests
    for (const [why, body, headers] of [
      ['not JSON', '{txid:', JH], ['a third key', { txid: KNOCK[72], approve: true, x: 1 }, JH], ['approve a string', { txid: KNOCK[72], approve: 'true' }, JH],
      ['txid upper case', { txid: KNOCK[72].toUpperCase(), approve: true }, JH], ['txid short', { txid: 'cd'.repeat(31), approve: true }, JH], ['no approve', { txid: KNOCK[72] }, JH],
      ['an array', [KNOCK[72], true], JH], ['over 1 KiB', JSON.stringify({ txid: KNOCK[72], approve: true }) + ' '.repeat(1100), JH],
      ['text/plain', { txid: KNOCK[72], approve: true }, { 'content-type': 'text/plain', authorization: JH.authorization }]])
      eq((await decide(body, headers)).status, 400, 'POST /dash/knocks/approve, ' + why + ': 400');
    eq((await decide({ txid: 'ab'.repeat(32), approve: true })).status, 404, '... a txid that is no knock: 404');
    eq((await decide({ txid: KNOCK[77], approve: true })).status, 404, '... a knock without a note (#77): 404');
    for (const n of [78, 79]) eq((await decide({ txid: KNOCK[n], approve: true })).status, 404, `... #${n}, its note with a bidi or invisible character (dropped as read): 404, nothing to approve`);
    ok(!/redli|hello.from 79/.test(await pubText()) && !s.text().includes('redli'), '... neither text anywhere: not on /api/knocks, not in the log');
    eq((await decide({ txid: KNOCK[72], approve: false }, { 'content-type': 'application/json' })).status, 401, '... no token: 401');
    eq((await decide(null, JH, 'GET')).status, 405, '... GET: 405 (POST only)');
    eq((await fetch('http://127.0.0.1:' + dashPort + '/dash/stats', { method: 'POST', headers: JH, body: '{}' })).status, 405, 'POST /dash/stats: still 405 (GET only)');
    const pubG = (await fetch(s.base + '/dash/knocks/approve', { headers: JH })).status;
    const pubP = (await fetch(s.base + '/dash/knocks/approve', { method: 'POST', headers: JH, body: JSON.stringify({ txid: KNOCK[72], approve: false }) })).status;
    ok(pubG === 404 && pubP === 405 && (await pubText()).includes('hello from 72'), 'the site\'s listener: no such route (GET 404, POST 405 as any path there), nothing decided', [pubG, pubP]);
    // a decision that cannot be written (the data directory read-only, its temp file a directory: root too): 500, and
    // nothing changed, not on the site, not in the dash stats, not in the file (the restart below shows #72 still)
    const fileBefore = fs.readFileSync(file, 'utf8'), statsBefore = JSON.stringify(JSON.parse(await (await fetch('http://127.0.0.1:' + dashPort + '/dash/stats', { headers: { authorization: 'Bearer ' + TOKEN } })).text()).knocks);
    const pubBefore = await pubText(), homeBefore = await homeText();
    fs.mkdirSync(file + '.tmp'); fs.chmodSync(dir, 0o500);
    try {
      dd = await decide({ txid: KNOCK[72], approve: false });
      eq(dd.status, 500, 'hide #72 with knock-approvals.json not writable: 500');
      ok(await pubText() === pubBefore && await homeText() === homeBefore && (await pubText()).includes('hello from 72'), '... the site unchanged: #72 still shown on /api/knocks and the home page');
      const statsNow = JSON.stringify(JSON.parse(await (await fetch('http://127.0.0.1:' + dashPort + '/dash/stats', { headers: { authorization: 'Bearer ' + TOKEN } })).text()).knocks);
      ok(statsNow === statsBefore, '... the dash stats\' knocks unchanged', statsNow);
      ok(fs.readFileSync(file, 'utf8') === fileBefore, '... knock-approvals.json unchanged');
    } finally { fs.chmodSync(dir, 0o700); fs.rmdirSync(file + '.tmp'); }
    // the dash stats' body follows at once (its 15 s cache dropped)
    const dk2 = JSON.parse(await (await fetch('http://127.0.0.1:' + dashPort + '/dash/stats', { headers: { authorization: 'Bearer ' + TOKEN } })).text()).knocks;
    ok(dk2.approved === 2 && dk2.approved_recent.map((k) => k.puzzle).join() === '76,72' && dk2.waiting.map((k) => k.puzzle).join() === '71', 'GET /dash/stats after: approved_recent #76, #72 (newest first), waiting #71', dk2);
    // the baseline: an error-free round before any radar post (waited for, not slept: a round under load takes longer)
    ok(await until(() => /baseline taken: radar posts on from now/.test(s.text()), 20000), 'the baseline taken (an error-free round)');
    for (const n of [73, 74, 75]) top.add(n);
    const radarPosts = () => tg.posts.filter((x) => x.chat_id === '777');
    const notSent = () => (s.text().match(/telegram: 30 radar posts this hour already: not sent/g) || []).length;
    ok(await until(() => radarPosts().length >= 1 && notSent() >= 2, 20000), 'three puzzles given 0.02 BTC: three radar posts');
    ok(radarPosts().length === 1 && /➕ Puzzle #7[345]/.test(radarPosts()[0].text) && notSent() === 2, '... one sent (the 30th this hour), the other two not (said in the log)', radarPosts().map((x) => x.text));
    ok(JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'), 'utf8')).dropped === 0, '... not counted as owner notices dropped');
    s.proc.kill('SIGTERM'); await s.exited;
    // a restart keeps the owner's decisions
    const s2 = await start(dir, { NODE_API: 'http://127.0.0.1:' + radar.address().port + '/node', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '1', PUZZLE_WEB_URL: 'http://127.0.0.1:' + web.address().port });
    const kn2 = async () => { const x = await s2.get('/api/knocks'); return x[0] === 200 ? JSON.stringify(x[1]) : ''; };
    ok(await until(async () => (await kn2()).includes('hello from 72'), 10000), 'restarted: #72 approved from the dash still shown');
    const k2t = await kn2();
    ok(!k2t.includes('hello from 71') && k2t.includes('&') && !(await (await fetch(s2.base + '/api/page/index')).text()).includes('hello from 71'), '... #71 still hidden (on /api/knocks and the home page)');
    s2.proc.kill('SIGTERM'); await s2.exited;
    // knock-approvals.json broken: kept aside, every note off the site (#71, approved in knock-notes.json, too), the
    // owner told once (critical), the dash stats say so, no decision taken
    fs.writeFileSync(file, '{"approved": ["' + KNOCK[72] + '"');
    tg.posts.length = 0;
    const dash3 = await port();
    const s3 = await start(dir, Object.assign(TG_ENV(), { NODE_API: 'http://127.0.0.1:' + radar.address().port + '/node', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '1',
      PUZZLE_WEB_URL: 'http://127.0.0.1:' + web.address().port, DASH_PORT: String(dash3), DASH_TOKEN: TOKEN }));
    const kn3 = async () => { const x = await s3.get('/api/knocks'); return x[0] === 200 ? x[1].knocks : []; };
    ok(await until(async () => (await kn3()).some((k) => k.n === 72), 10000), 'knock-approvals.json broken: the knocks listed');
    const k3 = await kn3(), home3 = await (await fetch(s3.base + '/api/page/index')).text();
    ok(!k3.some((k) => 'note' in k) && !/hello from/.test(home3) && !((await s3.get('/api/puzzles/71'))[1].history || []).some((t) => t.note),
      '... no note shown at all (fail closed): not #72 (approved there), not #71 (knock-notes.json)', k3);
    ok(fs.readdirSync(dir).some((f) => f.startsWith('knock-approvals.json.bad-')) && /knock-approvals\.json: !!! it does not parse/.test(s3.text()), '... the file kept aside as .bad-<time>, said in the log');
    ok(await until(() => told(/knock-approvals\.json is broken/).length === 1, 5000) && told(/knock-approvals\.json is broken/)[0].chat_id === '4242', '... the owner told (Telegram, owner chat)', tg.posts.map((x) => x.text));
    const d3 = JSON.parse(await (await fetch('http://127.0.0.1:' + dash3 + '/dash/stats', { headers: { authorization: 'Bearer ' + TOKEN } })).text()).knocks;
    ok(d3.decisions_broken === true && d3.approved === 0 && d3.total_with_text === 3, 'dash stats knocks: decisions_broken true, none approved', d3);
    const r3 = await fetch('http://127.0.0.1:' + dash3 + '/dash/knocks/approve', { method: 'POST', headers: JH, body: JSON.stringify({ txid: KNOCK[72], approve: true }) });
    ok(r3.status === 409 && !(await kn3()).some((k) => 'note' in k) && fs.readFileSync(file, 'utf8') === '{"approved": ["' + KNOCK[72] + '"', '... a decision refused (409), the file left for the owner to fix', r3.status);
    await sleep(500);
    eq(told(/knock-approvals\.json is broken/).length, 1, '... told once');
    s3.proc.kill('SIGTERM'); await s3.exited;
    radar.close(); web.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('a Telegram post that fails is tried again (three times); files made only for the owner');
  {
    const dir = dataDir();
    tg.posts.length = 0; tg.fail = 2; tg.failed = 0;
    const s = await start(dir, TG_ENV());
    ok(await until(() => told(/check file was made/).length === 1, 12000), 'the first notice of a start, Telegram failing twice: it gets there at the third try', { failed: tg.failed, posts: tg.posts.map((x) => x.text) });
    eq(tg.failed, 2, '... after two failed tries');
    for (const f of ['pool.db', 'telegram.json']) eq(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f + ': 0600 (umask 077)');
    s.proc.kill('SIGTERM'); await s.exited;
    eq(fs.statSync(path.join(dir, 'state.json')).mode & 0o777, 0o600, 'state.json written 0600 (on the way out: a round a second never lets the 2 s save timer fire)');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('files made before the umask (an older version: pool.db, the keys, the vault) closed to the owner at the start');
  {
    const dir = dataDir();
    let s = await start(dir);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 8000), 'a first start');
    s.proc.kill('SIGTERM'); await s.exited;
    const all = () => [dir].concat(fs.readdirSync(dir, { recursive: true }).map((n) => path.join(dir, n)));
    for (const f of all()) fs.chmodSync(f, fs.statSync(f).isDirectory() ? 0o755 : 0o644);
    const files = all().filter((f) => fs.statSync(f).isFile()).map((f) => path.relative(dir, f));
    ok(['pool.db', path.join('vault', '.check')].every((f) => files.includes(f)), 'the files left open: ' + files.join(', '));
    s = await start(dir);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 8000), 'started again');
    const open = all().filter((f) => (fs.statSync(f).mode & 0o777) !== (fs.statSync(f).isDirectory() ? 0o700 : 0o600)).map((f) => path.relative(dir, f) + ' ' + (fs.statSync(f).mode & 0o777).toString(8));
    ok(!open.length, 'every file 0600 and every directory 0700 again', open);
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('Telegram refuses the owner\'s chat (a wrong TG_OWNER_CHAT_ID): said in the log naming the setting, not sent again; no "started" notice in tests');
  {
    const dir = dataDir();
    tg.posts.length = 0; tg.refused = 0; tg.refuse.add('999');
    const s = await start(dir, Object.assign(TG_ENV(), { TG_OWNER_CHAT_ID: '999' }));
    ok(await until(() => /telegram: !!! an owner notice refused \(400\): check TG_OWNER_CHAT_ID \(PUZZLE_TG_OWNER_CHAT_ID in \.env\), or the message itself may be refused/.test(s.text()), 8000), 'the first owner notice of a start (the vault\'s check file made) refused: the log names TG_OWNER_CHAT_ID, and that a 400 may be the message itself', s.text().slice(-400));
    await sleep(2500);
    eq(tg.refused, 1, '... asked once (a refusal is not tried again)');
    ok(!/TG_BOT_TOKEN .* not set/.test(s.text()), '... no warning of an unset setting in tests');
    s.proc.kill('SIGTERM'); await s.exited;
    tg.refuse.clear();
    const s2 = await start(dir, TG_ENV());
    ok(await until(async () => (await s2.get('/api/puzzles'))[0] === 200, 5000), 'started again with the right chat');
    await sleep(1000);
    ok(!told(/puzzle-api started/).length, '... no "started" notice in tests (only outside them)', tg.posts.map((x) => x.text));
    s2.proc.kill('SIGTERM'); await s2.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('the owner\'s "started" notice: the code and the pool\'s target, or that it is not known yet');
  {
    const { startedText } = require('../api/server.js');
    eq(startedText('ab12cd34', 71), '▶️ puzzle-api started (code ab12cd34): the pool\'s target is #71', 'a known target: its number');
    eq(startedText('ab12cd34', null), '▶️ puzzle-api started (code ab12cd34): the pool\'s target is not known yet (the first read of the node)', 'no target yet: said so');
  }

  console.log('a state.json that does not parse: said loudly, kept aside, an empty start');
  {
    const dir = dataDir('{"addr": [ truncated');
    const s = await start(dir);
    const kept = fs.readdirSync(dir).filter((n) => n.startsWith('state.json.bad-'));
    ok(kept.length === 1 && fs.readFileSync(path.join(dir, kept[0]), 'utf8') === '{"addr": [ truncated', 'the bad file kept as state.json.bad-<time>, as it was');
    ok(/state: !!! .*state\.json does not parse/.test(s.text()), '... and the log says so', s.text().slice(0, 400));
    ok((await s.get('/api/health'))[0] !== undefined && s.proc.exitCode === null, 'the API runs');
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('an uncaught exception: state and database written down, the owner told, then exit 1 (compose starts it again)');
  {
    const dir = dataDir();
    const pre = path.join(dir, 'boom.js');
    fs.writeFileSync(pre, "setTimeout(() => { throw new Error('boom: a bug'); }, 2500);\n");
    // the owner's 'info' notices used up this hour, 3 dropped (kept from before a restart)
    const t0 = Date.now();
    fs.writeFileSync(path.join(dir, 'telegram.json'), JSON.stringify({ sent: { info: Array(20).fill(t0 - 1000), critical: [], radar: [] }, dropped: 3, once: {} }));
    tg.posts.length = 0;
    const s = await start(dir, TG_ENV(), ['--require', pre]);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000), 'running');
    fs.writeFileSync(path.join(dir, 'state.json'), 'garbage'); // so the write on the way out shows
    const code = await Promise.race([s.exited, sleep(15000).then(() => 'still running')]);
    eq(code, 1, 'exit 1');
    ok(/uncaught exception: stopping.*boom: a bug/s.test(s.text()), '... the exception logged first');
    let st = null; try { st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch (_) { /* below */ }
    ok(st && st.addr.length === 160, '... state.json written on the way out');
    ok(!fs.existsSync(path.join(dir, 'pool.db-wal')) || fs.statSync(path.join(dir, 'pool.db-wal')).size === 0, '... the database closed');
    if (code === 'still running') s.proc.kill('SIGKILL');
    const crash = told(/puzzle-api stopped on an uncaught exception/);
    ok(crash.length === 1 && crash[0].chat_id === '4242' && /boom: a bug/.test(crash[0].text), 'the owner told of the crash once, though the info notices are used up this hour (critical ones have their own reserve)', tg.posts);
    const first = tg.posts[0];
    ok(/vault's check file was made under the key with fingerprint [0-9a-f]{8}/.test(first && first.text) && /3 owner notice\(s\) dropped/.test(first.text), '... the first notice of this start (the vault\'s check file made, with the key\'s fingerprint) carries the count of those dropped before (kept across the restart)', tg.posts.map((x) => x.text));
    const book = JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'), 'utf8'));
    ok(book.dropped === 0 && book.once.crash > 0 && book.sent.critical.length === 2 && book.sent.info.length === 20, 'telegram.json: the posts of the hour and the crash notice\'s time, written down', book);
    // a restart loop: the next crash within 10 min tells nobody
    const s2 = await start(dir, TG_ENV(), ['--require', pre]);
    eq(await Promise.race([s2.exited, sleep(15000).then(() => 'still running')]), 1, 'crashed again: exit 1');
    eq(told(/puzzle-api stopped/).length, 1, '... the owner not told again within 10 min (kept across restarts)');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('the vault\'s key: a wrong one stops the start (the owner told once), a bad file alone does not');
  {
    const dir = dataDir();
    require('../api/vault.js').createVault(path.join(dir, 'vault'), Buffer.alloc(32, 0x66)).put(PZ.address(20), { key: '0x1' });
    tg.posts.length = 0;
    const s = await start(dir, TG_ENV());
    const code = await Promise.race([s.exited, sleep(10000).then(() => 'still running')]);
    eq(code, 1, 'a POOL_VAULT_KEY that does not open the vault\'s check file: exit 1');
    ok(/settings: vault: POOL_VAULT_KEY does not open .*\.check/.test(s.text()) && /refusing to start/.test(s.text()), '... saying why, plainly', s.text().slice(-400));
    if (code === 'still running') s.proc.kill('SIGKILL');
    ok(told(/refuses to start/).length === 1 && /POOL_VAULT_KEY/.test(told(/refuses to start/)[0].text), '... and the owner told', tg.posts);
    const s2 = await start(dir, TG_ENV());
    eq(await Promise.race([s2.exited, sleep(10000).then(() => 'still running')]), 1, 'the restart loop: exit 1 again');
    eq(told(/refuses to start/).length, 1, '... the owner not told again within 10 min');
    // a damaged telegram.json: the counts start again, the refusal is still said (no crash on its types)
    fs.writeFileSync(path.join(dir, 'telegram.json'), JSON.stringify({ sent: { critical: 'x', info: null }, dropped: 'y', once: { refused: 'z' } }));
    const s3 = await start(dir, TG_ENV());
    eq(await Promise.race([s3.exited, sleep(10000).then(() => 'still running')]), 1, 'telegram.json damaged: still exit 1, as refused');
    ok(told(/refuses to start/).length === 2 && !/TypeError/.test(s3.text()), '... the owner told (the damaged book read as empty), no TypeError', s3.text().slice(-300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    // the right key; one file damaged on disk: not taken for a wrong key, also with one file only
    const dir = dataDir(), V = require('../api/vault.js').createVault(path.join(dir, 'vault'), Buffer.from(VAULT_KEY, 'hex'));
    V.put(PZ.address(20), { key: '0x1' });
    const f = path.join(dir, 'vault', PZ.address(20) + '.key'), j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.data = Buffer.from(Buffer.from(j.data, 'base64').map((b, i) => (i === 3 ? b ^ 1 : b))).toString('base64');
    fs.writeFileSync(f, JSON.stringify(j));
    tg.posts.length = 0;
    const s = await start(dir, TG_ENV());
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000), 'the only vault file damaged, the check file opens: the API starts');
    ok(await until(() => told(/1 file\(s\) do not open/).length === 1, 3000), '... and the owner is told of the file', tg.posts);
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('no POOL_VAULT_KEY outside testing: refused before anything is written under a key of its own');
  {
    const dir = dataDir();
    const s = await start(dir, { POOL_VAULT_KEY: '', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '' });
    const code = await Promise.race([s.exited, sleep(10000).then(() => 'still running')]);
    if (code === 'still running') s.proc.kill('SIGKILL');
    eq(code, 1, 'exit 1');
    ok(/POOL_VAULT_KEY is not set/.test(s.text()) && /refusing to start/.test(s.text()), '... saying why', s.text().slice(-300));
    ok(/settings: !!! TG_BOT_TOKEN \(PUZZLE_TG_BOT_TOKEN in \.env\) and TG_OWNER_CHAT_ID \(PUZZLE_TG_OWNER_CHAT_ID in \.env\) not set: the owner's notices .* reach nobody/.test(s.text()), 'outside testing, no Telegram for the owner: a loud warning naming both settings', s.text().slice(0, 400));
    ok(!fs.existsSync(path.join(dir, 'vault-key')) && !fs.existsSync(path.join(dir, 'vault')), '... no vault-key file and no vault (its check file under that key would refuse the real key at the next start)', fs.readdirSync(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('the dash stats (DASH_PORT, DASH_TOKEN): off unless both set, a bearer token, counts only');
  {
    const TOKEN = 'dash-test-token-' + 'x'.repeat(24), auth = { authorization: 'Bearer ' + TOKEN };
    // off by default; DASH_PORT alone is off too, said in the log
    let dir = dataDir(), ap = await port();
    let s = await start(dir, { DASH_PORT: String(ap) });
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000), 'the API up with DASH_PORT and no DASH_TOKEN');
    const refusedConn = async (p) => { try { await fetch('http://127.0.0.1:' + p + '/dash/stats', { headers: auth }); return false; } catch (_) { return true; } };
    ok(await refusedConn(ap) && /DASH_PORT is set without DASH_TOKEN: the dash stats are off/.test(s.text()) && !/dash stats on/.test(s.text()), '... no dash listener on DASH_PORT, the log says why', s.text().slice(-300));
    s.proc.kill('SIGTERM'); await s.exited; fs.rmSync(dir, { recursive: true, force: true });

    // DASH_PORT already taken (another service on it): the dash stats off, said naming the port; the site goes on
    dir = dataDir(); ap = await port();
    const taken = require('net').createServer();
    await new Promise((r) => taken.listen(ap, r));
    s = await start(dir, { DASH_PORT: String(ap), DASH_TOKEN: TOKEN });
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000), 'DASH_PORT already taken: the API still answers /api/puzzles');
    ok(new RegExp('dash stats: cannot listen on DASH_PORT ' + ap + ' \\(EADDRINUSE\\): the dash stats are off').test(s.text()) && !/uncaught exception/.test(s.text()) && !/dash stats on/.test(s.text()), '... the log names the dash port (EADDRINUSE), no uncaught exception, no dash listener', s.text().slice(-300));
    await sleep(500);
    ok((await s.get('/api/puzzles'))[0] === 200 && s.proc.exitCode === null, '... and keeps answering, still running');
    s.proc.kill('SIGTERM');
    eq(await s.exited, 0, '... a stop: exit 0 (the dash listener never opened)');
    await new Promise((r) => taken.close(r)); fs.rmSync(dir, { recursive: true, force: true });

    // a short token: refused, naming the variable, never the token
    dir = dataDir();
    s = await start(dir, { DASH_PORT: String(await port()), DASH_TOKEN: 'short-token-of-31-characters-xx' });
    const code = await Promise.race([s.exited, sleep(10000).then(() => 'still running')]);
    if (code === 'still running') s.proc.kill('SIGKILL');
    ok(code === 1 && /settings: DASH_TOKEN \(PUZZLE_DASH_TOKEN in \.env\) must be 32 characters or more, without spaces \(it has 31\)/.test(s.text()) && /refusing to start/.test(s.text()) && !/short-token-of/.test(s.text()), 'DASH_TOKEN of 31 characters: exit 1, naming DASH_TOKEN (the token itself not in the log)', s.text().slice(-300));
    fs.rmSync(dir, { recursive: true, force: true });

    dir = dataDir(); ap = await port();
    // pieces of 2^16 keys: #20 has 8
    s = await start(dir, { DASH_PORT: String(ap), DASH_TOKEN: TOKEN, POOL_CHUNK_BITS: '16' });
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000) && /dash stats on :\d+/.test(s.text()), 'DASH_PORT and DASH_TOKEN set: the dash listener up');
    // the stack's data: two pieces of #20 leased, one credited, one open
    const post = async (p, body) => { const r = await fetch(s.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
    const L1 = await post('/api/pool/lease', { addr: FINDER, slots: 256 }), L2 = await post('/api/pool/lease', { addr: FINDER, slots: 256 });
    const { DatabaseSync } = require('node:sqlite'), ro = new DatabaseSync(path.join(dir, 'pool.db'), { readOnly: true });
    const checks = JSON.parse(ro.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(L1[1].lease).checks).map((x) => '0x' + (BigInt(L1[1].from) + BigInt('0x' + x)).toString(16));
    const rep = await post('/api/pool/report', { lease: L1[1].lease, keys: checks, rate: 1e6 });
    ok(L1[0] === 200 && L2[0] === 200 && rep[0] === 200, '(two leases of #20, one reported and credited)', [L1[0], L2[0], rep]);
    const A = 'http://127.0.0.1:' + ap;
    const ask = async (p, headers, method) => { const r = await fetch(A + p, { method: method || 'GET', headers: headers || {} }); return { status: r.status, cc: r.headers.get('cache-control'), ct: r.headers.get('content-type'), text: await r.text() }; };
    let r = await ask('/dash/stats');
    ok(r.status === 401 && r.text === '{"error":"unauthorized"}' && r.cc === 'no-store', 'no token: 401 {"error":"unauthorized"}, no-store', r);
    for (const h of ['Bearer ' + TOKEN + 'x', 'Bearer ' + TOKEN.slice(0, -1), 'Basic ' + Buffer.from('a:' + TOKEN).toString('base64'), TOKEN, 'Bearer '])
      eq((await ask('/dash/stats', { authorization: h })).status, 401, 'a wrong token (' + h.slice(0, 12) + '…): 401');
    eq((await ask('/nothing')).status, 401, 'another path without the token: 401 too (nothing shows before the token)');
    r = await ask('/dash/stats', auth);
    ok(r.status === 200 && r.cc === 'no-store' && /^application\/json/.test(r.ct), 'the token: 200, application/json, cache-control no-store', r.status);
    const b = JSON.parse(r.text);
    console.log('  (the body: ' + r.text + ')');
    const keys = (o) => Object.keys(o || {}).sort().join();
    ok(b.v === 1 && Math.abs(b.at - Date.now() / 1000) < 5, 'v 1, at: the server\'s time', [b.v, b.at]);
    for (const k of ['v', 'at', 'pool', 'faults', 'suspects', 'limits', 'finds', 'vault', 'health', 'knocks']) ok(k in b, 'top-level key ' + k);
    ok(b.knocks && Array.isArray(b.knocks.waiting) && !b.knocks.waiting.length && b.knocks.approved === 0 && b.knocks.total_with_text === 0, 'knocks (v1\'s extra field): no note waiting, none approved (no knock here)', b.knocks);
    for (const k of ['puzzle', 'shuffle', 'speed', 'active', 'searchers', 'pieces', 'keys_done', 'history']) ok(k in b.pool, 'pool.' + k);
    ok(['issued', 'done', 'open', 'back_24h', 'failed_24h', 'redo_24h'].every((k) => Number.isInteger(b.pool.pieces[k])), 'pool.pieces: issued, done, open, back_24h, failed_24h, redo_24h, whole numbers', b.pool.pieces);
    ok(['pieces_24h', 'events_24h', 'by_gpu'].every((k) => k in b.suspects) && ['open', 'minute', 'back', 'keys', 'busy'].every((k) => k in b.limits.refused) && 'networks_at_cap' in b.limits, 'suspects and limits: the contract\'s keys', [b.suspects, b.limits]);
    ok(['rows', 'awaiting_owner', 'kinds'].every((k) => k in b.vault) && ['find', 'refused', 'failed', 'pruned', 'held'].every((k) => k in b.vault.kinds), 'vault: rows, awaiting_owner, kinds', b.vault);
    ok(keys(b.health) === 'api,node,quiet,release,slipstream,started_at,telegram,version' && keys(b.health.api) === 'heap_limit_mb,heap_mb,rss_mb,up_s' && Array.isArray(b.devices) && typeof b.health.release === 'string' && keys(b.health.node) === 'last_ok_s,unread' && keys(b.health.slipstream) === 'last_error,last_ok_s'
      && keys(b.health.telegram) === 'dropped_1h,last_error,owner_set,sent_1h' && keys(b.health.telegram.sent_1h) === 'critical,info,radar' && keys(b.health.quiet) === 'seconds_24h,windows_24h', 'health: node, slipstream, telegram, quiet, started_at, version, release (the site\'s), each with the contract\'s keys', b.health);
    const done1 = ro.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'done'").get().n;
    ok(done1 === 1 && b.pool.pieces.done === done1 && b.pool.pieces.open === 1 && b.pool.pieces.issued === 2 && b.pool.keys_done === String(2 ** 16), 'pieces.done equals the credited leases (1), open 1, issued 2, keys_done "65536" (one piece of 2^16 keys)', b.pool);
    ok(b.pool.puzzle === 20 && b.pool.searchers === 1 && b.pool.shuffle && b.pool.shuffle.of === 1000 && typeof b.pool.speed === 'number', 'puzzle 20, one searcher, the Shuffle, the speed', b.pool);
    const hist = b.pool.history;
    ok(Array.isArray(hist) && hist.length >= 168 && hist.length <= 170 && hist.every((x) => x.length === 3 && x[0] % 3600 === 0) && hist.reduce((a, x) => a + x[2], 0) === 1, 'history: per hour of 7 days, [t, speed, pieces], the one piece in it', hist.slice(-2));
    ok(Array.isArray(b.faults) && b.faults.reduce((a, x) => a + x.pieces, 0) === 1 && Array.isArray(b.finds) && !b.finds.length && b.vault.rows === 0, 'faults: the credited piece\'s row; no find, no vault row', [b.faults, b.finds, b.vault]);
    ok(b.health.node.unread === 0 && b.health.node.last_ok_s >= 0 && b.health.node.last_ok_s < 10 && b.health.telegram.owner_set === false && /^[0-9a-f]{8}$/.test(b.health.version) && b.health.started_at <= b.at, 'health: the node read, no puzzle unread; no owner chat in this test; the code\'s id', b.health);
    // never a key, salt, commitment, lease id, network hash, txid (64 hex), a Bitcoin address, the payout addresses
    const leaks = (t) => [/[0-9a-f]{64}/i, /\b(bc1|tb1)[02-9ac-hj-np-z]{8,87}\b/i, /\b[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}\b/, /\b(?=[0-9]*[a-f])[0-9a-f]{16,}\b/i].filter((re) => re.test(t)).map(String)
      .concat([POOL, FINDER, L1[1].lease, L2[1].lease, PZ.address(20)].filter((x) => t.includes(x)));
    eq(leaks(r.text).join(' '), '', 'the body: no 64-hex (key, salt, commitment, txid), no 16-hex (lease, network hash), no Bitcoin address, not the payout addresses (the pool\'s, the searcher\'s), no lease id');
    const r2 = await ask('/dash/stats?x=1', auth);
    eq(JSON.parse(r2.text).at, b.at, 'asked again at once: the cached body (at most 15 s old)');
    r = await ask('/dash/stats', auth, 'POST');
    ok(r.status === 405 && r.cc === 'no-store', 'POST with the token: 405', r);
    for (const p of ['/dash/stats/', '/admin', '/', '/api/pool', '/dash/statsx']) eq((await ask(p, auth)).status, 404, p + ' with the token: 404');
    // GET /dash/searchers: every searcher's payout address with its keys and pieces, for the owner's labels
    eq((await ask('/dash/searchers')).status, 401, '/dash/searchers without the token: 401');
    r = await ask('/dash/searchers', auth);
    const sr = JSON.parse(r.text), me = (sr.searchers || []).find((x) => x.addr === FINDER);
    ok(r.status === 200 && r.cc === 'no-store' && sr.v === 1 && Array.isArray(sr.searchers) && me && me.keys === 2 ** 16 && me.pieces === 1 && me.refs === 0 && me.ref === null && me.first <= me.last,
      '/dash/searchers with the token: 200, the searcher with its keys (one piece of 2^16), pieces 1, first/last seen, no inviter, none invited', sr);
    ok(sr.searchers.every((x) => Object.keys(x).sort().join() === 'addr,early,first,keys,last,pieces,ref,refs,slices'), '/dash/searchers rows: addr, keys, pieces, slices, first, last, ref, refs, early only', sr.searchers[0]);
    eq((await ask('/dash/searchers', auth, 'POST')).status, 405, 'POST /dash/searchers: 405 (GET only)');
    // GET /dash/history?range=: the pool's speed over a range, the dash chart's switch (as the public /api/pool/history)
    eq((await ask('/dash/history?range=7d')).status, 401, '/dash/history without the token: 401');
    for (const rg of ['24h', '7d', '30d', 'all']) {
      r = await ask('/dash/history?range=' + rg, auth);
      const hj = JSON.parse(r.text);
      ok(r.status === 200 && hj.range === rg && Array.isArray(hj.points) && hj.points.length > 0 && hj.step > 0, '/dash/history range ' + rg + ': 200, its points (' + (hj.points && hj.points.length) + ', step ' + hj.step + ' s)');
    }
    eq((await ask('/dash/history?range=1y', auth)).status, 400, '/dash/history with another range: 400');
    eq((await ask('/dash/history?range=24h', auth, 'POST')).status, 405, 'POST /dash/history: 405');
    // GET /dash/period?range=: pieces back / failed / redo, refusals and suspects over the chart's range
    eq((await ask('/dash/period?range=7d')).status, 401, '/dash/period without the token: 401');
    for (const rg of ['24h', '7d', '30d', 'all']) {
      r = await ask('/dash/period?range=' + rg, auth);
      const pj = JSON.parse(r.text);
      ok(r.status === 200 && pj.range === rg && pj.kept_days === 30 && ['back', 'failed', 'redo'].every((k) => typeof pj.pieces[k] === 'number') && typeof pj.limits.refused.open === 'number' && typeof pj.suspects.pieces === 'number' && (rg === 'all' ? pj.since === 0 : pj.since > 0), '/dash/period range ' + rg + ': pieces, limits, suspects, kept_days (all: since 0)', pj);
      eq(leaks(r.text).join(' '), '', '/dash/period ' + rg + ': no key, address, lease or network hash');
    }
    eq((await ask('/dash/period?range=1y', auth)).status, 400, '/dash/period with another range: 400');
    eq((await fetch(s.base + '/dash/searchers', { headers: auth })).status, 404, 'the site\'s listener: /dash/searchers 404');
    const m = await fetch(s.base + '/dash/stats', { headers: auth });
    ok(m.status === 404 && (await s.get('/api/pool'))[0] === 200, 'the site\'s listener: /dash/stats 404 as any unknown path, /api/pool as before');
    ro.close();
    s.proc.kill('SIGTERM');
    eq(await s.exited, 0, 'a stop with the dash listener open: exit 0');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('a typo in a number of .env (POOL_MAX_OPEN=25O): refused at the start, naming it');
  {
    const dir = dataDir();
    const s = await start(dir, { POOL_MAX_OPEN: '25O' });
    const code = await Promise.race([s.exited, sleep(10000).then(() => 'still running')]);
    if (code === 'still running') s.proc.kill('SIGKILL');
    eq(code, 1, 'exit 1');
    ok(/settings: POOL_MAX_OPEN must be a whole number from 1 to \d+ \(or unset: 256\), not "25O"/.test(s.text()) && /refusing to start/.test(s.text()), '... saying which and why (it was NaN: the open-piece limit off without a word)', s.text().slice(-300));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('a path with a backslash or a dot segment: 400 before any route; /api/fees cached; the address lookups by network');
  {
    const dir = dataDir(), s = await start(dir);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 5000), 'the API is up');
    // as sent, without a client that resolves the path first
    const raw = (p) => new Promise((ok1) => {
      const c = require('net').connect(Number(new URL(s.base).port), '127.0.0.1', () => c.end('GET ' + p + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => ok1(Number((/^HTTP\/1\.1 (\d+)/.exec(b) || [])[1]))); c.on('error', () => ok1(0));
    });
    for (const p of ['/api/x/..\\page/index', '/api/x/%2e%2e/page/index', '/api/x/%2E./page/index', '/api/x/..%5cpage/index', '/api/x/%5Cpage', '/api/./puzzles', '/api/puzzles/..', '/..'])
      eq(await raw(p), 400, p + ': 400');
    for (const p of ['/api/puzzles', '/api/puzzles?x=a/../b\\c', '/api/puzzles/71', '/api/health'])
      eq(await raw(p), 200, p + ': as before');
    node.feeAsks = 0;
    const fees = await Promise.all([1, 2, 3, 4, 5].map(() => s.get('/api/fees')));
    ok(fees.every((x) => x[0] === 200 && x[1].fastestFee === 7), '/api/fees: the node\'s rates', fees);
    eq(node.feeAsks, 1, '... five at once: the node asked once');
    eq((await s.get('/api/fees'))[0], 200, '... asked again'); eq(node.feeAsks, 1, '... within 30 s: from the cache, the node not asked');
    // 20 a minute per client: IPv6 counted by its /48, every request from another /64 in it
    const look = async (n, ip) => (await fetch(s.base + '/api/address/' + PZ.address(n), { headers: { 'cf-connecting-ip': ip } })).status;
    const codes = [];
    for (let i = 1; i <= 21; i++) { codes.push(await look(i, '2001:db8:aa:' + i.toString(16) + '::1')); await sleep(210); } // 5 a second in all
    ok(codes.slice(0, 20).every((c) => c === 200) && codes[20] === 429, '21 lookups from 21 addresses of one /48 in a minute: the 21st refused (429)', codes);
    eq(await look(22, '2001:db8:ab::1'), 200, '... another /48: its own limit');
    // the price every page's header shows (head.js): the node's, read by the poll (every 10 minutes), with its time
    const pr = await s.get('/api/price');
    ok(pr[0] === 200 && pr[1].usd === 90000 && pr[1].time > Date.now() / 1000 - 60 && pr[1].time <= Date.now() / 1000, '/api/price: the node\'s USD price and when it was read', pr);
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('the API itself: its index (/api/), OpenAPI, the 404\'s list, and the MCP server (/mcp)');
  {
    const CAT = require('../web/apicat.js');
    const dir = dataDir(), s = await start(dir);
    ok(await until(async () => (await s.get('/api/puzzles'))[0] === 200, 8000), 'the puzzles are read');
    const ix = await s.get('/api/');
    ok(ix[0] === 200 && ix[1].mcp === 'https://puzzle.bumblebeam.org/mcp' && /openapi\.json$/.test(ix[1].openapi) && ix[1].endpoints.length === CAT.ENDPOINTS.length && ix[1].endpoints.some((e) => e.path === '/api/pool/finds'), '/api/: every endpoint of web/apicat.js (' + ix[1].endpoints.length + '), the OpenAPI, the MCP server', ix[1].endpoints && ix[1].endpoints.length);
    const oa = await s.get('/api/openapi.json');
    ok(oa[0] === 200 && oa[1].openapi === '3.1.0' && oa[1].paths['/api/puzzles/{n}'] && oa[1].paths['/api/puzzles/{n}'].get.parameters[0].required === true && oa[1].paths['/api/pool/history'].get.parameters[0].schema.enum.includes('7d'), '/api/openapi.json: OpenAPI 3.1, a path parameter required, an enum kept');
    const nf = await s.get('/api/no-such');
    ok(nf[0] === 404 && nf[1].endpoints.length === CAT.ENDPOINTS.length && nf[1].endpoints.includes('/api/knocks') && /\/api\/$/.test(nf[1].see), 'an unknown endpoint: 404 with the whole list (it named 9 before) and where to look');
    const rpc = async (body) => { const r = await fetch(s.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, r.status === 202 ? null : await r.json(), r.headers.get('access-control-allow-origin')]; };
    let r = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    ok(r[0] === 200 && r[1].result.protocolVersion === '2025-06-18' && r[1].result.serverInfo.name === 'bumblebeam-puzzle' && /Bitcoin puzzle/.test(r[1].result.instructions) && r[2] === '*', 'MCP initialize: the protocol asked for, the server\'s name and instructions, CORS *');
    r = await rpc({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    ok(r[1].result.protocolVersion === '2025-06-18', '... a protocol it does not know: its newest');
    r = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    ok(r[0] === 202, '... a notification: 202, no body');
    r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = r[1].result.tools.map((t) => t.name);
    ok(JSON.stringify(names) === JSON.stringify(CAT.TOOLS.map((t) => t.name)) && r[1].result.tools.every((t) => t.annotations.readOnlyHint && t.inputSchema.type === 'object' && t.inputSchema.additionalProperties === false), 'tools/list: the ' + names.length + ' tools of web/apicat.js, read-only, each with its schema', names);
    const callT = (name, args) => rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args || {} } });
    r = await callT('puzzle_pool');
    ok(!r[1].result.isError && r[1].result.structuredContent.puzzle !== undefined && JSON.parse(r[1].result.content[0].text).lease_minutes > 0, 'puzzle_pool: /api/pool\'s answer, as text and structured', r[1].result.content && r[1].result.content[0].text.slice(0, 120));
    r = await callT('puzzle_get', { n: 71, history_limit: 1 });
    const g = r[1].result.structuredContent;
    ok(!r[1].result.isError && g.n === 71 && Array.isArray(g.history) && g.history.length <= 1 && typeof g.history_total === 'number', 'puzzle_get: one puzzle, its history cut to history_limit, with how many there are', { n: g.n, h: g.history && g.history.length, total: g.history_total });
    const all = (await s.get('/api/puzzles'))[1].puzzles;
    for (const st of ['open', 'solved']) {
      r = await callT('puzzle_list', { status: st });
      const L = r[1].result.structuredContent, want = all.filter((p) => !p.unread && p.status === st).map((p) => p.n);
      ok(!r[1].result.isError && JSON.stringify(L.puzzles.map((p) => p.n)) === JSON.stringify(want) && L.puzzles.every((p) => p.status === st), 'puzzle_list status ' + st + ': only those (' + want.length + ' of ' + all.length + ' here; the ones not read yet left out)');
    }
    r = await callT('puzzle_list', {});
    ok(r[1].result.structuredContent.puzzles.length === all.length, '... without status: all ' + all.length);
    r = await callT('puzzle_site');
    ok(!r[1].result.isError && 'health' in r[1].result.structuredContent && 'version' in r[1].result.structuredContent && 'price' in r[1].result.structuredContent, 'puzzle_site: health, version and price in one');
    r = await callT('puzzle_get', { n: 999 });
    ok(r[1].result.isError && /1 to 160/.test(r[1].result.content[0].text), 'a bad argument: the tool answers isError with why');
    r = await callT('puzzle_searcher', { addr: '"><x' });
    ok(r[1].result.isError, '... an address that is none: refused before any request');
    r = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope' } });
    ok(r[1].error && r[1].error.code === -32602, 'an unknown tool: JSON-RPC error -32602');
    r = await rpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
    ok(r[1].error && r[1].error.code === -32601, 'a method it has not: -32601');
    r = await rpc([{ jsonrpc: '2.0', id: 6, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 7, method: 'tools/list' }]);
    ok(r[0] === 200 && Array.isArray(r[1]) && r[1].length === 2 && r[1][0].id === 6, 'a batch: an answer for each request, none for the notification');
    r = await rpc([1, 2, 3, 4].map((i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })));
    ok(r[0] === 400 && /at most 3/.test(r[1].error.message), 'a batch of 4: refused (one request through nginx\'s zone is never many reads)');
    r = await rpc([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'puzzle_pool' } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'puzzle_bench' } }]);
    ok(r[0] === 400 && /one tools\/call/.test(r[1].error.message), 'a batch with two tool calls: refused');
    r = await rpc({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'puzzle_pool' } });
    ok(r[0] === 202 && r[1] === null, 'a tool call sent as a notification: nothing run, nothing answered');
    const plain = await fetch(s.base + '/mcp', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    ok(plain.status === 415, 'text/plain (a page elsewhere could send it without asking first): 415');
    const bad = await fetch(s.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    ok(bad.status === 400 && (await bad.json()).error.code === -32700, 'not JSON: 400, parse error');
    const g405 = await fetch(s.base + '/mcp');
    ok(g405.status === 405 && /POST JSON-RPC/.test((await g405.json()).error), 'GET /mcp: 405, saying to POST JSON-RPC');
    const big = await fetch(s.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70000) });
    ok(big.status === 413, 'a body over 64 KiB: 413');
    s.proc.kill('SIGTERM'); await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('/api/version and /api/pool\'s release: puzzle-web\'s /version.json, read every minute; the image\'s own');
  {
    let ver = { version: 'sha-1111111', commit: '1'.repeat(40), built: '2026-12-08T10:00:00.000Z', files: { '/index.html': 'ab', '/pool.js': 'cd' } };
    const web = http.createServer((req, res) => {
      if (req.url === '/_tpl/version.json' && ver) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(typeof ver === 'string' ? ver : JSON.stringify(ver)); return; }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const dir = dataDir(), s = await start(dir, { PUZZLE_WEB_URL: 'http://127.0.0.1:' + web.address().port, PUZZLE_VERSION: 'sha-2222222', PUZZLE_COMMIT: '2'.repeat(40) });
    ok(await until(async () => (await s.get('/api/version'))[1].release === 'sha-1111111', 5000), '/api/version names the web\'s release, read from puzzle-web');
    const v = (await s.get('/api/version'))[1];
    ok(v.web.commit === '1'.repeat(40) && v.web.files === 2 && v.web.built === '2026-12-08T10:00:00.000Z' && v.api.version === 'sha-2222222' && v.api.commit === '2'.repeat(40) && /^[0-9a-f]{8}$/.test(v.api.code) && v.started_at > 0,
      '... with its commit, when built and how many files it lists; the API\'s own release, commit and code hash', v);
    const p = await s.get('/api/pool');
    eq(p[1].release, 'sha-1111111', '/api/pool carries the release (an open searching page reloads into it between two pieces)');
    s.proc.kill('SIGTERM'); await s.exited;
    // a version.json that is not one (a proxy's page, a hostile value): not taken
    ver = '{"version":"x\\"><script>","files":{}}';
    const s2 = await start(dir, { PUZZLE_WEB_URL: 'http://127.0.0.1:' + web.address().port });
    await sleep(800);
    const v2 = (await s2.get('/api/version'))[1];
    ok(v2.release === null && v2.web === null && v2.api.version === 'dev' && v2.api.commit === null, 'a release name that is not a plain word is not taken (nothing to reload into); no image args: dev', v2);
    s2.proc.kill('SIGTERM'); await s2.exited;
    web.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  for (const r of stalled) r.destroy();
  nodeSrv.close(); tgSrv.close();
  done();
  process.exit(process.exitCode);
})().catch((e) => { console.error(e); process.exit(1); });
