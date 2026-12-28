// The searcher page (web/pool.js) against the real API (stack.js) when the card goes wrong or a piece cannot be
// finished, in headless Chromium:
// - gpu-wrong at 90%: the piece is searched again from its start, with only that run's own check keys in its report;
//   a run that then skips a bit of the first half is refused (422), not credited;
// - gpu-wrong from the walk under way after a Stop: the piece restarts from its start (no check key kept), the fault
//   is counted and the card tested before the next Start; as the third fault in 30 minutes it pauses the card, and a
//   relapse is counted;
// - a tab closed after a Stop, before the search has ended, does not give the piece back (a readback on its way could
//   bring the key, and a release that reached the server first would have the find refused);
// - a kept piece of a solved puzzle is dropped, not searched; one of a puzzle open, or not read yet, is kept;
// - a card too slow to finish a piece while the pool holds it stops, gives the piece back and Start says why; one
//   slow minute, or a speed near the line, does not;
// - the third fault after a Stop does not start the search again by itself; while a new Start searches another
//   piece, it pauses that search;
// - a ping refused because the puzzle is solved says so;
// - a kept pos of another shape (the shape changed and back, a Stop before the first progress between) is searched
//   from its chunk's start with check keys that agree with it, and an honest page is credited;
// - a 422 while the search is stopped, or between pieces, restarts every kept piece from its start with no check
//   key, as one while it runs does;
// - closing the tab gives back the piece asked for ahead, not the kept one;
// - a proxy's HTML 404 for a report is no answer: sent again, credited;
// - a report sent again after the server credited it (409 "this lease is done") is a success;
// - the front of the API unreachable 25 minutes, then back: the finished piece's report is kept and sent until the
//   server's bound (its end + grace + the server's outage hold), and credited;
// - a lease refused 429 is waited out (too many requests 10-15 s, too many open 30 s); a 426 reloads the page, which
//   searches on (a second within 10 minutes stops and asks for a reload); the page names 256 slots;
// - a lease at its cap held past its end by an outage is still the page's after its first ping (the answer says its
//   new end), and credited;
// - a search that ends while another page of the site is shown leaves nothing "busy";
// - the searcher's own numbers answered 429 are asked again in 10-15 s;
// - a report answered 410 "the lease expired"; a lease for another address or first target than the puzzle's; a full
//   load mid-search (bb-autorun); a hidden tab's idle ping and its ping on return; a kept piece and a piece asked for
//   ahead near their end given back; the card lost mid-piece.
// GPU=1: the first scenario on the machine's graphics card (the real engine finds the keys; a wrapper around its
// search puts in the fault and the skipped bit), CHROME=<path>; every other scenario always runs on its stand-in
// engine (in place of navigator.gpu and BBP.gpuQuiet).
// Run: node bitcoin/puzzle/tests/poolfault.js [name filter]
'use strict';
const { launch, sleep, WEBGPU_CARD } = require('./browser.js');
const { stack } = require('./stack.js');
const { outside } = require('./outside.js');
const { waitFor } = require('./finder.js');
const { FINDER, PZ, ok, eq, done, p2wpkh } = require('./engine.js');
const { DatabaseSync } = require('node:sqlite');

const only = process.argv[2] || '';
const GPU = !!process.env.GPU;
async function until(f, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await sleep(100); } return f(); }
// beside: an open() page, to open this one as another tab of its browser context (shared storage)
async function open(b, st, scripts, beside) {
  const page = await b.page(undefined, beside && beside.page);
  const out = outside(page, []);
  await out.start();
  for (const s of scripts || []) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: s });
  const errors = [];
  page.on((m, x) => { if (m === 'Runtime.exceptionThrown') errors.push(x.exceptionDetails.exception ? x.exceptionDetails.exception.description : x.exceptionDetails.text); });
  return { page, errors };
}
const db = (st, f) => { const d = new DatabaseSync(st.dir + '/pool.db', { readOnly: true }); try { return f(d); } finally { d.close(); } };
const leases = (st) => db(st, (d) => d.prepare('SELECT id, status, puzzle, chunk, (SELECT checks FROM lease_checks c WHERE c.id = leases.id) AS checks FROM leases').all());
const ADDR = `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}`;
const ready = (page) => waitFor(page, "!!document.getElementById('j-start') && !!window.BBPool && document.readyState === 'complete'", 15000);
const logText = (page) => page.eval("document.getElementById('r-log').innerText");
const kept = (page) => page.eval("JSON.parse(localStorage.getItem('bb-pieces') || '[]')");
const health = (page) => page.eval("(JSON.parse(localStorage.getItem('bb-gpu-health') || 'null') || { fails: [] }).fails.length");
const startState = (page) => page.eval("JSON.stringify({ off: document.getElementById('j-start').disabled, title: document.getElementById('j-start').title })").then(JSON.parse);

// A stand-in engine: its self-test passes (each call in window.__calls: 'test', 'search'), every search in
// window.__searches ({ from, resume }); the search itself is window.__search(from, to, targets, onP, opts), set by
// each scenario. No WebGPU adapter is asked for
const STUB = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  window.__calls = []; window.__searches = [];
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    var eng = { K: 24, threads: 1, info: {}, failed: [], shape: function () { return '24/1/1'; },
      selftest: async function () { window.__calls.push('test'); return true; },
      search: function (from, to, targets, onP, opts) { window.__calls.push('search'); window.__searches.push({ from: String(from), resume: opts && opts.resume ? opts.resume : null }); return window.__search(from, to, targets, onP, opts); } };
    v.gpuQuiet = async function () { return eng; };
  } });
})();`;

const scenarios = [];
// env: the API's settings for this scenario's stack; args: node's options for it (tests/clock.js)
function scenario(name, fn, env, args) { scenarios.push({ name, fn, env, args }); }

// The piece's first search gives the page the keys of its first 90%, then gpu-wrong (a card whose checks failed
// twice there); every later one all keys but those in window.__skip (a bit of the first half). With GPU=1 the search
// is the real one on the card (its main target swapped for a decoy, so the puzzle's own key does not end it), else a
// stand-in that reports the check keys it is given (window.__keys)
const V01 = `(function(){
  window.__runs = 0; window.__given = [];
  function wrap(e, inner) {
    e.search = function (from, to, targets, onP, opts) {
      var run = ++window.__runs, cut = from + (to - from + 1n) * 9n / 10n, skip = window.__skip || [0n, -1n];
      var o = Object.assign({}, opts, { onHit: function (k, i) {
        if (i === 0) return;
        if (run === 1 ? k >= cut : k >= BigInt(skip[0]) && k <= BigInt(skip[1])) return;
        window.__given.push([run, '0x' + k.toString(16)]);
        opts.onHit(k, i);
      } });
      var t = [window.BBSecp.hash160OfKey(1n)].concat(targets.slice(1));
      var h = inner(from, to, t, run === 1 ? null : onP, o), out = { stop: function () { h.stop(); } };
      out.done = h.done.then(function () {
        if (run > 1) return null;
        var err = new Error('the graphics card computed wrong results twice in a row (the test: at 90% of the piece)'); err.code = 'gpu-wrong'; err.restart = true; throw err;
      });
      return out;
    };
    return e;
  }
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    if (${GPU}) { var real = v.gpuQuiet; v.gpuQuiet = async function (log) { var e = await real(log); if (!e.__wrapped) { var s = e.search.bind(e); wrap(e, s); e.__wrapped = true; } window.__adapter = [e.info.vendor, e.info.architecture].join(' '); return e; }; return; }
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
    v.hasGpu = function () { return true; };
    var eng = { K: 24, threads: 1, info: {}, failed: [], shape: function () { return '24/1/1'; }, selftest: async function () { return true; } };
    wrap(eng, function (from, to, targets, onP, opts) {
      var stopped = false, h = { stop: function () { stopped = true; } };
      h.done = (async function () {
        while (!window.__keys && !stopped) await new Promise(function (r) { setTimeout(r, 50); });
        if (stopped) return null;
        var hs = targets.map(function (t) { return t; });
        window.__keys.forEach(function (k) { k = BigInt(k); var i = hs.indexOf(window.BBSecp.hash160OfKey(k)); if (i > 0 && k >= from && k <= to) opts.onHit(k, i); });
        if (onP) onP({ checked: to - from + 1n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 0, shape: '24/1/1' } });
        return null;
      })();
      return h;
    });
    v.gpuQuiet = async function () { return eng; };
  } });
})();`;

scenario('a piece searched again after gpu-wrong is credited only with the check keys that run found itself', async (b, st) => {
  const { page, errors } = await open(b, st, [V01, ADDR]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval("document.getElementById('j-start').click(); 1");
  const L = await until(() => leases(st).filter((l) => l.status === 'open')[0], 60000);
  ok(!!L, 'a piece leased');
  if (!L) { await page.close(); return; }
  const from = (1n << BigInt(L.puzzle - 1)) + BigInt(L.chunk) * (1n << BigInt(L.puzzle - 1)), size = 1n << BigInt(L.puzzle - 1);
  const checks = JSON.parse(L.checks).map((w) => from + BigInt('0x' + w)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  // the bit the card skips in the later runs: around a check key in the first half (a 64th of the piece)
  const k0 = checks.filter((k) => k < from + size / 2n)[Math.floor(checks.length / 6)], lo = k0 - size / 128n, hi = k0 + size / 128n;
  const inBit = checks.filter((k) => k >= lo && k <= hi).length;
  await page.eval(`window.__skip = ['${lo}', '${hi}']; window.__keys = ${JSON.stringify(checks.map((k) => '0x' + k.toString(16)))}; 1`);
  const status = await until(() => { const l = leases(st).find((x) => x.id === L.id); return l && l.status !== 'open' ? l.status : null; }, GPU ? 120000 : 30000);
  const given = await page.eval('window.__given');
  const first = given.filter((g) => g[0] === 1).map((g) => BigInt(g[1])), later = given.filter((g) => g[0] === 2).map((g) => BigInt(g[1]));
  if (GPU) console.log('  adapter: ' + (await page.eval('window.__adapter || ""')));
  ok(first.length > checks.length / 2 && first.some((k) => k >= lo && k <= hi), `the first run (gpu-wrong at 90%) found ${first.length} of the ${checks.length} check keys, ${inBit} of them in the bit skipped later`);
  ok(later.length === checks.length - inBit, `the run again from the start, skipping a bit of the first half: ${later.length} found`);
  eq(status, 'failed', 'its report is refused (the server takes back the piece: 422), not credited');
  ok(await waitFor(page, "/Report of piece \\d+: the check keys are not all there/.test(document.getElementById('r-log').innerText)", 10000), '... the page says so: the check keys are not all there');
  ok(/searched again from its start|passed the self-test/.test(await logText(page)), '... after the card was tested and the piece searched again');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('gpu-wrong after a Stop still restarts the piece, counts the fault and tests the card first', async (b, st) => {
  // a search that has a pos and a check key at once, then waits; stopped, its walk under way ends with gpu-wrong
  const SEARCH = `window.__search = function (from, to, targets, onP, opts) {
    var r, no, h = { stop: function () { if (window.__wrongOnStop) setTimeout(function () { var e = new Error('the graphics card computed wrong results twice in a row (the test)'); e.code = 'gpu-wrong'; e.restart = true; no(e); }, 300); else r(null); } };
    h.done = new Promise(function (a, b) { r = a; no = b; });
    setTimeout(function () { opts.onHit(from + 7n, 1); onP({ checked: (to - from + 1n) / 2n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 5, shape: '24/1/1' } }); }, 100);
    return h;
  }; window.__wrongOnStop = true;`;
  const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  const f0 = await health(page);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "/Searching piece 1: 50%/.test(document.getElementById('r-log').innerText)", 10000), 'searching, at 50%');
  await page.eval("document.getElementById('j-stop').click(); 1");
  await sleep(1500);
  const k = await kept(page);
  ok(k.length === 1 && k[0].pos.done === 0 && k[0].pos.chunk === '0' && k[0].checks.length === 0, 'the piece is kept to be searched again from its start, with no check key of the failed run', k.map((x) => ({ pos: x.pos, checks: x.checks.length })));
  eq(await health(page), f0 + 1, 'the fault is counted');
  await page.eval("window.__wrongOnStop = false; window.__calls = []; document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), 'Start again: searching');
  const calls = await page.eval('window.__calls.slice()'), s = await page.eval('window.__searches[window.__searches.length - 1]');
  ok(calls[0] === 'test', 'the card was tested before it searched (' + calls.join(', ') + ')');
  ok(s.resume && s.resume.done === 0, 'the piece searched from its start', s);
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('gpu-wrong after a Stop as the third fault in 30 minutes is counted, the Stop stands (no pause that starts the search by itself), and a relapse is counted', async (b, st) => {
  const SEARCH = `window.__search = function (from, to, targets, onP, opts) {
    var r, no, h = { stop: function () { if (window.__wrongOnStop === false) return r(null); setTimeout(function () { var e = new Error('the graphics card computed wrong results twice in a row (the test)'); e.code = 'gpu-wrong'; e.restart = true; no(e); }, 300); } };
    h.done = new Promise(function (a, b) { r = a; no = b; });
    setTimeout(function () { onP({ checked: (to - from + 1n) / 2n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 5, shape: '24/1/1' } }); }, 100);
    return h;
  };`;
  // two faults in the last minutes
  const TWO = `try { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('bb-gpu-health', JSON.stringify({ fails: [Date.now() - 120000, Date.now() - 60000] })); } } catch (_) {}`;
  // a pause of 1 s (10 minutes in use): a pause that started the search by itself would do so within the test
  const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH, TWO, 'window.BBPauseMs = 1000;']);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "/Searching piece 1: 50%/.test(document.getElementById('r-log').innerText)", 10000), 'searching, at 50%');
  // as if the card had just passed a test of the keys it got wrong: the gpu-wrong that follows is a relapse
  await page.eval("window.BBP.card.replayed(); document.getElementById('j-stop').click(); 1");
  ok(await waitFor(page, "/computed wrong results 3 times in the last 30 minutes/.test(document.getElementById('r-log').innerText)", 5000), 'the third fault is counted, the log says so');
  ok(/Wrong again/.test(await logText(page)), 'the relapse is logged and counted');
  const n = await page.eval('window.__calls.length');
  await sleep(3500);
  ok(!(await page.eval('window.BBPool.running()')) && (await page.eval('window.__calls.length')) === n, 'the search does not start again by itself: the visitor pressed Stop (it did, at the end of a pause set after the Stop)', await page.eval('window.__calls'));
  const x = await startState(page);
  ok(!x.off, 'Start is on (' + x.title + ')');
  await page.eval("window.__wrongOnStop = false; window.__calls = []; document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), 'Start: searching');
  eq((await page.eval('window.__calls.slice()'))[0], 'test', '... after a full test of the card');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('gpu-wrong of the search stopped before its first progress, as the third fault, while a new Start searches another piece: the search pauses (it is not stopped)', async (b, st) => {
  // the first search: no progress; stopped, its walk under way ends with gpu-wrong 1.5 s later. Every later one waits
  const SEARCH = `window.__search = function () {
    var first = window.__searches.length === 1, r, no, h = { stop: function () { if (first) setTimeout(function () { var e = new Error('the graphics card computed wrong results twice in a row (the test)'); e.code = 'gpu-wrong'; e.restart = true; no(e); }, 1500); else r(null); } };
    h.done = new Promise(function (a, b) { r = a; no = b; });
    return h;
  };`;
  const TWO = `try { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('bb-gpu-health', JSON.stringify({ fails: [Date.now() - 120000, Date.now() - 60000] })); } } catch (_) {}`;
  const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH, TWO]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__searches.length === 1', 10000), 'searching piece 1 (no progress yet)');
  await click(page, 'j-stop');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__searches.length === 2', 5000), 'Start again at once: another piece searched (the first one was not kept)');
  ok(await waitFor(page, "/computed wrong results 3 times in the last 30 minutes/.test(document.getElementById('r-log').innerText)", 5000), 'the gpu-wrong of the first search comes as the third fault');
  await sleep(300);
  const t = await logText(page);
  ok(!(await page.eval('window.BBPool.running()')) && /the search pauses for 10 minutes/.test(t), 'the search running then is paused, as at any third fault', t.split('\n').slice(-4));
  ok(!/The search stays stopped/.test(t), '... and the log does not say it stays stopped');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '16' });

scenario('a ping refused because the puzzle is solved (410) says so, not that the pool lost this browser', async (b, st) => {
  // progress every 200 ms; the pings answered 410 as the API does for a solved puzzle once window.__over is set
  const SEARCH = `window.__search = function (from, to, targets, onP) {
    var stopped = false, h = { stop: function () { stopped = true; } }, sec = 0;
    h.done = (async function () { while (!stopped) { await new Promise(function (r) { setTimeout(r, 200); }); sec += 0.2; onP({ checked: BigInt(Math.floor(sec * 1000)), total: to - from + 1n, rate: 1000, seconds: sec, pos: { chunk: '0', done: 1, shape: '24/1/1' } }); } return null; })();
    return h;
  };
  (function(){ var f = window.fetch; window.fetch = function (u) { if (window.__over && String(u).indexOf('/api/pool/ping') >= 0) return Promise.resolve(new Response(JSON.stringify({ error: 'puzzle #20 is solved: the pool has moved on to the next one' }), { status: 410, headers: { 'content-type': 'application/json' } })); return f.apply(this, arguments); }; })();`;
  const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval("window.__over = true; document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "/Piece 1/.test(document.getElementById('r-log').innerText) && /✗ Piece 1/.test(document.getElementById('r-log').innerText)", 15000), 'the piece ends at its first ping');
  const t = await logText(page);
  ok(/puzzle #20 is solved/.test(t) && !/did not hear from this browser/.test(t), 'the log says the puzzle is solved: ' + t.split('\n').filter((l) => /✗ Piece 1/.test(l))[0]);
  await page.eval("window.__over = false; document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a tab closed after a Stop, before its search has ended, does not give the piece back', async (b, st) => {
  // no progress yet; a Stop ends the search only 3 s later (a readback still on its way)
  const SEARCH = `window.__search = function () { var r, h = { stop: function () { setTimeout(function () { r(null); }, 3000); } }; h.done = new Promise(function (a) { r = a; }); return h; };`;
  const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), 'searching (no progress yet)');
  const L = leases(st)[0];
  await page.eval("document.getElementById('j-stop').click(); 1");
  await page.go('about:blank');
  await sleep(2000);
  eq(leases(st).find((l) => l.id === L.id).status, 'open', 'the piece is not given back (it goes back by itself later)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a kept piece of a solved puzzle is dropped, one of a puzzle still open is continued', async (b, st) => {
  const n = 19, from = 1n << 18n, to = from + (1n << 18n) - 1n;
  const entry = { L: { lease: 'cd'.repeat(16), puzzle: n, address: PZ.address(n), targets: [PZ.hash160(n)], from: '0x' + from.toString(16), to: '0x' + to.toString(16), keys: 1 << 18, expires: Math.floor(Date.now() / 1000) + 3600 }, pos: { chunk: '0', done: 1, shape: '24/1/1' }, pct: 10, checks: [], addr: FINDER };
  const SEARCH = `window.__search = function () { var r, h = { stop: function () { r(null); } }; h.done = new Promise(function (a) { r = a; }); return h; };`;
  // 'unread': its address not read yet (the server says solved with unread: true): it may be open, so it is continued
  for (const status of ['solved', 'unread', 'open']) {
    const answer = JSON.stringify(status === 'unread' ? { n, status: 'solved', unread: true } : { n, status });
    const ANSWER = `(function(){ var f = window.fetch; window.fetch = function (u) { if (/\\/api\\/puzzles\\/${n}$/.test(String(u))) return Promise.resolve(new Response(${JSON.stringify(answer)}, { status: 200, headers: { 'content-type': 'application/json' } })); return f.apply(this, arguments); }; })();`;
    const KEEP = `try { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('bb-pieces', ${JSON.stringify(JSON.stringify([entry]))}); } } catch (_) {}`;
    const { page, errors } = await open(b, st, [STUB, ADDR, SEARCH, ANSWER, KEEP]);
    await page.go(st.base + '/pool/' + FINDER);
    ok(await ready(page), status + ': the searcher page is ready');
    await page.eval("document.getElementById('j-start').click(); 1");
    ok(await waitFor(page, 'window.__searches.length > 0', 10000), status + ': searching');
    const s = (await page.eval('window.__searches'))[0];
    if (status === 'solved') {
      ok(BigInt(s.from) === 1n << 19n && !s.resume, 'puzzle #' + n + ' solved: its kept piece is not searched, a piece of #20 is (from ' + s.from + ')');
      ok(!(await kept(page)).some((k) => k.L.lease === entry.L.lease) && /is solved: the piece of it kept here is dropped/.test(await logText(page)), '... it is dropped, and the log says so');
    } else {
      ok(BigInt(s.from) === from && s.resume && s.resume.done === 1, 'puzzle #' + n + ' ' + (status === 'open' ? 'still open' : 'not read yet') + ': its kept piece is continued (from ' + s.from + ')');
    }
    await page.eval("document.getElementById('j-stop').click(); 1");
    ok(!errors.length, status + ': no script errors', errors);
    await page.close();
  }
});

// A stand-in engine of one thread whose step is one key: pos.done = keys done from the piece's start; shape:
// window.__shape. again() as gpu.js's: a pos of another shape walks all of it again; the search, as gpu.js's, starts
// at a resumed pos only of its own shape. window.__mode: 'half': the check keys of [start, half) then pos = half, then
// waits for Stop; 'idle': nothing until Stop; 'finish': the check keys from its start on, then ends. window.__nth(n):
// the mode of the n-th search instead
const ENG = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  window.__calls = []; window.__searches = []; window.__shape = 'A'; window.__mode = 'half'; window.__n = 0;
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    var eng = { K: 24, threads: 1, info: {}, failed: [], shape: function () { return window.__shape; },
      again: function (from, to, pos, k) { if (!pos) return true; var d = BigInt(k) - BigInt(from) - BigInt(pos.chunk); if (d < 0n) return false; return pos.shape !== window.__shape || d >= BigInt(pos.done); },
      selftest: async function () { window.__calls.push('test'); return true; },
      search: function (from, to, targets, onP, opts) {
        var n = ++window.__n, shape = window.__shape, mode = window.__nth ? window.__nth(n) : window.__mode, start = opts.resume && opts.resume.shape === shape ? BigInt(opts.resume.done) : 0n, size = to - from + 1n, half = size / 2n;
        window.__calls.push('search'); window.__searches.push({ shape: shape, mode: mode, start: String(start), resume: opts.resume || null });
        var stopped = false, r, h = { stop: function () { stopped = true; if (r) r(null); } };
        h.done = (async function () {
          while (!window.__keys && !stopped) await new Promise(function (x) { setTimeout(x, 50); });
          if (stopped) return null;
          var hit = function (lo, hi) { window.__keys.forEach(function (k) { k = BigInt(k); var d = k - from; if (d < lo || d >= hi) return; var i = targets.indexOf(window.BBSecp.hash160OfKey(k)); if (i > 0) opts.onHit(k, i); }); };
          if (mode === 'finish') { hit(start, size); onP({ checked: size, total: size, rate: 2e8, seconds: 1, pos: { chunk: '0', done: Number(size), shape: shape } }); return null; }
          if (mode === 'half') { hit(start, half); onP({ checked: half, total: size, rate: 2e8, seconds: 1, pos: { chunk: '0', done: Number(half), shape: shape } }); }
          return new Promise(function (x) { r = x; if (stopped) x(null); });
        })();
        return h;
      } };
    v.gpuQuiet = async function () { return eng; };
  } });
})();`;
const click = (page, id) => page.eval("document.getElementById('" + id + "').click(); 1");
const keptPos = (page) => page.eval("JSON.parse(localStorage.getItem('bb-pieces') || '[]').filter(function (k) { return !k.report; }).map(function (k) { return { lease: k.L.lease, pos: k.pos, checks: k.checks.length }; })");

scenario('the shape there and back with a Stop before the first progress between: the piece kept agrees with its check keys, and is credited', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, ADDR]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const L = await until(() => leases(st).filter((l) => l.status === 'open')[0], 30000);
  ok(!!L, 'a piece leased');
  if (!L) { await page.close(); return; }
  const size = 1n << BigInt(L.puzzle - 1), from = size + BigInt(L.chunk) * size;
  const checks = JSON.parse(L.checks).map((w) => from + BigInt('0x' + w)), firstHalf = checks.filter((k) => k - from < size / 2n).length;
  await page.eval(`window.__keys = ${JSON.stringify(checks.map((k) => '0x' + k.toString(16)))}; 1`);
  ok(await waitFor(page, "/Searching piece 1: 50%/.test(document.getElementById('r-log').innerText)", 10000), `run 1 (shape A) at 50%: ${firstHalf} of the ${checks.length} check keys in the first half`);
  await click(page, 'j-stop'); await sleep(400);
  let k = await keptPos(page);
  ok(k.length === 1 && k[0].pos.shape === 'A' && k[0].checks === firstHalf, 'Stop: kept at its pos with those check keys', k);
  // another shape (a tune on /bench, a start in a hidden tab with the default one), a Stop before any progress
  await page.eval("window.__shape = 'B'; window.__mode = 'idle'; window.__calls = []; 1");
  await click(page, 'j-start');
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), 'run 2 (shape B) started');
  const s2 = (await page.eval('window.__searches'))[1];
  ok(s2.resume && s2.resume.shape === 'B' && s2.resume.done === 0, 'the engine is asked to search from the chunk\'s start, in its own shape', s2.resume);
  await click(page, 'j-stop'); await sleep(400);
  k = await keptPos(page);
  ok(k.length === 1 && k[0].pos.done === 0 && k[0].checks === 0, 'Stop before its first progress: kept from its start, with no check key (it was the old pos with none of its keys)', k);
  // back to the first shape: the piece searched in full
  await page.eval("window.__shape = 'A'; window.__mode = 'finish'; window.__calls = []; 1");
  await click(page, 'j-start');
  const status = await until(() => { const l = leases(st).find((x) => x.id === L.id); return l && l.status !== 'open' ? l.status : null; }, 30000);
  eq(status, 'done', 'run 3 (shape A) searches it from its start: its report is credited (it was refused: 422, with a redo)');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// Pieces of 2^16 keys. Piece 1 ends at once with no check key (its report: 422, held back 2.5 s by the page's
// fetch); another tab's piece is kept too. when: 'stop': piece 2 at 50%, Stop before the 422 arrives; 'run': piece 2
// at 50% as it arrives; 'lease': piece 2 asked for and its lease held back 6 s by the page's fetch (the loop between
// pieces, no search under way). The checks wait for the page's log line of the 422, not a fixed time, which races it
const SLOWREPORT = `(function(){ var f = window.fetch; window.fetch = function (u, o) { var p = f.apply(this, arguments); if (String(u).indexOf('/api/pool/report') < 0) return p; return new Promise(function (a) { setTimeout(function () { a(p); }, 2500); }); }; })();`;
const SLOWLEASE = `(function(){ var f = window.fetch, n = 0; window.fetch = function (u, o) { var p = f.apply(this, arguments); if (String(u).indexOf('/api/pool/lease') < 0 || ++n < 2) return p; return new Promise(function (a) { setTimeout(function () { a(p); }, 6000); }); }; })();`;
const WHEN = { stop: 'arriving after a Stop', run: 'arriving while the search runs', lease: 'arriving while the next piece is asked for' };
for (const when of ['stop', 'run', 'lease']) scenario('a 422 for the piece before, ' + WHEN[when] + ': every kept piece searched again from its start, with no check key', async (b, st) => {
  const other = { L: { lease: 'ab'.repeat(16), puzzle: 20, address: PZ.address(20), targets: [PZ.hash160(20)], from: '0x' + (1n << 19n).toString(16), to: '0x' + ((1n << 19n) + 65535n).toString(16), keys: 65536, expires: Math.floor(Date.now() / 1000) + 3600 }, pos: { chunk: '0', done: 1000, shape: 'A' }, pct: 2, checks: ['0x' + ((1n << 19n) + 5n).toString(16)], addr: 'bc1qother' };
  const OTHER = `try { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('bb-pieces', ${JSON.stringify(JSON.stringify([other]))}); } } catch (_) {}`;
  const { page, errors } = await open(b, st, [ENG, SLOWREPORT].concat(when === 'lease' ? [SLOWLEASE] : [], [ADDR, OTHER, "window.__nth = function (n) { return n === 1 ? 'finish' : 'half'; };"]));
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval('window.__keys = []; 1'); // no check key is ever given: piece 1's report must fail
  await click(page, 'j-start');
  if (when === 'lease') ok(await waitFor(page, 'window.__searches.length === 1 && window.BBPool.running()', 15000) && !!(await until(() => leases(st).length === 2, 5000)), 'piece 1 ended (its report on its way), piece 2 asked for (its lease on its way)');
  else ok(await waitFor(page, "/Searching piece 2: 50%/.test(document.getElementById('r-log').innerText)", 15000), 'piece 1 ended (its report on its way), piece 2 at 50%');
  if (when === 'stop') await click(page, 'j-stop');
  ok(!!(await until(() => leases(st).find((l) => l.status === 'failed'), 15000)), 'the report of piece 1 is refused (422)');
  ok(await waitFor(page, "/✗ Report of piece 1/.test(document.getElementById('r-log').innerText)", 10000), '... and the page has the answer');
  if (when === 'lease') eq(await page.eval('window.__searches.length'), 1, '... before piece 2 is searched (its lease still on its way)');
  if (when === 'run') {
    ok(await waitFor(page, 'window.__searches.length >= 3', 10000), 'running: piece 2 stopped and searched again');
    const ss = await page.eval('window.__searches.map(function (s) { return s.resume && s.resume.done; })');
    ok(ss[2] === 0, '... from its start', ss);
  }
  const k = await keptPos(page), mine = k.filter((x) => x.lease !== other.L.lease), theirs = k.filter((x) => x.lease === other.L.lease);
  if (when === 'stop') ok(mine.length === 1 && mine[0].pos.done === 0 && mine[0].checks === 0, 'the piece kept by the Stop: from its start, no check key (it stayed at its pos with its keys)', mine);
  ok(theirs.length === 1 && theirs[0].pos.done === 0 && theirs[0].checks === 0, 'another tab\'s kept piece too (the same card searched it)', theirs);
  if (when !== 'stop') await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '16' });

scenario('closing the tab with a piece kept gives back the piece asked for ahead (not yet searched), not the kept one', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, ADDR]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await page.eval('window.__keys = []; 1');
  await click(page, 'j-start');
  // at 50% the next piece is asked for
  const two = await until(() => { const l = leases(st).filter((x) => x.status === 'open'); return l.length === 2 ? l : null; }, 15000);
  ok(!!two, 'searching piece 1 at 50%, piece 2 asked for ahead');
  if (!two) { await page.close(); return; }
  await sleep(300);
  const kept0 = leases(st)[0];
  await page.go('about:blank');
  await sleep(2000);
  const after = leases(st);
  eq(after.find((l) => l.id === kept0.id).status, 'open', 'the piece searched is kept (open: the next visit continues it)');
  eq(after.find((l) => l.id !== kept0.id).status, 'released', 'the piece asked for ahead is given back (it waited out its lease)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '16' });

// Piece 1 searched to its end with all its check keys (piece 2 then waits for a Stop); its first report
// gets window.__first(f, u, o) instead of the API's answer: a proxy's HTML 404 (the request never reached the API), or
// the API's own answer lost on the way back (it credited the piece, the page sees no network). Either way the page
// sends it again and the piece is credited, with no "✗ Report"
const FIRSTREPORT = `(function(){ var f = window.fetch, n = 0; window.fetch = function (u, o) { if (String(u).indexOf('/api/pool/report') >= 0 && !n++) return window.__first(f, u, o); return f.apply(this, arguments); }; })();`;
const FIRST = {
  'a proxy\'s HTML 404 for a report is no answer: the report is sent again and credited, not thrown away':
    "window.__first = function () { return Promise.resolve(new Response('<html><body><h1>404 Not Found</h1><hr>nginx</body></html>', { status: 404, headers: { 'content-type': 'text/html' } })); };",
  'a report credited whose answer was lost: the one sent again (409 "this lease is done") is a success, not "✗ Report"':
    "window.__first = function (f, u, o) { return f(u, o).then(function () { throw new TypeError('Failed to fetch'); }); };",
};
for (const [name, first] of Object.entries(FIRST)) scenario(name, async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, FIRSTREPORT, ADDR, "window.__nth = function (n) { return n === 1 ? 'finish' : 'idle'; };", first]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const L = await until(() => leases(st).filter((l) => l.status === 'open')[0], 30000);
  ok(!!L, 'a piece leased');
  if (!L) { await page.close(); return; }
  const size = 1n << BigInt(L.puzzle - 1), from = size + BigInt(L.chunk) * size;
  await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; 1`);
  ok(await waitFor(page, "/Piece 1 done/.test(document.getElementById('r-log').innerText) || /✗ Report/.test(document.getElementById('r-log').innerText)", 30000), 'the report of piece 1 answered');
  const t = await logText(page);
  ok(/Piece 1 done.*credited/.test(t) && !/✗ Report/.test(t), 'the log says piece 1 is credited: ' + t.split('\n').filter((l) => /Piece 1|Report/.test(l)).join(' | '));
  eq(leases(st).find((l) => l.id === L.id).status, 'done', 'the server credited it');
  ok(!(await kept(page)).some((k) => k.L.lease === L.id), 'nothing of it left in bb-pieces');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// Piece 1's first report gets no answer (no network) while its pings got through: the piece is kept in bb-pieces at
// once with L.unreached, so its report is sent up to the server's outage bound (its end + 10 + 30 minutes); kept only
// at the next try 5 s later, a tab closed meanwhile would keep it only up to its end + 10 minutes
scenario('a report with no answer is kept in bb-pieces at once with the outage bound (unreached), not at its next try', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, FIRSTREPORT, ADDR, "window.__nth = function (n) { return n === 1 ? 'finish' : 'idle'; };",
    "window.__first = function () { return Promise.reject(new TypeError('Failed to fetch')); };"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const L = await until(() => leases(st).filter((l) => l.status === 'open')[0], 30000);
  ok(!!L, 'a piece leased');
  if (!L) { await page.close(); return; }
  const size = 1n << BigInt(L.puzzle - 1), from = size + BigInt(L.chunk) * size;
  await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; 1`);
  ok(await waitFor(page, "/Report of piece 1: .*sent again shortly/.test(document.getElementById('r-log').innerText)", 30000), 'its first report gets no answer ("sent again shortly")');
  const k = (await kept(page)).find((x) => x.L.lease === L.id);
  ok(!!k && !!k.report && k.L.unreached === true, '... kept in bb-pieces at once with the outage bound (L.unreached: it came only with the next try, 5 s later)', k && { unreached: k.L.unreached, report: !!k.report });
  ok(await waitFor(page, "/Piece 1 done.*credited/.test(document.getElementById('r-log').innerText)", 30000), 'sent again: credited');
  ok(!(await kept(page)).some((x) => x.L.lease === L.id), '... nothing of it left in bb-pieces');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// The lease's refusals as the API gives them (its JSON): window.__lease { status, error } answers every lease, the
// requests counted in window.__leases (with the slots each named), window.__lease.html: nginx's own 429 page. A 429
// "too many requests" (the API's leases a minute, or nginx's zone: a refusal counts toward neither) is waited out
// 10-15 s at random (no lease asked again meanwhile, no tight loop), "too many pieces open" 30 s (a 426: its own
// scenario below)
const LEASEANS = `(function(){ var f = window.fetch; window.__leases = []; window.fetch = function (u, o) { if (String(u).indexOf('/api/pool/lease') < 0 || !window.__lease) return f.apply(this, arguments); window.__leases.push(JSON.parse(o.body).slots); return Promise.resolve(window.__lease.html ? new Response('<html><body><h1>429 Too Many Requests</h1></body></html>', { status: 429, headers: { 'content-type': 'text/html' } }) : new Response(JSON.stringify({ error: window.__lease.error }), { status: window.__lease.status, headers: { 'content-type': 'application/json' } })); }; })();`;
scenario('the lease refused: a 429 is waited out 10-15 s (no tight loop), too many open 30 s; the page names 256 slots', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, LEASEANS, ADDR, "window.__lease = { status: 429, error: 'too many requests, please slow down' };"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const WAIT = "(/Trying again in (\\d+) s/.exec(document.getElementById('r-log').innerText) || [])[1]";
  ok(await waitFor(page, WAIT, 10000), '429: the page waits');
  const s1 = Number(await page.eval(WAIT));
  ok(s1 >= 10 && s1 <= 15, '... 10-15 s (it was 30 s): ' + s1 + ' s');
  await sleep(3000);
  const n = await page.eval('window.__leases');
  ok(n.length === 1 && n[0] === 256 && (await page.eval('window.BBPool.running()')), '... asking nothing meanwhile (one lease request, slots 256), still on', n);
  ok(await waitFor(page, 'window.__leases.length === 2', 15000), '... then asked again, within 15 s');
  // the wait's loop sees the Stop within a second
  await click(page, 'j-stop'); await sleep(1500);
  // nginx's own 429 (not the API's JSON): the same short wait
  await page.eval("window.__lease = { html: true }; window.__leases = []; 1");
  await click(page, 'j-start');
  ok(await waitFor(page, WAIT, 10000), 'nginx\'s 429 page: the page waits');
  const s2 = Number(await page.eval(WAIT));
  ok(s2 >= 10 && s2 <= 15 && (await page.eval('window.__leases.length')) === 1 && (await page.eval('window.BBPool.running()')), '... 10-15 s too: ' + s2 + ' s, asked once, still on');
  await click(page, 'j-stop'); await sleep(1500);
  // too many pieces open: they close only as pieces are finished or go back, so 30 s
  await page.eval("window.__lease = { status: 429, error: 'too many pieces open at once. Finish or release one first' }; window.__leases = []; 1");
  await click(page, 'j-start');
  ok(await waitFor(page, "/Trying again in 30 s/.test(document.getElementById('r-log').innerText)", 10000), 'too many pieces open: the page waits 30 s as before');
  ok((await page.eval('window.__leases.length')) === 1 && (await page.eval('window.BBPool.running()')), '... asked once, still on');
  await click(page, 'j-stop'); await sleep(300);
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// 426 (the page's engine older than the pool's): the page loads the new one itself and searches on; a second 426
// within 10 minutes (the new page still old: a cache) stops it and asks for a reload. GEN counts the page's loads
const GEN = `(function(){ try { var g = Number(sessionStorage.getItem('__gen') || 0) + 1; sessionStorage.setItem('__gen', String(g)); window.__gen = g; } catch (_) {} })();`;
scenario('426: the page loads itself again and searches on; a second 426 within 10 minutes stops it and asks for a reload', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, LEASEANS, ADDR, GEN, "window.__lease = { status: 426, error: 'this page is out of date: reload it to go on searching' };"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__gen === 2 && !!window.BBPool', 15000), 'the first 426: the page loaded itself again');
  ok(await waitFor(page, "/✗ this page is out of date: reload it/.test(document.getElementById('r-log').innerText) && !window.BBPool.running()", 15000), '... it searched on by itself, and the second 426 stopped it, saying to reload');
  await sleep(1500);
  ok((await page.eval('window.__gen')) === 2 && (await page.eval('window.__leases.length')) === 1, '... no third load, no lease asked again', await page.eval('[window.__gen, window.__leases.length]'));
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// The front (nginx, Cloudflare) down for 25 minutes with the API up, as the API's own clock (tests/clock.js) and the
// page's (window.__shift) see it. 12 other pages from 4 networks ping straight to the API every second until then (the
// outage rule needs at least 10 pages from 3 networks); the page's piece is finished during it and its report cannot
// get through. The page keeps the report and sends it until the server's bound: past its end + 10 minutes, as the
// server holds the lease 30 minutes more
const SHIFT = `(function(){ var d = Date.now; window.__shift = 0; Date.now = function () { return d.call(Date) + window.__shift; }; })();`;
const DOWN = `(function(){ var f = window.fetch; window.__down = false; window.__rtries = 0; window.fetch = function (u) { if (String(u).indexOf('/api/pool/report') >= 0) window.__rtries++; if (window.__down && String(u).indexOf('/api/') >= 0) return Promise.reject(new TypeError('Failed to fetch')); return f.apply(this, arguments); }; })();`;
// progress every 200 ms at a quarter of the piece until window.__fin, then the check keys (window.__keys) and its end
const FIN = `window.__search = function (from, to, targets, onP, opts) {
  var stopped = false, h = { stop: function () { stopped = true; } }, size = to - from + 1n;
  h.done = (async function () {
    while (!stopped && !window.__fin) { await new Promise(function (r) { setTimeout(r, 200); }); onP({ checked: size / 4n, total: size, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 1, shape: '24/1/1' } }); }
    if (stopped) return null;
    window.__fin = false;
    window.__keys.forEach(function (k) { k = BigInt(k); var i = targets.indexOf(window.BBSecp.hash160OfKey(k)); if (i > 0 && k >= from && k <= to) opts.onHit(k, i); });
    onP({ checked: size, total: size, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 1, shape: '24/1/1' } });
    return null;
  })();
  return h;
};`;
scenario('the front unreachable 25 minutes, then back: the finished piece\'s report is kept and sent until the server\'s bound, and credited', async (b, st) => {
  const call = (p, body, ip) => fetch(`http://127.0.0.1:${st.apiPort}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  const others = [];
  for (let i = 0; i < 12; i++) { const ip = '192.0.2.' + (1 + (i % 4)), [c, L] = await call('/api/pool/lease', { addr: p2wpkh(3000 + i), slots: 256 }, ip); if (c === 200) others.push({ id: L.lease, ip }); }
  eq(others.length, 12, '12 other pages from 4 networks hold a piece each');
  let pinging = true;
  const pinger = setInterval(() => { if (pinging) for (const o of others) call('/api/pool/ping', { lease: o.id, rate: 1e9 }, o.ip).catch(() => {}); }, 1000);
  try {
    const { page, errors } = await open(b, st, [SHIFT, DOWN, STUB, ADDR, FIN]);
    await page.go(st.base + '/pool/' + FINDER);
    ok(await ready(page), 'the searcher page is ready');
    await click(page, 'j-start');
    const ids = new Set(others.map((o) => o.id)), pinged = (id) => db(st, (d) => d.prepare('SELECT pinged FROM leases WHERE id = ?').get(id).pinged);
    const L = await until(() => leases(st).find((l) => l.status === 'open' && !ids.has(l.id)), 15000);
    ok(!!L && !!(await until(() => pinged(L.id) === 2, 15000)), 'the page searches its piece and pings it');
    if (!L) { await page.close(); return; }
    await sleep(5500); // and once more: its end is 10 minutes from that ping
    await page.eval('window.__down = true; 1'); pinging = false;
    await sleep(3000);
    const step = 1n << 12n, from = (1n << 19n) + BigInt(L.chunk) * step;
    await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; window.__fin = true; 1`);
    ok(await waitFor(page, "/Report of piece 1: .*sent again shortly/.test(document.getElementById('r-log').innerText)", 15000), 'the front down: the piece is finished, its report does not get through ("sent again shortly")');
    // 25 minutes later, for the API and the page
    const n0 = await page.eval('window.__rtries');
    st.clock(25 * 60000); await page.eval('window.__shift = ' + 25 * 60000 + '; 1');
    ok(!!(await until(() => /no ping from \d+ searching pages since/.test(st.log.join('')), 15000)), 'the API sees no page for 25 minutes: an outage in front of it (the lease is held)');
    ok(await waitFor(page, 'window.__rtries > ' + n0, 30000), 'the page tries its report again, 25 minutes after its last ping (past its end + 10 minutes)');
    await sleep(500);
    const t1 = await logText(page);
    ok(!/✗ Report/.test(t1) && (await kept(page)).some((k) => k.L.lease === L.id && k.report), '... and keeps it, the report kept in bb-pieces (it dropped it: "✗ Report of piece 1")', t1.split('\n').filter((l) => /Report/.test(l)));
    // the front is back
    await page.eval('window.__down = false; 1');
    ok(await waitFor(page, "/Piece 1 done.*credited/.test(document.getElementById('r-log').innerText)", 90000), 'the front back: the report gets through, piece 1 credited');
    eq(leases(st).find((l) => l.id === L.id).status, 'done', '... the server credited it');
    ok(!(await kept(page)).some((k) => k.L.lease === L.id), '... nothing of it left in bb-pieces');
    await click(page, 'j-stop');
    ok(!errors.length, 'no script errors', errors);
    await page.close();
  } finally { clearInterval(pinger); }
}, { POOL_CHUNK_BITS: '12', POOL_LEASE_MINUTES: '10', POOL_SWEEP_MS: '2000', POOL_PING_S: '5' }, ['--require', require('path').join(__dirname, 'clock.js')]);

// progress every 20 ms, 20 s of search time each (pauses not counted: x.seconds), at window.__rate(seconds) keys/s;
// #20's piece is 2^19 keys, held at most 6 hours: it needs 24.3 keys/s, refused under 80% of that (19.4)
const SLOW = `window.__search = function (from, to, targets, onP) {
  var stopped = false, r, h = { stop: function () { stopped = true; } }, sec = 0, checked = 0;
  h.done = (async function () {
    while (!stopped && checked < 2 ** 19 - 1) { await new Promise(function (r) { setTimeout(r, 20); }); sec += 20; checked = Math.min(2 ** 19 - 1, checked + 20 * window.__rate(sec)); onP({ checked: BigInt(Math.floor(checked)), total: to - from + 1n, rate: checked / sec, seconds: sec, pos: { chunk: '0', done: 1, shape: '24/1/1' } }); }
    return null;
  })();
  return h;
};`;
for (const [name, rate, refused] of [['10 keys/s', 'function () { return 10; }', true], ['22 keys/s (near the line)', 'function () { return 22; }', false], ['one slow minute in four (1 key/s), else 30', 'function (s) { return s % 240 < 60 ? 1 : 30; }', false]]) {
  scenario('a card too slow to finish a piece while the pool holds it stops and says why, not one near the line or slow for a minute: ' + name, async (b, st) => {
    const { page, errors } = await open(b, st, [STUB, ADDR, SLOW, 'window.__rate = ' + rate + ';']);
    await page.go(st.base + '/pool/' + FINDER);
    ok(await ready(page), name + ': the searcher page is ready');
    const before = leases(st).length;
    await page.eval("document.getElementById('j-start').click(); 1");
    // 30 minutes of search time
    await sleep(2500);
    const x = await startState(page), L = leases(st).slice(before), running = await page.eval('window.BBPool.running()');
    if (refused) {
      ok(!running && x.off && /would never be finished/.test(x.title), name + ': stopped, Start off and says why: ' + x.title.slice(0, 160));
      ok(L.length === 1 && L[0].status === 'released' && !(await kept(page)).length, name + ': the piece is given back to the pool, not kept', L);
    } else {
      ok(running && L.length >= 1 && L.every((l) => l.status === 'open' || l.status === 'done'), name + ': still searching', { running, L });
      await page.eval("document.getElementById('j-stop').click(); 1");
    }
    ok(!errors.length, name + ': no script errors', errors);
    await page.close();
  });
}

// At the cap: a lease at its cap (4 x its length: 4 minutes here) held past its end by an outage in front of the API.
// The ping's answer after it carries the end the outage moved on (and the hold left), so the page does not take the
// old end + 10 minutes, long past, as its deadline and drop the piece: it searches on and is credited. 12 other pages
// from 4 networks (the outage rule needs 10 pages from 3 networks)
const PINGS = `(function(){ var f = window.fetch; window.__ptries = 0; window.__pok = 0; window.fetch = function (u) { var p = f.apply(this, arguments); if (String(u).indexOf('/api/pool/ping') >= 0) { window.__ptries++; p.then(function (r) { if (r.ok) window.__pok++; }, function () {}); } return p; }; })();`;
scenario('at its cap: a lease held past its end by an outage is still the page\'s after its first ping (the answer says its new end), and credited', async (b, st) => {
  const call = (p, body, ip) => fetch(`http://127.0.0.1:${st.apiPort}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  const others = [];
  for (let i = 0; i < 12; i++) { const ip = '192.0.2.' + (1 + (i % 4)), [c, L] = await call('/api/pool/lease', { addr: p2wpkh(3100 + i), slots: 256 }, ip); if (c === 200) others.push({ id: L.lease, ip }); }
  eq(others.length, 12, '12 other pages from 4 networks hold a piece each');
  let pinging = true;
  const pinger = setInterval(() => { if (pinging) for (const o of others) call('/api/pool/ping', { lease: o.id, rate: 1e9 }, o.ip).catch(() => {}); }, 1000);
  try {
    const { page, errors } = await open(b, st, [SHIFT, DOWN, PINGS, STUB, ADDR, FIN]);
    await page.go(st.base + '/pool/' + FINDER);
    ok(await ready(page), 'the searcher page is ready');
    await click(page, 'j-start');
    const ids = new Set(others.map((o) => o.id)), row = (id) => db(st, (d) => d.prepare('SELECT * FROM leases WHERE id = ?').get(id));
    const L = await until(() => leases(st).find((l) => l.status === 'open' && !ids.has(l.id)), 15000);
    ok(!!L && !!(await until(() => { const r = row(L.id); return r.pinged === 2 && r.expires === r.issued + 240; }, 15000)), 'the page searches its piece; its first ping takes it to its cap (4 minutes)');
    if (!L) { await page.close(); return; }
    await page.eval('window.__down = true; 1'); pinging = false;
    const n0 = await page.eval('window.__ptries');
    ok(await waitFor(page, 'window.__ptries > ' + n0, 15000), 'the front down: the page\'s ping gets no answer');
    // 20 minutes later, for the API and the page: past the lease's end and grace (14 minutes from its last ping)
    st.clock(20 * 60000); await page.eval('window.__shift = ' + 20 * 60000 + '; 1');
    ok(!!(await until(() => /no ping from \d+ searching pages since|no sweep for \d+ s/.test(st.log.join('')), 15000)), 'the API hears nobody for 20 minutes: the lease is held');
    const ok0 = await page.eval('window.__pok');
    await page.eval('window.__down = false; 1');
    ok(await waitFor(page, 'window.__pok > ' + ok0, 70000), 'the front back: the page\'s ping is answered 200');
    await sleep(1500);
    const r = row(L.id), t1 = await logText(page);
    ok(r.status === 'open' && r.held > 0 && (await page.eval('window.BBPool.running()')) && !/✗ Piece 1/.test(t1), '... and it searches on: the answer gave the end the outage moved on (' + r.held + ' s past its cap; with no end the page dropped the piece: "no longer yours")', { status: r.status, held: r.held, log: t1.split('\n').filter((l) => /Piece 1/.test(l)) });
    const step = 1n << 12n, from = (1n << 19n) + BigInt(L.chunk) * step;
    await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; window.__fin = true; 1`);
    ok(await waitFor(page, "/Piece 1 done.*credited/.test(document.getElementById('r-log').innerText)", 30000), 'its report: piece 1 credited (it was 410 "the lease expired")');
    eq(row(L.id).status, 'done', '... the server credited it');
    await click(page, 'j-stop');
    ok(!errors.length, 'no script errors', errors);
    await page.close();
  } finally { clearInterval(pinger); }
}, { POOL_CHUNK_BITS: '12', POOL_LEASE_MINUTES: '1', POOL_SWEEP_MS: '2000', POOL_PING_S: '5' }, ['--require', require('path').join(__dirname, 'clock.js')]);

// The search goes on while another page of the site is shown (nav.js swaps the page); when it ends there (here the
// API's refusal of the next lease for good, a 400), "a GPU search runs" (bb-gpu-busy on <html>: nothing animates, the home page's lucky key draws
// nothing) must be cleared too, not only by the pool page's own paint
const LEASE426 = `(function(){ var f = window.fetch; window.fetch = function (u) { if (window.__l426 && String(u).indexOf('/api/pool/lease') >= 0) return Promise.resolve(new Response(JSON.stringify({ error: 'not a Bitcoin mainnet address' }), { status: 400, headers: { 'content-type': 'application/json' } })); return f.apply(this, arguments); }; })();`;
scenario('a search that ends while another page of the site is shown leaves nothing "busy": the home page\'s lucky key draws again', async (b, st) => {
  const { page, errors } = await open(b, st, [STUB, ADDR, FIN, LEASE426]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const L = await until(() => leases(st).find((l) => l.status === 'open'), 15000);
  ok(!!L, 'a piece leased and searched');
  if (!L) { await page.close(); return; }
  const busy = "document.documentElement.classList.contains('bb-gpu-busy')";
  await page.eval("window.BBNav.go('/'); 1");
  ok(await waitFor(page, "location.pathname === '/' && !document.getElementById('j-start') && window.BBPool.running() && " + busy, 15000), 'the home page shown, the search going on: busy');
  const step = 1n << 12n, from = (1n << 19n) + BigInt(L.chunk) * step;
  await page.eval(`window.__l426 = true; window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; window.__fin = true; 1`);
  ok(await waitFor(page, '!window.BBPool.running()', 30000), 'the piece done, the next lease refused for good (400): the search ends, on the home page');
  ok(!(await page.eval(busy)), '... and the page is no longer "busy" (it stayed so: the lucky key stood still until a reload)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '12' });

// The page's side of nginx's read zone: its own numbers (/api/pool/me) answered 429 are asked again 10-15 s later,
// not left as dashes until the next piece is credited
const ME429 = `(function(){ var f = window.fetch; window.__me = 0; window.fetch = function (u) { if (new URL(String(u), location.href).pathname === '/api/pool/me') { window.__me++; if (window.__me === 1) return Promise.resolve(new Response('<html><body><h1>429 Too Many Requests</h1></body></html>', { status: 429, headers: { 'content-type': 'text/html' } })); } return f.apply(this, arguments); }; })();`;
scenario('the searcher\'s own numbers answered 429 (nginx\'s zone): asked again in 10-15 s, not dashes until the next piece', async (b, st) => {
  const { page, errors } = await open(b, st, [STUB, ADDR, ME429]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  ok(await waitFor(page, 'window.__me === 1', 10000), 'its numbers asked for: 429');
  await sleep(2000);
  ok((await page.eval("document.getElementById('m-rank').textContent")) !== '–' && (await page.eval('window.__me')) === 1, '... no dashes, not asked again at once');
  ok(await waitFor(page, "window.__me === 2 && document.getElementById('m-rank').textContent === 'not yet'", 18000), '... asked again within 15 s: the tiles filled ("not yet" ranked)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// Report answered 410 "the lease expired" (its end and grace passed, the outage rule's hold too): the page says the
// server's words, drops the report (not sent again, nothing left in bb-pieces) and goes on with the next piece
scenario('a report answered 410 "the lease expired": the server\'s words in the log, the report dropped, the next piece', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, FIRSTREPORT, ADDR, "window.__nth = function (n) { return n === 1 ? 'finish' : 'idle'; };",
    "window.__first = function () { return Promise.resolve(new Response(JSON.stringify({ error: 'the lease expired' }), { status: 410, headers: { 'content-type': 'application/json' } })); };"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const L = await until(() => leases(st).filter((l) => l.status === 'open')[0], 30000);
  ok(!!L, 'a piece leased');
  if (!L) { await page.close(); return; }
  const size = 1n << 12n, from = (1n << 19n) + BigInt(L.chunk) * size;
  await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; 1`);
  ok(await waitFor(page, "/✗ Report of piece 1: the lease expired/.test(document.getElementById('r-log').innerText)", 30000), 'the log: "✗ Report of piece 1: the lease expired"');
  await sleep(1500);
  ok(!(await kept(page)).some((k) => k.L.lease === L.id) && (await page.eval('window.__searches.length')) === 2 && (await page.eval('window.BBPool.running()')), '... nothing of it kept, the next piece searched');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '12' });

// The server is not trusted with the target: a lease whose address or first target is not the built-in puzzle's
// stops the search, said in the log (the piece not searched)
const BADLEASE = `(function(){ var f = window.fetch; window.fetch = function (u) { var p = f.apply(this, arguments); if (!window.__bad || String(u).indexOf('/api/pool/lease') < 0) return p; return p.then(function (r) { return r.json().then(function (L) { if (window.__bad === 'target') L.targets[0] = '00'.repeat(20); else L.address = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH'; return new Response(JSON.stringify(L), { status: r.status, headers: { 'content-type': 'application/json' } }); }); }); }; })();`;
scenario('a lease for another address than the puzzle\'s own, or with another first target: the search stops, said in the log', async (b, st) => {
  const { page, errors } = await open(b, st, [STUB, ADDR, FIN, BADLEASE]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  for (const bad of ['target', 'address']) {
    const n0 = await page.eval('window.__searches.length');
    await page.eval(`window.__bad = '${bad}'; document.getElementById('j-start').click(); 1`);
    ok(await waitFor(page, "!window.BBPool.running() && /that is not puzzle #20’s\\. Stopped/.test(document.getElementById('r-log').innerText)", 15000), bad + ' changed: stopped, "an address that is not puzzle #20’s"');
    eq(await page.eval('window.__searches.length'), n0, '... nothing searched');
    await page.eval("document.getElementById('r-log').textContent = ''; 1");
  }
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// bb-autorun: a full page load in the middle of a search (a reload, a link nav.js could not keep) continues the kept
// piece by itself, no click
scenario('a full load of the page mid-search continues the kept piece by itself (bb-autorun)', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, ADDR, "window.__mode = 'half'; window.__keys = [];"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, "window.__searches.length === 1 && window.BBPool.running()", 15000), 'searching, half its piece walked');
  await sleep(500);
  const before = leases(st);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'loaded again');
  ok(await waitFor(page, "window.BBPool.running() && window.__searches.length === 1 && !!window.__searches[0].resume && /This tab was searching: the search goes on/.test(document.getElementById('r-log').innerText)", 15000), '... it searches again by itself, from where it was ("This tab was searching: the search goes on.")');
  eq(leases(st).length, before.length, '... the same piece (no new lease)');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// A tab hidden while it searches tells the server the piece is kept (an idle ping: not swept as silent), and pings at
// once (rate 0) when it is shown again
const VIS = `(function(){
  var hid = false;
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: function () { return hid; } });
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: function () { return hid ? 'hidden' : 'visible'; } });
  window.__setHidden = function (h) { hid = h; document.dispatchEvent(new Event('visibilitychange')); };
  var f = window.fetch; window.__pings = [];
  window.fetch = function (u, o) { if (String(u).indexOf('/api/pool/ping') >= 0) window.__pings.push(JSON.parse(o.body)); return f.apply(this, arguments); };
})();`;
scenario('a tab hidden mid-search pings "idle" (its piece kept, not swept as silent), and at once (rate 0) when shown again', async (b, st) => {
  const { page, errors } = await open(b, st, [VIS, STUB, ADDR, FIN]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__pings.some(function (p) { return p.rate > 0 && !p.idle; })', 15000), 'searching, pinging with its speed');
  await page.eval('window.__pings = []; window.__setHidden(true); 1');
  ok(await waitFor(page, 'window.__pings.length === 1 && window.__pings[0].idle === true', 5000), 'hidden: an idle ping at once', await page.eval('window.__pings'));
  ok(/Paused: the tab is hidden/.test(await logText(page)), '... "Paused: the tab is hidden" in the log');
  await sleep(1000);
  await page.eval('window.__pings = []; window.__setHidden(false); 1');
  ok(await waitFor(page, 'window.__pings.length >= 1 && window.__pings[0].rate === 0 && !window.__pings[0].idle', 5000), 'shown again: a ping at once with rate 0 (searching again, not idle)', await page.eval('window.__pings'));
  ok(/Resumed after/.test(await logText(page)), '... "Resumed after …" in the log');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// A kept piece within 2 minutes of its end is given back at Start, a fresh one searched instead
scenario('a kept piece within 2 minutes of its end goes back to the pool at Start, a fresh one is searched', async (b, st) => {
  const call = (p, body) => fetch(`http://127.0.0.1:${st.apiPort}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  const [c, K] = await call('/api/pool/lease', { addr: FINDER, slots: 256 });
  eq(c, 200, 'a piece leased for this address (as a page before did)');
  const kept0 = JSON.stringify([{ L: Object.assign({}, K, { expires: Math.floor(Date.now() / 1000) + 60 }), pos: { chunk: '0', done: 1, shape: '24/1/1' }, pct: 10, checks: [], addr: FINDER }]);
  const { page, errors } = await open(b, st, [STUB, ADDR, FIN, `try { if (!sessionStorage.getItem('x')) { localStorage.setItem('bb-pieces', ${JSON.stringify(kept0)}); sessionStorage.setItem('x', '1'); } } catch (_) {}`]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready, the piece kept with a minute left (as this page sees it)');
  await click(page, 'j-start');
  ok(!!(await until(() => { const l = leases(st); return l.find((x) => x.id === K.lease).status === 'released' && l.some((x) => x.id !== K.lease && x.status === 'open'); }, 15000)), 'Start: it is given back, a fresh piece leased', leases(st).map((l) => l.status));
  ok(await waitFor(page, 'window.__searches.length === 1 && !window.__searches[0].resume', 5000) && !(await kept(page)).some((k) => k.L.lease === K.lease), '... and searched from its start; nothing of the old one kept');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_CHUNK_BITS: '12' });

// The piece asked for ahead (at half the current one) is dropped when it has less than 10 minutes left by the time
// it would be searched (a long pause): back to the pool, a fresh one asked. Leases of 9 minutes: always so here
scenario('the piece asked for ahead with under 10 minutes left is given back, a fresh one searched', async (b, st) => {
  // FIN at 60% of the piece: the next one is asked for (at half) and leased before the piece ends
  const FIN60 = FIN.replace('onP({ checked: size / 4n', 'onP({ checked: size * 3n / 5n');
  const { page, errors } = await open(b, st, [STUB, ADDR, FIN60]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  const two = await until(() => { const l = leases(st); return l.length === 2 ? l : null; }, 30000);
  ok(!!two, 'piece 1 searched past half: the next one asked for ahead and leased (9 minutes left)');
  if (!two) { await page.close(); return; }
  const L = two[0], size = 1n << 12n, from = (1n << 19n) + BigInt(L.chunk) * size;
  await page.eval(`window.__keys = ${JSON.stringify(JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16)))}; window.__fin = true; 1`);
  ok(await waitFor(page, "/Piece 1 done.*credited/.test(document.getElementById('r-log').innerText) && window.__searches.length === 2", 30000), 'piece 1 done and credited, a next one searched');
  const all = await until(() => { const l = leases(st); return l.length === 3 && l[1].status === 'released' ? l : null; }, 10000);
  ok(!!all && all[0].status === 'done' && all[2].status === 'open' && (await page.eval('window.__searches[1].from')) === String((1n << 19n) + BigInt(all[2].chunk) * size), 'the piece asked for ahead given back (under 10 minutes left), a fresh one leased and searched', leases(st).map((l) => l.status));
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}, { POOL_LEASE_MINUTES: '9', POOL_CHUNK_BITS: '12' });

// The card lost (a driver reset) mid-piece on the pool page: a fault counted, the search started again in 5 s on a
// fresh device (tested first), the piece continued from its place
const LOST = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  window.__calls = []; window.__searches = []; window.__lost = true;
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    var eng = { K: 24, threads: 1, info: {}, failed: [], shape: function () { return '24/1/1'; },
      lostReason: function () { return window.__lostNow ? 'a driver reset (test)' : null; },
      selftest: async function () { window.__calls.push('test'); return true; },
      search: function (from, to, targets, onP, opts) {
        window.__calls.push('search'); window.__searches.push({ resume: opts && opts.resume ? opts.resume : null });
        var first = window.__searches.length === 1, stopped = false, h = { stop: function () { stopped = true; } };
        h.done = (async function () {
          await new Promise(function (r) { setTimeout(r, 50); });
          onP({ checked: (to - from + 1n) / 4n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 7, shape: '24/1/1' } });
          if (first) { await new Promise(function (r) { setTimeout(r, 300); }); window.__lostNow = true; throw new Error('the device was lost'); }
          window.__lostNow = false;
          while (!stopped) await new Promise(function (r) { setTimeout(r, 100); });
          return null;
        })();
        return h;
      } };
    v.gpuQuiet = async function () { return eng; };
  } });
})();`;
scenario('the card lost mid-piece on the pool page: a fault counted, started again in 5 s, the piece continued from its place', async (b, st) => {
  const { page, errors } = await open(b, st, [LOST, ADDR]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, "/The graphics card was lost \\(a driver reset \\(test\\)\\): starting it again in 5 s/.test(document.getElementById('r-log').innerText)", 15000), 'the log: lost, starting again in 5 s');
  eq(await health(page), 1, '... a hard fault counted');
  ok(await waitFor(page, 'window.__searches.length === 2 && window.BBPool.running()', 10000), '... searching again within 5 s');
  const s2 = (await page.eval('window.__searches'))[1];
  ok(!!s2.resume && s2.resume.done === 7 && leases(st).length === 1, '... the same piece, from its place (pos done 7)', { s2, leases: leases(st).length });
  ok((await page.eval('window.__calls')).filter((c) => c === 'test').length >= 1, '... the card tested before it searched again');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// A searching tab loaded afresh on another page of the site (as nav.js's full load when a new release is out, or a
// reload there): nav.js loads the search's scripts there and pool.js goes on with its kept piece; after a Stop, a load
// starts nothing
scenario('a searching tab loaded afresh on another page (/learn) searches on there with its kept piece; after a Stop nothing starts', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, ADDR, "window.__mode = 'half'; window.__keys = [];"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__searches.length === 1 && window.BBPool.running()', 15000), 'searching, half its piece walked');
  await sleep(500);
  const before = leases(st).length;
  await page.go(st.base + '/learn');
  ok(await waitFor(page, '!!window.BBPool && window.BBPool.running() && window.__searches.length === 1 && !!window.__searches[0].resume', 20000), 'loaded afresh on /learn: the search goes on there by itself, from where it was');
  eq(leases(st).length, before, '... the same piece (no new lease)');
  ok(await waitFor(page, "document.querySelector('.top .cta-top').textContent === 'Searching'", 5000), '... the header says Searching');
  await page.eval("window.BBNav.go('/pool/" + FINDER + "'); 1");
  ok(await ready(page), 'an in-page move to the searcher page');
  await click(page, 'j-stop');
  await sleep(300);
  await page.go(st.base + '/learn');
  await sleep(2500);
  ok(!(await page.eval('!!window.BBPool && window.BBPool.running()')), 'after a Stop, a load of another page starts nothing');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// A duplicated tab copies sessionStorage (the search's token): it asks first, and the tab that still searches under it
// answers; once that tab is gone, a tab with the token goes on with its piece
scenario('a duplicated tab does not search beside the tab still searching; with that tab closed, it goes on with its piece', async (b, st) => {
  // one browser context (its storage, BroadcastChannel): a blank tab holds it, the others are tabs beside it
  const hold = await open(b, st, []);
  const a = await open(b, st, [ENG, ADDR, "window.__mode = 'half'; window.__keys = [];"], hold);
  await a.page.go(st.base + '/pool/' + FINDER);
  ok(await ready(a.page), 'the searcher page is ready');
  await click(a.page, 'j-start');
  ok(await waitFor(a.page, 'window.__searches.length === 1 && window.BBPool.running()', 15000), 'searching');
  const tok = await a.page.eval("sessionStorage.getItem('bb-autorun')");
  ok(/^[0-9a-f]{16}$/.test(tok || ''), 'the searching tab holds its token in sessionStorage', tok);
  const DUP = "window.__mode = 'half'; window.__keys = []; try { if (!sessionStorage.getItem('__dup')) { sessionStorage.setItem('__dup', '1'); sessionStorage.setItem('bb-autorun', '" + tok + "'); } } catch (_) {}";
  const c = await open(b, st, [ENG, ADDR, DUP], hold);
  await c.page.go(st.base + '/pool/' + FINDER);
  ok(await ready(c.page), 'the copy is ready');
  await sleep(2500);
  ok(!(await c.page.eval('window.BBPool.running()')) && (await c.page.eval("sessionStorage.getItem('bb-autorun')")) === null, 'the copy asked and the original answered: the copy does not search, and drops the token');
  ok(await a.page.eval('window.BBPool.running()'), '... the original searches on');
  await a.page.close();
  await sleep(500);
  const d = await open(b, st, [ENG, ADDR, DUP], hold);
  await d.page.go(st.base + '/pool/' + FINDER);
  ok(await waitFor(d.page, '!!window.BBPool && window.BBPool.running() && window.__searches.length === 1 && !!window.__searches[0].resume', 15000), 'the original closed: a tab with its token goes on with its kept piece');
  await click(d.page, 'j-stop');
  ok(!a.errors.length && !c.errors.length && !d.errors.length, 'no script errors', a.errors.concat(c.errors, d.errors));
  await hold.page.close();
});

// A new release served (/api/pool `release`, put in here; the page's own: window.BBVerTest): between two pieces with
// nobody using the page it loads itself again and searches on, once per release; with someone using it, it waits
const REL = (idle) => `(function(){ window.BBVerTest = 'sha-old'; window.BBIdleMs = ${idle}; window.BBReleaseAgeMs = 0; var f = window.fetch; window.fetch = function (u, o) {
  var p = f.apply(this, arguments);
  if (String(u).split('?')[0] !== '/api/pool') return p;
  return p.then(function (r) { return r.clone().json().then(function (j) { j.release = 'sha-new'; return new Response(JSON.stringify(j), { status: r.status, headers: { 'content-type': 'application/json' } }); }, function () { return r; }); });
}; })();`;
scenario('a new release: between two pieces, nobody using the page, it loads itself again and searches on, once per release', async (b, st) => {
  const { page, errors } = await open(b, st, [ENG, ADDR, GEN, REL(300), "window.__mode = 'half'; window.__keys = [];"]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  await sleep(1000);
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__gen === 2 && !!window.BBPool && window.BBPool.running()', 20000), 'the release named is another: the page loaded itself again before its first piece, and searches on');
  await sleep(2500);
  eq(await page.eval('window.__gen'), 2, '... once: the page that came back still says the old release (a cache), and is not loaded again');
  eq(await page.eval("sessionStorage.getItem('bb-release').split('|')[0]"), 'sha-new', '... the release it loaded is kept in sessionStorage (with when)');
  await click(page, 'j-stop');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});
scenario('a new release while someone uses the page (no minute without a click or key): it is not loaded under them', async (b, st) => {
  const u = await open(b, st, [ENG, ADDR, GEN, REL(600000), "window.__mode = 'half'; window.__keys = [];"]);
  await u.page.go(st.base + '/pool/' + FINDER);
  ok(await ready(u.page), 'the searcher page is ready, someone using it (no minute without a click yet)');
  await sleep(1000);
  await click(u.page, 'j-start');
  ok(await waitFor(u.page, 'window.BBPool.running() && window.__searches.length === 1', 15000), '... it searches', await u.page.eval("[window.__gen, document.visibilityState, window.__searches.length, document.getElementById('r-log').innerText.slice(-600)]"));
  await sleep(2500);
  eq(await u.page.eval('window.__gen'), 1, '... and is not loaded again under the user');
  await click(u.page, 'j-stop');
  ok(!u.errors.length, 'no script errors', u.errors);
  await u.page.close();
});

// "Start by itself when this page opens" (bb-auto): off by default; on, one's own page opened afresh starts the search;
// not while another tab of this browser searches
scenario('"Start by itself": off by default; on, one\'s own page opened afresh starts searching; not beside another searching tab', async (b, st) => {
  const S = [ENG, ADDR, "window.__mode = 'half'; window.__keys = [];"];
  // one browser context (one browser's storage): a blank tab holds it, the others are tabs beside it
  const hold = await open(b, st, []);
  const a = await open(b, st, S, hold);
  await a.page.go(st.base + '/pool/' + FINDER);
  ok(await ready(a.page), 'the searcher page is ready');
  await sleep(2000);
  ok(!(await a.page.eval('window.BBPool.running()')) && !(await a.page.eval("document.querySelector('input[data-auto]').checked")), 'off by default: nothing starts without a click, the box unticked');
  await a.page.eval("document.querySelector('input[data-auto]').click(); 1");
  eq(await a.page.eval("localStorage.getItem('bb-auto')"), '1', 'the box ticked: kept in this browser');
  await a.page.close();
  const c = await open(b, st, S, hold);
  await c.page.go(st.base + '/pool/' + FINDER);
  ok(await waitFor(c.page, "!!window.BBPool && window.BBPool.running() && /Starting by itself/.test(document.getElementById('r-log').innerText)", 15000), 'one\'s own page opened afresh: it starts by itself, and says so');
  ok(await c.page.eval("document.querySelector('input[data-auto]').checked"), '... the box shows ticked');
  const d = await open(b, st, S, hold);
  await d.page.go(st.base + '/pool/' + FINDER);
  ok(await ready(d.page), 'a second tab of one\'s own page');
  await sleep(5000);
  ok(!(await d.page.eval('window.BBPool.running()')) && /Another tab of this browser is searching already/.test(await logText(d.page)), '... another tab searches already: this one does not start by itself, and says why');
  await click(c.page, 'j-stop');
  await c.page.eval("localStorage.setItem('bb-auto', '0'); 1");
  ok(!a.errors.length && !c.errors.length && !d.errors.length, 'no script errors', a.errors.concat(c.errors, d.errors));
  await hold.page.close();
});

// The graphics card's load: Full by default; Eco and Quiet reach the search at once (gpu.js opts.load), kept in the
// browser, shown on the next visit
const LOADW = `window.__search = function (from, to, targets, onP, opts) {
  var stopped = false, h = { stop: function () { stopped = true; } };
  h.done = (async function () { while (!stopped) { window.__load = opts.load ? opts.load() : null; await new Promise(function (r) { setTimeout(r, 100); }); } return null; })();
  return h;
};`;
scenario('the graphics card\'s load: Full by default, Eco and Quiet reach the running search at once, kept for the next visit', async (b, st) => {
  const { page, errors } = await open(b, st, [STUB, ADDR, LOADW]);
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'the searcher page is ready');
  ok(await waitFor(page, "document.querySelector('#j-load button.on') && document.querySelector('#j-load button.on').textContent === 'Full'", 5000), 'Full is chosen by default');
  await click(page, 'j-start');
  ok(await waitFor(page, 'window.__load === 1', 15000), 'the search runs at load 1');
  await page.eval("document.querySelector('#j-load button[data-load=\"0.5\"]').click(); 1");
  ok(await waitFor(page, 'window.__load === 0.5', 3000), 'Eco pressed while searching: the search gets 0.5 at once');
  ok(/Graphics card load: Eco/.test(await logText(page)) && (await page.eval("document.querySelector('#j-load button.on').textContent")) === 'Eco', '... said in the log, the button lit');
  await page.eval("document.querySelector('#j-load button[data-load=\"0.25\"]').click(); 1");
  ok(await waitFor(page, 'window.__load === 0.25', 3000), 'Quiet: 0.25');
  await click(page, 'j-stop');
  await page.go(st.base + '/pool/' + FINDER);
  ok(await ready(page), 'loaded again');
  ok(await waitFor(page, "document.querySelector('#j-load button.on') && document.querySelector('#j-load button.on').textContent === 'Quiet'", 5000) && (await page.eval("localStorage.getItem('bb-load')")) === '0.25', '... Quiet is still chosen (bb-load)');
  await page.eval("localStorage.removeItem('bb-load'); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

(async () => {
  const b = await launch(GPU ? { flags: WEBGPU_CARD } : {});
  for (const sc of scenarios) {
    if (only && !sc.name.includes(only)) continue;
    console.log('\n' + sc.name);
    const st = await stack(sc.env, sc.args);
    try { await sc.fn(b, st); } catch (e) { ok(false, 'ran without throwing', e.stack); }
    await st.stop();
  }
  await b.close();
  done();
  process.exit(process.exitCode);
})();
