// Runs of pieces end to end, on a real card, against the puzzle site's local stack (#40 in pieces of 2^30): bbsearch
// asks for its pieces in runs and reports them in runs, so it makes far fewer requests than pieces; every piece is
// credited; a stop gives back the pieces held ahead (none left open). Then against a pool from before runs (a proxy
// that drops `pieces` and refuses a run of reports as that pool did): it goes on one piece, one report a request.
// Needs a CUDA card (or a Mac) and the test build: make test-linux (or BIN=path). Run: node tests/runs-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const BIN = process.env.BIN || path.join(__dirname, '..', process.platform === 'darwin' ? 'bbsearch-mac-test' : 'bbsearch-test');
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };

function run(server, out, secs) {
  return new Promise((res) => {
    const p = spawn(BIN, ['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--gpus', '0'], { env: Object.assign({}, process.env, { HOME: out }) });
    let log = '';
    const on = (d) => { log += d; };
    p.stdout.on('data', on); p.stderr.on('data', on);
    // Ctrl-C after `secs`: the piece in progress is finished, the pieces held ahead given back
    const stop = setTimeout(() => p.kill('SIGINT'), secs * 1000);
    const kill = setTimeout(() => p.kill('SIGKILL'), (secs + 60) * 1000);
    p.on('exit', (code) => { clearTimeout(stop); clearTimeout(kill); res({ code, log }); });
  });
}
// a proxy counting the search's requests; `old`: as a pool from before runs (no `pieces`, a run of reports refused
// as a report of no lease, a run of releases as a release of no lease)
function proxy(port, old) {
  const n = { lease: 0, report: 0, release: 0, ping: 0, runs: 0, reportRuns: 0 };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const k = (q.url.match(/^\/api\/pool\/(lease|report|release|ping)$/) || [])[1];
      let b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        let body = Buffer.concat(b);
        if (k) {
          n[k]++;
          let j = null;
          try { j = JSON.parse(body.toString()); } catch (_) { }
          if (j && k === 'lease' && j.pieces) { n.runs++; if (old) { delete j.pieces; body = Buffer.from(JSON.stringify(j)); } }
          if (j && k === 'report' && j.reports) { n.reportRuns++; if (old) { w.writeHead(404, { 'content-type': 'application/json' }); return w.end('{"error":"no such lease"}'); } }
          if (j && k === 'release' && j.leases && old) { w.writeHead(404, { 'content-type': 'application/json' }); return w.end('{"error":"no such open lease"}'); }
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
  const env = { POOL_CHUNK_BITS: '30', POOL_TEST_PUZZLE: '40' };
  for (const old of [false, true]) {
    console.log(old ? '\n--- against a pool from before runs' : '--- runs of pieces');
    const st = await stack(env);
    const port = Number(new URL(st.base).port);
    const px = await proxy(port, old);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-runs-'));
    const r = await run(px.base, out, 45);
    console.log(r.log.split('\n').filter((l) => /no piece|report|one by one|credited|Done|refused/i.test(l)).slice(-8).join('\n'));
    const pool = await (await fetch(st.base + '/api/pool')).json();
    const credited = pool.chunks_done;
    console.log('pieces credited ' + credited + ', requests ' + JSON.stringify(px.n));
    ok(r.code === 0, 'bbsearch stopped cleanly', r.code);
    ok(credited >= 20, 'pieces credited', credited);
    ok(!/report refused|no piece/i.test(r.log), 'no report refused, no lease refused', r.log.split('\n').filter((l) => /refused|no piece/i.test(l)).slice(0, 3));
    if (!old) {
      ok(px.n.runs > 0 && px.n.reportRuns > 0, 'it asked for runs of pieces and sent runs of reports', px.n);
      ok(px.n.lease * 4 <= credited, 'at most a quarter as many lease requests as pieces', { lease: px.n.lease, credited });
      ok(px.n.report * 2 <= credited, 'at most half as many report requests as pieces', { report: px.n.report, credited });
    } else {
      ok(/one by one/.test(r.log), 'it said the pool takes reports one by one');
      ok(px.n.reportRuns === 1, 'one run of reports only, then single reports', px.n);
      ok(px.n.report >= credited, 'a report request a piece from then on', { report: px.n.report, credited });
    }
    // none held open past the stop: the piece in progress reported, the run's rest given back
    const left = await (await fetch(st.base + '/api/pool')).json();
    ok(left.chunks_done === credited, 'nothing credited after the stop', left.chunks_done);
    {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(st.dir, 'pool.db'), { readOnly: true });
      const open = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'open'").get().n;
      const failed = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE status = 'failed'").get().n;
      db.close();
      ok(open === 0, 'no lease left open', open);
      ok(failed === 0, 'no piece failed its checks', failed);
    }
    px.s.close();
    await st.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
