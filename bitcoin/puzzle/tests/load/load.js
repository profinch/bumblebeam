// Load test of the pool's API over HTTP (not part of the unit tests: it takes a few minutes and every core).
//   node bitcoin/puzzle/tests/load/load.js [devices 50000] [seconds 40] [old rows 3000000] [cards 500]
// #71 half searched (range bits), `old rows` credited leases behind, `devices` open leases. Then, from other processes:
// every device pings as often as the pool tells it (LOAD_PING=5: every 5 s, as clients from before `ping_s`); `cards` cards of 2 G keys/s (500 = 1 T keys/s) report and take packs of 64; the others
// are processors with a run of slices every 15 min. Prints the answers' times, the server's processor time and memory;
// exit 1 when it does not keep up (pings under 95 % of those due, a wrong answer, or a 99th percentile over 500 ms).
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), { fork } = require('child_process');
const [DEV, SECS, OLD, CARDS] = [50000, 40, 3e6, 500].map((d, i) => Number(process.argv[2 + i] || d));
const role = process.env.LOAD_ROLE, GENS = 6, WARM = 10, ipOf = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
const whoOf = (i) => crypto.createHash('md5').update('dev' + i).digest('hex');

if (!role) main(); else if (role === 'server') server(); else gen();

async function main() {
  const dir = fs.mkdtempSync(path.join(process.env.LOAD_DIR || os.tmpdir(), 'bb-load-')), args = process.argv.slice(2);
  const env = (r) => Object.assign({}, process.env, { LOAD_ROLE: r, LOAD_DATA: dir });
  const base = process.env.LOAD_BASE && path.join(process.env.LOAD_BASE, `base-${DEV}-${OLD}-${CARDS}${process.env.LOAD_ROOT ? '-old' : ''}.db`);
  if (base && fs.existsSync(base)) fs.copyFileSync(base, path.join(dir, 'pool.db'));
  const srv = fork(__filename, args, { env: env('server'), execArgv: ['--no-warnings'] });
  const wait = (p, k) => new Promise((ok, no) => { p.on('message', (m) => { if (m[k] !== undefined) ok(m[k]); }); p.on('exit', (c) => no(new Error('ended: ' + c))); });
  try {
    const up = await wait(srv, 'port');
    const gens = Array.from({ length: GENS }, (_, g) => fork(__filename, args, { env: Object.assign(env('gen'), { LOAD_G: g, LOAD_PORT: up }) }));
    await Promise.all(gens.map((g) => wait(g, 'ready')));
    srv.send('start'); gens.forEach((g) => g.send('start'));
    const res = await Promise.all(gens.map((g) => wait(g, 'res')));
    const use = wait(srv, 'use'); srv.send('stop'); const u = await use;
    let bad = 0;
    for (const k of ['ping', 'lease', 'report', 'stats']) {
      const a = [].concat(...res.map((r) => r.ms[k])).sort((x, y) => x - y), q = (x) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * x))].toFixed(1) : '-');
      const due = res.reduce((s, r) => s + r.due[k], 0), wrong = res.reduce((s, r) => s + (r.bad[k] || 0), 0);
      console.log(`${k.padEnd(7)} ${String(a.length).padStart(7)} of ${due} due (${(a.length / (SECS - WARM)).toFixed(0)}/s), wrong ${wrong}; ms: median ${q(0.5)}, 99 % ${q(0.99)}, max ${q(1)}`);
      if (wrong || Number(q(0.99)) > 500 || a.length < 0.95 * due) bad++;
    }
    const why = Object.assign({}, ...res.map((r) => r.why));
    if (Object.keys(why).length) console.log('wrong answers:', why);
    console.log(`server: ${u.cpu.toFixed(0)} % of a core in all, its main thread ${u.main.toFixed(0)} % busy; ${u.rss} MB of memory; pool.db ${u.db} MB; longest stop ${u.lag.toFixed(0)} ms`);
    console.log(bad ? 'does not keep up' : 'keeps up');
    process.exitCode = bad ? 1 : 0;
  } catch (e) { console.error(e); process.exitCode = 1; } finally { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
}

async function server() {
  const { S, T, K, PZ, POOL, p2wpkh } = require('../engine.js'), dir = process.env.LOAD_DATA;
  Object.assign(process.env, { POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '77'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_SLICES: '1', POOL_RANGES: '1', POOL_BPRX: '1' });
  if (!process.env.POOL_RINGER_THREADS) process.env.POOL_RINGER_THREADS = '4';
  const pool = require(path.join(process.env.LOAD_ROOT || path.join(__dirname, '../..'), 'api/pool.js')).createPool({ dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node'); }, target: () => 71, targets: () => [71], solved: () => false,
    address: (n) => PZ.address(n), tip: () => 981986, blockHash: async (h) => h.toString(16).padStart(64, '0') });
  const { db } = pool, n0 = Math.floor(Date.now() / 1000), t0 = Date.now(), A = Array.from({ length: 2000 }, (_, i) => p2wpkh(9000 + i));
  const hash = (k) => crypto.createHmac('sha256', Buffer.from('77'.repeat(32), 'hex')).update(k).digest('hex').slice(0, 16);
  // LOAD_BASE=<dir>: the database made is kept there and used by the next runs of the same size
  const base = process.env.LOAD_BASE && path.join(process.env.LOAD_BASE, `base-${DEV}-${OLD}-${CARDS}${process.env.LOAD_ROOT ? '-old' : ''}.db`), made = !!base && fs.existsSync(base);
  if (!made) {
  // half of all the ranges done
  // (a build without ranges is measured too: LOAD_ROOT=<its bitcoin/puzzle>)
  const has = !!pool.ranges;
  if (has) for (let p = 0; p < 1024; p++) db.prepare('INSERT OR REPLACE INTO range_pages (puzzle, page, taken, done) VALUES (71, ?, ?, ?)').run(p, Buffer.alloc(4096, 0x55), Buffer.alloc(4096, 0x55));
  // the credited past: the last 30 days (their sums per minute are not made: only the last 2 days have them)
  const net = Array.from({ length: DEV }, (_, i) => hash('client|' + pool.clientNet(ipOf(i)))), who = Array.from({ length: DEV }, (_, i) => hash('who|' + whoOf(i)));
  const sizes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'leases_back%'").all();
  for (const t of sizes) db.exec('DROP TRIGGER ' + t.name);
  const q = db.prepare(`INSERT INTO leases (id, puzzle, chunk, addr, client, who, issued, expires, status, done_at, issued_ms, done_ms, rate, sub, subn${has ? ', pn' : ''}) VALUES (?, 71, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?${has ? ', ?' : ''})`);
  db.exec('BEGIN');
  for (let k = 0; k < OLD; k++) {
    const i = k % DEV, card = i < CARDS, t = n0 - 900 - Math.floor((1 - k / OLD) * 30 * 86400);
    q.run(crypto.randomBytes(16).toString('hex'), String(k * 64), A[i % 2000], net[i], who[i], t, t + 5400, t + 250, t * 1000, (t + 250) * 1000, card ? 2e9 : 3e6, card ? null : 0, card ? null : 64, ...(has ? [card ? 64 : null] : []));
    if (k % 200000 === 199999) { db.exec('COMMIT'); db.exec('BEGIN'); }
  }
  db.exec('COMMIT');
  for (const t of sizes) db.exec(t.sql);
  console.log(`made in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${OLD} old rows, half the ranges done`);
  if (base) db.prepare('VACUUM INTO ?').run(base);
  }
  const cq = db.prepare('SELECT l.*, c.checks FROM leases l JOIN lease_checks c ON c.id = l.id WHERE l.id = ?');
  const send = (res, code, body) => { const b = JSON.stringify(body); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) }); res.end(b); };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    // (the test's own: the check keys a real search would have found)
    if (url.pathname === '/checks') { const l = cq.get(url.searchParams.get('id')), from = pool.piece(l).from; return send(res, 200, JSON.parse(l.checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16))); }
    if (!(await pool.handle(req, res, url, send))) send(res, 404, {});
  });
  srv.keepAliveTimeout = 120000;   // (nginx, in front of the real one, asks again on a connection just closed)
  srv.listen(0, '127.0.0.1', () => process.send({ port: srv.address().port }));
  let c0, e0, h0;
  // LOAD_PROFILE=<file.cpuprofile>: the server's main thread under the load
  const prof = new (require('inspector').Session)(); prof.connect();
  const lag = require('perf_hooks').monitorEventLoopDelay({ resolution: 5 });
  process.on('message', (m) => {
    if (m === 'start') { c0 = process.cpuUsage(); e0 = performance.eventLoopUtilization(); h0 = performance.now(); lag.enable(); if (process.env.LOAD_PROFILE) prof.post('Profiler.enable', () => prof.post('Profiler.start')); return; }
    if (process.env.LOAD_PROFILE) prof.post('Profiler.stop', (e, r) => fs.writeFileSync(process.env.LOAD_PROFILE, JSON.stringify(r.profile)));
    const c = process.cpuUsage(c0), w = performance.now() - h0, mb = (f) => { try { return Math.round(fs.statSync(path.join(dir, f)).size / 1048576); } catch (_) { return 0; } };
    process.send({ use: { cpu: (c.user + c.system) / 10 / w, main: 100 * performance.eventLoopUtilization(e0).utilization, rss: Math.round(process.memoryUsage().rss / 1048576), db: mb('pool.db') + mb('pool.db-wal'), lag: lag.max / 1e6 } });
  });
}

async function gen() {
  const g = Number(process.env.LOAD_G), port = Number(process.env.LOAD_PORT), agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const { p2wpkh } = require('../engine.js'), A = Array.from({ length: 2000 }, (_, i) => p2wpkh(9000 + i));
  const ask = (method, p, body, i, ua) => new Promise((ok) => {
    const b = body ? JSON.stringify(body) : '', t = performance.now();
    const r = http.request({ port, host: '127.0.0.1', agent, method, path: p, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), 'cf-connecting-ip': ipOf(i), 'x-real-ip': ipOf(i), 'user-agent': ua || 'bbsearch/0.4.0' } }, (res) => {
      let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_) { /* a wrong answer */ } ok({ code: res.statusCode, j, ms: performance.now() - t }); });
    });
    r.on('error', (e) => ok({ code: 0, j: { error: e.message }, ms: performance.now() - t })); r.end(b);
  });
  const mine = []; for (let i = g; i < DEV; i += GENS) mine.push(i);
  const held = new Map(), card = (i) => i < CARDS, uaOf = (i) => (card(i) ? 'bbsearch/0.4.0' : 'bbsearch/0.4.0 (cpu)');
  const lease = (i) => ask('POST', '/api/pool/lease', Object.assign({ addr: A[i % 2000], who: whoOf(i), slots: 256, worker: 'w' + i }, card(i) ? { pieces: 1 } : { size: 'slice', slices: 64 }), i, uaOf(i));
  const one = (r) => (r.j && r.j.leases ? r.j.leases[0] : r.j);
  // every device its first lease, 32 at a time
  let at = 0; const first = async () => { while (at < mine.length) { const i = mine[at++], r = await lease(i); if (r.code !== 200) { console.error('first lease:', r.code, r.j); process.exit(1); } held.set(i, one(r)); } };
  await Promise.all(Array.from({ length: 32 }, first));
  process.send({ ready: 1 });
  await new Promise((ok) => process.once('message', ok));
  const ms = { ping: [], lease: [], report: [], stats: [] }, due = { ping: 0, lease: 0, report: 0, stats: 0 }, bad = {}, why = {}, cold = {}, end = performance.now() + SECS * 1000, open = new Set();
  // the first WARM s (every device at once, nothing in memory) are load, not counted
  const from = performance.now() + WARM * 1000, note = (k, r) => { if (performance.now() - r.ms < from) { cold[k] = (cold[k] || 0) + 1; return; }
    ms[k].push(r.ms); if (r.code !== 200) { bad[k] = (bad[k] || 0) + 1; const w = k + ' ' + r.code + ' ' + ((r.j && r.j.error) || ''); why[w] = (why[w] || 0) + 1; } };
  const go = (p) => { open.add(p); p.finally(() => open.delete(p)); };
  // n of these a second, spread evenly, whether or not the last were answered
  const every = (n, f) => { let k = 0; const t0 = performance.now(), t = setInterval(() => { const w = performance.now(); if (w >= end) return clearInterval(t); for (const to = (w - t0) / 1000 * n; k < to; k++) go(f(k)); }, 10); };
  // (asked anew: the first leases were told with few open)
  const p0 = await ask('POST', '/api/pool/ping', { lease: held.get(mine[0]).lease, rate: 1e6 }, mine[0], uaOf(mine[0]));
  const pingS = Number(process.env.LOAD_PING) || (p0.j || {}).ping_s || 5;
  if (g === 0) console.log('a ping every ' + pingS + ' s');
  every(mine.length / pingS, async (k) => { const i = mine[k % mine.length], L = held.get(i); if (!L) return; due.ping++;   // (none: between two leases)
    note('ping', await ask('POST', '/api/pool/ping', { lease: L.lease, rate: card(i) ? 2e9 : 3e6 }, i, uaOf(i))); });
  const turn = (list) => async (k) => {
    const i = list[k % list.length], L = held.get(i);
    if (!L) return;
    await new Promise((ok) => setTimeout(ok, 0)); held.delete(i);
    const c = await ask('GET', '/checks?id=' + L.lease, null, i);
    due.report++; due.lease++;
    // (a node a block, as bbsearch 0.4.0 sends)
    const n = L.bprx ? L.bprx.nodes : 0, r = await ask('POST', '/api/pool/report', { lease: L.lease, keys: c.j, rate: card(i) ? 2e9 : 3e6, bprx: n ? { nodes: Array.from({ length: n }, () => crypto.randomBytes(32).toString('hex')) } : undefined }, i, uaOf(i));
    note('report', r);
    const l = await lease(i); note('lease', l); if (l.code === 200) held.set(i, one(l));
  };
  // a card's turn: its lease's keys at 2 G keys/s (a pack of 64: 275 s)
  const cards = mine.filter(card), slow = mine.filter((i) => !card(i));
  if (cards.length) every(cards.length / (held.get(cards[0]).keys / 2e9), turn(cards));
  if (slow.length) every(slow.length / 900, turn(slow));
  every(2, async () => { due.stats++; note('stats', await ask('GET', '/api/pool', null, 1)); });
  await new Promise((ok) => setTimeout(ok, SECS * 1000 + 200));
  await Promise.race([Promise.all([...open]), new Promise((ok) => setTimeout(ok, 10000))]);
  for (const k in cold) due[k] -= cold[k];
  process.send({ res: { ms, due, bad, why } }, () => process.exit(0));
}
