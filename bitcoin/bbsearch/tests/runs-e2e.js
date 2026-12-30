// Runs of pieces end to end, on a real card, against the puzzle site's local stack (#40 in pieces of 2^30, or 2^28 on a slow card): bbsearch
// asks for its pieces in runs and reports them in runs, so it makes far fewer requests than pieces; every piece is
// credited; a stop gives back the pieces held ahead (none left open). On a Mac every 300th launch counts as one the system
// took for its screen: that piece is searched again, none is lost.
// Needs a CUDA card (or a Mac) and the test build: make test-linux (or BIN=path). Run: node tests/runs-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const BIN = process.env.BIN || path.join(__dirname, '..', process.platform === 'darwin' ? 'bbsearch-mac-test' : 'bbsearch-test');
const MAC = process.platform === 'darwin';
const WINRUN = process.platform === 'win32' && process.env.WINRUN;      // Windows: a real Ctrl-C (tests/winrun.c)
const sigint = (p) => { if (WINRUN) p.stdin.write('c'); else p.kill('SIGINT'); };
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };

function run(server, out, secs) {
  return new Promise((res) => {
    const p = spawn(WINRUN || BIN, (WINRUN ? [BIN] : []).concat(['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--gpus', '0']), { env: Object.assign({}, process.env, { HOME: out }, MAC ? { BB_TEST_GPU_TAKEN: '300' } : {}) });
    let log = '';
    const on = (d) => { log += d; };
    p.stdout.on('data', on); p.stderr.on('data', on);
    // Ctrl-C after `secs`: the piece in progress is finished, the pieces held ahead given back
    const stop = setTimeout(() => sigint(p), secs * 1000);
    const kill = setTimeout(() => p.kill('SIGKILL'), (secs + 60) * 1000);
    p.on('exit', (code) => { clearTimeout(stop); clearTimeout(kill); res({ code, log }); });
  });
}
// a proxy counting the search's requests
function proxy(port) {
  const n = { lease: 0, report: 0, release: 0, ping: 0, runs: 0, reportRuns: 0 };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const k = (q.url.match(/^\/api\/pool\/(lease|report|release|ping)$/) || [])[1];
      let b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        const body = Buffer.concat(b);
        if (k) {
          n[k]++;
          let j = null;
          try { j = JSON.parse(body.toString()); } catch (_) { }
          if (j && k === 'lease' && j.pieces) n.runs++;
          if (j && k === 'report' && j.reports) n.reportRuns++;
        }
        const h = Object.assign({}, q.headers, { 'content-length': body.length });
        const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: h }, (a) => { w.writeHead(a.statusCode, a.headers); a.pipe(w); });
        u.on('error', () => { w.writeHead(502); w.end(); });
        u.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, n, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux first'); process.exit(2); }
  // reports go in runs only when pieces end closer than the 3 s they are gathered: on a slow card (a piece of 2^30 every
  // few seconds) the same again with pieces a quarter of that
  for (const bits of [30, 28]) {
    const env = { POOL_CHUNK_BITS: String(bits), POOL_TEST_PUZZLE: '40' };
    const st = await stack(env);
    const port = Number(new URL(st.base).port);
    const px = await proxy(port);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-runs-'));
    const r = await run(px.base, out, 45);
    console.log(r.log.split('\n').filter((l) => /no piece|report|credited|Done|refused/i.test(l)).slice(-8).join('\n'));
    const pool = await (await fetch(st.base + '/api/pool')).json();
    const credited = pool.chunks_done;
    console.log('pieces credited ' + credited + ', requests ' + JSON.stringify(px.n));
    if (bits === 30 && r.code === 0 && credited > 0 && credited < 45 / 3 * 1.5 && !px.n.reportRuns) {
      console.log('a slow card (' + (45 / credited).toFixed(1) + ' s a piece): again with pieces of 2^28');
      px.s.close();
      await st.stop();
      fs.rmSync(out, { recursive: true, force: true });
      continue;
    }
    ok(r.code === 0, 'bbsearch stopped cleanly', r.code);
    // a slow card (a laptop's 3060: ~12 in the time) credits fewer; the ratios below are what the test is about
    ok(credited >= 8, 'pieces credited', credited);
    ok(!/report refused|no piece/i.test(r.log), 'no report refused, no lease refused', r.log.split('\n').filter((l) => /refused|no piece/i.test(l)).slice(0, 3));
    ok(px.n.runs > 0 && px.n.reportRuns > 0, 'it asked for runs of pieces and sent runs of reports', px.n);
    // fewer requests than pieces on a fast card (a run of up to 16, reports gathered 3 s); a slow one (a piece every
    // few seconds) makes about one lease request a half run (~10 s) and one report a gather (3 s) whatever its pieces
    const secs = 45 + 5;
    const leaseMax = Math.max(credited / 4, 2 + secs / 10), reportMax = Math.max(credited / 2, 2 + secs / 3);
    ok(px.n.lease <= leaseMax, 'lease requests at most ' + leaseMax.toFixed(1) + ' (a quarter of the pieces, or one a ~10 s)', { lease: px.n.lease, credited });
    ok(px.n.report <= reportMax, 'report requests at most ' + reportMax.toFixed(1) + ' (half the pieces, or one a 3 s gather)', { report: px.n.report, credited });
    // none held open past the stop: the piece in progress reported, the run's rest given back
    const left = await (await fetch(st.base + '/api/pool')).json();
    ok(left.chunks_done === credited, 'nothing credited after the stop', left.chunks_done);
    {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(st.dir, 'pool.db'), { readOnly: true });
      const open = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'open'").get().n;
      const failed = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'failed'").get().n;
      const released = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'released'").get().n;
      db.close();
      if (MAC) ok(/took the GPU for its screen/.test(r.log) && !/piece failed|self-test FAILED/.test(r.log), 'launches the system took: searched again');
      ok(open === 0, 'no lease left open', open);
      ok(failed === 0, 'no piece failed its checks', failed);
      // a stop searches the pieces held to the end: none given back (each would count against the payout address)
      ok(released === 0, 'none given back at the stop', released);
    }
    px.s.close();
    await st.stop();
    fs.rmSync(out, { recursive: true, force: true });
    break;
  }
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
