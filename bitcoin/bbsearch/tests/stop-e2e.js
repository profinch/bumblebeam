// How bbsearch stops, against the puzzle site's local stack, on the processor of a test build (BB_TEST_FINISH_S=3: the
// 90 s a stop other than Ctrl-C gives a piece in progress).
// 1) Ctrl-C with more than that left: the piece is searched to its end and credited, then it ends (0). 2) SIGTERM with as
// much left: the piece goes back, a quick end. 3) Ctrl-C again: the piece goes back, the end within ~2 s (130). 4) the same
// with a pool that does not answer: the end no later, and it says so. 5) the same with a device that hangs (not known to
// yet). 6) Ctrl-C pressed more often: as twice. 7) small pieces and two quick Ctrl-C: each piece reported or given back, none open.
// 8) an output nobody reads (a full pipe): Ctrl-C again still ends it (the piece stays with
// the pool until it notices: the threads that would give it back wait to write). 9) a release answered 503 once is sent again, 503 to
// the end is not said to be given back. 10) reports waiting to be sent again go at the second Ctrl-C.
// 11) a pack (a lease that says `pieces`) is counted by its pieces, credited and given back.
// 12) Ctrl-C again while a finished piece's BPRX fingerprints are made: reported and credited without them.
// All side by side, ~40 s. No card needed. Needs a test build: make test-linux-nogpu or test-linux, on a Mac test-mac (or
// BIN=path; on Windows WINRUN=winrun.exe too, see hang-e2e.js). Run: node tests/stop-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const WIN = process.platform === 'win32', WINRUN = WIN && process.env.WINRUN;
const sigint = (p) => { if (WINRUN) p.stdin.write('c'); else p.kill('SIGINT'); };
const BIN = process.env.BIN || (process.platform === 'darwin' ? ['bbsearch-mac-test'] : ['bbsearch-nogpu-test', 'bbsearch-test']).map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 900))); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// notes the leases handed out; mute: /api/pool/release is never answered; refuse: that many of them get a 503;
// ctl.down: reports get a 503; pack: every lease says it is that many pieces
function proxy(port, mute, refuse = 0, ctl = {}, pack = 0) {
  const reports = [], leased = [];
  const no = (q, w) => { q.resume(); w.writeHead(503, { 'content-type': 'application/json' }); w.end('{"error":"busy"}'); };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      if (mute && q.url === '/api/pool/release') { q.resume(); return; }
      if ((q.url === '/api/pool/release' && refuse-- > 0) || (q.url === '/api/pool/report' && ctl.down)) { no(q, w); return; }
      const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: q.headers }, (a) => {
        const b = [];
        a.on('data', (d) => b.push(d));
        a.on('end', () => {
          let out = Buffer.concat(b);
          if (q.url === '/api/pool/lease' && a.statusCode === 200) {
            const j = JSON.parse(out);
            for (const l of j.leases || [j]) { leased.push(l.lease); if (pack) l.pieces = pack; }
            if (pack) out = Buffer.from(JSON.stringify(j));
          }
          w.writeHead(a.statusCode, Object.assign({}, a.headers, { 'content-length': out.length })); w.end(out);
        });
      });
      u.on('error', () => { w.writeHead(502); w.end(); });
      if (q.url === '/api/pool/report') { const b = []; q.on('data', (d) => b.push(d)); q.on('end', () => { try { const j = JSON.parse(Buffer.concat(b)); reports.push(...(j.reports || [j])); } catch (_) { } }); }
      q.pipe(u);
    });
    s.listen(0, '127.0.0.1', () => r({ s, leased, reports, base: 'http://127.0.0.1:' + s.address().port }));
  });
}
// starts a search; signals(p) once it searches for `after` ms; ms: from the last signal to the end
async function run(st, how) {
  for (let i = 1; ; i++) {
    const r = await run1(st, how);
    if (r.still < 400 || i === 5) return r;
    console.log(`  (the computer stood still for ${r.still} ms at an end: that case again in 5 s)`);
    await wait(5000);
  }
}
async function run1(st, { mute, refuse, pack, blocked, env, after = 3000, signals }) {
  const ctl = {};
  const px = await proxy(Number(new URL(st.base).port), mute, refuse, ctl, pack), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-stop-'));
  const fifo = path.join(out, 'fifo');
  if (blocked) execFileSync('mkfifo', [fifo]);
  const fd = blocked ? fs.openSync(fifo, 'r+') : 0;      // held open here, never read
  const p = spawn(WINRUN || BIN, (WINRUN ? [BIN] : []).concat(['--cpu', '--threads', '1', '--addr', FINDER, '--server', px.base, '--transport-pub', TRANSPORT_PUB, '--out', out]),
    { env: Object.assign({}, process.env, { HOME: out, BB_TEST_FINISH_S: '3' }, env), stdio: ['pipe', blocked ? fd : 'pipe', 'pipe'] });
  p.stdin.on('error', () => { });
  let log = '', ended = 0;
  if (!blocked) p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  const done = new Promise((r) => p.on('exit', (code) => { ended = Date.now(); r(code); }));
  const kill = setTimeout(() => p.kill('SIGKILL'), 70000);
  while (!px.leased.length && !ended) await wait(50);
  await wait(after);
  if (blocked) {                         // filled to the last byte
    const w = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    for (let n = 65536; n >= 1;) { try { fs.writeSync(w, Buffer.alloc(n, 46)); } catch (_) { n >>= 1; } }
    fs.closeSync(w);
  }
  await signals(p, ctl, () => log);
  const t = Date.now(), code = await done;
  clearTimeout(kill);
  await wait(300);                       // a release that was on its way as it ended
  const db = new (require('node:sqlite').DatabaseSync)(path.join(st.dir, 'pool.db'), { readOnly: true });
  const status = px.leased.map((id) => (db.prepare('SELECT status FROM leases WHERE id = ?').get(id) || {}).status);
  db.close();
  if (blocked) fs.closeSync(fd);
  px.s.closeAllConnections(); px.s.close();
  fs.rmSync(out, { recursive: true, force: true });
  return { code, reports: px.reports, ms: ended - t - stoodIn(t + 2000, ended), still: ended - t < 6000 ? stoodIn(t, ended) : 0, status, log: log.slice(log.indexOf('Searching for')) };
}
// times the whole computer stood still (this process, idle, did not run either; a Mac under load, for 1-2 s): a quick end
// in such a moment is tried again a little later, and only what fell past bbsearch's own 2 s is not counted as its own
const stood = [];
let tick = Date.now();
setInterval(() => { const n = Date.now(); if (n - tick > 250) stood.push([tick, n]); tick = n; }, 50).unref();
const stoodIn = (a, b) => stood.reduce((x, [p, q]) => x + Math.max(0, Math.min(b, q) - Math.max(a, p)), 0);
const twice = async (p) => { sigint(p); await wait(1000); sigint(p); };

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux-nogpu first'); process.exit(2); }
  const E = { POOL_TEST_PUZZLE: '50', POOL_LEASES_PER_MINUTE: '100000' };
  // 2^27 keys: ~15 s on a thread, 2^26 for the one searched to its end; more on a busy computer
  const [st, mid, small, fp] = await Promise.all([stack(Object.assign({ POOL_CHUNK_BITS: '27' }, E)), stack(Object.assign({ POOL_CHUNK_BITS: '26' }, E)), stack(Object.assign({ POOL_CHUNK_BITS: '20' }, E)),
    stack(Object.assign({ POOL_CHUNK_BITS: '24', POOL_BPRX: '1', POOL_BPRX_EPOCH: String(Math.floor(Date.now() / 1000)) }, E))]);
  const [one, term, two, mute, hang, three, quick, block, busy1, busy, late, pack1, pack2, tree] = await Promise.all([
    run(mid, { after: 1000, signals: async (p) => sigint(p) }),
    WIN ? null : run(st, { signals: async (p) => { p.kill('SIGTERM'); } }),
    run(st, { signals: twice }),
    run(st, { mute: true, signals: twice }),
    run(st, { env: { BB_TEST_HANG: '1:600' }, signals: twice }),
    run(st, { refuse: 2, signals: async (p) => { await twice(p); for (let i = 0; i < 3; i++) { await wait(100); sigint(p); } } }),
    run(small, { after: 6000, signals: async (p) => { sigint(p); await wait(150); sigint(p); } }),
    WIN ? null : run(st, { blocked: true, signals: twice }),
    run(st, { refuse: 1, signals: twice }),
    run(st, { refuse: 1000, signals: twice }),
    run(small, { after: 6000, signals: async (p, ctl) => { ctl.down = true; await wait(5000); sigint(p); await wait(500); ctl.down = false; sigint(p); } }),
    run(mid, { pack: 8, after: 1000, signals: async (p) => sigint(p) }),
    run(st, { pack: 64, signals: twice }),
    run(fp, { after: 0, env: { BB_TEST_TREE_MS: '1000', WSLENV: 'BB_TEST_FINISH_S:BB_TEST_TREE_MS' }, signals: async (p, ctl, log) => {
      sigint(p);
      for (let i = 0; i < 900 && !/TEST: a tree/.test(log()) && p.exitCode === null; i++) await wait(50);
      sigint(p);
    } }),
  ]);
  const all = (r, s) => r.status.length > 0 && r.status.every((x) => x === s);
  console.log('1) Ctrl-C with more time left than another stop gives');
  ok(one.code === 0 && one.ms > 3000 && all(one, 'done'), 'the piece was searched to its end and credited (' + (one.ms / 1000).toFixed(1) + ' s), then it ended normally', one);
  ok(/however long they take\. Ctrl-C again quits now/.test(one.log) && /finishing the piece in progress \(.* left; Ctrl-C again quits now and gives it back/.test(one.log), 'it said what it does, the time left and what a second Ctrl-C does', one);
  if (term) {
    console.log('2) SIGTERM with as much left');
    ok(term.code === 0 && term.ms < 3000 && all(term, 'released'), 'the piece went back at once', term);
  }
  console.log('3) Ctrl-C again');
  ok(two.code === 130 && two.ms < 2600 && all(two, 'released'), 'the piece is given back, the end after ' + two.ms + ' ms', two);
  ok(/1 unfinished piece\(s\) given back to the pool \(no credit/.test(two.log), 'and it said so', two);
  console.log('4) the same, the pool silent');
  ok(mute.code === 130 && mute.ms < 2800, 'the end after ' + mute.ms + ' ms all the same', mute);
  ok(/The pool has not taken back 1 unfinished/.test(mute.log) && !/given back to the pool \(no credit/.test(mute.log), 'it did not claim the piece was given back', mute);
  console.log('5) the same, the device hanging');
  ok(hang.code === 130 && hang.ms < 2800 && all(hang, 'released'), 'the piece is given back without waiting for it, the end after ' + hang.ms + ' ms', hang);
  console.log('6) Ctrl-C five times');
  ok(three.code === 130 && three.ms < 2600 && all(three, 'released') && three.log.split('Quitting now').length === 2, 'the piece is still given back (the pool took it at the third asking), said once', three);
  console.log('7) small pieces, two quick Ctrl-C');
  ok(quick.code === 130 && quick.ms < 2800 && quick.status.length > 3 && quick.status.every((x) => x === 'done' || x === 'released'), 'every piece reported or given back, none left open (' + quick.status.filter((x) => x === 'done').length + ' done, ' + quick.status.filter((x) => x === 'released').length + ' given back)', quick);
  ok(!/report refused/.test(quick.log), 'none given back and reported too', quick);
  if (block) {
    console.log('8) an output nobody reads');
    ok(block.code === 130 && block.ms < 3000, 'the end after ' + block.ms + ' ms', block);
  }
  console.log('9) a pool that answers a release with 503');
  ok(busy1.code === 130 && all(busy1, 'released') && /1 unfinished piece\(s\) given back/.test(busy1.log), 'once: sent again, given back', busy1);
  ok(busy.code === 130 && busy.ms < 2800 && /has not taken back 1 unfinished/.test(busy.log) && !/given back to the pool \(no credit|nothing was left/.test(busy.log), 'to the end: said so', busy);
  console.log('10) reports that wait to be sent again');
  ok(late.code === 130 && late.ms < 2800 && late.status.length > 3 && late.status.every((x) => x === 'done' || x === 'released') && late.status.filter((x) => x === 'done').length > 3, 'they go at the second Ctrl-C: every piece credited or given back', late);
  console.log('11) packs');
  ok(pack1.code === 0 && all(pack1, 'done') && new RegExp('Done: ' + 8 * pack1.status.length + ' pieces credited').test(pack1.log) && /finishing the 8 pieces in progress \(.*gives them back/.test(pack1.log), 'a pack of 8: 8 pieces credited', pack1);
  ok(pack2.code === 130 && all(pack2, 'released') && new RegExp('  ' + 64 * pack2.status.length + ' unfinished piece\\(s\\) given back').test(pack2.log), 'a pack of 64: 64 given back', pack2);
  console.log('12) Ctrl-C again while fingerprints are made');
  ok(tree.code === 130 && tree.ms < 2600 && all(tree, 'done') && /TEST: a tree/.test(tree.log) && tree.reports.length > 0 && tree.reports.every((x) => !x.bprx), 'the finished piece is reported without them, and credited', tree);
  await Promise.all([fp.stop(), st.stop(), mid.stop(), small.stop()]);
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
