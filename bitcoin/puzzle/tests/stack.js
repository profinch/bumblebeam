// A local stack for the browser tests: mock.js, the real API in its own process and data dir searching #20
// (POOL_TEST_PUZZLE) with a made-up coin, and serve.js in front. The server reaches no real network.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { createMock } = require('./mock.js');
const { serve } = require('./serve.js');
const { PZ, ADDRESS, POOL, COIN } = require('./engine.js');

// the vault's key the stack's API seals found keys with (vault.js): the tests open its files with it
const VAULT_KEY = '44'.repeat(32);
// the test transport key: pages are told it is the published one (finder.js)
const TRANSPORT_KEY = '55'.repeat(32);
const TRANSPORT_PUB = (() => { const e = require('crypto').createECDH('prime256v1'); e.setPrivateKey(Buffer.from(TRANSPORT_KEY, 'hex')); return e.getPublicKey('hex'); })();
const SEAL = require('../web/engine/seal.js');
// POST a sealed body as a page does; the answer opened ([status, object])
async function sealedPost(base, p, body) {
  const s = await SEAL.seal(p, body, TRANSPORT_PUB);
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s.body) });
  const j = await r.json();
  return [r.status, r.ok ? await s.open(j) : j];
}
// open what a page sealed for the server (the tests hold its key)
let priv = null;
async function unseal(p, body) { priv = priv || await SEAL.importPrivate(TRANSPORT_KEY, TRANSPORT_PUB); return (await SEAL.open(priv, p, body)).body; }
// a port nothing listens on: one the system picks, or one in lo..hi-1 (from a random place in it)
async function freePort(lo, hi) {
  if (!lo) return new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  for (let p = lo + Math.floor(Math.random() * Math.max(1, hi - lo - 100)); p < hi; p++) {
    const free = await new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, '127.0.0.1', () => s.close(() => r(true))); });
    if (free) return p;
  }
  throw new Error('no free port in ' + lo + '-' + (hi - 1));
}
// the API's settings every test runs it with: #20 (POOL_TEST_PUZZLE), the pool's address and the test keys
const API_ENV = { POOL_TEST_PUZZLE: '20', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '22'.repeat(32), POOL_RECEIPT_KEY: '33'.repeat(32), POOL_VAULT_KEY: VAULT_KEY, POOL_TRANSPORT_KEY: TRANSPORT_KEY };
// state.json with the 160 addresses and no history: the radar sees nothing
function seedState(dir) {
  const addr = []; for (let n = 1; n <= 160; n++) addr.push({ address: PZ.address(n), txs: [], checked: Date.now() });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ puzzleTime: 1, addr, events: [], baseline: true, bench: [] }));
}
// api/server.js in its own process with API_ENV and env (args: node's own options before it); its output kept in log.
// An IPC channel: the API exits when this process does, even when it is killed (a test's time limit)
function startApi(env, args) {
  const log = [];
  const proc = spawn(process.execPath, ['--no-warnings'].concat(args || [], [path.join(__dirname, '..', 'api', 'server.js')]), {
    env: Object.assign({}, process.env, API_ENV, env),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  proc.stdout.on('data', (d) => log.push(String(d))); proc.stderr.on('data', (d) => log.push(String(d)));
  return { proc, log };
}

// args: node's own options for the API (tests/clock.js: st.clock(ms) moves its Date.now on)
async function stack(env, args) {
  const mock = await createMock().listen();
  mock.coins[ADDRESS] = [COIN];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-stack-'));
  seedState(dir);
  // the site first, on a port the system picks as it listens: the API reads the pages' own HTML from it (/_tpl/).
  // The API too listens on a port the system picks (PORT=0) and tells it: a port found free here beforehand (on
  // 127.0.0.1) could be held on every interface by another process (another test's or a demo's API), this API would
  // fail to start, and the test would talk to that one
  let apiPort = 0;
  const web = await serve(0, () => apiPort), webPort = web.address().port;
  const { proc: api, log } = startApi(Object.assign({
    PORT: '0', NODE_API: mock.url + '/node', DATA_DIR: dir,
    RELAY_SLIPSTREAM_URL: mock.url + '/slip', FOUND_CHECK_SECONDS: '1', POLL_SECONDS: '3600', EXPLORER_URL: 'http://explorer.invalid', PUZZLE_WEB_URL: 'http://127.0.0.1:' + webPort,
  }, env || {}), args);
  // an API that does not start (in 30 s, or exits) or is not ready (in 60 s): it, the site and the mock all go, so a
  // test that fails here leaves nothing running and its process ends
  const fail = async (e) => { api.kill('SIGKILL'); if (web.closeAllConnections) web.closeAllConnections(); await new Promise((r) => web.close(() => r())); await mock.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* the OS cleans tmp */ } throw e; };
  apiPort = await new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error('the API did not start in 30 s:\n' + log.join(''))), 30000);
    api.on('message', (m) => { if (m && m.listening) { clearTimeout(t); ok(m.listening); } });
    api.once('exit', (c) => { clearTimeout(t); no(new Error('the API exited (' + c + '):\n' + log.join(''))); });
  }).catch(fail);
  // ready once the first read of the addresses is over (it answers 503 until then)
  let ready = false;
  // 60 s: under load (the whole suite at once) its first round can take more than 30
  for (const end = Date.now() + 60000; !ready && Date.now() < end;) {
    try { const r = await fetch(`http://127.0.0.1:${apiPort}/api/puzzles`); ready = r.ok; } catch (_) { /* starting */ }
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) await fail(new Error('the API was not ready in 60 s:\n' + log.join('')));
  return {
    mock, dir, log, apiPort, webPort, base: `http://127.0.0.1:${webPort}`,
    clock(ms) { api.send({ clock: ms }); },
    // the API writes its state down when it is stopped (SIGTERM): the data directory goes once it is gone
    async stop() {
      const gone = new Promise((r) => { if (api.exitCode !== null) r(); else api.once('exit', r); });
      api.kill(); web.close(); await mock.close(); await gone;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* the OS cleans tmp */ }
    },
  };
}

module.exports = { stack, freePort, seedState, startApi, API_ENV, VAULT_KEY, TRANSPORT_KEY, TRANSPORT_PUB, sealedPost, unseal };
