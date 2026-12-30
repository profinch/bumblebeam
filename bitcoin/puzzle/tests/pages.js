// The pages' own behaviour in headless Chromium against the real API (stack.js): a hidden tab asks the server nothing
// and holds no stream open, and is brought up to date when shown; the home page's table is not built again when its
// data did not change; /play's CPU lottery stays inside the puzzle's range; a finished piece whose report could not
// get through is kept and sent on the next visit.
// Run: node bitcoin/puzzle/tests/pages.js [scenario name filter]
'use strict';
const { launch, sleep } = require('./browser.js');
const { stack } = require('./stack.js');
const { outside } = require('./outside.js');
const { waitFor } = require('./finder.js');
const { FINDER, PZ, ok, eq, done } = require('./engine.js');

const only = process.argv[2] || '';
async function open(b, st, p, scripts) {
  const page = await b.page();
  const out = outside(page, []);
  await out.start();
  for (const s of scripts || []) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: s });
  const errors = [];
  page.on((m, x) => { if (m === 'Runtime.exceptionThrown') errors.push(x.exceptionDetails.exception ? x.exceptionDetails.exception.description : x.exceptionDetails.text); });
  if (p) await page.go(st.base + p);
  return { page, errors };
}

// A tab hidden and shown at will (document.hidden, visibilityState, the event); the API's requests and the event
// streams counted; intervals of 15 s or more run only by hand (__tick), so a test needs no minute to pass
const TAB = `(function(){
  var hid = false;
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: function () { return hid; } });
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: function () { return hid ? 'hidden' : 'visible'; } });
  window.__setHidden = function (h) { hid = h; document.dispatchEvent(new Event('visibilitychange')); };
  window.__api = []; var f = window.fetch;
  window.fetch = function (u) { if (/\\/api\\//.test(String(u))) window.__api.push(String(u).replace(/^https?:\\/\\/[^/]+/, '')); return f.apply(this, arguments); };
  var E = window.EventSource; window.__es = [];
  window.EventSource = function (u) { var e = new E(u); window.__es.push(e); return e; };
  window.EventSource.prototype = E.prototype;
  var si = window.setInterval, ci = window.clearInterval; window.__ticks = [];
  window.setInterval = function (fn, ms) { var id = si.apply(window, arguments.length && ms >= 15000 ? [function () {}, 1e9] : arguments); if (ms >= 15000) window.__ticks.push({ id: id, fn: fn }); return id; };
  window.clearInterval = function (id) { window.__ticks = window.__ticks.filter(function (t) { return t.id !== id; }); return ci(id); };
  window.__tick = function () { window.__ticks.slice().forEach(function (t) { t.fn(); }); return window.__ticks.length; };
  window.__open = function () { return window.__es.filter(function (e) { return e.readyState !== 2; }).length; };
})();`;

const scenarios = [];
function scenario(name, fn) { scenarios.push({ name, fn }); }

scenario('a hidden tab asks the server nothing and holds no stream open; shown again, it is brought up to date at once', async (b, st) => {
  for (const p of ['/', '/pool', '/puzzle/20']) {
    const { page, errors } = await open(b, st, p, [TAB]);
    ok(await waitFor(page, "window.__api.length > 0 && document.readyState === 'complete'", 15000), p + ': loaded');
    await sleep(1500);
    const streams = await page.eval('window.__open()');
    ok(p === '/puzzle/20' ? streams === 0 : streams === 1, p + ': ' + streams + ' live stream(s) open while it is seen');
    let n = await page.eval('window.__api.length');
    const timers = await page.eval('window.__tick()');
    await sleep(500);
    ok(timers > 0 && (await page.eval('window.__api.length')) > n, p + ': its ' + timers + ' timers ask the server while it is seen');
    await page.eval('window.__setHidden(true); 1');
    await sleep(300);
    n = await page.eval('window.__api.length');
    const left = await page.eval('window.__tick()');
    await sleep(1500);
    const asked = (await page.eval('window.__api.slice(' + n + ')'));
    ok(left === 0 && !asked.length && (await page.eval('window.__open()')) === 0, p + ': hidden: no timer left, nothing asked (' + asked.join(', ') + '), no stream open');
    await page.eval('window.__setHidden(false); 1');
    await sleep(800);
    const back = await page.eval('window.__api.slice(' + n + ')');
    ok(back.length > 0 && (await page.eval('window.__ticks.length')) > 0 && (p === '/puzzle/20' || (await page.eval('window.__open()')) === 1), p + ': shown again: asked at once (' + back.join(', ') + '), its timers and stream back');
    ok(!errors.length, p + ': no script errors', errors);
    await page.close();
  }
});

scenario('the home page\'s table is not built again when its data did not change (tips.js changes its titles)', async (b, st) => {
  // the puzzles' data, changed by hand: one prize grows
  const BUMP = `(function(){ var f = window.fetch; window.fetch = function (u) { return f.apply(this, arguments).then(function (r) {
    if (!window.__bump || !/\\/api\\/puzzles$/.test(String(u))) return r;
    return r.json().then(function (d) { var p = d.puzzles.filter(function (x) { return x.status === 'open'; })[0] || d.puzzles[70]; p.status = 'open'; p.balance = (p.balance || 0) + 1.25; window.__bumped = p.n; window.__want = window.BBRender.fmtBtc(p.balance); return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); });
  }); }; })();`;
  const { page, errors } = await open(b, st, '/', [BUMP, TAB]);
  ok(await waitFor(page, "window.__api.indexOf('/api/puzzles') >= 0 && document.querySelectorAll('#rows tr').length === 160", 15000), 'the table: 160 rows');
  await sleep(1000);
  // every row marked; tips.js takes the title of a link in it (as a pointer over it does)
  const titled = await page.eval(`(function(){ document.querySelectorAll('#rows tr').forEach(function (r) { r.__mark = 1; });
    var a = document.querySelector('#rows [title]'); a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return !!a.getAttribute('data-tip'); })()`);
  await sleep(400);
  const n = await page.eval('window.__api.length');
  await page.eval('window.__tick(); 1');
  ok(await waitFor(page, `window.__api.slice(${n}).indexOf('/api/puzzles') >= 0`, 5000), 'the minute\'s load came');
  await sleep(800);
  const kept = await page.eval("Array.prototype.every.call(document.querySelectorAll('#rows tr'), function (r) { return r.__mark === 1; })");
  ok(titled && kept, 'the same data: every row is the same element as before (not built again), its title moved by tips.js or not');
  await page.eval('window.__bump = true; window.__tick(); 1');
  const cell = "(function(){ var a = document.querySelector('#rows a[href=\"/puzzle/' + window.__bumped + '\"]'); return a ? a.closest('tr').querySelector('td.num').textContent : null; })()";
  ok(await waitFor(page, 'window.__want && ' + cell + ' === window.__want', 5000), 'a prize changed: the new prize is drawn in its row', await page.eval('[window.__bumped, window.__want, ' + cell + ', window.__ticks.length, window.__api.slice(-8)]'));
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// the stack's made-up chain has every puzzle solved and names no target: #71 made the open one the pool searches, for
// /play's lottery (which takes the target from /api/puzzles)
const OPEN71 = `(function(){ var f = window.fetch; window.fetch = function (u) { return f.apply(this, arguments).then(function (r) {
    if (!/\\/api\\/puzzles$/.test(String(u))) return r;
    return r.json().then(function (d) { var p = d.puzzles[70]; p.status = 'open'; p.solved = null; p.balance = 7.1; d.target = 71; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); });
  }); }; })();`;

scenario('/play\'s CPU lottery ticket never runs past the puzzle\'s last key', async (b, st) => {
  // the CPU search stubbed (its range kept); the random start drawn at the very top of the range
  const CPU = `(function(){ var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
      v.cpuSearch = function (from, to) { window.__range = ['0x' + from.toString(16), '0x' + to.toString(16)]; var h = { stop: function () { r(null); } }, r; h.done = new Promise(function (ok) { r = ok; }); return h; };
    } });
    var g = crypto.getRandomValues.bind(crypto);
    crypto.getRandomValues = function (a) { if (a instanceof Uint32Array && a.length === 3) { a.fill(0xffffffff); return a; } return g(a); };
  })();`;
  const { page, errors } = await open(b, st, null, [CPU, OPEN71]);
  await page.go(st.base + '/play?n=lottery');
  ok(await waitFor(page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled && !!document.querySelector('#p-engine button[data-e=cpu]')", 15000), '/play is ready');
  await sleep(500);
  const n = await page.eval("(function(){ document.querySelector('#p-engine button[data-e=cpu]').click(); document.getElementById('p-start').click(); return Number((document.getElementById('p-puzzle').textContent.match(/#(\\d+)/) || [])[1]); })()");
  ok(await waitFor(page, '!!window.__range', 5000), 'the lottery started on the CPU');
  const [from, to] = (await page.eval('window.__range')).map(BigInt), hi = (1n << BigInt(n)) - 1n;
  ok(n > 40 && from <= to && to === hi && from === hi, `#${n}: a start at its last key searches up to that key, not 2^40 past it (${'0x' + from.toString(16)} … ${'0x' + to.toString(16)})`);
  await page.eval("document.getElementById('p-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('/play: a Stop while the card starts stops it; a search that ends without the key it must find is an error, not "stopped"; the lottery\'s start not shown', async (b, st) => {
  // the GPU stood in for: its start waits for __go; a search ends at once with every key checked and no key, or (__endless)
  // runs until stopped
  const STUB = `(function(){
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
    window.__searches = 0;
    var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
      v.hasGpu = function () { return true; };
      v.gpuQuiet = async function () { while (!window.__go) await new Promise(function (r) { setTimeout(r, 50); }); return { K: 24, threads: 1, info: {}, shape: function () { return '24/1/1'; }, search: function (from, to, targets, onP) {
        window.__searches++; window.__from = '0x' + from.toString(16); var r, h = { stop: function () { r(null); } };
        h.done = new Promise(function (ok) { r = ok; if (window.__endless) { onP({ checked: 5000n, total: to - from + 1n, rate: 1e6, seconds: 1 }); return; } setTimeout(function () { onP({ checked: to - from + 1n, total: to - from + 1n, rate: 1e6, seconds: 1 }); ok(null); }, 200); });
        return h; } }; };
    } });
  })();`;
  const { page, errors } = await open(b, st, '/play?n=20', [STUB, OPEN71]);
  const stateT = () => page.eval("document.getElementById('p-state-t').textContent");
  const logT = () => page.eval("document.getElementById('r-log').innerText");
  ok(await waitFor(page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled && /#20/.test(document.getElementById('p-puzzle').textContent)", 15000), '/play on #20 (solved) is ready');
  await sleep(300);
  await page.eval("document.getElementById('p-start').click(); 1");
  await sleep(300);
  await page.eval("document.getElementById('p-stop').click(); window.__go = true; 1");
  ok(await waitFor(page, "!document.getElementById('p-start').disabled", 5000), 'Stop while the graphics card starts: Start on again');
  await sleep(500);
  eq(await page.eval('window.__searches'), 0, '... and no search started after it (it searched on, unstoppable)');
  ok(/stopped/.test(await stateT()), '... "stopped"', await stateT());
  await page.eval("document.getElementById('p-start').click(); 1");
  ok(await waitFor(page, "window.__searches === 1 && !document.getElementById('p-start').disabled", 5000), 'a search of #20 that ends with every key checked and no key');
  ok(/failed/.test(await stateT()) && /without its key/.test(await logT()) && !/Stopped/.test(await logT()), '... is an error ("failed", the key not found in a range that holds it), not "Stopped"', [await stateT(), await logT()]);
  // the lottery (the open target): where its ticket starts is not printed
  await page.go(st.base + '/play?n=lottery');
  ok(await waitFor(page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled", 15000), '/play\'s lottery is ready');
  await sleep(300);
  await page.eval("window.__go = true; window.__endless = true; document.getElementById('p-start').click(); 1");
  ok(await waitFor(page, 'window.__searches === 1', 5000), 'the lottery searches');
  await sleep(300);
  const from = await page.eval('window.__from'), lt = await logT();
  ok(/random point/.test(lt) && !lt.includes(from) && !/0x[0-9a-f]{6,}/.test(lt), 'the log does not say where the ticket starts (an open prize\'s key lies just past it)', lt);
  // nor how many keys the ticket has: it runs to the range's end, so its size tells its start
  const size = await page.eval("(function(){ var n = Number((document.getElementById('p-puzzle').textContent.match(/#(\\d+)/) || [])[1]); return BBP.words(Number((1n << BigInt(n)) - BigInt(window.__from))); })()");
  ok(!lt.includes(size) && !/Searching [\d.]+ ?\w* keys/.test(lt), 'nor how many keys it searches (' + size + '): that would tell its start too', lt);
  ok(await page.eval("document.querySelector('#p-puzzle .dd-btn').disabled && Array.prototype.every.call(document.querySelectorAll('#p-engine button'), function (b) { return b.disabled; })"), 'while it searches, the puzzle and the engine cannot be changed');
  await page.eval("document.getElementById('p-stop').click(); 1");
  ok(await waitFor(page, "/stopped/.test(document.getElementById('p-state-t').textContent)", 5000), 'Stop: "stopped"');
  ok(await page.eval("!document.querySelector('#p-puzzle .dd-btn').disabled && !document.querySelector('#p-engine button[data-e=cpu]').disabled"), '... the puzzle and the engine free again');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a puzzle whose address is not read yet (unread): "not read yet", not solved and not 0 BTC, on the home page and its own page; one without the field as before', async (b, st) => {
  // render.js itself (the server renders with it too): an old answer (no field) unchanged
  const R = require('../web/render.js');
  const base = { n: 20, address: '1HsMJxNiV7TLxmoF6uJNkydxPFDog4NQum', status: 'solved', balance: 0, solved: null, exposed: null, peak: 0 };
  const d0 = { puzzles: [base], open: 0, solved: 1, target: null };
  ok(/badge dimmed">solved/.test(R.rows(d0)) && !/not read yet/.test(R.rows(d0)), 'no `unread`: the row as before (solved)');
  const u = Object.assign({}, base, { unread: true }), du = { puzzles: [u], open: 0, solved: 1, unread: 1, target: null };
  const row = R.rows(du), pz = R.puzzle(u, du), home = R.home(du, [], [], null, {});
  ok(/is-unread/.test(row) && /badge info[^"]*"[^>]*>not read yet/.test(row) && /<td class="num dim"><\/td>/.test(row) && !/—/.test(row) && !/solved|0 BTC/.test(row.replace(/title="[^"]*"/g, '')), 'unread: the row says "not read yet", the prize empty (no dash), nothing solved', row);
  ok(pz.text['pz-status'] === 'not read yet' && pz.text['pz-prize'] === '\u00a0' && /\u00a0<\/a>/.test(pz.html['pz-bal']) && !/—/.test(pz.html['pz-bal']) && !/solved/.test((pz.html['pz-intro'] + pz.head.title + pz.head.description).replace(/open or solved/g, '')), 'its own page: "not read yet", prize and balance empty (no dash), never "solved"', [pz.text['pz-status'], pz.text['pz-prize'], pz.head.title]);
  ok(home.text['t-count-s'] === '0 solved, 1 not read yet', 'the count: not counted as solved', home.text['t-count-s']);
  // in the browser: #20 marked unread in the API's answers
  const UNREAD = `(function(){ var f = window.fetch; window.fetch = function (u) { return f.apply(this, arguments).then(function (r) {
    var s = String(u); if (!/\\/api\\/puzzles(\\/20)?$/.test(s)) return r;
    return r.json().then(function (d) { var p = d.puzzles ? d.puzzles[19] : d; p.unread = true; if (d.puzzles) d.unread = 1; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); });
  }); }; })();`;
  const { page, errors } = await open(b, st, '/', [UNREAD]);
  const cell = "(function(){ var a = document.querySelector('#rows a[href=\"/puzzle/20\"]'); var tr = a && a.closest('tr'); return tr ? { cls: tr.className, text: tr.textContent, shown: tr.offsetParent !== null } : null; })()";
  ok(await waitFor(page, cell + ' && /not read yet/.test(' + cell + '.text)', 15000), 'home: #20\'s row says "not read yet"', await page.eval(cell));
  const c = await page.eval(cell);
  ok(/is-unread/.test(c.cls) && !/is-solved/.test(c.cls) && c.shown && !/—/.test(c.text) && !/BTC/.test(c.text) && !/solved/i.test(c.text), '... no prize (empty, no dash), not solved, shown among the open ones (it may be one)', c);
  ok(/not read yet/.test(await page.eval("document.getElementById('t-count-s').textContent")), '... the count says one is not read yet');
  await page.go(st.base + '/puzzle/20');
  ok(await waitFor(page, "document.getElementById('pz-status').textContent === 'not read yet'", 15000), '/puzzle/20: status "not read yet"');
  ok(await page.eval("document.getElementById('pz-prize').textContent.trim() === '' && !/solved/.test(document.getElementById('pz-intro').textContent.replace(/open or solved/g, ''))"), '... prize empty (no dash), its text says nothing solved');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a finished piece whose report cannot get through (a 503; a 200 that is not our server\'s, a captive portal\'s page) is kept, and sent on the next visit', async (b, st) => {
  await reportKept(b, st, '503');
  // (a stack of its own: the test pool's few pieces are taken)
  const st2 = await stack();
  try { await reportKept(b, st2, 'portal'); } finally { await st2.stop(); }
});
async function reportKept(b, st, mode) {
  console.log('  (' + mode + ')');
  // a stand-in engine: it reports the check keys it is given (window.__hits, from the server's own list) and nothing
  // else; the report fails (503) on the first visit only
  const ENGINE = `(function(){
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
    var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
      v.hasGpu = function () { return true; };
      v.gpuQuiet = async function () { return { K: 24, threads: 1, info: {}, shape: function () { return '24/1/1'; }, search: function (from, to, targets, onP, opts) {
        var stopped = false, h = { stop: function () { stopped = true; } };
        h.done = (async function () {
          for (var i = 0; i < 150 && !window.__hits && !stopped; i++) await new Promise(function (r) { setTimeout(r, 100); });
          if (stopped || !window.__hits) return null;
          window.__hits.forEach(function (k) { opts.onHit(BigInt(k), 1); });
          onP({ checked: to - from + 1n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 0 } });
          return null;
        })();
        return h; } }; };
    } });
    try { window.__down = !sessionStorage.getItem('visit2'); } catch (_) { window.__down = false; }
    var f = window.fetch;
    window.fetch = function (u) { if (window.__down && /\\/api\\/pool\\/report$/.test(String(u))) return Promise.resolve(${mode === 'portal' ? "new Response('<html><body>Sign in to the Wi-Fi</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })" : "new Response(JSON.stringify({ error: 'the test server is down' }), { status: 503, headers: { 'content-type': 'application/json' } })"}); return f.apply(this, arguments); };
  })();`;
  const { page, errors } = await open(b, st, null, [ENGINE, `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}`]);
  await page.go(st.base + '/pool/' + FINDER);
  // (ready(), not Start enabled alone: it is enabled in the HTML, before pool.js listens for the click)
  ok(await ready(page), 'the searcher page is ready');
  await page.eval("document.getElementById('j-start').click(); 1");
  // the lease's check keys, from the server's own database
  const { DatabaseSync } = require('node:sqlite');
  let L = null;
  for (let i = 0; i < 100 && !L; i++) {
    const db = new DatabaseSync(st.dir + '/pool.db', { readOnly: true });
    try { L = db.prepare("SELECT l.id, l.puzzle, l.chunk, c.checks FROM leases l JOIN lease_checks c ON c.id = l.id WHERE l.status = 'open'").get(); } finally { db.close(); }
    if (!L) await sleep(100);
  }
  ok(!!L, 'a piece leased');
  const from = (1n << BigInt(L.puzzle - 1)) + BigInt(L.chunk) * (1n << BigInt(L.puzzle - 1));
  const hits = JSON.parse(L.checks).map((w) => '0x' + (from + BigInt('0x' + w)).toString(16));
  await page.eval(`window.__hits = ${JSON.stringify(hits)}; 1`);
  const pending = "(function(){ var l = JSON.parse(localStorage.getItem('bb-pieces') || '[]'); return l.filter(function (k) { return k.report && k.L.lease === '" + L.id + "'; }).length === 1; })()";
  ok(await waitFor(page, pending, 20000), 'the piece searched, its report not taken (' + mode + '): kept in bb-pieces with what it sends');
  const leaseNow = () => { const db = new DatabaseSync(st.dir + '/pool.db', { readOnly: true }); try { return db.prepare('SELECT status FROM leases WHERE id = ?').get(L.id).status; } finally { db.close(); } };
  eq(leaseNow(), 'open', '... not credited yet');
  // the tab closed before the next try (its own would come 5 s later); the next visit, a while later
  await page.eval("sessionStorage.setItem('visit2', '1'); var l = JSON.parse(localStorage.getItem('bb-pieces')); l.forEach(function (k) { if (k.report) k.report.t -= 200000; }); localStorage.setItem('bb-pieces', JSON.stringify(l)); 1");
  await page.go('about:blank');
  await sleep(300);
  await page.go(st.base + '/pool/' + FINDER);
  let status = null;
  for (let i = 0; i < 100 && status !== 'done'; i++) { status = leaseNow(); if (status !== 'done') await sleep(100); }
  eq(status, 'done', 'the next visit sent it: the piece is credited');
  ok(await waitFor(page, "!(localStorage.getItem('bb-pieces') || '').includes('\"report\"')", 5000), '... and it is no longer kept');
  ok(await waitFor(page, "/The report of the piece searched before .* got through: credited/.test(document.getElementById('r-log').textContent)", 5000), '... the log says so');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
}

// a stand-in engine for the searcher page: its self-test passes while window.__testOk (default true), each call
// counted in window.__calls ('test', 'search'); its search runs until stopped
const STUB = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  window.__calls = []; window.__testOk = true;
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    var eng = { K: 24, threads: 1, info: {}, failed: [], shape: function () { return '24/1/1'; },
      selftest: async function () { window.__calls.push('test'); await new Promise(function (r) { setTimeout(r, 300); }); if (!window.__testOk) throw new Error('self-test: a planted key was not found (the test)'); return true; },
      search: function (from, to, targets, onP) { window.__calls.push('search'); var h = { stop: function () { r(null); } }, r; h.done = new Promise(function (ok) { r = ok; }); return h; } };
    v.gpuQuiet = async function () { return eng; };
  } });
})();`;
const NO_GPU = "Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return undefined; } });";
const ADDR = `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}`;
const startState = (page) => page.eval("JSON.stringify({ off: document.getElementById('j-start').disabled, title: document.getElementById('j-start').title, why: document.getElementById('j-why').hidden ? '' : document.getElementById('j-why-t').textContent, test: !document.getElementById('j-test').hidden })").then(JSON.parse);
const ready = (page) => waitFor(page, "!!document.getElementById('j-start') && !!window.BBPool && document.readyState === 'complete'", 15000);
const leases = (st) => { const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(st.dir + '/pool.db', { readOnly: true }); try { return db.prepare('SELECT id, status FROM leases').all(); } finally { db.close(); } };
// a pool find kept in this browser (keep.js's record), its request to our server not answered (no network for it)
const KEPT = (puzzle, extra) => `try { localStorage.setItem('bb-win', JSON.stringify(Object.assign({ v: 3, source: 'pool', path: '/api/pool/found', puzzle: ${puzzle}, address: '${PZ.address(puzzle)}', payout: '${FINDER}', lease: 'ab'.repeat(16),
  commit: 'cd'.repeat(32), salt: 'ef'.repeat(32), sealed: { seal: 1, epk: 'x', iv: 'y', ct: 'z' }, chk: { seal: 1, epk: 'x', iv: 'y', ct: 'z' }, t: Date.now() - 60000 }, ${JSON.stringify(extra || {})}))); } catch (_) {}
  var f0 = window.fetch; window.fetch = function (u) { var p = String(u);
    if (/\\/api\\/pool\\/found/.test(p)) return Promise.reject(new TypeError('no network (the test)'));
    if (window.__moved && /\\/api\\/pool$/.test(p)) return f0.apply(this, arguments).then(function (r) { return r.json().then(function (d) { d.puzzle = d.puzzle + 1; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); }); });
    return f0.apply(this, arguments); };`;

scenario('Start: no WebGPU, the processor searches; off, the reason on it and under it (a find, the card paused); no storage: the address in memory', async (b, st) => {
  // no WebGPU
  let { page, errors } = await open(b, st, null, [NO_GPU, ADDR]);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  let x = await startState(page);
  const eng = JSON.parse(await page.eval("JSON.stringify(['gpu', 'cpu'].map(function (k) { var b = document.querySelector('#j-eng button[data-eng=' + k + ']'); return { on: b.classList.contains('on'), off: b.disabled }; }).concat(document.getElementById('j-dev').textContent))"));
  ok(!x.off && !x.title && !x.why && !x.test && eng[0].off && !eng[0].on && eng[1].on && !eng[1].off && /^Processor: .*no WebGPU here/.test(eng[2]), 'no WebGPU: the processor chosen, the graphics card not to choose, Start on (' + eng[2] + ')', [x, eng]);
  ok(!errors.length, 'no script errors', errors); await page.close();
  // paused after faults: the time it starts again by itself, and the test button
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, "try { sessionStorage.setItem('bb-gpu-pause', String(Date.now() + 9 * 60000)); localStorage.setItem('bb-gpu-health', JSON.stringify({ fails: [Date.now() - 3000, Date.now() - 2000, Date.now() - 1000] })); } catch (_) {}"]));
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  x = await startState(page);
  const hm = await page.eval("(function(){ var d = new Date(Date.now() + 9 * 60000); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); })()");
  ok(x.off && /paused/.test(x.why) && x.why.includes('at ' + hm) && /by itself/.test(x.why) && x.test, 'paused: Start off, "starts again by itself at ' + hm + '", the button "Test the card now"', x);
  ok(!errors.length, 'no script errors', errors); await page.close();
  // a find kept here, not yet taken by our server: Start off with its reason; the pool moves on: Start on, the card stays
  const target = (await (await fetch(st.base + '/api/pool')).json()).puzzle;
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, KEPT(target), TAB]));
  await page.go(st.base + '/pool/' + FINDER); await ready(page);
  ok(await waitFor(page, "!document.getElementById('j-why').hidden", 5000), 'a find kept here: the reason shows');
  x = await startState(page);
  ok(x.off && /key was found in this browser/.test(x.why) && /moved on/.test(x.why) && x.title === x.why, 'a find not yet in a block: Start off, "Start works again once … the pool has moved on"', x);
  ok(await waitFor(page, "!document.getElementById('claim').hidden", 5000), '... its card shown');
  await page.eval('window.__moved = true; window.__tick(); 1');
  ok(await waitFor(page, "!document.getElementById('j-start').disabled", 5000), 'the pool moved on to the next puzzle: Start on again', await startState(page));
  ok(!(await page.eval("document.getElementById('claim').hidden")), '... the card still there');
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), '... and Start searches');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors); await page.close();
  // a find our server refused for good: no hold on Start, the card with the reason
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, KEPT(target, { refused: { status: 422, said: 'the piece was given back', t: Date.now() } })]));
  await page.go(st.base + '/pool/' + FINDER); await ready(page);
  ok(await waitFor(page, "!document.getElementById('claim').hidden && /refused/.test(document.getElementById('claim').innerText)", 8000), 'a refused find: its card, with the reason', await page.eval("document.getElementById('claim').innerText.slice(0, 200)"));
  x = await startState(page);
  ok(!x.off && !x.why, '... and Start is on (it held Start for good)', x);
  ok(!errors.length, 'no script errors', errors); await page.close();
  // no storage at all (getItem and setItem throw): the address typed on /pool is kept in memory, the move is made in
  // the page, Start searches under it
  ({ page, errors } = await open(b, st, null, [STUB, "(function(){ var no = function () { throw new DOMException('blocked', 'SecurityError'); }; Storage.prototype.getItem = no; Storage.prototype.setItem = no; Storage.prototype.removeItem = no; })();"]));
  await page.go(st.base + '/pool');
  await waitFor(page, "!!document.getElementById('g-addr')"); await sleep(300);
  await page.eval(`var i = document.getElementById('g-addr'); i.value = '${FINDER}'; i.dispatchEvent(new Event('input')); document.getElementById('g-start').click(); 1`);
  ok(await waitFor(page, `location.pathname === '/pool/${FINDER}' && document.documentElement.getAttribute('data-pool') === 'own'`, 10000), 'no storage: on to the searcher page, as its own');
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), '... and the search started (the Start kept in memory too)');
  ok(leases(st).some((l) => l.status === 'open'), '... a piece leased under it');
  await page.eval("document.getElementById('j-stop').click(); 1");
  await sleep(300);
  x = await startState(page);
  ok(!x.off, '... Stopped: Start on again (the address still known)', x);
  ok(!errors.length, 'no script errors', errors); await page.close();
});

scenario('Test the card now, while paused: failed, the pause stays (counted); passed, the search goes on; never a search before a passed test', async (b, st) => {
  const { page, errors } = await open(b, st, null, [STUB, ADDR, "try { sessionStorage.setItem('bb-gpu-pause', String(Date.now() + 9 * 60000)); localStorage.setItem('bb-gpu-health', JSON.stringify({ fails: [Date.now() - 3000, Date.now() - 2000, Date.now() - 1000] })); } catch (_) {}"]);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  const fails = () => page.eval("JSON.parse(localStorage.getItem('bb-gpu-health')).fails.length");
  const f0 = await fails(), until0 = await page.eval("Number(sessionStorage.getItem('bb-gpu-pause'))");
  // failed; two clicks at once start one test
  await page.eval("window.__testOk = false; var t = document.getElementById('j-test'); t.click(); t.click(); 1");
  ok(await waitFor(page, "/stays paused/.test(document.getElementById('r-log').innerText)", 5000), 'failed: "the search stays paused: it starts again by itself at …"', await page.eval("document.getElementById('r-log').innerText.slice(-400)"));
  const c1 = await page.eval('window.__calls.slice()');
  ok(c1.length === 1 && c1[0] === 'test', 'two clicks, one test, no search', c1);
  eq(await fails(), f0 + 1, '... counted as a fault (as the automatic try counts it)');
  let x = await startState(page);
  ok(x.off && /paused/.test(x.why) && x.test && (await page.eval("Number(sessionStorage.getItem('bb-gpu-pause'))")) === until0, '... still paused until the same time, Start off, the button back', x);
  ok(!leases(st).length, '... no piece leased');
  // passed
  await page.eval("window.__testOk = true; document.getElementById('j-test').click(); 1");
  ok(await waitFor(page, "window.__calls.indexOf('search') >= 0", 10000), 'passed: the search goes on');
  const c2 = await page.eval('window.__calls.slice()');
  ok(c2.join() === 'test,test,search', '... a passed test before the search (' + c2.join(', ') + ')');
  ok(!(await page.eval("sessionStorage.getItem('bb-gpu-pause')")) && leases(st).some((l) => l.status === 'open'), '... the pause over, a piece leased');
  x = await startState(page);
  ok(x.off && !x.test, '... searching: Start off (running), no test button', x);
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// a stand-in engine whose search tells its progress (a pos) every 200 ms until stopped
const PROG = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    v.gpuQuiet = async function () { return { K: 24, threads: 1, info: {}, failed: [], shape: function () { return '24/1/1'; }, selftest: async function () { return true; },
      search: function (from, to, targets, onP) { var n = 0, t, r, h = { stop: function () { clearInterval(t); r(null); } };
        h.done = new Promise(function (ok) { r = ok; });
        t = setInterval(function () { n++; onP({ checked: BigInt(n * 1000), total: to - from + 1n, rate: 1e6, seconds: n / 5, pos: { chunk: '0', done: n, shape: '24/1/1' } }); }, 200);
        return h; } }; };
  } });
})();`;
const logOf = (page) => page.eval("document.getElementById('r-log').innerText");

scenario('the searcher page: a piece keeps its place while searched (a crashed tab resumes); deadlines on the server\'s clock, not this device\'s', async (b, st) => {
  let { page, errors } = await open(b, st, null, [PROG, ADDR, 'window.BBKeepMs = 500;']);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.BBPool.running() && /Searching piece 1/.test(document.getElementById('r-log').innerText)", 10000), 'searching a piece');
  const open1 = () => leases(st).filter((l) => l.status === 'open').map((l) => l.id);
  const kept = `(function(){ var l = JSON.parse(localStorage.getItem('bb-pieces') || '[]'); return l.filter(function (k) { return !k.report && k.pos && k.pos.done > 0 && k.live; }).map(function (k) { return k.L.lease; }); })()`;
  ok(await waitFor(page, kept + '.length === 1', 5000), 'its place kept in bb-pieces while it searches, no Stop needed (it was kept only on Stop or pagehide)');
  ok(open1().includes((await page.eval(kept))[0]), '... the piece being searched');
  const before = (await page.eval("JSON.parse(localStorage.getItem('bb-pieces'))"))[0].pos.done;
  await sleep(1200);
  ok((await page.eval("JSON.parse(localStorage.getItem('bb-pieces'))"))[0].pos.done > before, '... and kept again as it goes on');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(await waitFor(page, "(function(){ var l = JSON.parse(localStorage.getItem('bb-pieces') || '[]'); return l.length === 1 && !l[0].live; })()", 3000), 'Stop: kept, as one no tab searches (Start continues it)');
  ok(!errors.length, 'no script errors', errors); await page.close();
  // this device's clock 3 hours ahead of the server's: no piece may look past its deadline and be dropped at once
  // (a stack of its own: the test pool's few pieces are taken)
  st = await stack();
  ({ page, errors } = await open(b, st, null, [PROG, ADDR, '(function(){ var n = Date.now; Date.now = function () { return n() + 3 * 3600e3; }; })();']));
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "window.BBPool.running() && /Searching piece 1|continuing/.test(document.getElementById('r-log').innerText)", 10000), 'a clock 3 h ahead: searching', await logOf(page));
  await sleep(2500);
  const lt = await logOf(page);
  ok((await page.eval('window.BBPool.running()')) && !/no longer yours|given back/.test(lt) && !/Piece 2/.test(lt), '... it goes on with its piece (it stopped it at once as past its deadline, and the next)', lt.slice(-600));
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors); await page.close();
  await st.stop();
});

scenario('the searcher page: another tab\'s live piece is left alone, its deadline near or not (not given back from under it); this tab\'s own after a reload is continued at once', async (b, st) => {
  // a piece another tab holds (its lease from the API)
  const L = await (await fetch(st.base + '/api/pool/lease', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addr: FINDER, slots: 256, who: 'ab'.repeat(16) }) })).json();
  ok(typeof L.lease === 'string', 'a piece leased for "another tab"');
  const status = () => leases(st).filter((l) => l.id === L.lease)[0].status;
  // its record as a tab searching it writes it (live now); near: its kept deadline 60 s away (LEASE_MAX, or its pings failing)
  const put = (tab, near) => page.eval(`(function(){ var L = ${JSON.stringify(L)}; ${near ? 'L.expires = Math.floor(BBP.serverNow() / 1000) + 60;' : ''}
    localStorage.setItem('bb-pieces', JSON.stringify([{ L: L, pos: { chunk: '0', done: 1, shape: '24/1/1' }, pct: 1, checks: [], addr: '${FINDER}', live: Date.now(), tab: ${tab} }])); return 1; })()`);
  const has = () => page.eval(`JSON.parse(localStorage.getItem('bb-pieces') || '[]').some(function (k) { return k.L.lease === '${L.lease}'; })`);
  const startStop = async (what) => {
    await page.eval("document.getElementById('j-start').click(); 1");
    // (the test pool has a piece or two: none left for a new one is fine, "No piece")
    ok(await waitFor(page, "/Piece 1:|No piece/.test(document.getElementById('r-log').innerText)", 10000), what + ': a piece asked for or continued', await logOf(page));
    const lt = await logOf(page);
    await page.eval("document.getElementById('j-stop').click(); 1");
    await sleep(500);
    return lt;
  };
  let { page, errors } = await open(b, st, null, [PROG, ADDR]);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await put("'ffffffffffffffff'", true);
  let lt = await startStop('another tab\'s live piece, its deadline near');
  ok(!/continuing/.test(lt) && status() === 'open' && (await has()), '... not continued; the other tab\'s left open and kept (it was given back: that tab\'s find would be refused, 409)', [lt.slice(-300), status()]);
  // this tab's id, a plain navigation (a duplicated tab copies sessionStorage too): another tab's then
  await put("sessionStorage.getItem('bb-tab')", false);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  lt = await startStop('the same tab id after a plain navigation');
  ok(!/continuing/.test(lt) && status() === 'open' && (await has()), '... left alone (only a reload is the same tab)', lt.slice(-300));
  // a reload of the tab (after a crash: no pagehide, its record still live): its own piece continued at once
  await put("sessionStorage.getItem('bb-tab')", false);
  await page.send('Page.reload', {}); await sleep(300); await ready(page); await sleep(300);
  lt = await startStop('a reload of the tab that searched it');
  ok(/continuing the piece you stopped/.test(lt), '... continued at once (it waited 90 s and took a new piece)', lt.slice(-300));
  ok(!errors.length, 'no script errors', errors); await page.close();
});

scenario('the server\'s clock is taken only from the API\'s own answers: a portal\'s or proxy\'s page with a wrong Date leaves it alone', async (b, st) => {
  const PORTAL = `(function(){ var f = window.fetch; window.fetch = function (u) {
    if (window.__portal && /\\/api\\/pool\\//.test(String(u))) return Promise.resolve(new Response(window.__portal === 'json' ? JSON.stringify({ error: 'a proxy' }) : '<html><body>Sign in to the Wi-Fi</body></html>', { status: window.__portal === 'json' ? 429 : 200, headers: { 'content-type': window.__portal === 'json' ? 'application/json' : 'text/html', date: 'Tue, 01 Jan 2030 00:00:00 GMT' } }));
    return f.apply(this, arguments); }; })();`;
  const { page, errors } = await open(b, st, '/play', [PORTAL]);
  ok(await waitFor(page, '!!window.BBP && !!window.BBP.post', 10000), '/play loaded');
  const skew = () => page.eval('Math.round((BBP.serverNow() - Date.now()) / 1000)');
  await page.eval("window.__portal = 'html'; BBP.post('/api/pool/ping', { lease: 'x' }).then(function () { window.__done = 1; }, function () { window.__done = 1; }); 1");
  ok(await waitFor(page, 'window.__done === 1', 5000), 'a captive portal\'s 200 page with a Date in 2030');
  eq(await skew(), 0, '... the server\'s clock not taken from it (deadlines would all look years past)');
  await page.eval("window.__done = 0; window.__portal = 'json'; BBP.post('/api/pool/ping', { lease: 'x' }).then(function () { window.__done = 1; }, function () { window.__done = 1; }); 1");
  ok(await waitFor(page, 'window.__done === 1', 5000), 'a proxy\'s JSON 429 with that Date');
  eq(await skew(), 0, '... nor from it');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('the searcher page: a lease the API refuses for good stops the loop; a request with no answer is given up after a while, then asked again', async (b, st) => {
  const LEASE = (how) => `(function(){ var f = window.fetch; window.fetch = function (u, o) {
    if (!/\\/api\\/pool\\/lease$/.test(String(u))) return f.apply(this, arguments); window.__leases = (window.__leases || 0) + 1;
    ${how === 'refuse' ? "return Promise.resolve(new Response(JSON.stringify({ error: 'not a Bitcoin mainnet address' }), { status: 400, headers: { 'content-type': 'application/json' } }));"
    : how === 'back' ? "return Promise.resolve(new Response(JSON.stringify({ error: 'too many pieces given back unsearched in the last 24 hours: please search the pieces you take to the end' }), { status: 429, headers: { 'content-type': 'application/json' } }));"
    : "return new Promise(function (_, no) { if (o && o.signal) o.signal.addEventListener('abort', function () { no(new DOMException('aborted', 'AbortError')); }); });"} }; })();`;
  let { page, errors } = await open(b, st, null, [STUB, ADDR, LEASE('refuse')]);
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "!window.BBPool.running() && /not a Bitcoin mainnet address/.test(document.getElementById('r-log').innerText)", 5000), 'a 400 from the API for the lease: said, and the search stops (it asked again every 30 s for ever)', await logOf(page));
  ok(!/Trying again/.test(await logOf(page)) && (await page.eval('window.__leases')) === 1 && !(await page.eval("document.getElementById('j-start').disabled")), '... asked once, Start on again');
  ok(!errors.length, 'no script errors', errors); await page.close();
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, LEASE('hang'), 'window.BBPostMs = 800;']));
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "/No piece: no answer in 1 s/.test(document.getElementById('r-log').innerText) && /Trying again in 30 s/.test(document.getElementById('r-log').innerText)", 5000), 'a lease request never answered: given up (no answer), asked again later (it waited for ever)', await logOf(page));
  ok(await page.eval('window.BBPool.running()'), '... the search still on');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors); await page.close();
  // the API's 429 "too many pieces given back": the reason said, and the next ask much later, not in 30 s
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, LEASE('back')]));
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, "/No piece: too many pieces given back unsearched/.test(document.getElementById('r-log').innerText) && /Trying again in 15 min/.test(document.getElementById('r-log').innerText)", 5000), 'a 429 for pieces given back: the reason said, the next ask in 15 min (it was 30 s)', await logOf(page));
  ok(!/Trying again in 30 s/.test(await logOf(page)) && (await page.eval('window.__leases')) === 1 && (await page.eval('window.BBPool.running()')), '... asked once, the search still on (a 429 is no refusal for good)');
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors); await page.close();
  // shortened (BBBackMs): asked again after the wait
  ({ page, errors } = await open(b, st, null, [STUB, ADDR, LEASE('back'), 'window.BBBackMs = 1500;']));
  await page.go(st.base + '/pool/' + FINDER); await ready(page); await sleep(300);
  await page.eval("document.getElementById('j-start').click(); 1");
  ok(await waitFor(page, 'window.__leases >= 2', 6000), '... and asked again once the wait is over', await page.eval('window.__leases'));
  await page.eval("document.getElementById('j-stop').click(); 1");
  ok(!errors.length, 'no script errors', errors); await page.close();
});

scenario('/play\'s CPU search tells the key the moment a worker meets it, the last batch counted; words() never says "1000 thousand"', async (b, st) => {
  const { page, errors } = await open(b, st, '/play?n=20');
  ok(await waitFor(page, '!!window.BBP && !!window.BBP.cpuSearch', 10000), '/play loaded');
  const r = await page.eval(`(async function () { var S = BBP.S, k = 0xd2c55n, hits = [], last = 0;
    var h = BBP.cpuSearch(k - 5000n, k + 5000n, S.hash160OfKey(k), 1, function (x) { last = Number(x.checked); }, function (key, i) { hits.push([String(key), i, last]); });
    var key = await h.done; return { key: String(key), hits: hits, last: last }; })()`);
  ok(r.key === String(0xd2c55n) && r.hits.length === 1 && r.hits[0][0] === r.key && r.hits[0][1] === 0, 'the main key told by onHit as the worker meets it, before the search ends (only at its end before)', r);
  eq(r.last, 5001, 'the last batch counted: 5001 keys checked up to the key (the last progress was a batch behind)');
  eq(await page.eval('[BBP.words(999600), BBP.words(999.96e6), BBP.words(1234), BBP.words(5e18)].join(" | ")'), '1 million | 1 billion | 1.2 thousand | 5 quintillion', 'words(): "1 million", not "1000 thousand"');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('nav.js moves: what a page started does not outlive it: /puzzle\'s answer, /learn\'s reveal, /bench\'s ticker, the GPU start given up', async (b, st) => {
  // /puzzle/20's answer comes after the move to /puzzle/21: it must not write #20 into #21's page
  const SLOW = `(function(){ var f = window.fetch; window.fetch = function (u) { var p = f.apply(this, arguments); return /\\/api\\/puzzles\\/20$/.test(String(u)) && window.__slow ? p.then(function (r) { return new Promise(function (ok) { setTimeout(function () { ok(r); }, 1500); }); }) : p; }; })();`;
  let { page, errors } = await open(b, st, null, [SLOW, 'window.__slow = true;']);
  await page.go(st.base + '/puzzle/20');
  ok(await waitFor(page, "!!window.BBNav && document.readyState === 'complete' && /#21/.test(document.body.innerHTML)", 10000), '/puzzle/20');
  await sleep(300);
  await page.eval("window.BBNav.go('/puzzle/21', true, true); 1");
  ok(await waitFor(page, "location.pathname === '/puzzle/21' && /#21/.test(document.title)", 10000), 'moved to /puzzle/21 in the page');
  await sleep(2500);
  ok(/#21/.test(await page.eval('document.title')) && !/#20\b/.test(await page.eval('document.title')), '... and it stays #21\'s (the late answer for #20 wrote into it)', await page.eval('document.title'));
  ok(!errors.length, 'no script errors', errors); await page.close();
  // /learn: a race whose reveal timer fires after the move
  ({ page, errors } = await open(b, st, '/learn'));
  ok(await waitFor(page, "!!document.getElementById('r-go') && document.readyState === 'complete'", 10000), '/learn');
  await page.eval("var s = document.querySelectorAll('#r-size button'); s[0].click(); document.getElementById('r-go').click(); 1");
  ok(await waitFor(page, "/The number was/.test(document.getElementById('r-secret').textContent)", 20000), 'a race: the number revealed (brute force gets 3 s more)');
  await page.eval("window.BBNav.go('/rules', true, true); 1");
  ok(await waitFor(page, "location.pathname === '/rules'", 10000), 'moved to /rules');
  await sleep(3500);
  ok(!errors.length, '... its timer does nothing there (it threw on the missing elements)', errors);
  // back to /learn in the page: its number steppers armed again
  await page.eval("window.BBNav.go('/learn', true, true); 1");
  ok(await waitFor(page, "location.pathname === '/learn' && !!document.getElementById('c-count')", 10000), 'back to /learn in the page');
  ok(await waitFor(page, "!!document.querySelector('#c-count').closest('.stepper-box')", 3000), '... its steppers armed on the second visit too');
  await page.close();
  // /bench: a GPU run whose engine never starts; leaving stops its ticker. And the GPU start given up after 0.6 s
  // frees an engine that came too late from its tune
  const GPU = `(function(){
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
    window.BBGpuWait = 600; window.__destroyed = 0;
    var g; Object.defineProperty(window, 'BBGpu', { configurable: true, get: function () { return g; }, set: function (v) { g = v;
      v.create = function (o) { if (window.__hang) return new Promise(function () {}); return Promise.resolve({ K: 1, threads: 1, compileMs: 1, info: {}, device: { destroy: function () { window.__destroyed++; }, lost: new Promise(function () {}) },
        fits: function () { return false; }, tryShape: async function () { return false; }, tune: function () { return new Promise(function (ok) { setTimeout(function () { ok({ K: 1, threads: 1 }); }, 1200); }); }, selftest: async function () { return true; } }); };
    } });
    var si = window.setInterval, ci = window.clearInterval; window.__iv = {};
    window.setInterval = function (fn, ms) { var id = si.apply(window, arguments); if (window.__mark && ms === 250) window.__iv[id] = 1; return id; };
    window.clearInterval = function (id) { delete window.__iv[id]; return ci(id); };
  })();`;
  ({ page, errors } = await open(b, st, null, [GPU, 'window.__hang = true;']));
  await page.go(st.base + '/bench');
  ok(await waitFor(page, "!!document.getElementById('b-run') && document.readyState === 'complete' && !!window.BBGpu", 10000), '/bench');
  await page.eval("var g = document.querySelector('[data-e=gpu]'); if (g) g.click(); window.__mark = true; document.getElementById('b-run').click(); 1");
  ok(await waitFor(page, 'Object.keys(window.__iv).length === 1', 3000), 'a run: its ticker on');
  await page.eval("window.BBNav.go('/rules', true, true); 1");
  ok(await waitFor(page, "location.pathname === '/rules'", 10000), 'moved to /rules');
  await sleep(500);
  eq(await page.eval('Object.keys(window.__iv).length'), 0, '... its ticker stopped (it ran on, 4 times a second)');
  await page.close();
  ({ page, errors } = await open(b, st, '/play', [GPU]));
  ok(await waitFor(page, '!!window.BBP && !!window.BBGpu', 10000), '/play');
  const why = await page.eval("BBP.gpuQuiet(function () {}).then(function () { return 'started'; }, function (e) { return e.message; })");
  ok(/did not start in 0.6 s/.test(why), 'a tune slower than the start\'s limit: given up', why);
  await sleep(1500);
  eq(await page.eval('window.__destroyed'), 1, '... and the engine that came after it freed (it ran on for nobody)');
  await page.close();
});

scenario('"Keep searching in the background" without storage: it can be turned on', async (b, st) => {
  const { page, errors } = await open(b, st, '/play', ["(function(){ var no = function () { throw new DOMException('blocked', 'SecurityError'); }; Storage.prototype.getItem = no; Storage.prototype.setItem = no; Storage.prototype.removeItem = no; })();"]);
  ok(await waitFor(page, '!!window.BBP', 10000), '/play without storage');
  eq(await page.eval('BBP.background(true); BBP.background()'), true, 'turned on: on (kept in memory; it stayed off)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a puzzle\'s own address is no payout address: /pool\'s Start and "this address is mine" refuse it; a lucky find refused for good stops no draw', async (b, st) => {
  const PA = PZ.address(21);
  let { page, errors } = await open(b, st, '/pool');
  ok(await waitFor(page, "!!document.getElementById('g-addr') && document.readyState === 'complete'", 15000), '/pool is ready');
  await sleep(300);
  await page.eval(`var i = document.getElementById('g-addr'); i.value = '${PA}'; i.dispatchEvent(new Event('input')); document.getElementById('g-start').click(); 1`);
  await sleep(500);
  ok(/puzzle address/.test(await page.eval("document.getElementById('g-addr-note').textContent")) && (await page.eval('location.pathname')) === '/pool' && !(await page.eval("localStorage.getItem('bb-addr')")), 'Start with #21\'s address: "that is a puzzle address", nothing saved, no move (puzzles.js was not on the page)');
  await page.go(st.base + '/pool/' + PA);
  ok(await waitFor(page, "!!document.getElementById('s-mine') && !!window.BBPool && document.readyState === 'complete'", 15000), 'the page of #21\'s address');
  await page.eval("document.getElementById('s-mine').click(); 1");
  await sleep(300);
  ok(!(await page.eval("localStorage.getItem('bb-addr')")) && (await page.eval("document.documentElement.getAttribute('data-pool')")) === 'other' && /address of puzzle #21/.test(await page.eval("document.querySelector('.s-other').textContent")), '"this address is mine" there: not taken, the page says whose it is');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
  // a lucky find of the target our server refused for good: its card, and the draw goes on
  const target = (await (await fetch(st.base + '/api/puzzles')).json()).target;
  const LUCKY = `try { localStorage.setItem('bb-lucky-win', JSON.stringify({ v: 3, source: 'lucky', path: '/api/pool/solo', puzzle: ${target}, address: '${PZ.address(target)}', payout: null,
    commit: 'cd'.repeat(32), salt: 'ef'.repeat(32), sealed: { seal: 1, epk: 'x', iv: 'y', ct: 'z' }, chk: { seal: 1, epk: 'x', iv: 'y', ct: 'z' }, t: Date.now() - 60000, refused: { status: 422, said: 'not the key (the test)', t: Date.now() } })); } catch (_) {}`;
  ({ page, errors } = await open(b, st, '/', [LUCKY]));
  ok(await waitFor(page, "!!document.querySelector('#target-try i.o') && !document.getElementById('lucky-claim').hidden", 15000), 'home: the key square drawn, the refused find\'s card shown');
  ok(!(await page.eval("document.getElementById('target-try').classList.contains('found')")) && !(await page.eval('window.BBKeep.pending()')), '... the tile not "found", nothing pending: the draw goes on (it stopped for good)');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// ---------- idle pages: nothing repainted every frame for the logo's glow or the live dots, the key square
// drawn only while seen, no layout per resize event, the pool polls of /play and /bench only while seen ----------

// the target the test stack has none of: #71 open, so the home page draws its key square
const TARGET71 = `(function(){ var f = window.fetch; window.fetch = function (u) { var r = f.apply(this, arguments); if (!/\\/api\\/puzzles$/.test(String(u))) return r;
  return r.then(function (x) { return x.json().then(function (d) { d.target = 71; d.puzzles[70].status = 'open'; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); }); }); }; })();`;
// a picture of a part of the page (CSS px), as base64 PNG
async function shot(page, r, pad) {
  return (await page.send('Page.captureScreenshot', { format: 'png', clip: { x: r[0] - pad, y: r[1] - pad, width: r[2] + 2 * pad, height: r[3] + 2 * pad, scale: 1 } })).data;
}
// two pictures of one size compared: the mean difference of a colour channel (0-255) and its largest
async function picDiff(page, a, b) {
  // PAGES_DUMP=<dir>: the pictures kept there to look at
  if (process.env.PAGES_DUMP) { picDiff.n = (picDiff.n || 0) + 1; for (const [k, v] of [['a', a], ['b', b]]) require('fs').writeFileSync(require('path').join(process.env.PAGES_DUMP, picDiff.n + k + '.png'), Buffer.from(v, 'base64')); }
  return page.eval(`(async function(){
    async function px(d){ var i = new Image(); i.src = 'data:image/png;base64,' + d; await i.decode(); var c = document.createElement('canvas'); c.width = i.width; c.height = i.height; var x = c.getContext('2d'); x.drawImage(i, 0, 0); return x.getImageData(0, 0, i.width, i.height).data; }
    var A = await px('${a}'), B = await px('${b}'), s = 0, n = 0, mx = 0;
    if (A.length !== B.length) return { mean: 255, max: 255 };
    for (var i = 0; i < A.length; i++) { if (i % 4 === 3) continue; var d = Math.abs(A[i] - B[i]); s += d; n++; if (d > mx) mx = d; }
    return { mean: +(s / n).toFixed(3), max: mx };
  })()`);
}
// every animation in the page held at t ms
const FREEZE = (t) => `document.getAnimations().forEach(function (a) { a.pause(); a.currentTime = ${t}; }); 1`;

scenario('the logo\'s glow and the live dots: the same look as the animated drop-shadow and box-shadows they were, by opacity and transform alone (nothing painted again every frame)', async (b, st) => {
  // /bench has the site's styles and a live dot; a strip on one plain ground holds the new parts and, beside each, the
  // old one: a bare svg.logo (components.css keeps its drop-shadow) and the dots' box-shadow pulses as they were
  const { page, errors } = await open(b, st, '/bench');
  ok(await waitFor(page, "!!document.querySelector('.brand bb-logo svg') && document.readyState === 'complete'", 15000), '/bench is ready');
  await page.eval(`(function(){
    var st = document.createElement('style');
    st.textContent = '@keyframes old-live-dot { 50% { box-shadow: 0 0 0 4px rgba(var(--accent-rgb), 0.2); } } @keyframes old-b-pulse { 50% { box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.15); } }'
      + '#t-strip { position: fixed; left: 0; top: 0; z-index: 99999; background: #0a1628; padding: 40px; display: grid; grid-template-columns: repeat(2, 120px); row-gap: 40px; align-items: center; justify-items: center; } #t-strip > span { display: flex; align-items: center; }'
      + '#t-strip .old-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: old-live-dot 1.2s ease-in-out infinite; }'
      + '#t-strip .b-step.old { color: var(--accent); border-color: rgba(var(--accent-rgb), 0.6); background: rgba(var(--accent-rgb), 0.1); animation: old-b-pulse 1.2s ease-in-out infinite; }';
    document.head.appendChild(st);
    var d = document.createElement('div'); d.id = 't-strip';
    d.innerHTML = '<span id="t-new"><bb-logo></bb-logo></span><span id="t-old" style="display:inline-flex">' + window.BB.logoSvg(42) + '</span>'
      + '<span id="t-dn"><i class="live-dot on"></i></span><span id="t-do"><i class="old-dot"></i></span>'
      + '<span class="b-steps"><span class="b-step on" id="t-sn">GPU</span></span><span class="b-steps"><span class="b-step old" id="t-so">GPU</span></span>';
    document.body.appendChild(d); return 1; })()`);
  await sleep(500);
  // what is animated, and how: no filter and no box-shadow, anywhere in them
  const props = await page.eval(`(function(){ var out = {}; ['#t-new bb-logo', '.brand bb-logo', '#t-dn .live-dot', '#t-sn'].forEach(function (q) {
    var p = {}; document.querySelector(q).getAnimations({ subtree: true }).forEach(function (a) { a.effect.getKeyframes().forEach(function (k) { Object.keys(k).forEach(function (n) { if (!/^(offset|easing|composite|computedOffset)$/.test(n)) p[n] = 1; }); }); });
    out[q] = Object.keys(p).sort().join(','); }); return out; })()`);
  for (const [q, v] of Object.entries(props)) ok(v && !/filter|boxShadow/.test(v), q + ': animates ' + v + ', no filter or box-shadow (each frame of one was painted anew)');
  ok(/opacity/.test(await page.eval("document.querySelector('.brand bb-logo').getAnimations({ subtree: true }).filter(function (a) { return a.effect.pseudoElement === '::before'; }).map(function (a) { return a.effect.getKeyframes().map(function (k) { return Object.keys(k).join(); }).join(); }).join()")), 'the logo\'s glow: a layer of its own (::before), its opacity pulsed');
  ok(await page.eval("getComputedStyle(document.querySelector('.brand bb-logo > svg')).willChange === 'transform'"), 'the logo on a layer of its own (will-change: transform): the bee\'s frames repaint only it');
  // the look: the new beside the old at points of their cycles (1.5 s: the glow's peak; 0.6 s: the dots')
  // whole pixels, the size of the first: both pictures of one size
  let size = null;
  const rect = async (q) => {
    const r = await page.eval(`(function(){ var r = document.querySelector('${q}').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })()`);
    return size ? [r[0], r[1], size[0], size[1]] : r;
  };
  const pair = async (a, o, pad) => { size = null; const ra = await rect(a); size = [ra[2], ra[3]]; const ro = await rect(o); size = null; return picDiff(page, await shot(page, ra, pad), await shot(page, ro, pad)); };
  for (const [t, most] of [[0, 0.6], [750, 1.5], [1500, 0.7], [2200, 1.5]]) {
    await page.eval(FREEZE(t)); await sleep(150);
    const d = await pair('#t-new bb-logo', '#t-old svg', 28);
    ok(d.mean <= most, 'the logo at ' + t / 1000 + ' s as it was: mean difference ' + d.mean + ' of 255 (at most ' + most + '; the hexagon\'s edges are drawn a hair otherwise without a filter on it)', d);
  }
  for (const t of [0, 300, 600, 900]) {
    await page.eval(FREEZE(t)); await sleep(150);
    const d = await pair('#t-dn i', '#t-do i', 10);
    ok(d.mean <= 0.3, 'the live dot at ' + t / 1000 + ' s as it was (its ring scaled as the spread grew): ' + d.mean, d);
  }
  for (const [t, most] of [[0, 0.3], [600, 0.3], [300, 1.5]]) {
    await page.eval(FREEZE(t)); await sleep(150);
    const d = await pair('#t-sn', '#t-so', 8);
    ok(d.mean <= most, 'the step chip at ' + t / 1000 + ' s as it was (at its peak the same ring; between, the ring fades in rather than grows): ' + d.mean, d);
  }
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('the live dot and the step chip stand still under prefers-reduced-motion', async (b, st) => {
  const { page, errors } = await open(b, st, '/bench');
  ok(await waitFor(page, "document.readyState === 'complete'", 15000), '/bench is ready');
  await page.eval(`(function(){ var d = document.createElement('div'); d.id = 't-rm';
    d.innerHTML = '<span class="live-k"><i class="live-dot on"></i></span><span class="b-steps"><span class="b-step on">GPU</span></span>';
    document.body.appendChild(d); return 1; })()`);
  const anims = () => page.eval("['#t-rm .live-dot', '#t-rm .b-step'].map(function (q) { return document.querySelector(q).getAnimations({ subtree: true }).length; }).join()");
  eq(await anims(), '1,1', 'motion allowed: the dot and the chip each pulse');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(200);
  eq(await anims(), '0,0', 'reduced motion: neither pulses');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('the home page\'s key square is drawn only while it can be seen: not scrolled away, not in a hidden tab, not while a search runs; its document-wide size is set only when it changes', async (b, st) => {
  // its draws counted (each clears the canvas), and the document's --key-sq set
  const COUNT = `(function(){ window.__draws = 0; window.__keySq = 0; var c = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function () { if (this.canvas.parentNode && this.canvas.parentNode.id === 'key-sq') window.__draws++; return c.apply(this, arguments); };
    var sp = CSSStyleDeclaration.prototype.setProperty; CSSStyleDeclaration.prototype.setProperty = function (n) { if (n === '--key-sq') window.__keySq++; return sp.apply(this, arguments); }; })();`;
  const { page, errors } = await open(b, st, '/', [TARGET71, TAB, COUNT]);
  ok(await waitFor(page, "!!document.querySelector('#key-sq canvas') && window.__draws > 0", 15000), 'the key square is drawn');
  // room below it to scroll it away
  await page.eval("var sp = document.createElement('div'); sp.style.height = '3000px'; document.body.appendChild(sp); 1");
  const draws = async (ms) => { await page.eval('window.__draws = 0; 1'); await sleep(ms); return page.eval('window.__draws'); };
  ok((await draws(3500)) > 0, 'seen: it draws (a new key every 1.6 s)');
  await page.eval("window.scrollTo(0, document.body.scrollHeight); 1"); await sleep(700);
  ok(await page.eval("document.getElementById('key-sq').getBoundingClientRect().bottom < 0 && document.getElementById('target-try').getBoundingClientRect().bottom < 0"), '(scrolled away: the square and its tile above the screen)');
  eq(await draws(3500), 0, 'scrolled away: not drawn');
  await page.eval("window.scrollTo(0, 0); 1"); await sleep(300);
  ok((await draws(3500)) > 0, 'back on the screen: drawn again');
  await page.eval("document.documentElement.classList.add('bb-gpu-busy'); 1"); await sleep(700);
  eq(await draws(3500), 0, 'a search runs in this tab (bb-gpu-busy): not drawn');
  await page.eval("document.documentElement.classList.remove('bb-gpu-busy'); window.__setHidden(true); 1"); await sleep(700);
  eq(await draws(3500), 0, 'a hidden tab: not drawn');
  await page.eval('window.__setHidden(false); 1');
  // the page grows below the square, a few times (its ResizeObserver watches the body): its size is the same
  const k0 = await page.eval('window.__keySq');
  for (let i = 0; i < 5; i++) { await page.eval("var g = document.createElement('div'); g.style.height = '40px'; document.body.appendChild(g); 1"); await sleep(120); }
  eq(await page.eval('window.__keySq') - k0, 0, 'the page grew 5 times, the square\'s size did not: --key-sq is not set on the whole document again (it was, every time)');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(600);
  ok(await page.eval("window.__keySq > " + k0 + " && getComputedStyle(document.documentElement).getPropertyValue('--key-sq').trim() === document.querySelector('#key-sq canvas').style.width"), 'a narrower window: the square drawn smaller, --key-sq set to its new size', await page.eval("[getComputedStyle(document.documentElement).getPropertyValue('--key-sq'), document.querySelector('#key-sq canvas').style.width]"));
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('a burst of resize events lays the page out once, after it, not once each (home, /pool); /play\'s and /bench\'s look at the pool search only while seen, every 5 s', async (b, st) => {
  for (const p of ['/', '/pool']) {
    const { page, errors } = await open(b, st, p, [TARGET71]);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });
    ok(await waitFor(page, "document.readyState === 'complete'", 15000), p + ': loaded');
    await sleep(2500);
    await page.send('Performance.enable');
    const lay = async () => (await page.send('Performance.getMetrics')).metrics.find((m) => m.name === 'LayoutCount').value;
    const l0 = await lay();
    // 20 resize events in one go, as a drag sends them, each after a change of the page (a layout due)
    await page.eval("for (var i = 0; i < 20; i++) { document.body.style.paddingBottom = (i % 2) + 'px'; window.dispatchEvent(new Event('resize')); } 1");
    const l1 = await lay();
    ok(l1 - l0 <= 2, p + ': 20 resize events laid the page out ' + (l1 - l0) + ' times at once (each laid it out before)');
    await page.eval("document.body.style.paddingBottom = ''; 1");
    await sleep(400);
    ok(!errors.length, p + ': no script errors', errors);
    await page.close();
  }
  // the pool search's state, asked of BBPool.running(): counted
  const POOLSPY = `window.__runs = 0; window.BBPool = { running: function () { window.__runs++; return false; }, runAddr: function () { return ''; } };`;
  for (const p of ['/play', '/bench']) {
    const { page, errors } = await open(b, st, p, [TAB, POOLSPY]);
    ok(await waitFor(page, "document.readyState === 'complete' && window.__runs > 0", 15000), p + ': loaded');
    await sleep(500);
    let n = await page.eval('window.__runs');
    await sleep(6000);
    const seen = (await page.eval('window.__runs')) - n;
    ok(seen >= 1 && seen <= 2, p + ': seen, the pool search looked at ' + seen + ' time(s) in 6 s (every 5 s; it was every 1.5 s)');
    await page.eval('window.__setHidden(true); 1'); await sleep(200);
    n = await page.eval('window.__runs');
    await sleep(6000);
    eq((await page.eval('window.__runs')) - n, 0, p + ': hidden, not at all');
    n = await page.eval('window.__runs');
    await page.eval('window.__setHidden(false); 1'); await sleep(200);
    ok((await page.eval('window.__runs')) > n, p + ': shown again, at once');
    ok(!errors.length, p + ': no script errors', errors);
    await page.close();
  }
});

// The tuned shape (K, threads) is kept for the same card 7 days (bb-gpu-cfg) and tried first; older, or another
// card's, the card is tuned again. A stand-in engine: what was tried and tuned counted
const SHAPE = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  window.__tried = []; window.__tunes = 0;
  var g; Object.defineProperty(window, 'BBGpu', { configurable: true, get: function () { return g; }, set: function (v) { g = v;
    v.create = async function () { return { info: { vendor: 'v', architecture: 'a', device: 'd', description: window.__card || 'one' }, device: { lost: new Promise(function () {}), destroy: function () {} }, compileMs: 1, K: 24, threads: 1,
      fits: function () { return true; }, tryShape: async function (K, t) { window.__tried.push([K, t]); return true; }, tune: async function () { window.__tunes++; return { K: 12, threads: 64 }; },
      selftest: async function () { return true; }, lostReason: function () { return null; } }; };
  } });
})();`;
scenario('the tuned shape is kept for the same card 7 days (bb-gpu-cfg): tried first; older, or another card\'s, the card is tuned again', async (b, st) => {
  const cfg = (page) => page.eval("JSON.parse(localStorage.getItem('bb-gpu-cfg') || 'null')");
  const start = (page) => page.eval('window.BBP.gpuQuiet(function () {}).then(function () { return true; })');
  const { page, errors } = await open(b, st, null, [SHAPE]);
  for (const [name, set, tuned] of [
    ['none kept: tuned, the shape kept', null, true],
    ['kept 6 days ago for this card: tried, not tuned', (c) => Object.assign(c, { t: Date.now() - 6 * 864e5 }), false],
    ['kept 8 days ago: tuned again', (c) => Object.assign(c, { t: Date.now() - 8 * 864e5 }), true],
    ['kept for another card: tuned again', (c) => Object.assign(c, { gpu: 'v|a|d|other', t: Date.now() }), true],
  ]) {
    await page.go(st.base + '/pool/' + FINDER);
    ok(await waitFor(page, "!!window.BBP && document.readyState === 'complete'", 15000), name + ': loaded');
    if (set) { const c = set(await cfg(page)); await page.eval('localStorage.setItem(\'bb-gpu-cfg\', ' + JSON.stringify(JSON.stringify(c)) + '); 1'); }
    ok(await start(page), name + ': the engine started');
    const tried = await page.eval('window.__tried'), tunes = await page.eval('window.__tunes'), c = await cfg(page);
    ok(tunes === (tuned ? 1 : 0) && (tuned ? !tried.length : tried.length === 1 && tried[0][0] === 12 && tried[0][1] === 64), name, { tried, tunes });
    ok(!!c && c.v === 3 && c.K === 12 && c.threads === 64 && c.gpu === 'v|a|d|one' && (!tuned || Date.now() - c.t < 60000), name + ': kept for this card' + (tuned ? ', dated now' : ''), c);
  }
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

// A find record in the browser is forgotten a week after its key was published (done) or after our server said
// another find came first (second); before that it stays
scenario('a find record in this browser is forgotten a week after its key was published, or after "already found"; not before', async (b, st) => {
  const rec = (k, extra) => `localStorage.setItem('${k}', ${JSON.stringify(JSON.stringify(Object.assign({ v: 3, source: k === 'bb-win' ? 'pool' : 'play', commit: 'ab'.repeat(32), puzzle: 20, address: PZ.address(20), t: Date.now() - 20 * 864e5 }, extra)))});`;
  const D = 864e5;
  for (const [name, k, extra, gone] of [
    ['published 8 days ago', 'bb-win', { done: Date.now() - 8 * D }, true],
    ['published 6 days ago', 'bb-win', { done: Date.now() - 6 * D }, false],
    ['"already found" 8 days ago', 'bb-play-win', { second: { t: Date.now() - 8 * D } }, true],
    ['"already found" 6 days ago', 'bb-play-win', { second: { t: Date.now() - 6 * D } }, false],
  ]) {
    const { page, errors } = await open(b, st, null, [`try { if (!sessionStorage.getItem('x')) { ${rec(k, extra)} sessionStorage.setItem('x', '1'); } } catch (_) {}`]);
    await page.go(st.base + '/rules');
    ok(await waitFor(page, "!!window.BBKeep && document.readyState === 'complete'", 15000), name + ': loaded');
    const got = await page.eval(`JSON.stringify([!!window.BBKeep.get('${k === 'bb-win' ? 'pool' : 'play'}'), localStorage.getItem('${k}') !== null])`).then(JSON.parse);
    ok(gone ? !got[0] && !got[1] : got[0] && got[1], name + ': ' + (gone ? 'forgotten (gone from storage)' : 'kept'), got);
    ok(!errors.length, name + ': no script errors', errors);
    await page.close();
  }
});

// /pool's "key found" block: hidden in the HTML (a crawler must not read "the key is found" as news), shown only while
// the API announces a find whose claim is in a block, hidden again by "Search #N"
const FOUND = `window.EventSource = undefined;
  var f0 = window.fetch; window.fetch = function (u) { var p = String(u);
    if (/\\/api\\/pool$/.test(p)) return f0.apply(this, arguments).then(function (r) { return r.json().then(function (d) { d.found = { puzzle: d.puzzle, since: Math.floor(Date.now() / 1000) - 3600 }; d.puzzle = d.puzzle + 1; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); }); });
    return f0.apply(this, arguments); };`;
scenario('/pool: the "key found" block is hidden in the HTML and shown only for a find announced by the API', async (b, st) => {
  const html = await (await fetch(st.base + '/pool')).text();
  ok(/<div class="g-found" id="g-found" hidden>/.test(html), 'the served HTML: the block carries hidden');
  const seen = "(function(){ var e = document.getElementById('g-found'); return !e.hidden && e.offsetHeight > 0; })()";
  let { page, errors } = await open(b, st, '/pool');
  ok(await waitFor(page, "!!document.getElementById('g-addr') && document.readyState === 'complete'", 15000), '/pool is ready');
  await sleep(500);
  ok(!(await page.eval(seen)) && (await page.eval("document.documentElement.getAttribute('data-pool-st')")) === 'new', 'no find: the block stays hidden, the way in shows');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
  ({ page, errors } = await open(b, st, '/pool', [FOUND]));
  ok(await waitFor(page, seen, 10000), 'a find announced: the block shows', await page.eval("document.documentElement.getAttribute('data-pool-st')"));
  ok(/key is found/.test(await page.eval("document.getElementById('g-found').innerText")) && (await page.eval("document.querySelector('.g-new').offsetHeight + document.querySelector('.g-back').offsetHeight")) === 0, '... with its words, the other states hidden');
  await page.eval("document.getElementById('g-found-go').click(); 1");
  ok(await waitFor(page, "document.getElementById('g-found').hidden && document.documentElement.getAttribute('data-pool-st') === 'new'", 5000), '"Search #N": hidden again, the way in back');
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('the address search: results as you type, a word when there are none, and only a whole address opens', async (b, st) => {
  const A = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', B = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', C = 'bc1qwar0srrr7xfkvy5l643lydnw9re59gtzzwf5md';
  // the pool's top 50: three with an address of use here, then 47 more
  const ALL = [B, A, C].concat(Array.from({ length: 47 }, (_, i) => '3Q' + String(i).padStart(3, '0') + 'zXw7kv8f3t4bc7')).map((addr, i) => ({ addr, keys: i ? 1 : 2.46e12 }));
  const TOP = `(function(){ var f = window.fetch, ALL = ${JSON.stringify(ALL)}; window.__asked = []; window.fetch = function (u) { u = String(u); if (/\\/api\\/pool\\//.test(u)) window.__asked.push(u); if (!/\\/api\\/pool\\/top$/.test(u)) return f.apply(this, arguments);
    return Promise.resolve(new Response(JSON.stringify({ puzzle: 71, players: ALL }), { status: 200, headers: { 'content-type': 'application/json' } })); }; })();`;
  const { page, errors } = await open(b, st, '/rules', [TOP]);
  const type = (v) => page.eval(`(function(){ var i = document.getElementById('search-input'); i.focus(); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const enter = () => page.eval("document.getElementById('search').requestSubmit(); 1");
  const key = (k) => page.eval(`document.getElementById('search-input').dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true, cancelable: true })); 1`);
  const seen = () => page.eval("JSON.stringify([document.getElementById('search').classList.contains('open') ? 'open' : 'closed', [].map.call(document.querySelectorAll('#search-list [role=option]'), function (l) { return l.dataset.a + ' ' + l.querySelector('i').textContent + ' ' + l.querySelector('small').textContent; }), (document.querySelector('#search-list .say:not(.cap)') || {}).textContent || '', document.getElementById('search').classList.contains('bad'), location.pathname])").then(JSON.parse);
  ok(await waitFor(page, "document.readyState === 'complete' && !!document.getElementById('search-list')", 15000), 'loaded');
  await type(''); await sleep(400); eq((await seen())[0] + (await page.eval('window.__asked.length')), 'closed0', 'nothing typed: shut, the pool is not asked');
  await type('b'); await sleep(500); const one = await seen(); ok(one[0] === 'open' && one[1].length > 3, 'one letter: open', one[1].length);
  await type('bc1qw'); await sleep(500);
  eq(JSON.stringify((await seen()).slice(0, 2)), JSON.stringify(['open', [A + ' #2 1 keys', C + ' #3 1 keys']]), 'five letters: the searchers that have them, with their places');
  await enter(); await sleep(200);
  ok((await seen())[4] === '/rules' && (await page.eval("document.querySelector('#search-list .active').dataset.a")) === A, 'Enter with several: nothing opens, the first is marked');
  await key('ArrowDown');
  eq(await page.eval("document.querySelector('#search-list .active').dataset.a"), C, 'an arrow moves on');
  await type('BC1QZZZ'); await sleep(500);
  let v = await seen();
  ok(v[0] === 'closed' && !v[3], 'none has it: shut', v);
  await enter(); await sleep(300); v = await seen();
  ok(v[0] === 'open' && !v[1].length && /^Nobody in the top 50/.test(v[2]) && v[3] && v[4] === '/rules', 'Enter then: says so, marked wrong, stays here', v);
  const L = 'bc1qhkeejpqfes3azl'; // cut short: no searcher of the top has it
  for (const x of [L, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', B.slice(0, -1) + '3', 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv']) {
    await type(x); await enter(); await sleep(400); v = await seen();
    ok(v[3] && v[4] === '/rules' && /whole|^Nobody in the top 50/.test(v[2]), x.slice(0, 12) + '… (' + x.length + ' letters): not opened, the word under the field: ' + v[2], v);
  }
  await type(''); await sleep(500); eq((await seen())[0], 'closed', 'emptied: shut');
  await type('zXw7k'); await sleep(600); await key('Escape'); eq((await seen())[0], 'closed', 'Escape: shut');
  await type('zXw7k'); await sleep(600); v = await seen();
  ok(v[0] === 'open' && v[1].length === 47 && !v[2] && !v[3], 'letters many have: all of them, by rank', v[2]);
  const box = () => page.eval("(function(){ var l = document.getElementById('search-list'), o = l.querySelectorAll('[role=option]'), b = l.getBoundingClientRect(); return JSON.stringify([[].filter.call(o, function (x) { var r = x.getBoundingClientRect(); return r.top >= b.top - 1 && r.bottom <= b.bottom + 1; }).length, l.classList.contains('below')]); })()");
  eq(await box(), '[7,true]', 'seven in sight, the last one fading');
  await page.eval("var l = document.getElementById('search-list'); l.scrollTop = l.scrollHeight; 1"); await sleep(200);
  ok(/false/.test(await box()), 'scrolled to the end: no fade');
  for (let i = 0; i < 9; i++) await key('ArrowDown');
  ok(await page.eval("(function(){ var a = document.querySelector('#search-list .active').getBoundingClientRect(), b = document.getElementById('search-list').getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1; })()"), 'the arrows take the scroll along');
  const early = await page.eval("new Promise(function (ok) { var f = document.getElementById('search'), d = f.querySelector('.search-drop'), bad = 0; document.getElementById('search-input').blur(); var t0 = performance.now(); (function s() { if (d.offsetHeight > 4 && parseFloat(getComputedStyle(f).borderBottomLeftRadius) > 0) bad++; if (performance.now() - t0 < 600) requestAnimationFrame(s); else ok(bad); })(); })");
  eq(early, 0, 'folding: the field gets its lower corners back only once the list is gone');
  ok((await seen())[0] === 'closed' && (await page.eval("document.querySelector('.search-drop').offsetHeight")) <= 1, 'left: folded up');
  await type(A.slice(0, -1)); await enter();
  ok(await waitFor(page, `location.pathname === '/pool/${A}' && document.getElementById('s-bad') && document.getElementById('s-bad').offsetHeight === 0`, 10000), 'a top address without its last letter, Enter: that searcher');
  await type('bc1qrp33g0q5c'); await sleep(500); v = await seen();
  ok(v[0] === 'closed' && !(await page.eval("window.__asked.some(function (u) { return /rp33g0q5c$/.test(u); })")), 'a part of an address outside the top: nothing shown, nothing asked', v);
  await type('bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'); await sleep(600);
  ok(/no keys yet/.test((await seen())[1][0]), 'a whole address outside the top: found at the pool, no keys yet');
  // typed letter by letter, and taken away again: the pool is asked for the whole address alone
  for (const x of ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr']) {
    await page.eval(`(async function () { var i = document.getElementById('search-input'), x = '${x}'; window.__asked = []; i.focus();
      for (var n = 24; n <= 2 * x.length - 24; n++) { i.value = x.slice(0, n <= x.length ? n : 2 * x.length - n); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(function (r) { setTimeout(r, 135); }); } return 1; })()`);
    eq(await page.eval("window.__asked.filter(function (u) { return !/\\/top$/.test(u); }).join()"), '/api/pool/me?addr=' + x, x.slice(0, 5) + '… letter by letter: one question, for the whole address');
  }
  await type('bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'); await sleep(600);
  await page.eval("document.querySelector('#search-list [role=option]').click(); 1");
  ok(await waitFor(page, "/^\\/pool\\/bc1qrp33/.test(location.pathname) && document.readyState === 'complete'", 10000), 'a click opens it');
  await page.go(st.base + '/rules'); await waitFor(page, "document.readyState === 'complete'", 8000);
  await page.eval("(function () { var f = window.fetch; window.fetch = function (u) { return /pool\\/me[?]/.test(String(u)) ? new Promise(function () {}) : f.apply(this, arguments); }; })(); 1");
  await type(A); await enter();
  ok(await waitFor(page, `location.pathname === '/pool/${A}'`, 3000), 'Enter on a whole address opens it even with the pool not answering');
  await waitFor(page, "document.readyState === 'complete'", 8000);
  for (const x of [A.slice(0, -1), L, 'bc1qhkeej']) {
    await page.go(st.base + '/pool/' + x);
    ok(await waitFor(page, "document.querySelector('.page-title').textContent === 'Not a Bitcoin address'", 8000), 'the link /pool/' + x + ': "Not a Bitcoin address"');
    eq(await page.eval("[].filter.call(document.querySelectorAll('main > *'), function (e) { return e.offsetHeight > 0; }).length"), 2, '... the title and one note, no empty numbers');
  }
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

scenario('the menu: each section\'s own second row, the same after a move inside the page', async (b, st) => {
  const A = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', B = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3';
  const POOL = 'Overview My stats Rules Proof';
  const WANT = [['/', 'Puzzles', ''], ['/puzzle/71', 'Puzzles', ''], ['/pool', 'Pool', POOL, 'Overview'], ['/pool/' + A, 'Pool', POOL, 'My stats'], ['/pool/' + B, 'Pool', POOL, ''], ['/rules', 'Pool', POOL, 'Rules'],
    ['/proof', 'Pool', POOL, 'Proof'], ['/bench', 'Benchmark', ''], ['/learn', 'Learn', 'How it works Play', 'How it works'], ['/play', 'Learn', 'How it works Play', 'Play'], ['/donate', '', '']];
  const { page, errors } = await open(b, st, '/rules');
  const menu = () => page.eval("(function(){ var t = function (q) { return [].map.call(document.querySelectorAll(q), function (a) { return a.textContent; }).join(' '); }; return [location.pathname, t('.top .main-nav a'), t('.top .main-nav a.active'), t('.top .subtabs a:not([hidden])'), t('.top .subtabs a.on'), t('.top .subtabs a[aria-current=page]')].join('|'); })()");
  const want = (w) => [w[0], 'Puzzles Pool Benchmark Learn', w[1], w[2], w[3] || '', w[3] || ''].join('|');
  await page.eval("localStorage.removeItem('bb-addr'); 1"); await page.go(st.base + '/rules');
  await waitFor(page, "document.readyState === 'complete'", 8000);
  eq(await menu(), '/rules|Puzzles Pool Benchmark Learn|Pool|Overview Rules Proof|Rules|Rules', 'no address yet: no My stats');
  await page.eval(`localStorage.setItem('bb-addr', '${A}'); 1`);
  for (const w of WANT) { await page.go(st.base + w[0]); await waitFor(page, "document.readyState === 'complete'", 8000); eq(await menu(), want(w), w[0] + ': loaded'); }
  await page.eval('window.__same = 1');
  for (const w of WANT) {
    await page.eval(`BBNav.go('${w[0]}', true, true); 1`);
    await waitFor(page, `location.pathname === '${w[0]}'`, 8000); await sleep(250);
    eq(await menu() + (await page.eval('window.__same')), want(w) + '1', w[0] + ': moved to without a load');
  }
  ok(!errors.length, 'no script errors', errors);
  await page.close();
});

(async () => {
  const b = await launch();
  for (const sc of scenarios) {
    if (only && !sc.name.includes(only)) continue;
    console.log('\n' + sc.name);
    const st = await stack();
    try { await sc.fn(b, st); } catch (e) { ok(false, 'ran without throwing', e.stack); }
    await st.stop();
  }
  await b.close();
  done();
  process.exit(process.exitCode);
})();
