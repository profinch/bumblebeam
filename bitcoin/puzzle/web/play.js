/* /play: search one puzzle's keyspace on the GPU (engine/gpu.js) or the CPU (engine/cpu-worker.js). */
(function () {
  'use strict';
  // a pool search kept alive by nav.js owns the graphics card
  function poolBusy() { return !!(window.BBPool && window.BBPool.running()); }
  var P = window.BBP, S = P.S;
  function $(id) { return document.getElementById(id); }
  var esc = window.BB.esc;
  function date(t) { return t ? new Date(t * 1000).toISOString().slice(0, 10) : ''; }

  var puzzles = [], target = 0, engine = P.hasGpu() && !poolBusy() ? 'gpu' : 'cpu', run = null;
  var LOTTERY = 'lottery';
  function knownRate() {
    if (engine === 'cpu') return P.threads() * 250000;
    var r = 0; try { r = Number(localStorage.getItem('bb-gpu-rate')) || 0; } catch (_) { /* no storage */ }
    return r || 1.5e8;
  }
  var pick = null; // ui/components/dd.js
  function sel() { return pick ? pick.value() : ''; }
  function puzzleN() { return sel() === LOTTERY ? target : Number(sel()); }
  function cur() { return puzzles[puzzleN() - 1]; }

  function fillSelect() {
    var opts = puzzles.filter(function (p) { return p.status === 'solved' && !p.unread && p.n >= 10 && p.n <= 48; }).map(function (p) {
      return { v: p.n, label: '#' + p.n + ', solved ' + date(p.solved && p.solved.time).slice(0, 4) };
    });
    // the lottery: the open puzzle the pool searches (none while /api/puzzles names none)
    if (target) opts.push({ v: LOTTERY, label: '#' + target + ', open' });
    var want = new URLSearchParams(location.search).get('n');
    var ok = opts.some(function (o) { return String(o.v) === want; });
    if (!pick) pick = window.BB.dropdown($('p-puzzle'), show);
    pick.options(opts, ok ? want : (engine === 'gpu' ? '32' : '26'));
    show();
  }

  var ks = null, ksN = 0, ksD = [];
  // rate (during a search): digits that cycle many times between two updates show a random value, which is what the
  // eye would see (progress comes in whole batches, so they would otherwise sit still)
  function ksShow(key, rate) {
    var h = key.toString(16).padStart(64, '0'), n = ksD.length, blur = 0;
    if (rate) while (blur < n && Math.pow(16, blur + 1) < rate * 0.12) blur++;
    ks.show(ksD.map(function (d, i) { return i >= n - blur ? d.vals[Math.floor(Math.random() * d.vals.length)] : parseInt(h[64 - n + i], 16); }), false);
  }
  function show() {
    var p = cur(); if (!p) return;
    var lot = sel() === LOTTERY, n = p.n, size = Math.pow(2, n - 1);
    $('p-addr').textContent = p.address;
    if (!run && $('slot-t')) {
      slotInit(p.address);
      $('r-checked').textContent = '0'; $('r-share').innerHTML = '&nbsp;'; $('r-rate').innerHTML = '&nbsp;'; $('r-engine').innerHTML = '&nbsp;';
      $('r-time').textContent = '0 s'; $('r-left').innerHTML = '&nbsp;'; $('r-bar').style.width = '0%';
    }
    if (!ks) ks = BBKeySquare($('p-ksq'), $('p-kcount').parentNode);
    if (ksN !== n) { ksN = n; ksD = ks.setN(n); $('p-kcount').innerHTML = (64 - ksD.length) + ' known | <b>' + ksD.length + ' to find</b>'; }
    $('p-range').textContent = '0x' + (1n << BigInt(n - 1)).toString(16) + ' … 0x' + ((1n << BigInt(n)) - 1n).toString(16);
    $('p-keys').textContent = '2' + P.sup(n - 1) + ' = ' + P.sci(size);
    var r = knownRate();
    $('p-eta').textContent = lot ? 'half the keyspace: ' + P.dur(size / 2 / r) : 'about ' + P.dur(size / 2 / r) + ' on average, ' + P.dur(size / r) + ' at most';
    $('p-status').textContent = p.status === 'solved' ? 'its key is known' : 'open';
    $('p-lottery').hidden = !lot;
    // the open target's own numbers (the page says #71 until the list is read)
    if (lot) {
      $('p-lot-n').textContent = '#' + n; $('p-lot-bits').textContent = '2' + P.sup(n - 1);
      $('p-lot-btc').textContent = p.balance > 0 ? Math.round(p.balance * 100) / 100 + ' BTC' : 'Its prize';
    }
    document.querySelectorAll('#p-engine button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-e') === engine); });
    $('p-engine-note').textContent = engine === 'gpu' ? (P.hasGpu() ? 'your graphics card (WebGPU)' : 'no WebGPU here') : P.threads() + ' CPU threads' + (poolBusy() ? '. The graphics card is busy with your pool search.' : P.hasGpu() ? '' : '. No WebGPU here: ' + P.noGpuWhy());
  }
  document.querySelectorAll('#p-engine button').forEach(function (b) {
    b.addEventListener('click', function () {
      if (run) return;
      engine = b.getAttribute('data-e');
      if (engine === 'gpu' && (!P.hasGpu() || poolBusy())) { engine = 'cpu'; }
      show();
    });
  });
  // nothing may start while the pool searches in this tab (nav.js)
  var POOL_TIP = 'Your pool search is running: stop it on the pool page to play';
  function poolGate() {
    var busy = poolBusy();
    [$('p-start')].concat(Array.prototype.slice.call(document.querySelectorAll('#p-engine button'))).forEach(function (b) {
      var off = busy || (b.dataset.e === 'gpu' && !P.hasGpu());
      if (!run && !starting) b.disabled = off;
      if (busy) b.title = POOL_TIP; else if (b.title === POOL_TIP) b.removeAttribute('title');
    });
  }
  poolGate();
  // the pool search only starts on its own page, so here it can only have ended: looked at every 5 s while the tab is
  // seen (head.js), and at once when it is shown again
  var poolTimer = window.BBLive.every(poolGate, 5000);
  // the puzzle and the engine stay as they are while a search runs or starts (Start and Stop say the rest)
  function lockPicks(on) {
    var dd = document.querySelector('#p-puzzle .dd-btn'); if (dd) dd.disabled = on;
    document.querySelectorAll('#p-engine button').forEach(function (b) { b.disabled = on; });
    if (!on) poolGate();
  }
  // left: nav.js swapped in another page (a find still being sealed is kept there all the same: keep.js holds the page)
  var left = false;
  window.addEventListener('bb:leave', function () { left = true; poolTimer.stop(); stopAsked = true; if (run) run.stop(); if (ks) ks.destroy(); }, { once: true });

  var log = P.logTo($('r-log'));
  function state(t, cls) { $('p-state').className = 'pill-status' + (cls ? ' ' + cls : ''); $('p-state-t').textContent = t; }

  function onVis() {
    if (!run) return;
    if (P.hidden()) state('paused: the tab is hidden', 'demo'); else state('searching');
  }
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('bb:leave', function () { document.removeEventListener('visibilitychange', onVis); }, { once: true });


  // Stop (or leaving the page) while the graphics card starts, before there is a search to stop
  var stopAsked = false, starting = false;
  // an open prize's key: the key stays in this page until keep.js has sealed and kept the find; a seal that fails is
  // tried again every 10 s while the tab is open (keep.js hold(), as the pool's win() and the lucky key)
  function keep(o) {
    return new Promise(function (ok) {
      window.BBKeep.hold(o, { kept: ok, failed: function (e) {
        log('✗ The find could not be sealed in this browser yet (' + (e && e.message || e) + '): it is tried again every 10 s. Keep this tab open; if this goes on, write to support@bumblebeam.org.');
      } });
    });
  }
  function opens(p, key) { return S.hash160ToAddress(S.hash160OfKey(key)) === p.address; }
  // the lottery's puzzle counts as open whatever the server says: a wrong "solved" must not put the key on a picture
  // to share
  function isOpen(p, lot) { return lot || p.status !== 'solved'; }
  function keepFind(p, key, sec) { return keep({ source: 'play', key: key, puzzle: p.n, address: p.address, payout: window.BB.addr(), secs: sec }); }

  async function start() {
    var p = cur(); if (!p || run || starting) return;
    // load the find's code before a find (keep.js): a hit is sealed and kept first, then shown
    window.BBKeep.card().catch(function () { /* at the find, again */ });
    var lot = sel() === LOTTERY, n = p.n;
    var lo = 1n << BigInt(n - 1), hi = (1n << BigInt(n)) - 1n, from = lo, to = hi;
    if (lot) {
      var r = new Uint32Array(3); crypto.getRandomValues(r);
      var off = ((BigInt(r[0]) << 64n) | (BigInt(r[1]) << 32n) | BigInt(r[2])) % (hi - lo + 1n);
      // the CPU's ticket is 2^40 keys from there, never past the puzzle's last key
      from = lo + off; to = engine === 'cpu' && from + (1n << 40n) < hi ? from + (1n << 40n) : hi;
    }
    var targetHex = S.addressToHash160(p.address), size = Number(to - from + 1n);
    $('p-run').hidden = false; $('p-found').hidden = true; log.clear();
    var oldFw = document.querySelector('.kf-key .fw'); if (oldFw) oldFw.remove();
    $('p-start').disabled = true; $('p-stop').disabled = false; lockPicks(true);
    $('r-checked').textContent = '0'; $('r-bar').style.width = '0%';
    state('starting');
    // (where it starts is not shown: the key of an open prize lies just past it)
    if (lot) log('Starting at a random point in the keyspace of #' + n + ': a lottery ticket, not a search of all of it.');
    var mile = 0, busy = null;
    slotInit(p.address); var slotAt = 0; ks.setFound(false);
    var onProgress = function (x) {
      if (left) return; // another page's now
      var c = Number(x.checked);
      if (busy) busy.set(lot ? 'Searching from a random point: ' + P.words(c) + ' keys so far' : 'Searching #' + n + ': ' + Math.floor(Math.min(1, c / size) * 100) + '%'); lastChecked = c;
      if (!lot && c / size >= (mile + 1) / 4 && c < size) { while (c / size >= (mile + 1) / 4) mile++; log(mile * 25 + '% of the keyspace checked, at most ' + P.dur((size - c) / Math.max(x.rate, 1)) + ' left at ' + P.rate(x.rate) + '.'); }
      $('r-checked').textContent = c < 1e6 ? P.int(c) : P.words(c);
      $('r-share').textContent = lot ? '1 in ' + P.sci(Math.pow(2, n - 1) / Math.max(c, 1)) + ' of the keyspace' : pct(c / size) + ' of the keyspace';
      $('r-rate').textContent = P.rate(x.rate);
      $('r-time').textContent = P.dur(x.seconds);
      $('r-left').textContent = lot ? '' : 'up to ' + P.dur((size - c) / Math.max(x.rate, 1)) + ' left';
      // the lottery's square shows no digit of the key being checked (an open prize's key lies just past it)
      if (performance.now() - slotAt > 120) { slotAt = performance.now(); var kNow = from + BigInt(Math.max(0, Math.floor(c))); slotShow(S.hash160ToAddress(S.hash160OfKey(kNow))); ksShow(kNow, lot ? Infinity : x.rate); }
      $('r-bar').style.width = (lot ? 100 * c / Math.pow(2, n - 1) : Math.min(100, 100 * c / size)) + '%';
      if (!P.hidden()) state('searching');
      if (engine === 'gpu' && x.seconds > 3) { try { localStorage.setItem('bb-gpu-rate', String(Math.round(x.rate))); } catch (_) { /* no storage */ } }
    };
    var t0 = performance.now(), key, lastChecked = 0;
    // the key the moment the engine hits it, an open prize's sealed and kept at once: the search's last readback can
    // still fail after it (the GPU's handle then rejects)
    var hit = null;
    var onHit = function (k, i) {
      if (i !== 0 || hit) return;
      var s = (performance.now() - t0) / 1000;
      hit = { key: k, sec: s, kept: opens(p, k) && isOpen(p, lot) ? keepFind(p, k, s) : null };
    };
    stopAsked = false; starting = true;
    try {
      if (engine === 'gpu') {
        var e = await P.gpuQuiet(log);
        if (!stopAsked) {
          $('r-engine').textContent = P.gpuName(e).replace(/\s*\(.*\)$/, ''); // the model only
          // (a lottery ticket's size is not told: it runs to the keyspace's end, so it would tell where it starts)
          log(lot ? 'Searching #' + n + ' from a random point.' : 'Searching ' + P.words(size) + ' keys of #' + n + '.');
          run = e.search(from, to, targetHex, onProgress, { isPaused: P.hidden, onHit: onHit });
        }
      } else {
        $('r-engine').textContent = P.threads() + ' CPU threads';
        log((lot ? 'Searching #' + n + ' from a random point' : 'Searching ' + P.words(size) + ' keys of #' + n) + ' on ' + P.threads() + ' CPU threads.');
        // the key told the moment a worker meets it (onHit), as the GPU tells it
        run = P.cpuSearch(from, to, targetHex, P.threads(), onProgress, onHit);
      }
      if (run) {
        state('searching');
        busy = log.busy('Searching #' + n);
        key = await run.done;
        busy.done(); busy = null;
      } else key = null;
    } catch (err) {
      if (busy) { busy.done(); busy = null; }
      log('✗ ' + (err && err.message || err));
      if (!left) state('failed', 'off');
      if (engine === 'gpu') log('The GPU engine is not usable here, but the CPU engine still is.');
    }
    starting = false;
    var sec = (performance.now() - t0) / 1000;
    run = null;
    // a hit stays a hit whatever came after it
    if (!key && hit) { key = hit.key; sec = hit.sec; }
    // left (nav.js swapped in another page) before the search ended: an open prize's key is kept all the same (kept
    // already when the engine told it as a hit; the CPU engine has no onHit), and nothing of this page's is drawn
    // (its elements are gone, another page's are there)
    if (left) {
      if (key && !(hit && hit.key === key) && opens(p, key) && isOpen(p, lot)) keepFind(p, key, sec);
      return;
    }
    $('p-start').disabled = false; $('p-stop').disabled = true; lockPicks(false);
    if (key) found(p, key, sec, lot, hit && hit.key === key ? hit.kept : null);
    else if (key === null) ended(n, lot, sec, lastChecked, size);
  }
  // no key: stopped, a lottery ticket run to the end of the keyspace, or a search that ended without the key it must
  // find (a solved puzzle's range holds its key) or before its keyspace's end (a worker that failed): an error
  function ended(n, lot, sec, checked, size) {
    if (stopAsked) { state('stopped', 'off'); log('Stopped after ' + P.dur(sec) + ': ' + P.words(checked) + ' keys checked.'); return; }
    if (lot && checked >= size * 0.99) { state('no key in it', 'off'); log('The ticket ran to the end of the keyspace of #' + n + ' after ' + P.dur(sec) + ': no key in it.'); return; }
    state('failed', 'off');
    log(lot ? '✗ The search ended after ' + P.dur(sec) + ', before the end of its keyspace: the engine failed. Start again, or try the other engine.'
      : '✗ The search of #' + n + ' ended after ' + P.words(checked) + ' keys without its key, which is in this range: the engine failed or missed it. Start again, or try the other engine.');
  }

  var slotT = '';
  function slotInit(addr) {
    slotT = addr;
    $('slot-t').innerHTML = addr.split('').map(function (ch) { return '<i>' + ch + '</i>'; }).join('');
    $('slot-c').innerHTML = addr.split('').map(function () { return '<i></i>'; }).join('');
    $('r-slot').classList.remove('won');
    $('r-slot').style.setProperty('--n', addr.length);
  }
  function slotShow(a, won) {
    var cells = $('slot-c').children;
    for (var i = 0; i < cells.length; i++) { var ch = a[i] || ''; if (cells[i].textContent !== ch) cells[i].textContent = ch; cells[i].classList.toggle('m', ch === slotT[i]); }
    if (won) $('r-slot').classList.add('won');
  }

  function plink(n) {
    var q = puzzles.filter(function (x) { return x.n === n; })[0];
    return '<a href="/puzzle/' + n + '"' + (q ? ' title="' + esc(q.address) + '"' : '') + '>puzzle #' + n + '</a>';
  }
  // always five characters before the %, padded with no-break spaces, so the words after it stay put
  function pct(f) { return (Math.min(1, f) * 100).toFixed(1).padStart(5, '\u00a0') + '%'; }
  function keyBox(key) {
    if (key == null) $('f-hex').innerHTML = 'hidden until<br>the prize is safe'; else $('f-hex').textContent = P.hex(key);
    $('f-hex').classList.toggle('hid', key == null);
    $('f-dec').textContent = key == null ? '' : key.toString();
    $('f-dec').parentNode.hidden = key == null;
  }
  // kept: keepFind()'s promise when the hit was already being kept (onHit)
  function found(p, key, sec, lot, kept) {
    var ok = opens(p, key), solved = !isOpen(p, lot);
    // an open prize's key is never shown, not even in the key square, until its prize is spent and deep
    // (api/finds.js DEPTH): anyone who sees it (a screenshot, a stream) could take the prize
    var hide = ok && !solved;
    if (ok) {
      slotShow(p.address, true); ksShow(key, hide ? Infinity : 0); ks.setFound(true);
      setTimeout(function () { var kt = document.querySelector('.kf-key > .k'); if (kt && window.BB && BB.confetti && !kt.parentNode.querySelector('.fw')) BB.confetti(kt); }, 60);
    }
    state(ok ? 'found' : 'mismatch', ok ? '' : 'off');
    log((ok ? '✓ Found ' : '✗ Got ') + (hide ? 'the key of #' + p.n : P.hex(key)) + ' in ' + P.dur(sec) + '.');
    $('p-found').hidden = false;
    keyBox(hide ? null : key);
    $('f-addr').textContent = S.hash160ToAddress(S.hash160OfKey(key));
    $('f-puzzle').textContent = 'Puzzle #' + p.n;
    $('f-after').textContent = P.dur(sec);
    var note = $('f-note');
    note.hidden = !solved;
    $('f-share').hidden = true;
    if (ok && solved) shareFind(p, key, sec);
    if (solved) {
      note.className = 'tile key-info';
      note.innerHTML = '<span class="key-info-badge" aria-hidden="true">i</span>This is the key to ' + plink(p.n) + ': it was found on <code class="mark">' + esc(date(p.solved && p.solved.time)) + '</code>, and someone took the prize. Each bit doubles the work: ' + plink(p.n + 1) + ' takes about twice as long, and ' + plink(target) + ' takes about <code class="mark">' + P.sci(Math.pow(2, target - p.n)) + '</code> times as long.';
    } else if (ok) {
      // an open prize: sealed for the server and kept here before anything else (keep.js), then sent; without a
      // saved payout address the card asks for one
      (kept || keepFind(p, key, sec)).then(function () { showPrize(true); });
    }
  }

  // ---------- an open prize found here: the key shown only once it is published (found.js) ----------
  var prizeP = null;
  function prize() {
    return prizeP || (prizeP = window.BBKeep.card().then(function () {
      return window.BBPrize({ box: $('p-claim'), source: 'play', onReveal: function (k) { if (!$('p-found').hidden) keyBox(k); } });
    }).catch(function (e) { prizeP = null; throw e; }));
  }
  // the card (shown by /play's next visit once left); its scripts that failed to load asked for again every 10 s: a
  // find kept without an address needs its form
  var prizeSaid = false;
  function showPrize(scroll) {
    if (left) return;
    prize().then(function (pz) { if (left) return; pz.show(); if (scroll) $('p-claim').scrollIntoView({ behavior: 'smooth' }); }).catch(function (e) {
      if (left) return;
      if (!prizeSaid) log('✗ Your find is sealed and kept in this browser and goes to our server by itself, but its card could not be loaded (' + (e && e.message || e) + '): tried again every 10 s.');
      prizeSaid = true;
      setTimeout(function () { showPrize(false); }, 10000);
    });
  }

  // the share picture (solved puzzles only): all sizes drawn at the find, so Share has its file at the tap
  var share = { fmt: 'link', data: null, blobs: {}, urls: {} };
  function shareFind(p, key, sec) {
    share.data = { n: p.n, secs: sec, key: P.hex(key), address: p.address, date: window.BB.day(Date.now()) };
    var opts = $('f-fmt');
    if (!opts.children.length) {
      opts.innerHTML = BBShare.options(share.fmt);
      opts.addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) sharePick(b.dataset.f); });
    }
    Object.keys(share.urls).forEach(function (k) { URL.revokeObjectURL(share.urls[k]); });
    share.blobs = {}; share.urls = {}; $('f-img').removeAttribute('src');
    $('f-share').hidden = false;
    sharePick(share.fmt);
    var data = share.data;
    BBShare.drawAll(data, function () { return share.data !== data; }, function (id, b) {
      share.blobs[id] = b; share.urls[id] = URL.createObjectURL(b);
      if (id === share.fmt) $('f-img').src = share.urls[id];
    });
  }
  function sharePick(fmt) {
    share.fmt = fmt;
    Array.prototype.forEach.call($('f-fmt').children, function (b) { var on = b.dataset.f === fmt; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    $('f-img').className = BBShare.picClass(fmt);
    if (share.urls[fmt]) $('f-img').src = share.urls[fmt]; else $('f-img').removeAttribute('src');
  }
  function shareFile(fmt) { return BBShare.file(share.blobs[fmt], share.data.n, fmt); }
  $('f-save').addEventListener('click', function () {
    var url = share.urls[share.fmt]; if (!url) return;
    BBShare.save(url, shareFile(share.fmt).name);
  });
  // file share, else text share, else copy (sharecard.js send())
  $('f-send').addEventListener('click', function () {
    BBShare.send(this, share.data.n, BBShare.message(share.data.n, 'play', share.data.secs), share.blobs[share.fmt] && shareFile(share.fmt), copyText);
  });
  // in a secure context the clipboard, else (or if it fails) the old way; always resolves
  function copyText(t) {
    function old() {
      var ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (_) { /* nothing to copy with */ } ta.remove();
    }
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).catch(old);
    old(); return Promise.resolve();
  }

  // a key found here earlier: its card again (keep.js carries the find on by itself); else load the find's code idle
  if (window.BBKeep.get('play') || window.BBKeep.asides('play').length) showPrize(false);
  else window.BBKeep.idle();

  $('p-start').addEventListener('click', start);
  $('p-stop').addEventListener('click', function () { stopAsked = true; if (run) run.stop(); });

  P.get('/api/puzzles').then(function (d) {
    puzzles = d.puzzles;
    // the server's target; while it names none (not every address read yet), the smallest open puzzle read so far
    // whose public key is hidden
    var open = puzzles.filter(function (p) { return p.status === 'open' && !p.unread && !p.exposed; })[0];
    target = d.target || (open ? open.n : 0);
    // the intro's link to the open puzzle (the page's own words until the list is read)
    var a = $('p-tn'), p = puzzles[target - 1];
    if (p) { a.textContent = 'puzzle #' + target; a.href = '/puzzle/' + target; a.title = p.address; }
    fillSelect();
  }).catch(function () {
    $('p-status').textContent = 'the puzzle list is not available right now';
  });
})();
