// How often a piece being searched is pinged, against the puzzle site's local stack behind a proxy that writes the pool's
// `ping_s` into its answers (or takes pings down). The first ping of a piece comes after ~5 s whatever it says; then every
// `ping_s` s (5..60; 20 without the field); while pings fail, after that long, then doubled up to 60 s.
// On the processor, one thread a case, all cases side by side (~70 s). No card needed. Needs a test build: make
// test-linux-nogpu or test-linux, on a Mac test-mac (or BIN=path). Run: node tests/ping-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const BIN = process.env.BIN || (process.platform === 'darwin' ? ['bbsearch-mac-test'] : ['bbsearch-nogpu-test', 'bbsearch-test']).map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 300))); };

// name, ping_s in the lease (undefined: no field), in the ping's answer, pings answered 502, the gaps expected (s)
const CASES = [
  ['no ping_s (an older pool): 20 s', undefined, undefined, false, [5, 20, 20]],
  ['ping_s 8 in the lease', 8, undefined, false, [5, 8, 8, 8]],
  ['ping_s 30 in the lease, 6 in a ping\'s answer: the last one counts', 30, 6, false, [5, 6, 6, 6]],
  ['ping_s 1: not under 5 s', 1, undefined, false, [5, 5, 5, 5]],
  ['ping_s that is no number: 20 s', 'often', undefined, false, [5, 20, 20]],
  ['pings unanswered, ping_s 8: 8 s, then doubled', 8, undefined, true, [5, 8, 16, 32]],
];
function proxy(port, lease, ping, down) {
  const pings = [];
  let leased = 0;
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        const isPing = q.url === '/api/pool/ping';
        if (isPing) pings.push(Date.now());
        if (isPing && down) { w.writeHead(502); w.end(); return; }
        const body = Buffer.concat(b);
        const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: Object.assign({}, q.headers, { 'content-length': body.length }) }, (a) => {
          const parts = [];
          a.on('data', (d) => parts.push(d));
          a.on('end', () => {
            let out = Buffer.concat(parts);
            const put = q.url === '/api/pool/lease' ? lease : isPing ? ping : undefined;
            if (a.statusCode === 200 && q.url === '/api/pool/lease' && !leased) leased = Date.now();
            // the pool's own ping_s (in both answers) is taken out: only the case's counts
            if (a.statusCode === 200 && (isPing || q.url === '/api/pool/lease')) { const j = JSON.parse(out); delete j.ping_s; for (const x of j.leases || [j]) { delete x.ping_s; if (put !== undefined) x.ping_s = put; } out = Buffer.from(JSON.stringify(j)); }
            w.writeHead(a.statusCode, Object.assign({}, a.headers, { 'content-length': out.length })); w.end(out);
          });
        });
        u.on('error', () => { w.writeHead(502); w.end(); });
        u.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, pings, t0: () => leased, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

// pieces of 2^26 keys (~8 s each on a thread, up to 20-odd on a busy computer) and every ping a 502: each piece still
// gets its first ping (once backed off to 20 s and more, the later pieces got none). The pieces pinged are counted
async function shortPieces() {
  const st = await stack({ POOL_CHUNK_BITS: '26', POOL_TEST_PUZZLE: '50', POOL_LEASES_PER_MINUTE: '100000' });
  const to = new URL(st.base).port, pinged = new Set();
  const s = http.createServer((q, w) => {
    if (q.url === '/api/pool/ping') {
      let b = '';
      q.on('data', (d) => { b += d; });
      q.on('end', () => { try { pinged.add(JSON.parse(b).lease); } catch (_) { } w.writeHead(502); w.end(); });
      return;
    }
    const u = http.request({ host: '127.0.0.1', port: to, path: q.url, method: q.method, headers: q.headers }, (a) => { w.writeHead(a.statusCode, a.headers); a.pipe(w); });
    u.on('error', () => { w.writeHead(502); w.end(); });
    q.pipe(u);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-ping-'));
  const p = spawn(BIN, ['--cpu', '--threads', '1', '--addr', FINDER, '--server', 'http://127.0.0.1:' + s.address().port, '--transport-pub', TRANSPORT_PUB, '--out', out], { env: Object.assign({}, process.env, { HOME: out }), stdio: 'ignore' });
  const done = new Promise((r) => p.on('exit', r));
  await new Promise((r) => setTimeout(r, 60000));
  p.kill('SIGKILL');
  await done;
  s.close();
  await st.stop();
  fs.rmSync(out, { recursive: true, force: true });
  return pinged.size;
}

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux-nogpu first'); process.exit(2); }
  // pieces of 2^33 keys: one lasts the whole test on a thread
  const st = await stack({ POOL_CHUNK_BITS: '33', POOL_TEST_PUZZLE: '50', POOL_LEASES_PER_MINUTE: '100000' });
  const port = Number(new URL(st.base).port);
  const shortRun = shortPieces();
  const got = await Promise.all(CASES.map(async ([, lease, ping, down, want]) => {
    const px = await proxy(port, lease, ping, down), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-ping-'));
    const p = spawn(BIN, ['--cpu', '--threads', '1', '--addr', FINDER, '--server', px.base, '--transport-pub', TRANSPORT_PUB, '--out', out], { env: Object.assign({}, process.env, { HOME: out }), stdio: 'ignore' });
    const done = new Promise((r) => p.on('exit', r));
    const secs = want.reduce((a, b) => a + b, 0) + 6;
    for (const end = Date.now() + (secs + 15) * 1000; Date.now() < end && !(px.t0() && Date.now() - px.t0() > secs * 1000);) await new Promise((r) => setTimeout(r, 200));
    p.kill('SIGKILL');
    await done;
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
    return px.pings.map((t, i) => (t - (i ? px.pings[i - 1] : px.t0())) / 1000);
  }));
  const short = await shortRun;
  CASES.forEach(([name, , , , want], i) => {
    const g = got[i];
    ok(g.length >= want.length && want.every((x, k) => g[k] > x - 0.5 && g[k] < x + 2.5), name + ' (gaps ' + g.map((x) => x.toFixed(1)).join(', ') + ')', { want });
  });
  await st.stop();
  ok(short >= 2, 'pieces of ~8 s, pings unanswered: the later pieces are pinged all the same (' + short + ' pieces)');
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
