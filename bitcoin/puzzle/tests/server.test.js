// api/server.js in its own process against a small stand-in node: the node client's timeout (a body that stalls),
// /api/health, state.json (written whole, a bad one kept), a stop (SIGTERM) and an uncaught exception (state and the
// database written down, then out), the vault's key, the owner's Telegram notices (a stand-in for Telegram: their
// limits, kept across restarts). Ports 22000-22499. Run: node bitcoin/puzzle/tests/server.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { PZ, ok, eq, done } = require('./engine.js');
const { sealedPost, freePort, seedState, startApi, VAULT_KEY } = require('./stack.js');

const { sleep } = require('./browser.js');
// a port in 22000-22499 nothing listens on
const port = () => freePort(22000, 22500);

// the node: every address empty; the tip as `mode` says: 'ok', 'stall' (headers, then a body that never ends), 'down';
// `badAddr`: one address whose reads always fail; the price only with `prices`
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
  if (node.badAddr && p === '/node/address/' + node.badAddr) { res.writeHead(500); return res.end('history too long'); }
  if (/^\/node\/address\/[^/]+$/.test(p)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } })); }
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
    node.badAddr = PZ.address(66);
    ok(await until(() => told(/puzzle #66's address has not been read for/).length === 1, 8000), 'one address failing for longer than ADDRESS_ALERT_MINUTES: told, by its number', tg.posts.map((x) => x.text));
    ok(!tg.posts.some((x) => x.text.includes(PZ.address(66))), '... never its address');
    await sleep(2500);
    eq(told(/puzzle #66's address has not been read/).length, 1, '... once');
    node.badAddr = null;
    ok(await until(() => told(/puzzle #66's address reads again/).length === 1, 5000), '... and when it reads again');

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
    const N = { fail: 71, slow: 0, slowFrom: 0, extra: {}, swap: false, pageFail: 0, spend: 0, empty: 73 };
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
      const m = /^\/node\/address\/([^/]+)(\/txs(\/mempool)?)?$/.exec(p);
      if (!m) { res.writeHead(404); return res.end(); }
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
      if (m[2]) return js(res, 200, more.concat(solve, [fund]));
      return js(res, 200, { chain_stats: { tx_count: 1 + solve.length + more.length }, mempool_stats: { tx_count: n === N.spend ? 1 : 0 } });
    });
    await new Promise((r) => first.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    const env = { NODE_API: 'http://127.0.0.1:' + first.address().port + '/node', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '2' };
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

  console.log('the radar: knock notes shown only when approved (knock-notes.json); its Telegram posts capped at 30 an hour');
  {
    // #1-#70 solved, #71-#160 open; a knock (0.0005 BTC) on #71 whose txid knock-notes.json approves, one on #72 it
    // does not, each with an OP_RETURN text; `top`: puzzles given 0.02 BTC more (a radar post each)
    const APPROVED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'api', 'knock-notes.json'), 'utf8')).approved;
    const KNOCK = { 71: APPROVED[0], 72: 'cd'.repeat(32) }, top = new Set();
    const addrs = []; for (let n = 1; n <= 160; n++) addrs.push(PZ.address(n));
    const js = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const hex = (t) => Buffer.from(t, 'utf8').toString('hex');
    const radar = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p.startsWith('/node/tx/08389f34')) return js(res, 200, { status: { block_time: 1421100000 }, vout: addrs.map((a) => ({ scriptpubkey_address: a })) });
      const kt = /^\/node\/tx\/([0-9a-f]{64})$/.exec(p);
      if (kt) { const n = Object.keys(KNOCK).find((k) => KNOCK[k] === kt[1]); return n ? js(res, 200, { txid: kt[1], vout: [{ scriptpubkey_type: 'op_return', scriptpubkey_asm: 'OP_RETURN OP_PUSHBYTES_13 ' + hex('hello from ' + n) }] }) : js(res, 404, {}); }
      if (p === '/node/blocks/tip/height') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('900000'); }
      if (p.startsWith('/node/block-height/')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('00'.repeat(32)); }
      if (p === '/node/v1/prices') return js(res, 200, { USD: 90000 });
      const m = /^\/node\/address\/([^/]+)(\/txs(\/mempool)?)?$/.exec(p);
      if (!m) { res.writeHead(404); return res.end(); }
      const n = addrs.indexOf(m[1]) + 1, open = n >= 71;
      if (m[3]) return js(res, 200, []);
      const tx = (id, height, value) => ({ txid: id, status: { confirmed: true, block_time: 1700000000 + height, block_height: height }, vin: [], vout: [{ scriptpubkey_address: m[1], value }] });
      const more = (top.has(n) ? [tx('ee'.repeat(31) + n.toString(16).padStart(2, '0'), 899990, 2e6)] : []).concat(KNOCK[n] ? [tx(KNOCK[n], 800000, 50000)] : []);
      const fund = { txid: 'aa'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1421100000, block_height: 339085 }, vin: [], vout: [{ scriptpubkey_address: m[1], value: n * 1e7 }] };
      const solve = open ? [] : [{ txid: 'ab'.repeat(31) + n.toString(16).padStart(2, '0'), status: { confirmed: true, block_time: 1600000000, block_height: 650000 }, vin: [{ prevout: { scriptpubkey_address: m[1], value: n * 1e7 } }], vout: [] }];
      if (m[2]) return js(res, 200, more.concat(solve, [fund]));
      return js(res, 200, { chain_stats: { tx_count: 1 + solve.length + more.length }, mempool_stats: { tx_count: 0 } });
    });
    await new Promise((r) => radar.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-server-'));
    // 29 radar posts in the last hour already (kept across restarts)
    fs.writeFileSync(path.join(dir, 'telegram.json'), JSON.stringify({ sent: { radar: Array(29).fill(Date.now() - 60000), info: [], critical: [] }, dropped: 0, once: {} }));
    tg.posts.length = 0;
    const s = await start(dir, Object.assign(TG_ENV(), { TG_CHAT_ID: '777', NODE_API: 'http://127.0.0.1:' + radar.address().port + '/node', POOL_TEST_PUZZLE: '', POOL_ALLOW_TEST_KEYS: '1', POLL_SECONDS: '1' }));
    ok(await until(async () => { const x = await s.get('/api/puzzles'); return x[0] === 200 && x[1].target === 71; }, 10000), 'the first round over: #71 the target');
    const kn = async () => { const x = (await s.get('/api/knocks'))[1].knocks; return { a: x.find((k) => k.n === 71), b: x.find((k) => k.n === 72) }; };
    ok(await until(async () => { const k = await kn(); return k.a && k.a.note === 'hello from 71'; }, 8000), 'the knock on #71, its txid approved: its OP_RETURN text shown ("hello from 71")', await kn());
    const k2 = await kn();
    ok(k2.b && k2.b.sats === 50000 && !('note' in k2.b), 'the knock on #72, not approved: listed, its text not shown', k2.b);
    ok(/knock note waiting for approval: (cd){32} "hello from 72"/.test(s.text()), '... the text in the log for the owner to approve');
    const h71 = (await s.get('/api/puzzles/71'))[1].history || [];
    ok(h71.some((t) => t.txid === KNOCK[71] && t.note === 'hello from 71') && !((await s.get('/api/puzzles/72'))[1].history || []).some((t) => t.note), '... the same on the puzzles\' own pages');
    // the baseline: an error-free round before any radar post (waited for, not slept: a round under load takes longer)
    ok(await until(() => /baseline taken: radar posts on from now/.test(s.text()), 20000), 'the baseline taken (an error-free round)');
    for (const n of [73, 74, 75]) top.add(n);
    const radarPosts = () => tg.posts.filter((x) => x.chat_id === '777');
    const notSent = () => (s.text().match(/telegram: 30 radar posts this hour already: not sent/g) || []).length;
    ok(await until(() => radarPosts().length >= 1 && notSent() >= 2, 20000), 'three puzzles given 0.02 BTC: three radar posts');
    ok(radarPosts().length === 1 && /➕ Puzzle #7[345]/.test(radarPosts()[0].text) && notSent() === 2, '... one sent (the 30th this hour), the other two not (said in the log)', radarPosts().map((x) => x.text));
    ok(JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'), 'utf8')).dropped === 0, '... not counted as owner notices dropped');
    s.proc.kill('SIGTERM'); await s.exited;
    radar.close();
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

  for (const r of stalled) r.destroy();
  nodeSrv.close(); tgSrv.close();
  done();
  process.exit(process.exitCode);
})().catch((e) => { console.error(e); process.exit(1); });
