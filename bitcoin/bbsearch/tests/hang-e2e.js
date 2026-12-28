// A device that stops answering (a card hung in the driver: its launch never ends), against the puzzle site's local
// stack, on the processor of a test build: BB_TEST_HANG=n:s blocks the device's n-th search for s seconds before it
// starts, as a hung card blocks its thread; BB_TEST_HANG_S makes the watchdog's limit seconds instead of minutes.
// 1) it answers again: the watchdog says the device hangs, shows it at 0 in --stats (hung: true), gives its pieces
//    back at once (no piece left to expire), and once it answers it searches on and its pieces are credited again.
// 2) Ctrl-C while it hangs: bbsearch ends within seconds, without waiting for it.
// No card needed (CARD=1: the first card instead, which needs make test-linux). Needs a test build: make test-linux or
// test-linux-nogpu (or BIN=path). Run: node tests/hang-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const MAC = process.platform === 'darwin';
const BIN = process.env.BIN || (MAC ? ['bbsearch-mac-test'] : ['bbsearch-test', 'bbsearch-nogpu-test']).map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
const CARD = !!process.env.CARD;
const DEV = CARD ? 'GPU 0 \\(PCI [0-9a-f:.]+\\)' : 'CPU';
const DEV_ARGS = CARD ? ['--gpus', '0'] : ['--cpu', '--threads', '2'];
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };

// a proxy noting the leases handed out and given back (with the time)
function proxy(port) {
  const seen = { leased: [], released: [] };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const k = (q.url.match(/^\/api\/pool\/(lease|release)$/) || [])[1];
      let b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        const body = Buffer.concat(b);
        if (k === 'release') {
          let j = null;
          try { j = JSON.parse(body.toString()); } catch (_) { }
          if (j) for (const id of j.leases || [j.lease]) seen.released.push({ id, t: Date.now() });
        }
        const h = Object.assign({}, q.headers, { 'content-length': body.length });
        const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: h }, (a) => {
          if (k !== 'lease') { w.writeHead(a.statusCode, a.headers); a.pipe(w); return; }
          const parts = [];
          a.on('data', (d) => parts.push(d));
          a.on('end', () => {
            const out = Buffer.concat(parts);
            try { const j = JSON.parse(out.toString()); for (const l of j.leases || [j]) if (l && l.lease) seen.leased.push(l.lease); } catch (_) { }
            w.writeHead(a.statusCode, a.headers); w.end(out);
          });
        });
        u.on('error', () => { w.writeHead(502); w.end(); });
        u.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, seen, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

// bbsearch --cpu with --stats; onLog(log, p, marks) may stop it; every --stats snapshot is kept
function run(server, out, env, onLog, ms) {
  return new Promise((res) => {
    const stats = path.join(out, 'stats.json');
    const p = spawn(BIN, DEV_ARGS.concat(['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--stats', stats]),
      { env: Object.assign({}, process.env, { HOME: out }, env) });
    let log = '';
    const snaps = [], marks = {};
    const poll = setInterval(() => { try { snaps.push({ t: Date.now(), j: JSON.parse(fs.readFileSync(stats, 'utf8')) }); } catch (_) { } }, 300);
    const end = setTimeout(() => p.kill('SIGKILL'), ms);
    const on = (d) => { log += d; onLog(log, p, marks); };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', (code, sig) => { clearInterval(poll); clearTimeout(end); res({ code, sig, log, snaps, marks, t: Date.now() }); });
  });
}

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make ' + (MAC ? 'test-mac' : 'test-linux-nogpu') + ' first'); process.exit(2); }
  // #40 in pieces of 2^20 (no find in the test's time), slices off: the processor takes whole pieces
  const env = { POOL_CHUNK_BITS: '20', POOL_TEST_PUZZLE: '40', POOL_LEASES_PER_MINUTE: '100000' };
  const st = await stack(env);
  const port = Number(new URL(st.base).port);

  console.log('1) the ' + (CARD ? 'card' : 'processor') + ' hangs 20 s at its 3rd search (watchdog: 4 s), then answers again...');
  {
    const px = await proxy(port);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(px.base, out, { BB_TEST_HANG: '3:20', BB_TEST_HANG_S: '4' }, (log, p, m) => {
      if (!m.hung && new RegExp(DEV + ': no answer from it for \\d+ s').test(log)) m.hung = Date.now();
      if (!m.back && new RegExp(DEV + ': it answers again').test(log)) m.back = Date.now();
      // after it answers: a few more pieces, then Ctrl-C
      if (m.back && !m.stop && Date.now() - m.back > 6000) { m.stop = true; p.kill('SIGINT'); }
    }, 120000);
    console.log(r.log.split('\n').filter((l) => /hang|answer|CPU|stopp|Done|driver's view/i.test(l)).slice(0, 14).join('\n'));
    const m = r.marks;
    ok(!!m.hung, 'the watchdog said the device gives no answer');
    ok(/power cable|riser|driver/i.test(r.log), 'and told what usually hangs a card');
    if (CARD) ok(new RegExp(DEV + ": the driver's view: \\d+ C, .*PCIe Gen\\d x\\d+.*\\. ").test(r.log), "the driver's state of the card (NVML: temperature, power, clocks, the PCIe link) and what it points to");
    else ok(!/the driver's view/.test(r.log), 'no driver state for the processor');
    ok(!!m.back && m.back - m.hung > 10000, 'it said so again when the device answered (after the hang)', m.back && m.back - m.hung);
    // --stats is written every 2 s: a snapshot read within 2 s of a change may be from before it
    const during = r.snaps.filter((s) => m.hung && s.t > m.hung + 2500 && s.t < (m.back || Infinity) - 2500).map((s) => s.j.gpus[0]);
    ok(during.length > 3 && during.every((g) => g.hung === true && g.rate === 0 && g.running === true), '--stats showed it hung at 0 (still a row of its own) meanwhile', during.slice(0, 2));
    const after = r.snaps.filter((s) => m.back && s.t > m.back + 4000).map((s) => s.j.gpus[0]);
    ok(after.length > 0 && after.every((g) => g.hung === false) && after.some((g) => g.rate > 0), 'and as searching again afterwards', after.slice(-1));
    const relDuring = px.seen.released.filter((x) => m.hung && x.t >= m.hung - 500 && x.t < (m.back || Infinity));
    ok(relDuring.length >= 1, 'its piece(s) went back to the pool while it hung', { released: px.seen.released.length, during: relDuring.length });
    const before = r.snaps.filter((s) => s.t < m.hung).map((s) => s.j.gpus[0].credited).pop() || 0;
    const last = r.snaps.length ? r.snaps[r.snaps.length - 1].j.gpus[0].credited : 0;
    ok(last > before, 'pieces were credited after it answered again', { before, last });
    ok(!/report refused/.test(r.log), 'no report refused (no piece given back was reported)');
    ok(r.code === 0, 'Ctrl-C ended it normally', { code: r.code, sig: r.sig });
    // every piece handed out was credited or given back: none left open to expire
    const open = (await (await fetch(st.base + '/api/pool')).json());
    ok(px.seen.leased.length > 0, 'pieces were handed out', px.seen.leased.length);
    const db = require('node:sqlite');
    const d = new db.DatabaseSync(path.join(st.dir, 'pool.db'), { readOnly: true });
    const stuck = px.seen.leased.map((id) => d.prepare('SELECT status FROM leases WHERE id = ?').get(id)).filter((x) => !x || x.status === 'open');
    d.close();
    ok(stuck.length === 0, 'no piece of it is left open on the pool (each credited or given back)', { open: stuck.length, of: px.seen.leased.length, active: open.active });
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
  }

  console.log('2) the ' + (CARD ? 'card' : 'processor') + ' hangs for good (10 min) at its 2nd search; Ctrl-C once the watchdog has said so...');
  {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(st.base, out, { BB_TEST_HANG: '2:600', BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.stop && /no answer from it for \d+ s/.test(log)) { m.stop = Date.now(); p.kill('SIGINT'); }
    }, 90000);
    console.log(r.log.split('\n').filter((l) => /hang|answer|stopp|quit|Done/i.test(l)).slice(-6).join('\n'));
    ok(!!r.marks.stop, 'the watchdog said it hangs');
    ok(r.marks.stop && r.t - r.marks.stop < 15000, 'Ctrl-C ended bbsearch within 15 s without waiting for it', r.marks.stop && r.t - r.marks.stop);
    ok(r.code === 0 && r.sig === null, 'with exit code 0', { code: r.code, sig: r.sig });
    ok(/still hangs/.test(r.log), 'and said it quits with the device still hung');
    fs.rmSync(out, { recursive: true, force: true });
  }

  if (CARD) {
    console.log('3) the card hangs 15 s and NVML blocks too (BB_TEST_NVML=hang)...');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(st.base, out, { BB_TEST_HANG: '2:15', BB_TEST_HANG_S: '3', BB_TEST_NVML: 'hang' }, (log, p, m) => {
      if (!m.stop && new RegExp(DEV + ': it answers again').test(log)) { m.stop = true; setTimeout(() => p.kill('SIGINT'), 1000); }
    }, 90000);
    console.log(r.log.split('\n').filter((l) => /driver's view|answers again/.test(l)).join('\n'));
    ok(/the driver's view: no answer from the driver about it either in 5 s/.test(r.log), 'NVML blocked: said after 5 s, the watchdog went on');
    ok(new RegExp(DEV + ': it answers again').test(r.log) && r.code === 0, 'then it answered again and Ctrl-C ended it normally', { code: r.code });
    fs.rmSync(out, { recursive: true, force: true });
  }

  await st.stop();
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
