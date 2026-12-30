// A card and the processor in one bbsearch (--cpu --gpu) against the puzzle site's local stack (#40 in pieces of 2^30,
// POOL_SLICES on): both are credited, the pool lists them as two devices and tells them apart (the card under bbsearch
// with its name, the processor under bbsearch-cpu, model CPU), no request carries both kinds' reports, --stats names
// each one's kind, Ctrl-C ends both cleanly, and a find of either stops both.
// Needs a CUDA card (or a Mac) and the test build: make test-linux (or BIN=path). Run: node tests/both-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const BIN = process.env.BIN || path.join(__dirname, '..', process.platform === 'darwin' ? 'bbsearch-mac-test' : 'bbsearch-test');
const SECS = 40;
const WINRUN = process.platform === 'win32' && process.env.WINRUN;      // Windows: a real Ctrl-C (tests/winrun.c)
const sigint = (p) => { if (WINRUN) p.stdin.write('c'); else p.kill('SIGINT'); };
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 500))); };

// a proxy that notes which lease was given to which User-Agent, and by which one it was reported
function proxy(port) {
  const seen = { leases: { card: 0, cpu: 0 }, crossed: 0, reports: { card: 0, cpu: 0 } }, by = new Map();
  const kind = (q) => (/^bbsearch\/[\d.]+ \(cpu\)$/.test(q.headers['user-agent']) ? 'cpu' : /^bbsearch\/[\d.]+$/.test(q.headers['user-agent']) ? 'card' : 'other');
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        const body = Buffer.concat(b), k = kind(q);
        if (q.url === '/api/pool/report') {
          const j = JSON.parse(body.toString());
          for (const x of j.reports || [j]) { seen.reports[k]++; if (by.get(x.lease) !== k) seen.crossed++; }
        }
        const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: Object.assign({}, q.headers, { 'content-length': body.length }) }, (a) => {
          const c = [];
          a.on('data', (d) => c.push(d));
          a.on('end', () => {
            const ans = Buffer.concat(c);
            if (q.url === '/api/pool/lease' && a.statusCode === 200) { const j = JSON.parse(ans.toString()); for (const x of j.leases || [j]) { by.set(x.lease, k); seen.leases[k]++; } }
            const h = Object.assign({}, a.headers); delete h['transfer-encoding']; h['content-length'] = ans.length;
            w.writeHead(a.statusCode, h); w.end(ans);
          });
        });
        u.on('error', () => { w.writeHead(502); w.end(); });
        u.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, seen, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux (on a Mac test-mac) first'); process.exit(2); }
  const st = await stack({ POOL_CHUNK_BITS: '30', POOL_TEST_PUZZLE: '40', POOL_SLICES: '1', POOL_SLICES_PER_MINUTE: '100000', POOL_SLICES_PER_MINUTE_CAP: '100000', POOL_LEASES_PER_MINUTE: '100000' });
  const px = await proxy(Number(new URL(st.base).port));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-both-')), stats = path.join(out, 'stats.json');
  let live = null;
  const r = await new Promise((res) => {
    const p = spawn(WINRUN || BIN, (WINRUN ? [BIN] : []).concat(['--cpu', '--gpus', '0', '--addr', FINDER, '--server', px.base, '--transport-pub', TRANSPORT_PUB, '--out', out, '--stats', stats]), { env: Object.assign({}, process.env, { HOME: out }) });
    let log = '';
    const on = (d) => { log += d; };
    p.stdout.on('data', on); p.stderr.on('data', on);
    setTimeout(() => { try { live = JSON.parse(fs.readFileSync(stats, 'utf8')); } catch (_) { } sigint(p); }, SECS * 1000);
    const kill = setTimeout(() => p.kill('SIGKILL'), (SECS + 100) * 1000);
    p.on('exit', (code) => { clearTimeout(kill); res({ code, log }); });
  });
  console.log(r.log.trim());
  ok(r.code === 0, 'stopped cleanly', r.code);
  ok(/on 1 card and the processor\./.test(r.log), 'it searches on 1 card and the processor');
  ok(!/refused|FAILED|no piece/i.test(r.log), 'nothing refused');
  ok(px.seen.reports.card > 0 && px.seen.reports.cpu > 0 && !px.seen.crossed, 'each report under the User-Agent of the device that leased it', px.seen);
  const devs = (await (await fetch(st.base + '/api/pool/me/devices?addr=' + FINDER)).json()).devices || [];
  const card = devs.find((d) => /^bbsearch \d/.test(d.app || '')), cpu = devs.find((d) => /^bbsearch-cpu \d/.test(d.app || ''));
  ok(devs.length === 2 && card && card.gpu && card.gpu !== 'CPU' && cpu && cpu.gpu === 'CPU', 'the pool lists two devices: the card by its name, and CPU', devs);
  const k = live && live.gpus.map((g) => g.kind).sort().join();
  ok(k === 'cpu,gpu' && live.gpus.every((g) => g.rate > 0) && live.gpus.find((g) => g.kind === 'cpu').bus === null, '--stats: both, each with its kind and speed', live);
  if (live) console.log('speeds: ' + live.gpus.map((g) => g.kind + ' ' + (g.rate / 1e6).toFixed(1) + ' M').join(', '));
  px.s.close();
  await st.stop();
  fs.rmSync(out, { recursive: true, force: true });

  // a find while both search (#30, seconds of work, in pieces of 2^20): both stop, one .bbfind, the pool has it
  const s2 = await stack({ POOL_CHUNK_BITS: '20', POOL_TEST_PUZZLE: '30', POOL_SLICES: '1', POOL_SLICES_PER_MINUTE: '100000', POOL_SLICES_PER_MINUTE_CAP: '100000', POOL_LEASES_PER_MINUTE: '100000' });
  const out2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-both-'));
  const f = await new Promise((res) => {
    const p = spawn(BIN, ['--cpu', '--gpus', '0', '--addr', FINDER, '--server', s2.base, '--transport-pub', TRANSPORT_PUB, '--out', out2], { env: Object.assign({}, process.env, { HOME: out2 }) });
    let log = '';
    p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('exit', (code) => { clearTimeout(kill); res({ code, log }); });
  });
  const finds = fs.readdirSync(out2).filter((n) => n.endsWith('.bbfind'));
  ok(f.code === 0 && (f.log.match(/FOUND THE KEY OF PUZZLE #30/g) || []).length === 1 && /The pool has the find/.test(f.log), 'a find: it ends by itself, found once, taken by the pool', { code: f.code, log: f.log.slice(-300) });
  ok(finds.length === 1, 'one .bbfind', finds);
  await s2.stop();
  fs.rmSync(out2, { recursive: true, force: true });
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
