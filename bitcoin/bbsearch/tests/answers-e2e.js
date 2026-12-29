// Answers of the pool that are not what they should be, and a terminal that closes, against the puzzle site's local stack
// on the processor of a test build. 1) /api/pool without an open puzzle (null fields): searching starts all the same.
// 2) reports answered { ok: 1 }, { ok: "yes" }, [] and { ok: null }: no answer, sent again, credited (such a field used to
// end the program). 3) leases with expires, hold, pieces and ping_s of a wrong type: the pieces are searched, or asked for
// again. 4) a hang-up that comes twice (a closed terminal) finishes the piece in progress; so does one after a Ctrl-C.
// 5) a find answered { seal: "x" } and { seal: 1, iv: 5 }: sent again until the pool has it.
// All side by side, ~40 s. No card needed. Needs a test build (see stop-e2e.js; on Windows WINRUN too, and no 4). Run: node tests/answers-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const WIN = process.platform === 'win32', WINRUN = process.env.WINRUN || '';
const sigint = (p) => { if (WIN) p.stdin.write('c'); else p.kill('SIGINT'); };
const BIN = process.env.BIN || (process.platform === 'darwin' ? ['bbsearch-mac-test'] : ['bbsearch-nogpu-test', 'bbsearch-test']).map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 900))); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// change(url, body, n): what the n-th request of that url is answered in place of the pool's own answer (body; null: asked
// before the pool sees the request, which then never does); undefined: nothing in its place
function proxy(port, change) {
  const seen = { leased: [], n: {} };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const n = seen.n[q.url] = (seen.n[q.url] || 0) + 1;
      const send = (j) => { const b = Buffer.from(JSON.stringify(j)); w.writeHead(200, { 'content-type': 'application/json', 'content-length': b.length }); w.end(b); };
      const early = change(q.url, null, n);
      if (early !== undefined) { q.resume(); send(early); return; }
      const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: q.headers }, (a) => {
        const b = [];
        a.on('data', (d) => b.push(d));
        a.on('end', () => {
          const out = Buffer.concat(b);
          let j = null;
          try { j = JSON.parse(out); } catch (_) { }
          if (q.url === '/api/pool/lease' && a.statusCode === 200) for (const l of j.leases || [j]) seen.leased.push(l.lease);
          const other = a.statusCode === 200 && j ? change(q.url, j, n) : undefined;
          if (other !== undefined) { send(other); return; }
          w.writeHead(a.statusCode, a.headers); w.end(out);
        });
      });
      u.on('error', () => { w.writeHead(502); w.end(); });
      q.pipe(u);
    });
    s.listen(0, '127.0.0.1', () => r({ s, seen, base: 'http://127.0.0.1:' + s.address().port }));
  });
}
async function run(st, change, signals) {
  const px = await proxy(Number(new URL(st.base).port), change), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-ans-'));
  const p = spawn(WINRUN || BIN, (WINRUN ? [BIN] : []).concat(['--cpu', '--threads', '1', '--addr', FINDER, '--server', px.base, '--transport-pub', TRANSPORT_PUB, '--out', out]), { env: Object.assign({}, process.env, { HOME: out }) });
  let log = '', how = null;
  p.stdin.on('error', () => { });
  p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  const done = new Promise((r) => p.on('exit', (c, g) => { how = c === null ? g : c; r(); }));
  const kill = setTimeout(() => p.kill('SIGKILL'), 75000);
  while (!px.seen.leased.length && how === null) await wait(50);
  await signals(p, px.seen, () => log);
  await done;
  clearTimeout(kill);
  const db = new (require('node:sqlite').DatabaseSync)(path.join(st.dir, 'pool.db'), { readOnly: true });
  const status = px.seen.leased.map((id) => (db.prepare('SELECT status FROM leases WHERE id = ?').get(id) || {}).status);
  db.close();
  px.s.closeAllConnections(); px.s.close();
  fs.rmSync(out, { recursive: true, force: true });
  return { how, status, n: px.seen.n, log: log.slice(-1500) };
}
const later = (ms) => async (p) => { await wait(ms); sigint(p); };
const none = () => undefined;

(async () => {
  if (WIN && !WINRUN) { console.log('WINRUN=winrun.exe is needed (tests/winrun.c)'); process.exit(2); }
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux-nogpu first'); process.exit(2); }
  const E = { POOL_TEST_PUZZLE: '50', POOL_LEASES_PER_MINUTE: '100000' };
  const [small, mid, find] = await Promise.all([stack(Object.assign({ POOL_CHUNK_BITS: '22' }, E)), stack(Object.assign({ POOL_CHUNK_BITS: '26' }, E)), stack({ POOL_CHUNK_BITS: '14', POOL_LEASES_PER_MINUTE: '100000' })]);
  const wrong = [{ ok: 1 }, { ok: 'yes' }, [], { ok: null }];
  // the pool's own answer, its `ok` (each report's, in a run's) of another type
  const odd = (j, v) => (j.results ? Object.assign(j, { results: j.results.map((x) => [x[0], Object.assign({}, x[1], { ok: v })]) }) : Object.assign(j, { ok: v }));
  const [greet, rep, lease, hup, both, found] = await Promise.all([
    run(small, (u) => (u === '/api/pool' ? { puzzle: null, address: null, speed: null, active: 'x', prize_btc: null } : undefined), later(5000)),
    run(small, (u, j, n) => (u !== '/api/pool/report' || n > 8 ? undefined : n % 2 ? (j ? undefined : wrong[n >> 1]) : j ? odd(j, n % 4 ? 1 : 'yes') : undefined), later(25000)),
    run(small, (u, j) => (u === '/api/pool/lease' && j ? Object.assign(j.leases ? { leases: j.leases.map((l) => Object.assign(l, { hold: 'x', pieces: 'many', ping_s: [] })) } : Object.assign(j, { hold: null, pieces: -3, ping_s: {} }), { ping_s: 'x' }) : undefined), later(6000)),
    WIN ? null : run(mid, none, async (p) => { await wait(1000); p.kill('SIGHUP'); await wait(200); p.kill('SIGHUP'); }),
    WIN ? null : run(mid, none, async (p) => { await wait(1000); p.kill('SIGINT'); await wait(200); p.kill('SIGHUP'); }),
    run(find, (u, j, n) => (u === '/api/pool/found' && !j && n <= 2 ? [{ seal: 'x' }, { seal: 1, iv: 5, data: {} }][n - 1] : undefined), async () => { }),
  ]);
  const good = (r) => r.how === 0 && r.status.length > 0 && r.status.every((x) => x === 'done' || x === 'released') && r.status.includes('done');
  ok(good(greet) && /no puzzle is open/.test(greet.log), 'the pool\'s state with null fields: said, and searching goes on', greet);
  ok(good(rep) && rep.n['/api/pool/report'] > 8 && rep.status.every((x) => x === 'done'), 'reports answered with an odd `ok`: sent again, every piece credited', rep);
  ok(good(lease), 'leases with odd hold, pieces, ping_s: searched and credited', lease);
  if (hup) {
    ok(good(hup) && hup.status.every((x) => x === 'done'), 'a hang-up twice: the piece in progress is finished and credited', hup);
    ok(good(both) && both.status.every((x) => x === 'done'), 'Ctrl-C, then a hang-up: the same', both);
  }
  ok(found.how === 0 && found.n['/api/pool/found'] === 3 && found.status.includes('found'), 'a find answered oddly twice: sent again, the pool has it', found);
  await Promise.all([small.stop(), mid.stop(), find.stop()]);
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
