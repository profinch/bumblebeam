// The browser tests' stack (stack.js) talks to its own API, also when the port it picked free is held on every
// interface by another process (another test's or a demo's API): a port free on 127.0.0.1 can be held on '::'.
// And the browser (browser.js): a DevTools port picked at random could be another Chrome's (an orphan of an earlier
// run), and the tests would drive that one.
// Run: node bitcoin/puzzle/tests/stack.test.js
'use strict';
const http = require('http');
const net = require('net');
const { ok, eq, done } = require('./engine.js');

(async () => {
  // another process's API, listening on every interface
  const decoy = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify({ decoy: true, target: null, puzzles: [] })); });
  await new Promise((r) => decoy.listen(0, '::', r));
  const P = decoy.address().port;
  const probe = net.createServer();
  const free = await new Promise((r) => { probe.once('error', () => r(false)); probe.listen(P, '127.0.0.1', () => probe.close(() => r(true))); });
  // macOS lets it (the case this guards against); Linux does not, and there the rest still holds
  if (free) ok(true, 'a port held on every interface (:: ' + P + ') can still be taken on 127.0.0.1: "free" there says nothing');
  else console.log('  note: on this system a port held on :: is not free on 127.0.0.1 (the case shown on macOS)');
  // the system hands that port out as a free one (as it may: it is free on 127.0.0.1)
  const listen = net.Server.prototype.listen, address = net.Server.prototype.address;
  // (the probe for a free port: a listen on 127.0.0.1:0 from freePort)
  net.Server.prototype.listen = function (port, host) { if (port === 0 && host === '127.0.0.1' && /freePort/.test(new Error().stack)) this.__fake = true; return listen.apply(this, arguments); };
  net.Server.prototype.address = function () { const a = address.apply(this, arguments); return this.__fake && a ? Object.assign({}, a, { port: P }) : a; };
  const { stack } = require('./stack.js');
  let st = null;
  try { st = await stack(); } catch (e) { ok(false, 'the stack started', e.message); }
  net.Server.prototype.listen = listen; net.Server.prototype.address = address;
  if (st) {
    const d = await (await fetch(st.base + '/api/puzzles')).json();
    ok(!d.decoy && Array.isArray(d.puzzles) && d.puzzles.length === 160, 'the site\'s /api/ reaches the stack\'s own API, not the other process\'s');
    ok(st.apiPort !== P, 'its API listens on a port it was given by the system as it listened (' + st.apiPort + '), not one picked before');
    eq((await (await fetch(st.base + '/api/pool')).json()).puzzle, 20, '... the test\'s pool (#20)');
    await st.stop();
  }
  decoy.close();

  // the browser checks need a Chromium (CHROME, Playwright's or a Mac's): CI's plain-Node run has none and skips them
  const { launch, chromePath } = require('./browser.js');
  let chrome = true;
  try { chromePath(); } catch (_) { chrome = false; console.log('  skip the browser checks: no Chromium (set CHROME)'); }
  // another "Chrome" on the DevTools port a random pick lands on
  if (chrome) {
  const other = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify({ Browser: 'another', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/other' })); });
  let CP = 0;
  for (let p = 9400; p < 9900 && !CP; p++) CP = await new Promise((r) => { other.once('error', () => r(0)); other.listen(p, '127.0.0.1', () => r(p)); });
  const random = Math.random;
  Math.random = () => (CP - 9400 + 0.5) / 500;
  let b = null;
  try { b = await Promise.race([launch(), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 40 s')), 40000))]); } catch (e) { ok(false, 'the browser started', e.message); }
  Math.random = random;
  if (b) {
    const p = await b.page();
    eq(await p.eval('1 + 1'), 2, 'the tests drive their own Chrome, not another one on the port a random pick lands on (' + CP + ')');
    await p.close();
    await b.close();
  }
  other.close();
  }

  // a test process that fails leaves nothing running: an API that does not start takes the site and the mock with it
  // (so the process ends by itself), and a Chrome is killed when its process exits without closing it
  const { spawn } = require('child_process');
  const child = (code, ms) => new Promise((res) => {
    const p = spawn(process.execPath, ['-e', code], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); res({ hung: true, out }); }, ms);
    p.on('exit', (c) => { clearTimeout(t); res({ code: c, out }); });
  });
  const r1 = await child("require('./stack.js').stack({ POOL_SECRET: 'zz' }).then(() => console.log('started'), (e) => console.log('refused: ' + e.message.split('\\n')[0]))", 60000);
  ok(!r1.hung && /refused: the API exited/.test(r1.out), 'an API that exits at its start: the stack refuses, and the test process ends by itself (the site and the mock closed)', r1.out.slice(0, 300));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
  for (const how of chrome ? ['process.exit(0)', "setTimeout(() => { throw new Error('a test threw'); })"] : []) {
    const r2 = await child("require('./browser.js').launch().then((b) => { console.log('pid ' + b.pid); " + how + '; })', 60000);
    const pid = Number((/pid (\d+)/.exec(r2.out) || [])[1]);
    let gone = false;
    for (let i = 0; i < 50 && pid && !(gone = !alive(pid)); i++) await new Promise((r) => setTimeout(r, 100));
    ok(pid > 0 && gone, 'a Chrome whose test process ends without closing it (' + how + ') is killed, not left running', r2.out.slice(0, 300));
    if (pid && !gone) try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ }
  }
  done();
  process.exit(process.exitCode);
})();
