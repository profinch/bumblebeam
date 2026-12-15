/* BBP, shared by /play, /learn, /bench and the pool pages: formatting, the log, the GPU engine (created and
   self-tested once), CPU searches on Web Workers, and pausing work while the tab is hidden. */
(function () {
  'use strict';
  var S = window.BBSecp;

  function sup(n) { return String(n).split('').map(function (c) { return '⁰¹²³⁴⁵⁶⁷⁸⁹⁻'['0123456789-'.indexOf(c)] || c; }).join(''); }
  function int(x) { return Math.round(x).toLocaleString('en-US'); }
  function sci(x) {
    if (!isFinite(x)) return '∞';
    if (x < 1e6) return x >= 100 ? int(x) : (Math.round(x * 100) / 100).toString();
    var e = Math.floor(Math.log10(x)), m = x / Math.pow(10, e);
    return m.toFixed(2).replace(/\.?0+$/, '') + ' × 10' + sup(e);
  }
  // keys a second: always two decimals ("16.50 Mkeys/s", "165.00 Mkeys/s"; none for nothing: "0 keys/s"), the unit
  // chosen after rounding (999.996e6 is "1.00 Gkeys/s", never "1000.00 Mkeys/s"). The same as render.js's rate()
  function rate(x, unit) {
    var u = ['', 'k', 'M', 'G', 'T', 'P'], i = 0, f = function (v) { return v.toFixed(2); };
    x = Number(x) || 0;
    while (i < u.length - 1 && Number(f(x)) >= 1000) { x /= 1000; i++; }
    return (x ? f(x) : '0') + ' ' + u[i] + (unit || 'keys/s');
  }
  // a speed in tables and a chart's max: 340.00 keys/s below a thousand, then 40.78 k/s, 471.48 M/s, 1.72 G/s
  function rateS(x) {
    x = Number(x) || 0;
    return x < 1000 ? rate(x) : rate(x, '/s');
  }
  function words(x) {
    var n = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion', 'septillion'], i = 0;
    x = Number(x);
    if (!(x > 0)) return '0';
    while (x >= 1000 && i < n.length - 1) { x /= 1000; i++; }
    var r = x >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
    // rounded up to a thousand: the next word ("1 million", never "1000 thousand")
    if (r >= 1000 && i < n.length - 1) { r = 1; i++; }
    return r + (n[i] ? ' ' + n[i] : '');
  }
  // A GPU search runs on this page: nothing animates (CSS animations paused, the log's spinner turns once a second).
  // A page that keeps drawing holds WebGPU back behind the compositor (on Linux, in an occluded window, ~30x slower).
  function quiet(on) { document.documentElement.classList.toggle('bb-gpu-busy', !!on); }
  function isQuiet() { return document.documentElement.classList.contains('bb-gpu-busy'); }
  // a log <pre>, at most 300 lines. log.busy(text) adds a live last line (spinner, text, seconds) and returns
  // { set(text), done(final) }; log.clear()
  var SNAKE = '⣾⣽⣻⢿⡿⣟⣯⣷';
  function logTo(el) {
    var lines = [], live = null, timer = null, span = null;
    var esc = window.BB.esc;
    function stamp() { var d = new Date(), two = window.BB.two; return two(d.getHours()) + ':' + two(d.getMinutes()); }
    function liveText() {
      var sec = Math.floor((Date.now() - live.t0) / 1000);
      return live.stamp + '  ' + SNAKE[live.i % SNAKE.length] + ' ' + live.text + (sec >= 2 ? ' (' + sec + ' s)' : '');
    }
    function render() {
      var stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
      var html = lines.map(function (l) { return esc(l).replace(/★/g, '<span class="star">★</span>'); }).join('\n');
      if (live) html += (html ? '\n' : '') + '<span class="busy">' + esc(liveText()) + '</span>';
      el.innerHTML = html;
      span = live ? el.lastChild : null;
      if (stick) el.scrollTop = el.scrollHeight;
    }
    // spinner frames touch the live line alone: the 300 lines above are not laid out again 8 times a second
    function renderLive() {
      if (!live || !span || span.parentNode !== el) { render(); return; }
      var stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
      span.textContent = liveText();
      if (stick) el.scrollTop = el.scrollHeight;
    }
    function log(m) {
      lines.push(stamp() + '  ' + m);
      if (lines.length > 300) lines = lines.slice(lines.length - 300);
      render();
    }
    log.busy = function (text) {
      var me = { text: text, t0: Date.now(), i: 0, stamp: stamp() };
      live = me;
      // (once a second while a GPU search runs: quiet())
      if (!timer) timer = setInterval(function () { if (live) { live.i++; if (!isQuiet() || live.i % 8 === 0) renderLive(); } }, 120);
      render();
      return {
        set: function (t) { me.text = t; },
        done: function (final) {
          if (live === me) { live = null; clearInterval(timer); timer = null; }
          if (final) log(final); else render();
        },
      };
    };
    log.attach = function (el2) { el = el2; render(); };
    log.idle = function () { live = null; clearInterval(timer); timer = null; render(); };
    log.clear = function () { lines = []; live = null; clearInterval(timer); timer = null; render(); };
    return log;
  }
  // the GPU engine started quietly: its steps show only when it fails
  async function gpuQuiet(log) {
    var steps = [], ts = performance.now(), e;
    var b = log.busy ? log.busy('Starting the graphics card') : null;
    if (!b) log('Starting the graphics card…');
    try { e = await gpu(function (m) { steps.push(m); }); }
    catch (err) { if (b) b.done(); steps.forEach(function (m) { log('  ' + m); }); throw err; }
    var sec = (performance.now() - ts) / 1000;
    // words that name no card ("ANGLE", "Mozilla") are not shown
    var nm = gpuName(e), std = window.BBGpuName ? BBGpuName.of(nm, navigator.userAgent) : null;
    if (window.BBGpuName) nm = std ? std.name : 'The graphics card';
    // a start-up self-test that failed is shown even so
    steps.filter(function (m) { return /✗/.test(m); }).forEach(function (m) { log(m.trim()); });
    var ok = '✓ ' + nm + ' is ready: the self-test found every planted key' + (sec > 1 ? ' (' + sec.toFixed(1) + ' s)' : '') + '.';
    if (b) b.done(ok); else log(ok);
    return e;
  }
  function dur(sec) {
    if (!isFinite(sec)) return '∞';
    if (sec < 1) return '< 1 s';
    if (sec < 90) return Math.round(sec) + ' s';
    if (sec < 5400) return Math.round(sec / 60) + ' min';
    if (sec < 86400 * 2) return Math.round(sec / 3600) + ' h';
    var d = sec / 86400;
    if (d < 730) return int(d) + ' days';
    var y = d / 365.25;
    return (y >= 1e6 ? sci(y) : int(y)) + ' years';
  }
  function hex(b) { return '0x' + b.toString(16); }
  // 1st, 2nd, 3rd, 4th, 11th, 21st
  function nth(n) { var t = n % 100, d = n % 10; return n + (t >= 11 && t <= 13 ? 'th' : d === 1 ? 'st' : d === 2 ? 'nd' : d === 3 ? 'rd' : 'th'); }

  // ---------- visibility: work only while the tab is visible ----------
  // "Keep searching in the background" (off by default): a hidden tab then does not pause the work
  // (without storage: in memory for the page's life)
  var bgMem = false;
  function background(on) {
    if (on === undefined) { var v = window.BB.store('bb-bg'); return v === null ? bgMem : v === '1'; }
    bgMem = !!on;
    window.BB.store('bb-bg', on ? '1' : '0');
    tell();
    syncBg();
    return on;
  }
  function hidden() { return document.visibilityState === 'hidden' && !background(); }
  // a handler returning false is dropped
  var visHandlers = [];
  function tell() { var h = hidden(); visHandlers = visHandlers.filter(function (f) { return f(h) !== false; }); }
  document.addEventListener('visibilitychange', tell);
  // input[data-bg]: one listener on the document, so a checkbox on a page shown later (nav.js) works too
  function syncBg() { document.querySelectorAll('input[data-bg]').forEach(function (cb) { cb.checked = background(); }); }
  document.addEventListener('change', function (e) { if (e.target && e.target.matches && e.target.matches('input[data-bg]')) background(e.target.checked); });
  syncBg();

  // ---------- GPU ----------
  var gpuP = null;
  var GPU_WAIT = window.BBGpuWait || 90000; // (tests shorten it)
  // the shape (K, threads) tune() found, kept with the card it was found for and when (t); /bench measures it again,
  // and so does the next start a week on (a pick on a busy day is not kept for good)
  var SHAPE_DAYS = 7;
  function cardId(e) { var i = (e && e.info) || {}; return [i.vendor, i.architecture, i.device, i.description].join('|'); }
  function keptShape(e) {
    try { var k = JSON.parse(window.BB.store('bb-gpu-cfg') || 'null'), age = Date.now() - (Number(k && k.t) || 0); return k && k.v === 3 && k.gpu === cardId(e) && age >= 0 && age < SHAPE_DAYS * 86400000 && e.fits(k.K, k.threads) ? k : null; } catch (_) { return null; }
  }
  function keepShape(e, s) { window.BB.store('bb-gpu-cfg', JSON.stringify({ v: 3, K: s.K, threads: s.threads, gpu: cardId(e), t: Date.now() })); }
  function gpu(log, opts) {
    if (!gpuP) {
      // a start that never ends (stuck driver) is given up after GPU_WAIT, so the next Start asks for the card afresh
      var gaveUp = false;
      var limit = new Promise(function (_, no) { setTimeout(function () { gaveUp = true; no(new Error('The graphics card did not start in ' + GPU_WAIT / 1000 + ' s. Close other tabs or programs that use it (games, video, another search), or reload the page, then press Start again.')); }, GPU_WAIT); });
      gpuP = Promise.race([limit, (async function () {
        log && log('Starting WebGPU and compiling the engine (the first time takes a few seconds, then the browser keeps it)…');
        var e = await window.BBGpu.create(Object.assign({}, opts, { log: log }));
        // too late: free its memory instead of lingering
        if (gaveUp) { try { e.device.destroy(); } catch (_) { /* gone */ } throw new Error('started too late'); }
        // a GPU lost later (driver reset) is forgotten, so the next Start does not get the dead engine
        e.device.lost.then(function () { if (gpuP === mine) gpuP = null; });
        log && log('Compiled in ' + (e.compileMs / 1000).toFixed(1) + ' s.');
        // given up meanwhile (a tune or a self-test that took too long): the engine freed, not left running for nobody
        function late() { if (gaveUp) { try { e.device.destroy(); } catch (_) { /* gone */ } throw new Error('started too late'); } }
        if (!opts) {
          var k = keptShape(e);
          // not tuned in a hidden tab: its slow timers would measure a slow card (the default shape runs instead)
          if (k && (await e.tryShape(k.K, k.threads))) { /* the kept shape */ }
          else if (document.visibilityState !== 'hidden') {
            log && log('Fitting the engine to this graphics card (once)…');
            k = await e.tune({ seconds: 0.3, warm: 0.6 });
            keepShape(e, k);
          }
          late();
        }
        // The self-test: keys in random places, every thread working (a new card, or one back after its driver
        // reset). A failure is a hard fault like the search's: counted, the test again; at the limit of faults the
        // error says so (paused), and the pool page starts again by itself later.
        for (;;) {
          log && log((2 * e.K + 1) + ' keys a step, ' + e.threads + ' threads. Self-test against the reference:');
          try { await e.selftest(function (m) { log && log('  ✓ ' + m); }); late(); break; } catch (err) {
            if (gaveUp) throw err;
            if (e.lostReason && e.lostReason()) throw err;
            var why = String(err && err.message || err).replace(/^self-test: /, '');
            log && log('  ✗ ' + why);
            if (card.fault()) {
              try { e.device.destroy(); } catch (_) { /* gone */ }
              var pe = new Error('The graphics card failed its self-test (' + why + '), its ' + nth(card.get().length) + ' fault in 30 minutes');
              pe.paused = true; throw pe;
            }
          }
        }
        card.suspect = false;
        return e;
      })()]);
      var mine = gpuP;
      gpuP.catch(function () { if (gpuP === mine) gpuP = null; });
    }
    return gpuP;
  }
  // The card's hard faults (its checks failed for good, a report failed, a self-test failed, the device was lost):
  // their times over the last 30 minutes, every tab's, in localStorage (else in memory) so a reload does not forget
  // them. Only same-origin pages can write there; what does not parse as written here is ignored.
  var HEALTH = 'bb-gpu-health', HEALTH_MS = 30 * 60000, healthMem = [], pauseMem = 0;
  var card = {
    LIMIT: 3,
    // a fault since this page's engine last passed a full self-test: it is tested before it searches again
    suspect: false,
    get: function () {
      var h = null, now = Date.now();
      try { h = JSON.parse(window.BB.store(HEALTH) || 'null'); } catch (_) { h = null; }
      return (h && Array.isArray(h.fails) ? h.fails : healthMem).filter(function (t) { return typeof t === 'number' && now - t < HEALTH_MS && t <= now + 60000; }).slice(-10);
    },
    // a hard fault, counted: true at the LIMIT-th in 30 minutes (the search pauses)
    fault: function () {
      var f = card.get();
      f.push(Date.now()); healthMem = f; faults.faults++; card.suspect = true;
      window.BB.store(HEALTH, JSON.stringify({ fails: f })); // else in memory
      return f.length >= card.LIMIT;
    },
    // this tab's search, paused by the faults until `until` (sessionStorage: a reload of the tab keeps it);
    // paused(): that time, or 0
    pause: function (until) { pauseMem = until; try { sessionStorage.setItem('bb-gpu-pause', String(until)); } catch (_) { /* in memory */ } },
    unpause: function () { pauseMem = 0; try { sessionStorage.removeItem('bb-gpu-pause'); } catch (_) { /* in memory */ } },
    paused: function () {
      var u = pauseMem;
      try { u = Number(sessionStorage.getItem('bb-gpu-pause')) || u; } catch (_) { /* in memory */ }
      return u > 0 ? Math.min(u, Date.now() + 3600000) : 0;
    },
    // A relapse (logged and counted, nothing more): gpu-wrong again within 30 minutes of a self-test that replayed
    // the keys the card got wrong and passed. The replay walks them in a one-step dispatch: a fault that depends on
    // the dispatch's shape passes it, and the card searches and fails again. replayed(): such a test passed;
    // wrong(): a gpu-wrong, the minutes since that test if it is a relapse (counted), else -1
    replayAt: 0,
    replayed: function () { card.replayAt = Date.now(); },
    wrong: function () {
      var t = card.replayAt, now = Date.now();
      card.replayAt = 0;
      if (!t || now - t >= HEALTH_MS || now < t) return -1;
      faults.relapses++;
      return Math.round((now - t) / 60000);
    },
  };
  // the engine's troubles since the last credited report, sent with it for the pool's statistics (api/pool.js
  // fault_stats): failed checks, repair passes, hard faults, pauses, relapses. Counted here, taken by a report
  var faults = { checks: 0, repairs: 0, faults: 0, pauses: 0, relapses: 0 };
  function takeFaults() { var s = faults; faults = { checks: 0, repairs: 0, faults: 0, pauses: 0, relapses: 0 }; return s; }
  function countFault(k) { if (faults[k] !== undefined) faults[k]++; }
  // WebGPU tells only vendor and generation; WebGL in Chrome and Edge still tells the model. Shown, kept nowhere.
  var glName;
  function webglModel() {
    if (glName !== undefined) return glName;
    glName = null;
    try {
      var gl = document.createElement('canvas').getContext('webgl');
      var ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      var r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
      var m = /ANGLE \([^,]*,\s*([^(,]+?)\s*(\(0x[0-9a-f]+\))?\s*(Direct3D|OpenGL|Vulkan|Metal|,|\))/i.exec(r || '');
      glName = (m ? m[1] : r || '').trim() || null;
      var lose = gl && gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    } catch (_) { /* no WebGL */ }
    return glName;
  }
  function gpuName(e) {
    var i = (e && e.info) || {};
    var gen = [i.vendor, i.architecture].filter(Boolean).join(', ');
    var model = i.description || webglModel();
    return model ? model + (gen ? ' (' + gen + ')' : '') : gen || 'GPU';
  }
  function hasGpu() { return !!(navigator.gpu); }
  // why there is no WebGPU here, in words a visitor can act on
  function noGpuWhy() {
    if (navigator.gpu) return '';
    if (!window.isSecureContext) return 'Browsers allow WebGPU only on a secure page (https), and this one was opened over plain http. Open it at its https address.';
    var ua = navigator.userAgent;
    if (/Firefox\//.test(ua)) return 'Firefox has WebGPU only on Windows (from version 141). Chrome or Edge has it everywhere.';
    if (/Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return 'Safari has WebGPU from version 26 (macOS 26, iOS 26). Update it, or use Chrome or Edge.';
    if (/Chrome\//.test(ua)) return 'WebGPU is off in this browser: update it (Chrome or Edge 113 or newer), and check chrome://gpu that the graphics card is not blocked.';
    return 'This browser has no WebGPU. Chrome or Edge 113 or newer, or Safari 26, has it.';
  }

  // ---------- CPU: a worker per thread, each with its own slice ----------
  function threads() { return Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1)); }
  function worker() { return new Worker('/engine/cpu-worker.js'); }

  // brute force [from, to] over n workers; handle { stop(), done: Promise<BigInt|null> }; onProgress({checked, total, rate,
  // seconds, pos}). target: a hash160 hex or an array (first = main); onHit(key, index) for the others. pos: where each
  // worker is ({ cpu: 1, n, checked: [...] }); resume: such a pos, each worker going on from there (with as many
  // workers as it had: its part of the range is theirs)
  // load(): the share of the time the workers search (1: all of it), read as they go, so a change takes at once: a
  // cycle of a second, searching that share of it and resting the rest (the run still reaches its end)
  function cpuSearch(from, to, target, n, onProgress, onHit, resume, load) {
    from = BigInt(from); to = BigInt(to);
    var total = to - from + 1n, ws = [], done = 0, checked = [], t0 = performance.now(), pausedAt = 0, finished = false;
    n = Math.max(1, Math.min(n, Number(total < 1000n ? 1n : BigInt(n))));
    var base = resume && resume.cpu && resume.n === n && resume.checked && resume.checked.length === n ? resume.checked.map(Number) : null;
    var slice = total / BigInt(n), resolve;
    var handle = { done: new Promise(function (r) { resolve = r; }) };
    var hid = false, rest = false, duty = 0;
    function pauseAll() { var p = hid || rest; ws.forEach(function (w) { w.postMessage({ pause: p }); }); }
    function finish(key) {
      if (finished) return; finished = true;
      clearInterval(duty);
      ws.forEach(function (w) { w.terminate(); });
      resolve(key);
    }
    handle.stop = function () { finish(null); };
    for (var i = 0; i < n; i++) {
      var a = from + slice * BigInt(i), b = i === n - 1 ? to : a + slice - 1n, b0 = base ? base[i] : 0;
      checked.push(b0);
      // its part searched to the end before: no worker
      if (a + BigInt(b0) > b) { if (++done === n) setTimeout(function () { finish(null); }, 0); continue; }
      var w = worker();
      (function (i, w) {
        w.onmessage = function (e) {
          var m = e.data;
          if (m.type === 'progress') {
            checked[i] = b0 + m.ops;
            var c = checked.reduce(function (s, x) { return s + x; }, 0), sec = (performance.now() - t0) / 1000, c0 = base ? base.reduce(function (s, x) { return s + x; }, 0) : 0;
            if (onProgress) onProgress({ checked: BigInt(c), total: total, rate: (c - c0) / sec, seconds: sec, pos: { cpu: 1, n: n, checked: checked.slice() } });
          } else if (m.type === 'hit') {
            if (onHit) onHit(BigInt('0x' + m.key), m.index);
          } else if (m.type === 'done') {
            if (m.key) finish(BigInt('0x' + m.key));
            else if (++done === n) finish(null);
          }
        };
        // a thread that stopped (out of memory, a script error): ends like a Stop, and handle.failed says so (the pool's
        // CPU engine must not take it for a finished search)
        w.onerror = function (err) {
          console.error(err);
          if (!handle.failed) { handle.failed = new Error('a processor thread stopped' + (err && err.message ? ': ' + err.message : '')); handle.failed.code = 'cpu-worker'; }
          finish(null);
        };
        w.postMessage({ mode: 'brute', from: (a + BigInt(b0)).toString(16), to: b.toString(16), targets: target });
      })(i, w);
      ws.push(w);
    }
    visHandlers.push(function (h) {
      if (finished) return false;
      hid = h; pauseAll();
      if (h) pausedAt = performance.now(); else if (pausedAt) { t0 += performance.now() - pausedAt; pausedAt = 0; }
    });
    if (hidden()) { hid = true; pauseAll(); }
    if (load) duty = setInterval(function () {
      var f = Math.max(0.05, Math.min(1, Number(load()) || 1)), r = f < 1 && (performance.now() % 1000) >= f * 1000;
      if (r !== rest) { rest = r; pauseAll(); }
    }, 50);
    return handle;
  }

  // one worker running one job (/learn's races)
  function cpuJob(msg, onProgress) {
    var w = worker(), resolve, finished = false, t0 = performance.now(), pausedAt = 0;
    var handle = { done: new Promise(function (r) { resolve = r; }) };
    function finish(k) { if (finished) return; finished = true; w.terminate(); resolve(k); }
    handle.stop = function () { finish(undefined); };
    handle.seconds = function () { return (performance.now() - t0) / 1000; };
    w.onmessage = function (e) {
      if (e.data.type === 'progress') { if (onProgress) onProgress(e.data, (performance.now() - t0) / 1000); }
      else if (e.data.type === 'done') finish(e.data.key ? BigInt('0x' + e.data.key) : null);
    };
    w.onerror = function (err) { console.error(err); finish(null); };
    visHandlers.push(function (h) {
      if (finished) return false;
      w.postMessage({ pause: h });
      if (h) pausedAt = performance.now(); else if (pausedAt) { t0 += performance.now() - pausedAt; pausedAt = 0; }
    });
    w.postMessage(msg);
    return handle;
  }

  // The server's clock minus this device's (ms), from the Date header of its answers to a POST (never cached): the
  // pool's deadlines are the server's (a lease's `expires`), and a device's clock may be hours off. 0 while within 30 s.
  // Taken only from an answer known to be the API's own (noteDate(a) by its caller, pool.js api(), once it has checked
  // the answer): a captive portal's or a proxy's page with a wrong Date would have the pool's deadlines look past
  function noteDate(a) {
    var d = Date.parse((a && a._date) || '');
    if (isFinite(d)) { var k = d - Date.now(); skew = Math.abs(k) > 30000 ? k : 0; }
  }
  var skew = 0;
  // the server's time now, ms
  function serverNow() { return Date.now() + skew; }
  // head.js's: an Error with .status on a refusal
  function get(path) { return window.BBLive.get(path); }
  // A refusal that asking again cannot change carries .refused: the API's own JSON answer ({ error }) with a 4xx other
  // than 408, 429 or 403. Any answer that is not the API's JSON (a proxy's or a portal's page, also a 404, 409 or 410:
  // a wrong route or maintenance in front of it says nothing of the lease), a 429 or 403 from a proxy or CDN in front
  // (nginx's rate zone, Cloudflare), a 5xx, no network or no answer in `ms` (30 s) may pass later: no .refused
  // (.status where there is one), so a finished piece's report is sent again, not thrown away
  function post(path, body, ms) {
    var ctl = window.AbortController ? new AbortController() : null, wait = ms || window.BBPostMs || 30000;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, wait) : 0;
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        // (its Date, for noteDate once the caller knows the answer is the API's own)
        var date = r.headers ? r.headers.get('date') : null;
        return r.text().catch(function () { return ''; }).then(function (t) {
          var j = null;
          try { j = JSON.parse(t); } catch (_) { j = null; }
          if (r.ok) { var out = j && typeof j === 'object' ? j : {}; try { Object.defineProperty(out, '_date', { value: date, enumerable: false }); } catch (_) { /* frozen */ } return out; }
          var api = !!(j && typeof j === 'object' && typeof j.error === 'string'), st = r.status;
          var err = new Error(api ? j.error : 'the server answered ' + st);
          err.status = st;
          err.refused = api && st >= 400 && st < 500 && st !== 408 && st !== 429 && st !== 403;
          throw err;
        });
      }, function (e) {
        throw e && e.name === 'AbortError' ? new Error('no answer in ' + Math.round(wait / 1000) + ' s') : e;
      })
      .finally(function () { clearTimeout(timer); });
  }

  window.BBP = { S: S, card: card, takeFaults: takeFaults, countFault: countFault, quiet: quiet, sup: sup, int: int, sci: sci, rate: rate, rateS: rateS, words: words, dur: dur, hex: hex, hidden: hidden, background: background, gpuQuiet: gpuQuiet, keepShape: keepShape, syncBg: syncBg, logTo: logTo, gpuName: gpuName, hasGpu: hasGpu, noGpuWhy: noGpuWhy, threads: threads, cpuSearch: cpuSearch, cpuJob: cpuJob, get: get, post: post, serverNow: serverNow, noteDate: noteDate };
})();
