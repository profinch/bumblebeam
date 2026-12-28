// A device that stops answering (a card hung in the driver: its launch never ends), against the puzzle site's local
// stack, on the processor of a test build: BB_TEST_HANG=n:s blocks the device's n-th search for s seconds before it
// starts, as a hung card blocks its thread; BB_TEST_HANG_S makes the watchdog's limit seconds instead of minutes.
// 1) it answers again: the watchdog says the device hangs, shows it at 0 in --stats (hung: true), gives the pieces it
//    holds ahead back at once (the one it searches stays: a find from it must be taken), and once it answers it searches
//    on and its pieces are credited again (none left to expire).
// 2) Ctrl-C while it hangs: bbsearch ends within seconds, without waiting for it.
// 3) (CARD=1) NVML blocks too (BB_TEST_NVML=hang): said after 5 s. 4) it hangs inside a search after asking for its next
// run (BB_TEST_HANG_LATE=n:s): that run goes back too. 5) the whole program paused (SIGSTOP, as a computer asleep): no
// false hang. 6) a find while the pool does not answer /found: sending it is no hang, its piece is never given back.
// 7) a device marked hung that comes back with the key: the pool takes the find (its piece kept), the program waits for it.
// No card needed (CARD=1: the first card instead, which needs make test-linux). Needs a test build: make test-linux or
// test-linux-nogpu (or BIN=path). Run: node tests/hang-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
// on Windows kill('SIGINT') ends a process outright: WINRUN=winrun.exe (tests/winrun.c) runs bbsearch in a console of
// its own and sends it the console's Ctrl-C
const WINRUN = process.platform === 'win32' && process.env.WINRUN;
const sigint = (p) => { if (WINRUN) p.stdin.write('c'); else p.kill('SIGINT'); };
const MAC = process.platform === 'darwin';
const BIN = process.env.BIN || (MAC ? ['bbsearch-mac-test'] : ['bbsearch-test', 'bbsearch-nogpu-test']).map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
const CARD = !!process.env.CARD;
// a card's lines name its PCI address (a Mac's GPU has none)
const DEV = CARD ? 'GPU 0(?: \\(PCI [0-9a-f:.]+\\))?' : 'CPU';
const DEV_ARGS = CARD ? ['--gpus', '0'] : ['--cpu', '--threads', '2'];
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };

// a proxy noting the leases handed out and given back (with the time); dropFound: /api/pool/found never answered
// (a pool that is down while a find is sent); slowFound: ms /api/pool/found waits before it is passed on
function proxy(port, dropFound, slowFound) {
  const seen = { leased: [], released: [] };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      if (dropFound && q.url.startsWith('/api/pool/found')) { q.resume(); return; }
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
        const forward = () => {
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
        };
        if (slowFound && q.url.startsWith('/api/pool/found')) setTimeout(forward, slowFound);
        else forward();
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, seen, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

// the pieces of `ids` still open on the pool (neither credited nor given back)
function openOf(st, ids) {
  const d = new (require('node:sqlite').DatabaseSync)(path.join(st.dir, 'pool.db'), { readOnly: true });
  const left = ids.map((id) => d.prepare('SELECT status FROM leases WHERE id = ?').get(id)).filter((x) => !x || x.status === 'open');
  d.close();
  return left.length;
}

// bbsearch --cpu with --stats; onLog(log, p, marks) may stop it; every --stats snapshot is kept
function run(server, out, env, onLog, ms) {
  return new Promise((res) => {
    const stats = path.join(out, 'stats.json');
    const p = spawn(WINRUN || BIN, (WINRUN ? [BIN] : []).concat(DEV_ARGS, ['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--stats', stats]),
      { env: Object.assign({}, process.env, { HOME: out }, env) });
    p.stdin.on('error', () => { });          // a Ctrl-C sent as it ends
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
      if (m.back && !m.stop && Date.now() - m.back > 6000) { m.stop = true; sigint(p); }
    }, 120000);
    console.log(r.log.split('\n').filter((l) => /hang|answer|CPU|stopp|Done|driver's view/i.test(l)).slice(0, 14).join('\n'));
    const m = r.marks;
    ok(!!m.hung, 'the watchdog said the device gives no answer');
    ok(CARD ? /power cable|riser|driver/i.test(r.log) : /power or cooling/.test(r.log), 'and told what usually hangs it');
    if (CARD && /GPU 0: NVIDIA/.test(r.log)) ok(new RegExp(DEV + ": the driver's view: \\d+ C, .*PCIe Gen\\d x\\d+.*\\. ").test(r.log), "the driver's state of the card (NVML: temperature, power, clocks, the PCIe link) and what it points to");
    else if (!CARD) ok(!/the driver's view/.test(r.log), 'no driver state for the processor');
    ok(!!m.back && m.back - m.hung > 10000, 'it said so again when the device answered (after the hang)', m.back && m.back - m.hung);
    // --stats is written every 2 s: a snapshot read within 2 s of a change may be from before it
    const during = r.snaps.filter((s) => m.hung && s.t > m.hung + 2500 && s.t < (m.back || Infinity) - 2500).map((s) => s.j.gpus[0]);
    ok(during.length > 3 && during.every((g) => g.hung === true && g.rate === 0 && g.running === true), '--stats showed it hung at 0 (still a row of its own) meanwhile', during.slice(0, 2));
    const after = r.snaps.filter((s) => m.back && s.t > m.back + 4000).map((s) => s.j.gpus[0]);
    ok(after.length > 0 && after.every((g) => g.hung === false) && after.some((g) => g.rate > 0), 'and as searching again afterwards', after.slice(-1));
// only those it held ahead go back while it hangs (as many as it says), never the one it searches
    // (counted while it is blocked, 16 s from the word of it: a run asked for as it searches the rest of that piece goes back too)
    const said = /it hangs\. The (?:(\d+) pieces|piece) it held ahead/.exec(r.log), ahead = said ? Number(said[1] || 1) : 0;
    const back = px.seen.released.filter((x) => m.hung && x.t >= m.hung - 500 && x.t < m.hung + 14000).length;
    ok(back === ahead, 'only the pieces it held ahead went back while it hung (' + ahead + '), the one it searched was kept', { back });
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
    const px = await proxy(port);
    const r = await run(px.base, out, { BB_TEST_HANG: '2:600', BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.stop && /no answer from it for \d+ s/.test(log)) { m.stop = Date.now(); sigint(p); }
    }, 90000);
    console.log(r.log.split('\n').filter((l) => /hang|answer|stopp|quit|Done/i.test(l)).slice(-6).join('\n'));
    ok(!!r.marks.stop, 'the watchdog said it hangs');
    ok(r.marks.stop && r.t - r.marks.stop < 15000, 'Ctrl-C ended bbsearch within 15 s without waiting for it', r.marks.stop && r.t - r.marks.stop);
    ok(r.code === 0 && r.sig === null, 'with exit code 0', { code: r.code, sig: r.sig });
    ok(/still hangs/.test(r.log), 'and said it quits with the device still hung');
    ok(openOf(st, px.seen.leased) === 0, 'the piece it kept while it hung went back as it quit (none left open)', { leased: px.seen.leased.length });
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
  }

  if (CARD && !MAC && process.env.NVML !== '0') {   // an NVIDIA card (NVML=0: an AMD one, which has no NVML)
    console.log('3) the card hangs 15 s and NVML blocks too (BB_TEST_NVML=hang)...');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(st.base, out, { BB_TEST_HANG: '2:15', BB_TEST_HANG_S: '3', BB_TEST_NVML: 'hang' }, (log, p, m) => {
      if (!m.stop && new RegExp(DEV + ': it answers again').test(log)) { m.stop = true; setTimeout(() => sigint(p), 1000); }
    }, 90000);
    console.log(r.log.split('\n').filter((l) => /driver's view|answers again/.test(l)).join('\n'));
    ok(/the driver's view: NVML gave no answer about it in 5 s/.test(r.log), 'NVML blocked: said after 5 s, the watchdog went on');
    ok(new RegExp(DEV + ': it answers again').test(r.log) && r.code === 0, 'then it answered again and Ctrl-C ended it normally', { code: r.code });
    fs.rmSync(out, { recursive: true, force: true });
  }

  console.log('4) it hangs after asking for its next pieces (BB_TEST_HANG_LATE: inside the search, its run asked for)...');
  {
    const px = await proxy(port);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(px.base, out, { BB_TEST_HANG_LATE: '3:12', BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.hung && new RegExp(DEV + ': no answer from it for \\d+ s').test(log)) m.hung = Date.now();
      if (!m.stop && new RegExp(DEV + ': it answers again').test(log)) { m.stop = true; m.back = Date.now(); setTimeout(() => sigint(p), 5000); }
    }, 90000);
    console.log(r.log.split('\n').filter((l) => /no answer from it|answers again|Done/.test(l)).join('\n'));
    ok(!!r.marks.hung && r.marks.stop, 'it hung inside the search and answered again');
    ok(px.seen.released.some((x) => x.t >= r.marks.hung - 500 && x.t < r.marks.back), 'the run it held ahead went back while it hung');
    ok(!/report refused/.test(r.log) && r.code === 0, 'no report refused (none of the pieces given back was searched or reported), Ctrl-C ended it', { code: r.code });
    ok(openOf(st, px.seen.leased) === 0, 'no piece left open on the pool: the run asked for before the hang went back too', { leased: px.seen.leased.length, released: px.seen.released.length });
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
  }

  if (!/\.exe$/.test(BIN)) {
    console.log('5) the process is stopped 8 s (SIGSTOP, as a computer asleep), then goes on: no false hang...');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(st.base, out, { BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.paused && /credited/.test(log)) { m.paused = true; p.kill('SIGSTOP'); setTimeout(() => { p.kill('SIGCONT'); setTimeout(() => sigint(p), 8000); }, 8000); }
    }, 90000);
    ok(r.marks.paused && !/no answer from it/.test(r.log), 'a pause of the whole program is no hang', r.log.split('\n').filter((l) => /no answer/.test(l)));
    ok(r.code === 0, 'and Ctrl-C ended it normally', { code: r.code, sig: r.sig });
    fs.rmSync(out, { recursive: true, force: true });
  }

  console.log('8) it hangs longer than the pool waits for a silent piece (BB_TEST_SILENT_S=5): the piece is given up and given back...');
  {
    const px = await proxy(port);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(px.base, out, { BB_TEST_HANG: '2:9', BB_TEST_HANG_S: '3', BB_TEST_SILENT_S: '5' }, (log, p, m) => {
      if (!m.stop && new RegExp(DEV + ': it answers again').test(log)) { m.stop = true; setTimeout(() => sigint(p), 3000); }
    }, 60000);
    ok(/the piece it searched is given up/.test(r.log) && r.code === 0, 'said, and searching on to a normal end', { code: r.code });
    ok(openOf(st, px.seen.leased) === 0 && !/report refused/.test(r.log), 'no piece left open, none reported after it went back', { leased: px.seen.leased.length });
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
  }

  await st.stop();

  console.log('6) a find while the pool does not take it (/api/pool/found unanswered), watchdog 3 s: no hang, its piece kept...');
  const st2 = await stack({ POOL_CHUNK_BITS: '16', POOL_TEST_PUZZLE: '20', POOL_LEASES_PER_MINUTE: '100000' });
  {
    const px = await proxy(Number(new URL(st2.base).port), true);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(px.base, out, { BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.found && /FOUND THE KEY/.test(log)) { m.found = Date.now(); setTimeout(() => p.kill('SIGKILL'), 12000); }
    }, 120000);
    console.log(r.log.split('\n').filter((l) => /FOUND|Sending|no answer|still hangs|Done/.test(l)).slice(0, 6).join('\n'));
    ok(!!r.marks.found, 'it found #20\'s key');
    ok(!/no answer from it|still hangs/.test(r.log), 'sending the find for 12 s is no hang (the watchdog stands aside)');
    ok(r.sig === 'SIGKILL', 'it kept sending the find (did not quit by itself)', { code: r.code, sig: r.sig });
    ok(fs.readdirSync(out).some((n) => n.endsWith('.bbfind')), 'the sealed find is on disk');
    ok(px.seen.released.filter((x) => x.t > r.marks.found).length === 0, 'no piece given back after the find (the find\'s piece is never)', px.seen.released.length);
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
    await st2.stop();
  }

  console.log('7) a device marked hung comes back with the key, the pool slow to answer the find (5 s): it is waited for, the find taken...');
  {
    // #20's whole range in one piece: the search marked hung is the one that finds the key
    const st3 = await stack({ POOL_CHUNK_BITS: '20', POOL_TEST_PUZZLE: '20', POOL_LEASES_PER_MINUTE: '100000' });
    const px = await proxy(Number(new URL(st3.base).port), false, 5000);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-hang-'));
    const r = await run(px.base, out, { BB_TEST_HANG: '1:8', BB_TEST_HANG_S: '3' }, (log, p, m) => {
      if (!m.found && /FOUND THE KEY/.test(log)) m.found = Date.now();
    }, 120000);
    console.log(r.log.split('\n').filter((l) => /FOUND|no answer|answers again|still hangs|pool has|refused/.test(l)).slice(0, 6).join('\n'));
    ok(/no answer from it/.test(r.log) && !!r.marks.found, 'it was marked hung, then found #20\'s key');
    ok(/The pool has the find/.test(r.log) && !/refused the find/.test(r.log), 'the pool took the find (its piece was kept, not given back)');
    ok(!/still hangs/.test(r.log) && r.code === 0, 'and the program ended by itself after it (exit 0)', { code: r.code, sig: r.sig });
    px.s.close();
    fs.rmSync(out, { recursive: true, force: true });
    await st3.stop();
  }

  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
