/* The home page: the puzzle table, the target with its lucky key and the pool's speedometer, and the radar.
   Markup of the live numbers comes from render.js, shared with the server's SSR. */
(function () {
  'use strict';

  var R = window.BBRender;

  function $(id) { return document.getElementById(id); }
  // a value still on the loader (.bb-wait) fades in the first time (head.js)
  function put(id, text) { window.BB.put($(id), text); }
  var esc = window.BB.esc;
  var fmtBtc = R.fmtBtc, words = R.words;

  var data = null, events = [], knockList = [], pool = null, filter = 'open', seenKnocks = null;
  document.querySelectorAll('#filter button').forEach(function (b) {
    b.addEventListener('click', function () {
      filter = b.getAttribute('data-f');
      document.querySelectorAll('#filter button').forEach(function (x) { x.classList.toggle('on', x === b); });
      // every row stays in the table; data-f hides the others in CSS
      $('rows').parentNode.setAttribute('data-f', filter);
    });
  });

  var PUT = { 't-open': 1, 't-count': 1, 't-target': 1, 't-last': 1, 'pl-active': 1, 'pl-keys': 1 };
  function apply(v) {
    Object.keys(v.text).forEach(function (id) { if (PUT[id]) put(id, v.text[id]); else if ($(id)) $(id).textContent = v.text[id]; });
    // (compared with what was written, not with the DOM: tips.js changes the rows' titles)
    Object.keys(v.html).forEach(function (id) { window.BBLive.html($(id), v.html[id]); });
  }
  function render() {
    var d = data, ps = d.puzzles;
    var open = ps.filter(function (p) { return p.status === 'open'; });
    try { localStorage.setItem('bb-open-rows', String(open.length)); } catch (_) { /* no storage */ }
    var v = R.home(d, events, knockList, null, { sort: tsort, seen: seenKnocks });
    apply(v);
    seenKnocks = R.radarIds(knockList, events);
    var t = d.target && ps[d.target - 1];
    if (t) keyView(t.n);
    var kt = $('target-keys-tip');
    if (t && kt) { kt.removeAttribute('title'); kt.setAttribute('data-tip', R.keysTip(t.n)); }
    poolLine(pool);
    radarArgs = true;
    fadeEnd($('knock-scroll')); fadeEnd($('solves-scroll'));
    sizeRadar();
  }


  // ---------- the key square and the lucky key ----------
  // left: nav.js swapped in another page (a key still being sealed is kept all the same: keep.js holds the page; the
  // next visit shows it)
  var ks = null, keyN = 0, keyDigits = [], keyTimer = null, keyStep = null, luckyHit = false, left = false, keyIO = null, keySeen = true, sqSeen = true, tileSeen = true;
  // a lucky find kept by keep.js: { n, key }; key is null until our server publishes it (this browser does not
  // keep it). A reload shows the tile found at once, the key hidden until published, no draws
  var won = null;
  // (one our server refused for good, or another searcher found first, stops no draw: its card stays, with the reason)
  var lw = window.BBKeep.get('lucky');
  if (lw && !lw.refused && !lw.second) won = { n: lw.puzzle, key: lw.done && lw.key ? BigInt(lw.key).toString(16).padStart(64, '0') : null };
  // the card's scripts load only on a hit
  var luckyP = null;
  function lucky() {
    if (luckyP) return luckyP;
    luckyP = window.BBKeep.card().then(function () {
      return window.BBPrize({ box: $('lucky-claim'), source: 'lucky', onReveal: function (k) {
        if (!won) return;
        won.key = k.toString(16).padStart(64, '0');
        if (won.n === keyN && keyStep) keyStep();
      } });
    }).catch(function (e) { luckyP = null; throw e; });
    return luckyP;
  }
  // the card; its scripts that failed to load asked for again every 10 s while the page is shown (a find kept without
  // an address needs its form)
  function showLucky() {
    if (left) return;
    lucky().then(function (p) { if (!left) p.show(); }).catch(function () { setTimeout(showLucky, 10000); });
  }
  // the key stays in this page until keep.js has sealed and kept the find: a seal that fails is tried again every
  // 10 s while the tab is open (keep.js hold(), as the pool's win() and /play); the card's scripts failing to load are
  // another matter
  function keepLucky(o) {
    window.BBKeep.hold(o, {
      kept: showLucky,
      failed: function (e) {
        var box = $('lucky-claim');
        if (!box) return;
        box.hidden = false;
        box.innerHTML = '<div class="tile key-info found-hidden"><span class="key-info-badge" aria-hidden="true">i</span>Your key could not be sealed in this browser yet (' + esc(e && e.message || String(e)) + '): it is tried again every 10 seconds. Keep this tab open; if this goes on, write to <a href="mailto:support@bumblebeam.org">support@bumblebeam.org</a>.</div>';
      },
    });
  }
  // /?demo=found on a local copy: nothing is sent
  function luckyDemo(n) {
    var box = $('lucky-claim'); if (!box) return;
    box.hidden = false;
    box.innerHTML = '<div class="panel-head"><h2 class="panel-title"><span class="star">★</span> You found the key to <span class="o">puzzle #' + n + '</span></h2></div>' +
      '<div class="tile key-info found-hidden"><span class="key-info-badge" aria-hidden="true">i</span>A preview of a hit on a local copy: the key drawn is not the key of the puzzle, so nothing is sent. A real hit seals the key for our server, which sends your share of the prize, as in the pool, to your saved payout address (without one, the card asks you for it). The key shows once our server publishes it.</div>';
  }
  function luckyTip(n) {
    return 'Every 1.6 seconds your browser draws a random key from the keyspace of puzzle #' + n + ', the same one the square shows, and checks right here whether it opens the address of the puzzle. The odds are about 1 in ' + words(Math.pow(2, n - 1)) + ', so it is just for fun. If a key ever fits, the draw stops on it, the prize appears next to it, and the page seals it for our server, which sends your share of the prize, as in the pool, to the payout address saved in your browser (without one, the card asks you for it). The key itself shows only once our server publishes it, when the prize is safe: whoever sees it before could take the coins.';
  }
  // the copy button only once the key is shown
  function foundTile(tk, tp) {
    tk.classList.add('found'); ks.setFound(true);
    var cpb = tk.querySelector('.cp'); if (cpb) cpb.hidden = !(won && won.key);
    var tt = $('target-try-title');
    if (tt && tt.classList.contains('tipped')) {
      tt.classList.remove('tipped'); tt.removeAttribute('title'); tt.removeAttribute('data-tip');
      tt.innerHTML = 'You really are the lucky one! This key opens <a href="/puzzle/' + keyN + '" title="' + esc(tp.address) + '">#' + keyN + '</a>';
    }
  }
  function keyView(n) {
    if (n === keyN) return;
    keyN = n; luckyHit = !!(won && won.n === n);
    // a new target: reset the tile
    var tk0 = $('target-try'), tt0 = $('target-try-title');
    if (tk0) { tk0.classList.remove('found'); tk0.removeAttribute('data-n'); }
    if (tt0) {
      tt0.textContent = 'Your lucky key'; tt0.classList.add('tipped');
      tt0.removeAttribute('title'); tt0.setAttribute('data-tip', luckyTip(n));
      var fw0 = tt0.parentNode.querySelector('.fw'); if (fw0) fw0.remove();
    }
    if (!ks) ks = BBKeySquare($('key-sq'), $('key-count').parentNode);
    // the square and its key's tile: a new key while either is on the screen, each animated only while it is
    if (!keyIO && window.IntersectionObserver) {
      keyIO = new IntersectionObserver(function (es) {
        es.forEach(function (e) { if (e.target.id === 'key-sq') sqSeen = e.isIntersecting; else tileSeen = e.isIntersecting; });
        keySeen = sqSeen || tileSeen;
      });
      [$('key-sq'), $('target-try')].forEach(function (el) { if (el) keyIO.observe(el); });
    }
    keyDigits = ks.setN(n);
    var known = 64 - keyDigits.length, open = keyDigits.length;
    $('key-count').innerHTML = known + ' known | <b>' + open + ' to find</b>';
    var still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    // digits from crypto.getRandomValues, not Math.random
    var rnd = new Uint32Array(keyDigits.length), HEX = '0123456789abcdef', demoTries = 0;
    var CP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
    var OK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    function step() {
      (window.crypto || window.msCrypto).getRandomValues(rnd);
      var vals = keyDigits.map(function (d, i) { return d.vals[rnd[i] % d.vals.length]; });
      keyDigits.forEach(function (d, i) { d.prev = d.cur; d.cur = vals[i]; });
      var tk = $('target-try');
      if (tk) {
        if (tk.getAttribute('data-n') !== String(keyN)) {
          var h = '<span class="kx">0x</span>';
          for (var c = 0; c < 64; c++) h += (c % 8 === 0 ? (c ? '</span>' : '') + '<span class="kg">' : '') + '<i' + (c < 64 - keyDigits.length ? ' class="z">0' : ' class="o">') + '</i>';
          tk.innerHTML = h + '</span><button type="button" class="cp" title="Copy the key" aria-label="Copy the key">' + CP_ICON + '</button><span class="bal tipped" title="What the address of this key holds. Every key in the keyspace opens its own address, and all of them are empty except one: the address of the puzzle, with its prize. The check is done in your browser against the address of the puzzle."></span>';
          tk.querySelector('.cp').onclick = function () {
            var b = this, key = '0x' + Array.prototype.map.call(tk.querySelectorAll('i.z, i.o'), function (i) { return i.textContent; }).join('');
            if (!navigator.clipboard) return;
            navigator.clipboard.writeText(key).then(function () {
              b.innerHTML = OK_ICON; b.classList.add('done');
              clearTimeout(b._t); b._t = setTimeout(function () { b.innerHTML = CP_ICON; b.classList.remove('done'); }, 2000);
            }).catch(function () {});
          };
          tk.setAttribute('data-n', String(keyN));
        }
        // the balance is decided locally against the puzzle's address: no lookup per try
        var bal = tk.querySelector('.bal'), tp = data && data.puzzles[keyN - 1];
        if (bal && tp && (luckyHit || window.BBSecp)) {
          var kh = keyDigits.map(function (d) { return HEX[d.cur]; }).join(''), fresh = false;
          var hit = luckyHit || window.BBSecp.hash160ToAddress(window.BBSecp.hash160OfKey(BigInt('0x' + kh))) === tp.address;
          // local copy only: /?demo=found makes the third try a hit
          if (!luckyHit && /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /[?&]demo=found\b/.test(location.search) && ++demoTries >= 3) hit = true;
          bal.textContent = hit ? fmtBtc(tp.balance) + ' BTC' : '0 BTC';
          bal.classList.toggle('hit', hit);
          if (hit && !luckyHit) { fresh = true; luckyHit = true; won = demoTries ? null : { n: keyN, key: null }; }
          // a hit stops the draw and hides the key at once: an open prize's key is shown only once our server
          // publishes it (whoever sees it before could take the coins)
          if (hit) {
            if (keyTimer) { clearInterval(keyTimer); keyTimer = null; }
            foundTile(tk, tp);
          }
          if (fresh) {
            var tt = $('target-try-title');
            if (tt && !still && !tt.parentNode.querySelector('.fw')) BB.confetti(tt);
            // keep.js seals the key for our server and keeps it before sending; a demo hit sends nothing
            var payout = window.BB.addr();
            if (demoTries) luckyDemo(keyN);
            else keepLucky({ source: 'lucky', key: '0x' + kh, puzzle: keyN, address: tp.address, payout: payout });
          }
        }
        var cells = tk.querySelectorAll('i.o'), n = keyDigits.length, shown = luckyHit && won && won.key ? won.key.slice(64 - n) : null;
        keyDigits.forEach(function (d, i) {
          var el = cells[i], ch = luckyHit ? (shown ? shown[i] : '•') : HEX[d.cur];
          if (window.BB && BB.decode && !still && !luckyHit && tileSeen) BB.decode(el, ch, 140 + Math.round(i * 420 / n));
          else el.textContent = ch;
        });
      }
      keyDigits.forEach(function (d, i) { d.cur = d.prev; }); // ks.show moves cur to prev itself
      // a hit's square shows random digits until the key is published
      var safe = luckyHit && won && won.key ? won.key.slice(64 - keyDigits.length) : null;
      if (safe) vals = keyDigits.map(function (d, i) { return parseInt(safe[i], 16); });
      else if (luckyHit) { (window.crypto || window.msCrypto).getRandomValues(rnd); vals = keyDigits.map(function (d, i) { return d.vals[rnd[i] % d.vals.length]; }); }
      ks.show(vals, !still && sqSeen);
    }
    keyStep = step;
    step();
    if (keyTimer) clearInterval(keyTimer);
    // a draw only while it can be seen: not in a hidden tab, not scrolled away, not while a search runs here (common.js
    // quiet(): nothing animates then)
    if (!still && !luckyHit) keyTimer = setInterval(function () { if (!document.hidden && keySeen && !document.documentElement.classList.contains('bb-gpu-busy')) step(); }, 1600);
  }

  var tsort = { knocks: { k: 'when', dir: -1 }, solves: { k: 'when', dir: -1 } }, radarArgs = null;
  function sortHeads() {
    document.querySelectorAll('th.sortable[data-t]').forEach(function (th) {
      var st = tsort[th.dataset.t], on = st.k === th.dataset.sort;
      th.dataset.dir = on ? (st.dir > 0 ? '▲' : '▼') : '';
      th.setAttribute('aria-sort', on ? (st.dir > 0 ? 'ascending' : 'descending') : 'none');
    });
  }
  function sortBy(th) {
    var st = tsort[th.dataset.t], k = th.dataset.sort;
    if (st.k === k) st.dir = -st.dir; else { st.k = k; st.dir = k === 'when' ? -1 : 1; }
    sortHeads();
    if (radarArgs && data) render();
  }
  document.querySelectorAll('th.sortable[data-t]').forEach(function (th) {
    th.addEventListener('click', function () { sortBy(th); });
    th.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sortBy(th); } });
  });
  sortHeads();
  var get = window.BBLive.get;
  var gauge = null;
  function poolLine(p) {
    if (!p || !$('pl-gauge') || !window.BB || !BB.gauge) return;
    if (!gauge) gauge = BB.gauge($('pl-gauge'), {
      min: 1e6, max: 1e14, log: true,
      ticks: [[1e6, '1M'], [1e7, '10M'], [1e8, '100M'], [1e9, '1G'], [1e10, '10G'], [1e11, '100G'], [1e12, '1T'], [1e13, '10T'], [1e14, '100T']]
    });
    var on = p.speed && p.active;
    var r = on ? R.rate(p.speed).split(' ') : null;
    gauge.set(on ? p.speed : 0, on ? r[0] + ' ' + r[1].replace('keys/s', '') : '0', 'keys per second');
    apply({ text: R.poolFacts(p), html: {} });
  }
  // on a wide screen the radar's two boxes take what is left of the target card's height
  function sizeRadar() {
    var t = $('target'), r = $('radar'), boxes = [$('knock-scroll'), $('solves-scroll')];
    boxes.forEach(function (b) { b.style.height = ''; });
    if (!t || !r || window.innerWidth <= 1180) return;
    var h = t.offsetHeight - (r.offsetHeight - boxes[0].offsetHeight);
    if (h >= 160) boxes.forEach(function (b) { b.style.height = h + 'px'; fadeEnd(b); });
  }
  // once the window has stopped changing size (a drag fires it every frame; each one lays the page out again)
  var resizeT = 0;
  function onResize() { clearTimeout(resizeT); resizeT = setTimeout(sizeRadar, 120); }
  window.addEventListener('resize', onResize);
  function fadeEnd(box) { if (box) box.classList.toggle('fade', box.scrollTop + box.clientHeight < box.scrollHeight - 2); }
  $('knock-scroll').addEventListener('scroll', function () { fadeEnd(this); });
  $('solves-scroll').addEventListener('scroll', function () { fadeEnd(this); });

  function load() {
    // the live stream's pool numbers while it is open, else /api/pool
    var poolP = pool && es && es.open() ? Promise.resolve(pool) : get('/api/pool').catch(function () { return null; });
    Promise.all([get('/api/puzzles'), get('/api/events').catch(function () { return { events: [] }; }), poolP, get('/api/knocks').catch(function () { return { knocks: [] }; })]).then(function (r) {
      data = r[0]; events = r[1].events || []; pool = r[2]; knockList = r[3].knocks || [];
      render();
    }).catch(function () {
      if (window.BBNoData) window.BBNoData();
    });
  }

  // before the first paint, so nothing under the radar moves when the numbers come
  sizeRadar();
  // (one kept aside too: its card asks for the address it may lack)
  if (lw || window.BBKeep.asides('lucky').length) showLucky();
  var es = null;
  load();
  // every minute while the tab is seen (head.js), and at once when it is shown again
  var loadTimer = window.BBLive.every(load, 60000);
  // live pool numbers while the tab is seen; EventSource reconnects by itself, and the minute load covers its absence
  es = window.BBLive.stream('/api/pool/live', function (m) { try { pool = JSON.parse(m.data); poolLine(pool); } catch (_) { /* a bad line */ } });
  // nav.js swaps in another page: stop timers and the stream
  window.addEventListener('bb:leave', function () { left = true; loadTimer.stop(); if (keyTimer) clearInterval(keyTimer); if (keyIO) keyIO.disconnect(); if (ks) ks.destroy(); window.removeEventListener('resize', onResize); clearTimeout(resizeT); if (es) es.stop(); }, { once: true });
})();
