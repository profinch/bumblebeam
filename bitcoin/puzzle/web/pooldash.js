/* /pool: the pool dashboard and the way in. Start opens /pool/<address>, where pool.js runs the search.
   Runs again on every visit (nav.js); ends its timers and the live stream on 'bb:leave'. */
(function () {
  'use strict';
  var P = window.BBP, T = window.BBTx;
  function $(id) { return document.getElementById(id); }
  if (!$('g-join')) return;
  var esc = window.BB.esc;
  // shared helpers (head.js)
  var store = window.BB.store, short = window.BB.short, at = window.BB.at, atTip = window.BB.atTip, fadeIn = window.BB.fade;
  function day(t) { return window.BB.when(t * 1000); }
  // a share of the work part in BTC, at most 4 decimals (0.0001 BTC and below as sats)
  function shareBtc(sats) { return sats < 1e4 ? P.int(sats) + ' sats' : (Math.floor(sats / 1e4) / 1e4).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + ' BTC'; }
  function link(a) { return '<a class="mono" href="/pool/' + encodeURIComponent(a) + '" title="' + esc(a) + '">' + esc(short(a)) + '</a>'; }
  function put(id, text) { window.BB.put($(id), text); }

  // an invite link (/pool?ref=<address>): remembered for this browser's first piece
  var q = new URLSearchParams(location.search);
  if (q.get('ref') && T.isAddress(q.get('ref')) && !store('bb-ref')) store('bb-ref', window.BBKeep.norm(q.get('ref')));

  var stats = null, timers = [], es = null;

  // ---------- the pool's numbers ----------
  function showStats(s) {
    var before = stats;
    stats = s;
    // render.js's, as the server renders them
    var v = window.BBRender.poolTiles(s);
    Object.keys(v.text).forEach(function (id) { if (/^t-(speed|keys|pieces|players|prize|shuffle)$/.test(id)) put(id, v.text[id]); else $(id).textContent = v.text[id]; });
    Object.keys(v.html).forEach(function (id) { window.BBLive.html($(id), v.html[id]); });
    // the numbers that stand in several places, as the server writes them in
    var g = window.BBRender.poolMarks(s).html;
    ['g-n', 'g-finder', 'g-work'].forEach(function (k) { if (g[k] != null) Array.prototype.forEach.call(document.querySelectorAll('.' + k), function (e) { e.innerHTML = g[k]; }); });
    $('t-shuffle-s').title = s.shuffle ? 'This order came from block ' + s.shuffle.height + ', and the next comes from block ' + s.shuffle.next : '';
    $('g-feed-dot').classList.toggle('on', !!s.active);
    if (foundShown() !== (st === 'found') && st !== 'run') join(); // a find's claim in a block, or its key published
    hay();
    // the feed and the top follow at most every 10 s: with many searchers a piece finishes every second
    if (before && (before.chunks_done !== s.chunks_done || before.keys_done !== s.keys_done || before.players !== s.players)) lists();
  }
  var listsAt = 0, listsTimer = null;
  // the stream brings the Live list (once it has: an older API sends no event recent, so polling goes on until then)
  var feedGot = false;
  function feedLive() { return feedGot && !!(es && es.open()); }
  function lists() {
    if (listsTimer) return;
    listsTimer = setTimeout(function () { listsTimer = null; listsAt = Date.now(); if (!feedLive()) feed(); top(); }, Math.max(0, 10000 - (Date.now() - listsAt)));
  }
  function refresh() {
    P.get('/api/pool').then(showStats).catch(function () {
      ['t-speed', 't-keys', 't-pieces', 't-players', 't-prize', 't-shuffle'].forEach(function (k) { if ($(k).querySelector('.bb-wait')) $(k).innerHTML = '&nbsp;'; });
      $('t-speed-s').textContent = 'the pool cannot be reached right now';
    });
  }

  // ---------- the pool's speed chart ----------
  var RANGES = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', all: 'all the time there is' };
  var range = RANGES[store('bb-pool-range')] ? store('bb-pool-range') : '24h', hist = null, chartOn = false;
  // as tall as the way in beside it (puzzle.css: .dash-row .bb-chart-box)
  function chartH() { return window.matchMedia && matchMedia('(max-width: 700px)').matches ? undefined : 380; }
  function drawChart() {
    var box = $('g-chart'), h = chartH();
    if (!window.BBCharts) return;
    if (!hist) { box.innerHTML = BBCharts.frame('', { labelChars: 8, height: h }); return; }
    // a bucket counts a piece's keys only once the piece is done, spread over the time it was out: the bucket under
    // way and those a piece still under way reaches back into are short of keys and drew a dip at the right edge.
    // They are left out: buckets ending later than a piece's length (hist.piece, the median now) before the buckets
    // were counted (hist.at; the server keeps them up to a minute). The line ends with the speed now (hist.now)
    var half = (hist.step || 0) / 2, settled = (hist.at || hist.now[0]) - Math.max(60, hist.piece || 0);
    var pts = hist.points.filter(function (p) { return p[0] + half <= settled; }).concat([hist.now]);
    if (pts.length < 2) { box.innerHTML = BBCharts.frame('the first pieces are still being counted', { labelChars: 8, height: h }); return; }
    if (!pts.some(function (p) { return p[1] > 0; })) { box.innerHTML = BBCharts.frame(range === 'all' ? 'no piece finished yet' : 'no piece finished in ' + RANGES[range], { labelChars: 8, height: h }); return; }
    if (!chartOn) { fadeIn(box); chartOn = true; }
    box.innerHTML = BBCharts.line(pts, { label: function (v) { return P.rate(v, ' ').trim(); }, peakLabel: function (v) { return P.rate(v); }, peak: true, labelChars: 8, title: 'Pool speed', height: h });
  }
  function chart() {
    Array.prototype.forEach.call($('g-range').querySelectorAll('button'), function (b) { b.classList.toggle('on', b.dataset.r === range); });
    var want = range;
    P.get('/api/pool/history?range=' + range).then(function (h) { if (want !== range) return; hist = h; drawChart(); }).catch(function () { /* keep */ });
  }

  // ---------- the way in ----------
  // st: 'run' (a search runs here, or a key was found here), 'found', 'back' (an address is saved), 'new', 'edit'
  var st = 'new';
  // a mined claim is shown until its key is published, or until "Search #N" is pressed on this page
  var foundSeen = null;
  function foundShown() { return !!(stats && stats.found) && foundSeen !== stats.found.puzzle; }
  function setSt(v) { st = v; document.documentElement.setAttribute('data-pool-st', v); $('g-found').hidden = v !== 'found'; }
  // write only on change: join() runs every second while a search runs
  function prop(id, k, v) { var el = $(id); if (k === 'href' ? el.getAttribute('href') !== v : el[k] !== v) { if (k === 'href') el.setAttribute('href', v); else el[k] = v; } }
  // the card's numbers for an address: /api/pool/me and its devices, read at most every 30 s (join() runs every second
  // while a search runs) and drawn by join()
  var meOf = { addr: null, t: 0, m: null, n: null, busy: false };
  function loadMe(a) {
    if (meOf.busy || (meOf.addr === a && Date.now() - meOf.t < 30000)) return;
    meOf.busy = true;
    var q = encodeURIComponent(a);
    Promise.all([P.get('/api/pool/me?addr=' + q), P.get('/api/pool/me/devices?addr=' + q).catch(function () { return null; })]).then(function (r) {
      meOf = { addr: a, t: Date.now(), m: r[0], n: r[1] && r[1].devices ? r[1].devices.length : null, busy: false };
      join(); fadeIn($('g-back-s'));
    }).catch(function () { meOf.busy = false; meOf.t = Date.now(); meOf.addr = a; });
  }
  // sats as BTC to 4 places (the share of a big searcher), small ones in sats
  function btcS(v) { return v >= 1e4 ? (Math.floor(v / 1e4) / 1e4).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + ' BTC' : P.int(v) + ' sats'; }
  // The searcher's card, one look whether this browser searches or not: the place and keys on the puzzle searched now,
  // what a find would pay the address now (its share of the work part if it is in the top 50; with the finder's bonus
  // if its own device finds the key), and what is searched here now (or its devices of the last 24 hours)
  function card(a, on, bp) {
    var m = meOf.addr === a ? meOf.m : null, L = [];
    if (!m) L.push('&nbsp;', '&nbsp;', '&nbsp;', '&nbsp;');
    else {
      var pz = m.puzzle ? ' on <a href="/puzzle/' + esc(m.puzzle) + '">puzzle #' + esc(m.puzzle) + '</a>' : '';
      L.push(m.puzzle_rank ? 'rank #' + esc(m.puzzle_rank) + pz : m.rank ? 'not ranked' + pz + ' yet' : 'no piece finished yet', esc(P.sci(m.puzzle_keys || 0)) + ' keys' + (m.puzzle_rank ? '' : pz));
      var bonus = stats && stats.finder_btc ? Math.round(stats.finder_btc * 1e8) : 1e8, sh = m.share_sats || 0;
      var tipIn = 'What a find right now would pay this address: its share of the work part as one of the top 50, by keys checked on this puzzle. It moves as everyone searches and is fixed at the moment of the find. If its own device finds the key, the finder’s bonus comes with it.';
      var tipOut = 'The top 50 of this puzzle by keys checked share the work part of a find. Outside it, only the finder’s bonus, if your own device finds the key.';
      if (sh > 0) L.push('<span class="g-rw"><span class="tipped" title="' + esc(tipIn) + '">work share</span> ≈ <b>' + esc(btcS(sh)) + '</b></span>', '<span class="g-rw">as the finder <b>' + esc(btcS(sh + bonus)) + '</b></span>');
      else {
        var last = topRows && topRows.length >= 50 ? topRows[49] : null, gap = last && (m.puzzle_keys || 0) < last.keys ? last.keys - (m.puzzle_keys || 0) : 0;
        L.push((gap ? '<span class="tipped" title="' + esc(tipOut) + '">top 50</span> in ' + esc(P.sci(gap)) + ' more keys' : 'not in the <span class="tipped" title="' + esc(tipOut) + '">top 50</span> yet'), '<span class="g-rw">as the finder <b>' + esc(btcS(bonus)) + '</b></span>');
      }
    }
    // its devices of the last 24 hours, and under them this browser's own search while it runs
    L.push(m && meOf.n != null ? (meOf.n ? P.int(meOf.n) + (meOf.n === 1 ? ' device' : ' devices') + ' in 24 h' : 'no device in 24 h') : '&nbsp;');
    if (on) L.push('<span title="This browser’s search">' + (bp.pct >= 0 ? esc(bp.part || 'piece ' + (bp.pieces + 1)) + ' at ' + esc(bp.pct) + '%' + (bp.rate ? ', ' + esc(bp.rate) : '') : 'starting') + '</span>');
    return L.join('<br>');
  }
  function join() {
    var bp = window.BBPool && window.BBPool.state ? window.BBPool.state() : null, w = window.BBKeep.get('pool'), mine = window.BB.addr();
    var on = !!(bp && bp.running);
    if (!on && (bp && bp.won || w)) {
      setSt('run');
      var a = bp ? bp.addr : w && w.payout;
      prop('g-join-title', 'textContent', 'Your key');
      prop('g-back-k', 'textContent', '★ A key was found in this browser');
      prop('g-back-a', 'textContent', a ? short(a) : 'without an address'); prop('g-back-a', 'title', a || '');
      prop('g-back-s', 'innerHTML', 'its claim is on your page');
      prop('g-open', 'textContent', 'Open my find');
      prop('g-open', 'href', (bp && bp.path) || (a ? '/pool/' + a : '/pool'));
      prop('g-back-note', 'innerHTML', 'This browser keeps it until a week after the key is published.');
      return;
    }
    var you = on ? bp.addr : mine && T.isAddress(mine) && st !== 'edit' ? mine : null;
    if (you && (on || !foundShown())) {
      setSt(on ? 'run' : 'back');
      loadMe(you);
      prop('g-join-title', 'textContent', 'Your search');
      prop('g-back-k', 'innerHTML', on ? '<i class="live-dot on"></i>Searching now' : 'Not searching now');
      // the address, with copy and the block explorer (ui's copy buttons handle themselves)
      var R = window.BBRender;
      prop('g-back-a', 'innerHTML', '<span class="g-a-t" title="' + esc(you) + '">' + esc(short(you)) + '</span>' + R.cpv(you) + R.gov('/api/go/address/' + encodeURIComponent(you), 'The address on the block explorer', true));
      prop('g-back-a', 'title', '');
      prop('g-back-s', 'innerHTML', card(you, on, bp));
      prop('g-open', 'textContent', on ? 'Open my search' : 'Open my page');
      prop('g-open', 'href', on ? (bp.path || '/pool/' + you) : '/pool/' + you);
      if (on) prop('g-back-note', 'innerHTML', 'It keeps going while you look around the site');
      else if (!$('g-other')) {
        $('g-back-note').innerHTML = '<span>Not you? <a href="#" id="g-other">Use another address</a></span>';
        $('g-other').addEventListener('click', function (e) { e.preventDefault(); setSt('new'); st = 'edit'; $('g-join-title').textContent = 'Join'; $('g-addr').value = ''; onAddr(); $('g-addr').focus(); });
      }
      return;
    }
    if (foundShown()) {
      setSt('found');
      $('g-join-title').textContent = 'Key found';
      $('g-found-n').textContent = stats.found.puzzle;
      $('g-found-s').textContent = 'claim mined ' + day(stats.found.since).slice(0, 17);
      $('g-found-go').onclick = function () { foundSeen = stats.found && stats.found.puzzle; join(); };
      $('g-found-go').hidden = !stats.puzzle;
      $('g-found-next').textContent = stats.puzzle ? 'The pool has moved on to #' + stats.puzzle : 'There is no open puzzle for the pool to move on to yet';
      return;
    }
    // (another address being typed stays so)
    if (st !== 'edit') setSt('new');
    $('g-join-title').textContent = 'Join';
  }
  // checked as it is typed; an address nobody ever used gets a word of caution
  var checkTimer = null;
  function onAddr() {
    var a = $('g-addr').value.trim(), note = $('g-addr-note');
    $('g-addr-warn').hidden = true;
    if (!a) { note.textContent = 'Needed to search: your share of a prize goes to it'; return; }
    if (!T.isAddress(a)) { note.textContent = '✗ not a Bitcoin mainnet address: check it, letter by letter'; return; }
    var kind = { p2pkh: 'legacy (1…)', p2sh: 'script (3…)', p2wpkh: 'SegWit (bc1q…)', p2wsh: 'SegWit script (bc1q…)', p2tr: 'Taproot (bc1p…)' }[T.addressScript(a).type];
    note.textContent = '✓ a valid ' + kind + ' Bitcoin address';
    clearTimeout(checkTimer);
    checkTimer = setTimeout(function () {
      P.get('/api/address/' + encodeURIComponent(a)).then(function (r) {
        if ($('g-addr').value.trim() !== a || r.tx_count > 0 || store('bb-warned-' + a)) return;
        var w = $('g-addr-warn');
        w.innerHTML = '<button class="note-x" type="button" aria-label="Close">×</button>This address has never been used on the Bitcoin blockchain. That is normal for a fresh address from your wallet, but please make sure it is yours and copied in full: a prize sent to a wrong address is gone for good.';
        w.querySelector('.note-x').addEventListener('click', function () { store('bb-warned-' + a, '1'); w.hidden = true; });
        w.hidden = false;
      }).catch(function () { /* no warning without data */ });
    }, 600);
  }
  // No address, no search: it goes into the claim the moment a browser finds the key
  function start() {
    var a = $('g-addr').value.trim();
    a = window.BBKeep.norm(a); // bech32 in capitals is the same address: one searcher's page
    if (!a) { $('g-addr-note').textContent = '✗ enter your Bitcoin address first: your share of a prize goes to it'; $('g-addr').focus(); return; }
    if (!T.isAddress(a)) { onAddr(); $('g-addr').focus(); return; }
    if (window.BBPuzzles && BBPuzzles.of(a)) { $('g-addr-note').textContent = '✗ that is a puzzle address, not yours'; $('g-addr').focus(); return; }
    window.BB.addr(a);
    var path = '/pool/' + a;
    try { sessionStorage.setItem('bb-start', path); } catch (_) { /* no storage: below */ }
    // no storage: the address and the Start are kept in memory, so the move is made in this page (nav.js), not a load
    var mem = window.BB.noStorage();
    if (mem) window.BB.startAt = path;
    if (window.BBNav) window.BBNav.go(path, true, mem); else location.href = path;
  }

  // ---------- what happened lately ----------
  // the newest 7 only, with no scroll box of its own: a box of 60 rows caught the finger on a phone
  // an event's time; a slices row is an hour's (its t the hour's start): 14:00-15:00
  function whenOf(e) {
    if (e.kind !== 'slices') return at(e.t);
    var u = / UTC$/.test(at(e.t)), hm = function (x) { x = x.replace(/ UTC$/, ''); return /^\d\d:\d\d:\d\d$/.test(x) ? x.slice(0, 5) : x; };
    return hm(at(e.t)) + '-' + hm(at(e.t + 3600)).split(' ').pop() + (u ? ' UTC' : '');
  }
  // the Live list: up to FEED_ROWS in its scroll, FEED_SEEN of them seen (puzzle.css .feed-scroll)
  var FEED_ROWS = 30, FEED_SEEN = 7;
  // the Live list: pushed by the stream as it changes (event recent); read with /api/pool/recent while the stream is
  // not open (the first paint, a page past the server's live limit)
  function feed() { P.get('/api/pool/recent').then(drawFeed).catch(function () { /* keep */ }); }
  // The Live list as a ticker: a new event comes in at the top one at a time (TICK_MS apart, each slide a gentle ease-out) and the rows below slide
  // down by one; a busy pool's events beyond QUEUE_MAX waiting are dropped, the newest kept. The first read draws the
  // list at once
  var shown = null, queue = [], ticker = 0, TICK_MS = 500, QUEUE_MAX = 8;
  function evHtml(e, fresh) {
    var who = e.addr && e.kind !== 'failed' ? link(e.addr) : '<span class="dim">' + (e.kind === 'failed' ? 'a searcher' : 'anonymous') + '</span>';
    var what = e.kind === 'piece' ? (e.n > 1 ? 'finished ' + esc(e.n) + ' pieces in a row' : 'finished a piece') : e.kind === 'run' ? 'finished ' + esc(e.n) + ' slices in a row' : e.kind === 'slices' ? 'finished ' + (e.n === 1 ? 'a slice' : esc(e.n) + ' slices') + ' of a piece' : e.kind === 'failed' ? 'missed check keys: the piece goes back' : e.kind === 'joined' ? 'joined the search' + (e.ref ? ', invited by ' + esc(e.ref) : '') : '';
    return '<tr class="' + esc(e.kind) + (fresh ? ' new' : '') + '"><td class="dim" title="' + esc(atTip(e.t)) + '">' + whenOf(e) + '</td><td>' + who + '</td><td>' + what + '</td><td class="num">' + (e.kind === 'piece' || e.kind === 'slices' || e.kind === 'run' ? P.sci(e.keys) : '') + '</td><td class="num dim">' + ((e.kind === 'piece' || e.kind === 'run') && e.rate ? P.rate(e.rate) : '') + '</td></tr>';
  }
  var KINDS = { piece: 1, run: 1, slices: 1, failed: 1, joined: 1 };
  function sameEv(a, b) { return a.t === b.t && a.kind === b.kind && a.addr === b.addr && a.keys === b.keys && a.rate === b.rate && a.n === b.n; }
  function feedMore() { $('g-feed').closest('.feed-scroll').classList.toggle('more', shown.length > FEED_SEEN); }
  function drawFeed(r) {
    var ev = (r.events || []).filter(function (e) { return KINDS[e.kind]; }).slice(0, FEED_ROWS);
    if (!shown || !shown.length) {
      var first = !shown;
      shown = ev; queue = [];
      $('g-feed').innerHTML = ev.length ? ev.map(function (e) { return evHtml(e, false); }).join('') : '<tr><td colspan="5" class="dim">Nothing yet: the first finished piece shows here.</td></tr>';
      feedMore();
      if (first) fadeIn($('g-feed'));
      return;
    }
    // a row shown whose numbers changed (the hour's slices row grew): rewritten in place
    ev.forEach(function (e) {
      for (var j = 0; j < shown.length; j++) {
        var s = shown[j];
        if (s.t === e.t && s.kind === e.kind && s.addr === e.addr) {
          if (!sameEv(s, e) && e.kind === 'slices' && $('g-feed').children[j]) { shown[j] = e; $('g-feed').children[j].outerHTML = evHtml(e, false); }
          return;
        }
      }
    });
    // what came after the newest one known (shown, or waiting): the events before it in the list. Not in it (the
    // stream's changes only, or a list older than the stream's): only the events newer than it, so none twice
    var known = queue.length ? queue[queue.length - 1] : shown[0], i = -1;
    for (var k = 0; k < ev.length; k++) if (sameEv(ev[k], known)) { i = k; break; }
    var have = shown.concat(queue);
    var fresh = (i < 0 ? ev.filter(function (e) {
      // (the same second as the newest one known: new unless it is one of those already here)
      return e.t > known.t || (e.t === known.t && !have.some(function (s) { return sameEv(s, e); }));
    }) : ev.slice(0, i)).filter(function (e) {
      // (an hour's slices row is one row: rewritten above, never a second)
      return e.kind !== 'slices' || !shown.concat(queue).some(function (s) { return s.kind === 'slices' && s.t === e.t && s.addr === e.addr; });
    }).slice(0, QUEUE_MAX).reverse();
    if (!fresh.length) return;
    queue = queue.concat(fresh);
    // too many waiting: pieces go first (a run of slices, a failure or a new searcher is rarer and stays)
    while (queue.length > QUEUE_MAX) {
      var j = -1;
      for (var q = 0; q < queue.length; q++) if (queue[q].kind === 'piece') { j = q; break; }
      queue.splice(j < 0 ? 0 : j, 1);
    }
    if (!ticker) tickFeed();
  }
  // the next row after TICK_MS, or half that while more than a few wait (it keeps up with a busy pool)
  function tickFeed() {
    var e = queue.shift();
    if (!e) { ticker = 0; return; }
    var gap = queue.length > 3 ? TICK_MS / 2 : TICK_MS;
    ticker = setTimeout(tickFeed, gap);
    var body = $('g-feed'), table = body.parentNode;
    body.insertAdjacentHTML('afterbegin', evHtml(e, true));
    shown.unshift(e);
    while (shown.length > FEED_ROWS) { shown.pop(); if (body.lastElementChild) body.removeChild(body.lastElementChild); }
    feedMore();
    // the rows below slide down by the new one's height (none with reduced motion)
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var h = body.firstElementChild.getBoundingClientRect().height;
    table.style.transition = 'none'; table.style.transform = 'translateY(-' + h + 'px)';
    void table.offsetWidth;
    table.style.transition = 'transform ' + (gap - 60) + 'ms cubic-bezier(0.22, 0.8, 0.3, 1)'; table.style.transform = '';
  }

  // ---------- the top ----------
  var topRows = null, topSort = { key: 'rank', dir: 1 };
  function top() {
    P.get('/api/pool/top').then(function (t) {
      var first = !topRows;
      // whole pieces and slices in their own columns (the rank is by keys: 512 slices weigh one piece). The current
      // puzzle's top: its keys and what a find now would pay each (share_sats, the work part by keys)
      topRows = t.players.map(function (p, i) { return Object.assign({ rank: i + 1 }, p, { chunks: p.chunks || 0, slices: p.slices || 0, share_sats: p.share_sats || 0 }); }); // the server's order is by keys
      drawTop(); hive(); fetchMine();
      if (first) { fadeIn($('top')); fadeIn($('g-hive')); }
    }).catch(function () { /* keep */ });
  }
  function drawTop() {
    if (!topRows) return;
    var k = topSort.key, d = topSort.dir, mine = window.BB.addr();
    var rows = topRows.slice().sort(function (a, b) { return (a[k] - b[k]) * d || a.rank - b.rank; });
    var row = function (p, cls) {
      return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td class="num name">' + p.rank + '</td><td>' + link(p.addr) + (p.early ? ' <span class="early-mark" title="Early bird: searched for the pool while it was young" aria-label="early bird">🐦</span>' : '') + '</td><td class="num">' + P.sci(p.keys) + '</td><td class="num' + (p.share_sats ? '' : ' dim') + '">' + (p.share_sats ? shareBtc(p.share_sats) : 'none') + '</td><td class="num' + (p.speed ? '' : ' dim') + '">' + (p.speed ? P.rateS(p.speed) : 'offline') + '</td><td class="num">' + P.int(p.chunks) + '</td><td class="num' + (p.slices ? '' : ' dim') + '">' + P.int(p.slices) + '</td><td class="num">' + esc(p.refs) + '</td><td class="dim" title="' + esc(atTip(p.last)) + '">' + at(p.last) + '</td></tr>';
    };
    var html = rows.length ? rows.map(function (p) { return row(p, p.addr === mine ? 'ours you' : ''); }).join('') : '<tr><td colspan="9" class="dim">Nobody yet: be the first.</td></tr>';
    // the viewer's own row after a gap, when the browser knows their address and it is below the top 50
    // (not when /me already places them in the top: they have just come in, the top is a little older)
    if (myRow && myRow.addr === mine && myRow.rank > topRows.length && !topRows.some(function (p) { return p.addr === mine; })) {
      // the dots as wide as the ranks above them
      var gap = '<tr class="gap"><td class="num name"><span style="width:' + String(topRows[topRows.length - 1].rank).length + 'ch">…</span></td><td colspan="8"></td></tr>';
      // first when the column's order puts it before the first row shown (ranks downwards, fewest keys upwards…), else last
      var first = rows.length && ((myRow[k] - rows[0][k]) * d || myRow.rank - rows[0].rank) < 0;
      html = first ? row(myRow, 'ours you') + gap + html : html + gap + row(myRow, 'ours you');
    }
    $('top').innerHTML = html;
    topFit();
    Array.prototype.forEach.call(document.querySelectorAll('#top-head th[data-sort]'), function (th) {
      th.dataset.dir = th.dataset.sort === k ? (d > 0 ? '▲' : '▼') : '';
      th.setAttribute('aria-sort', th.dataset.sort === k ? (d > 0 ? 'ascending' : 'descending') : 'none');
    });
  }
  // the viewer's own standing (/api/pool/me), fetched with the top only when they are not in it
  var myRow = null;
  function fetchMine() {
    var addr = window.BB.addr();
    if (!addr || !topRows || topRows.some(function (p) { return p.addr === addr; })) { myRow = null; return; }
    P.get('/api/pool/me?addr=' + encodeURIComponent(addr)).then(function (m) {
      // the place on the current puzzle, as the top (an older answer: over all puzzles)
      var rank = m && (m.puzzle_rank !== undefined ? m.puzzle_rank : m.rank);
      myRow = rank ? { addr: m.addr, rank: rank, keys: m.puzzle_keys !== undefined ? m.puzzle_keys : m.keys, share_sats: m.share_sats || 0, chunks: m.chunks || 0, slices: m.slices || 0, refs: m.refs, last: m.last, speed: m.speed || 0, early: m.early || null } : null;
      drawTop(); hive();
    }).catch(function () { /* keep */ });
  }
  // the last row shown fades while there are rows below it (50 in a box of 11)
  // the box holds the header and TOP_ROWS rows exactly, measured (row heights follow the font)
  var TOP_ROWS = 11, topF = 0;
  function topFit() {
    var b = $('top-box'), th = b && b.querySelector('thead'), tr = b && b.querySelector('tbody tr:not(.gap)');
    if (tr && th && tr.offsetHeight) b.style.height = (th.offsetHeight + TOP_ROWS * tr.offsetHeight) + 'px';
    topFade();
  }
  function topFade() {
    var b = $('top-box'); if (!b) return;
    var more = b.scrollHeight - b.scrollTop - b.clientHeight > 2, edge = b.scrollTop + b.clientHeight;
    var rows = Array.prototype.slice.call(b.querySelectorAll('tbody tr')), at = rows.map(function (tr) { return [tr.offsetTop, tr.offsetHeight]; });
    // all read, then written: one style pass
    rows.forEach(function (tr, i) {
      var on = more && at[i][0] < edge && at[i][0] + at[i][1] > edge - 44;
      tr.classList.toggle('fade', on);
      // where the box's bottom edge falls in this row
      if (on) tr.style.setProperty('--fade-at', (edge - at[i][0]) + 'px'); else tr.style.removeProperty('--fade-at');
    });
  }
  function topScroll() { if (!topF) topF = requestAnimationFrame(function () { topF = 0; topFade(); }); }



  // ---------- the hive: every searcher a cell ----------
  function hive() {
    var box = $('g-hive');
    if (!topRows) return;
    var mine = window.BB.addr(), inTop = topRows.some(function (p) { return p.addr === mine; }), max = topRows.length ? topRows[0].keys : 1;
    var below = mine && myRow && myRow.addr === mine && myRow.rank > topRows.length;
    var you = below ? 'You: #' + myRow.rank + ', below the top ' + topRows.length : mine ? 'You: your first finished piece puts you here' : 'You: enter your address and press Start';
    // Searching now (a live speed): in full colour and breathing, however few its keys. Not searching: the more keys
    // the brighter, as always. A cell going on or off fades (puzzle.css)
    var cells = (inTop ? [] : [{ k: '+', cls: 'c plus', href: '#g-join', tip: you, label: you, inner: '<span>+</span>' }]).concat(topRows.map(function (p) {
      var on = p.speed > 0;
      return { k: p.addr, cls: 'c' + (on ? ' busy' : '') + (p.addr === mine ? ' mine' : ''), o: on ? '1' : (0.2 + 0.8 * Math.pow(p.keys / max, 0.4)).toFixed(2),
        href: '/pool/' + encodeURIComponent(p.addr), label: '#' + p.rank + ' ' + p.addr, inner: '<span>#' + p.rank + '<b>' + esc(p.addr.slice(-6)) + '</b></span>',
        tip: '#' + p.rank + ' ' + short(p.addr) + ': ' + (on ? 'searching now at ' + P.rateS(p.speed) + ', ' : '') + P.sci(p.keys) + ' keys, ' + P.int(p.chunks) + (p.chunks === 1 ? ' piece' : ' pieces') + (p.slices ? ', ' + P.int(p.slices) + (p.slices === 1 ? ' slice' : ' slices') : '') + (p.share_sats ? ', a share of ' + shareBtc(p.share_sats) + ' now' : '') + (p.early ? ', early bird' : '') + (on ? '' : ', last seen ' + at(p.last)) };
    }));
    // cells kept from one read to the next (by address; the "+" as "+"), only what changed written: made anew, every
    // cell glided in from the corner at each read. A new one takes its place at once (no glide)
    var old = new Map(), fresh = [];
    Array.prototype.forEach.call(box.children, function (el) { old.set(el.dataset.k, el); });
    cells.forEach(function (c) {
      var el = old.get(c.k);
      if (el) old.delete(c.k); else { el = document.createElement('a'); el.dataset.k = c.k; el.style.transition = 'none'; el.style.opacity = '0'; fresh.push(el); }
      c.el = el;
      el.className = c.cls; el.href = c.href; el.title = c.tip; el.setAttribute('aria-label', c.label);
      if (c.o) el.style.setProperty('--o', c.o);
      if (el.innerHTML !== c.inner) el.innerHTML = c.inner;
    });
    // in rank order in the DOM (layHive places them by it); only a cell out of order is moved: a move takes it out
    // and back, which cuts its colour's fade short
    old.forEach(function (el) { el.remove(); });
    cells.forEach(function (c, i) { var el = c.el; if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
    layHive();
    // ... and fades in (two frames: its place and opacity 0 drawn first, then the transition back on)
    if (fresh.length) requestAnimationFrame(function () { requestAnimationFrame(function () { fresh.forEach(function (el) { el.style.transition = ''; el.style.opacity = ''; }); }); });
  }
  // The hive grows from its top left corner: the "+" (you) sits there, #1 (the brightest) next to it, the others
  // further out by rank. It grows cell by cell, each on a free place touching the hive (never a cell on its own),
  // the one nearest the corner by a measure stretched over the whole width: it fills the free space to the right
  // before it grows down.
  // Cells glide to their new places on a resize.
  // A big hive shrinks its cells, so it stays within about HIVE_ROWS rows of full-size cells in height (down to
  // HIVE_MIN of the full size). Cells too small for the start of the address show the number only, smaller still
  // nothing; the tip (the title) has it all
  var hiveT = 0, hiveF = 0;
  var HIVE_ROWS = 3.5, HIVE_MIN = 0.4, HIVE_ADDR = 0.8, HIVE_LABELS = 0.5;
  // n cells in a box bw wide: the cells' scale k and their places (at)
  function fitHive(n, bw) {
    var k = 1, at;
    for (;;) {
      at = growHive(n, bw, Math.round(74 * k), Math.round(64 * k));
      if (at.h <= HIVE_ROWS * 67 || k <= HIVE_MIN) return { k: k, at: at };
      k = Math.max(HIVE_MIN, Math.round((k - 0.05) * 100) / 100);
    }
  }
  // before the top comes: the hive's height for the searchers the page was served with (the top's 50 at most and
  // the "+"), so the page does not move when the cells come
  function reserveHive() {
    var box = $('g-hive'), n = parseInt(($('t-players').textContent || '').replace(/[^0-9]/g, ''), 10);
    if (box.children.length || !(n >= 0)) return;
    box.style.height = Math.round(fitHive(Math.min(n, 50) + 1, box.clientWidth || 600).at.h) + 'px';
    box.style.minHeight = '0';
  }
  function layHive() {
    var box = $('g-hive'), cells = Array.prototype.slice.call(box.children);
    if (!cells.length) return;
    var fit = fitHive(cells.length, box.clientWidth || 600), k = fit.k, at = fit.at;
    box.style.setProperty('--cw', Math.round(74 * k) + 'px'); box.style.setProperty('--ch', Math.round(64 * k) + 'px');
    box.classList.toggle('small', k < HIVE_LABELS); box.classList.toggle('mid', k < HIVE_ADDR);
    var ranked = cells.filter(function (el) { return !el.classList.contains('plus'); }), plus = cells.filter(function (el) { return el.classList.contains('plus'); });
    plus.concat(ranked).forEach(function (el, i) { el.style.left = Math.round(at.spots[i].x) + 'px'; el.style.top = Math.round(at.spots[i].y) + 'px'; });
    // a lower hive keeps its height until the cells have glided up (0.6 s), so none stands out below it meanwhile
    var h = Math.round(at.h), was = parseFloat(box.style.height) || 0;
    clearTimeout(hiveT);
    if (h < was && box.classList.contains('laid') && !matchMedia('(prefers-reduced-motion: reduce)').matches) hiveT = setTimeout(function () { box.style.height = h + 'px'; }, 650);
    else box.style.height = h + 'px';
    box.style.minHeight = '0';
    if (!box.classList.contains('laid')) requestAnimationFrame(function () { box.classList.add('laid'); });
  }
  // n cells of W x H in a box bw wide: their places, and the height they take
  function growHive(n, bw, W, H) {
    // a regular comb in whole pixels: dy (one cell below the other) even, so the odd columns' half step is whole too,
    // and dx the same distance turned 60 degrees (dy * sqrt(3) / 2), so the gap is the same on all six sides. With
    // W * 0.75 + G the side gaps came out wider than the vertical one, and half pixels rounded one column on and the
    // next one back: the gaps looked uneven
    var G = 2, dy = 2 * Math.round((H + G) / 2), dx = Math.round(dy * Math.sqrt(3) / 2), cols = Math.max(2, Math.floor((bw - W) / dx) + 1);
    var area = n * dx * dy;
    // growth: a quarter ellipse from the corner; it reaches for the whole width first (the long axis is the box's
    // width in pixels, so its edge moves with every change of width), and only then grows down; upright, as an
    // ellipse tilted from the corner leaves holes
    var ax = Math.max(dx, bw - W / 2), ay = Math.max(dy * 1.2, 4 * area / (Math.PI * ax));
    var rows = Math.ceil(n / cols) + Math.ceil(ay / dy) + 3, spots = [];
    for (var c = 0; c < cols; c++) for (var r = 0; r < rows; r++) {
      var x = c * dx, y = r * dy + (c % 2 ? dy / 2 : 0);
      if (c === 0 && r === 0) continue; // the corner: the "+" (or #1 when there is no "+")
      spots.push({ x: x, y: y, d: (x / ax) * (x / ax) + (y / ay) * (y / ay) + 1e-6 * (x + y) });
    }
    // grown, not picked: each next cell goes to the free place touching the cells already there (a honeycomb
    // neighbour) that lies nearest the corner by the measure above, so the hive is always one piece
    var near = Math.hypot(dx, dy / 2) * 1.05, placed = [{ x: 0, y: 0 }], maxY = 0;
    while (placed.length < n && spots.length) {
      var best = -1, bd = Infinity;
      for (var k = 0; k < spots.length; k++) {
        var sp = spots[k];
        if (sp.d >= bd) continue;
        for (var j = placed.length - 1; j >= 0; j--) if (Math.hypot(sp.x - placed[j].x, sp.y - placed[j].y) <= near) { best = k; bd = sp.d; break; }
      }
      if (best < 0) break;
      placed.push(spots.splice(best, 1)[0]);
    }
    placed.forEach(function (p) { maxY = Math.max(maxY, p.y); });
    return { spots: placed, h: maxY + H };
  }

  // ---------- the keyspace in pieces (under the haystack) ----------
  // whole pieces and slices (1/512 of a piece) as one count of pieces' worth, from the keys (slices included)
  function pieces(s, worth) {
    var all = s.chunks_total || 0, left = Math.max(0, all - worth);
    var big = function (x) { return x >= 1e12 ? P.sci(x) : P.int(Math.floor(x)); }; // in full below a trillion
    $('g-pc-all').textContent = big(all);
    $('g-pc-done').textContent = P.int(Math.floor(worth));
    $('g-pc-left').textContent = big(left);
    $('g-pc-pct').textContent = window.BBRender.rangePct(all ? worth / all : 0);
    var g = s.ranges;
    $('g-rg').hidden = !g;
    if (g) { $('g-rg-all').textContent = big(g.total); $('g-rg-done').textContent = big(g.done); $('g-rg-work').textContent = big(g.opened - g.done); }
  }

  // ---------- the haystack ----------
  // Specks are not drawn where the pieces are (the order is the pool's secret): a fixed sequence places them, so a
  // new one never moves the others. Roughly to scale: a speck is a 1-pixel line and there are as many as the share
  // searched is of the line's pixels (50% searched: half the line). Below a dozen pixels' worth (all of today's
  // puzzles) a few specks stand in, so the line shows the search is on; the note says it is not to scale then.
  var HAY_MIN = 12, HAY_PAD = 2;
  // where speck i stands, never where the pieces are (their order is a secret). A few stand-ins (not to scale): the
  // golden-ratio sequence. To scale: every pixel of the line in a fixed scattered order (by a hash of its place), one
  // speck a pixel, so the specks lie as randomly as the pieces are handed out and n of them light exactly n pixels
  var hayOrder = { w: 0, xs: null };
  function hayX(i, w, toScale) {
    if (!toScale) return Math.round(((i + 1) * 0.6180339887498949 + 0.11) % 1 * (w - 1));
    if (hayOrder.w !== w) {
      var h = function (x) { x = Math.imul(x ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };
      var xs = []; for (var x = 0; x < w; x++) xs.push(x);
      xs.sort(function (p, q) { return h(p) - h(q); });
      hayOrder = { w: w, xs: xs };
    }
    return hayOrder.xs[i % w];
  }
  function hay() {
    var s = stats, box = $('g-hay');
    if (!s || !s.chunks_total) return;
    // HAY_PAD px kept clear inside each end of the line, so no speck sits on its border
    var w = Math.max(1, (box.clientWidth || 1000) - 2 * HAY_PAD), share = s.share_done || 0, scaled = Math.round(share * w);
    // pieces' worth searched (slices included): keys over a piece's keys
    var worth = s.chunk_keys ? (s.keys_done || 0) / s.chunk_keys : (s.chunks_done || 0), done = Math.floor(worth);
    var n = Math.min(done, Math.max(scaled, HAY_MIN)), toScale = scaled >= HAY_MIN;
    var have = box.children.length, html = '', mode = toScale ? 's' : 'f';
    // on whole pixels (a speck between two would blur over both): drawn anew when the width or the mode changes
    if (have > n || +box.dataset.w !== w || box.dataset.m !== mode) { box.innerHTML = ''; have = 0; box.dataset.w = w; box.dataset.m = mode; }
    // to scale: specks without their glow, so the lit share of the line looks as large as it is
    box.classList.toggle('scale', toScale);
    for (var i = have; i < n; i++) html += '<i style="left:' + (HAY_PAD + hayX(i, w, toScale)) + 'px"></i>';
    if (html) box.insertAdjacentHTML('beforeend', html);
    $('g-hay-lo').textContent = '2' + P.sup(s.puzzle - 1);
    $('g-hay-hi').textContent = '2' + P.sup(s.puzzle);
    $('g-hay-mid').textContent = 'puzzle #' + s.puzzle + ': ' + P.sci(Math.pow(2, s.puzzle - 1)) + ' keys';
    var pct = window.BBRender.rangePct;
    $('g-hay-m').textContent = share ? pct(share) + ' searched' : 'nothing searched yet';
    pieces(s, worth);
    $('g-hay-note').textContent = !done
      ? 'Each piece the pool searches will show here. The line fills as the share searched grows: half searched, half the line.'
      : toScale
        ? 'Roughly to scale: the lit part of the line is the share the pool has searched, ' + P.int(done) + ' of ' + (s.chunks_total >= 1e12 ? P.sci(s.chunks_total) : P.int(s.chunks_total)) + ' pieces. The specks are not drawn where the pieces are, as the order is a secret.'
        : 'Not to scale yet: the pool has searched ' + P.int(done) + ' of ' + (s.chunks_total >= 1e12 ? P.sci(s.chunks_total) : P.int(s.chunks_total)) + ' pieces, ' + pct(share) + ' of the keyspace, ' + (scaled < 1 ? 'far less than one pixel' : 'less than a dozen pixels') + ' of this line. The ' + n + (n === 1 ? ' speck only shows' : ' specks only show') + ' that the search is on; the line fills to scale once the share searched is worth a dozen pixels, and half searched would be half the line.';
  }

  // ---------- attach ----------
  $('g-range').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-r]'); if (!b || b.dataset.r === range) return;
    range = b.dataset.r; store('bb-pool-range', range); chart();
  });
  $('top-head').addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('th[data-sort]')) { e.preventDefault(); e.target.click(); } });
  $('top-head').addEventListener('click', function (e) {
    var th = e.target.closest('th[data-sort]'); if (!th) return;
    var k = th.dataset.sort;
    topSort = topSort.key === k ? { key: k, dir: -topSort.dir } : { key: k, dir: k === 'rank' ? 1 : -1 };
    drawTop();
  });
  $('g-addr').addEventListener('input', onAddr);
  $('g-addr').addEventListener('keydown', function (e) { if (e.key === 'Enter') start(); });
  $('g-start').addEventListener('click', start);
  $('g-hive').addEventListener('click', function (e) {
    if (!e.target.closest('.plus')) return;
    e.preventDefault();
    if (st === 'back') { $('g-open').focus(); return; }
    $('g-join').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('g-addr').focus({ preventScroll: true });
  });
  // once the window has stopped changing size (a drag fires it every frame; each one draws the chart and the hive again)
  var resizeT = 0;
  // the hive at once (once a frame), so its cells never wait outside a narrower box
  function resize() {
    if (!hiveF) hiveF = requestAnimationFrame(function () { hiveF = 0; layHive(); });
    clearTimeout(resizeT); resizeT = setTimeout(function () { drawChart(); hay(); topFit(); }, 120);
  }
  addEventListener('resize', resize);
  $('top-box').addEventListener('scroll', topScroll, { passive: true });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(topFit);

  reserveHive(); drawChart(); join(); refresh(); chart(); feed(); top();
  // live numbers over SSE; the top, feed and chart poll on their own; all of it only while the tab is seen (head.js)
  var polling = false, live = window.BBLive;
  function poll() { if (!polling) { polling = true; timers.push(live.every(refresh, 20000)); } }
  // closed for good (the server turns away pages over its live limit): poll every 20 s
  es = live.stream('/api/pool/live?feed=1', function (m) { try { showStats(JSON.parse(m.data)); } catch (_) { /* a bad line */ } }, function (s) { if (s.readyState === 2) poll(); },
    { recent: function (m) { try { drawFeed(JSON.parse(m.data)); feedGot = true; } catch (_) { /* a bad line */ } } });
  if (!es) poll();
  timers.push(live.every(function () { if (!feedLive()) feed(); top(); }, 60000));
  timers.push(live.every(chart, 300000));
  timers.push(setInterval(function () { if (st === 'run' || st === 'back') join(); }, 1000));
  window.addEventListener('bb:leave', function () {
    timers.forEach(function (t) { if (t && t.stop) t.stop(); else clearInterval(t); }); if (es) es.stop(); removeEventListener('resize', resize); clearTimeout(resizeT); clearTimeout(hiveT); cancelAnimationFrame(hiveF); cancelAnimationFrame(topF); clearTimeout(checkTimer); clearTimeout(listsTimer); clearTimeout(ticker);
  }, { once: true });
})();
