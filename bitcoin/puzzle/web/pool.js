/* The searcher page /pool/<address> (searcher.html): lease a piece, search it on the GPU with the puzzle's target
   and the piece's check keys, report, repeat; a hit goes to keep.js at once. The search outlives the page: nav.js
   swaps pages without unloading this script, and a rerun only re-attaches. /pool itself is pooldash.js. */
(function () {
  'use strict';
  if (window.BBPool) { window.BBPool.attach(); return; }
  var P = window.BBP, S = P.S, T = window.BBTx;
  // a stand-in while another page is shown: writes go nowhere
  var NONE = document.createElement('div');
  function $(id) { return document.getElementById(id) || NONE; }
  function onPool() { return !!document.getElementById('j-start'); }
  var esc = window.BB.esc;
  var store = window.BB.store;
  var short = window.BB.short;
  var log = P.logTo($('r-log'));
  // a final refusal carries .refused (the API's own; see common.js); a proxy's 429 or 403, a 5xx or no network do not
  var post = P.post;
  // a 200 that is not the API's own answer (a captive portal's, a proxy's page: P.post gives {} for one not JSON) says
  // nothing: thrown as no answer (no .refused), so it is asked again. valid(a): the API's own answer (default: ok true)
  function isLease(a) { return typeof a.lease === 'string' && typeof a.from === 'string'; }
  function api(p, valid) {
    return p.then(function (a) {
      if (!a || !(valid ? valid(a) : a.ok === true)) throw new Error('the answer was not our server\'s');
      // the API's own: its clock is the server's
      P.noteDate(a);
      return a;
    });
  }
  // the server's time, s (deadlines are the server's: this device's clock may be off)
  function nowS() { return P.serverNow() / 1000; }
  // fire and forget, or a beacon as the tab closes
  function notify(path, body, beacon) {
    if (!beacon) post(path, body).catch(function () {});
    else if (navigator.sendBeacon) navigator.sendBeacon(path, new Blob([JSON.stringify(body)], { type: 'application/json' }));
  }
  function release(id, beacon) { notify('/api/pool/release', { lease: id }, beacon); }
  function idle(id, beacon) { notify('/api/pool/ping', { lease: id, idle: true }, beacon); }

  var stats = null;
  // pageAddr: the address in the path; mode: 'own' | 'other', from head.js
  var pageAddr = null, mode = null;
  // no search on someone else's page
  function addr() { return mode === 'own' ? pageAddr : null; }
  // this browser's own payout address (head.js BB.addr), for a search continued on a page that is not a searcher's
  // (nav.js's resume(): the tab was loaded afresh on another page of the site mid-search)
  function ownAddr() {
    var a = window.BB.addr();
    a = a ? window.BBKeep.norm(a) : null;
    return a && T.isAddress(a) && !isPuzzle(a) ? a : null;
  }
  // may this page search by itself (a pause over, the card back after a reset)? On a searcher's page only on one's own
  function ownHere() { return !!(addr() || ownAddr()); }

  // ---------- invite ----------
  var invBlob = null;
  function inviteLink(a) { return location.origin + '/pool?ref=' + encodeURIComponent(a); }
  function invite() {
    var a = addr();
    if (!a) { $('inv-qr').innerHTML = ''; $('inv-link').textContent = ''; return; }
    var link = inviteLink(a);
    $('inv-link').textContent = link;
    invBlob = null;
    if (!window.BB || !BB.qr || !onPool()) return;
    qrLib().then(function () {
      if (inviteLink(addr() || '') !== link || !onPool()) return; // another page meanwhile
      BB.qr($('inv-qr'), link, BB.qrSizes.s);
      // the png made now: a phone allows sharing a file only synchronously from the tap
      BB.qrBlob(link, $('inv-qr'), qrOpts()).then(function (b) { if (inviteLink(addr() || '') === link) invBlob = new File([b], 'bumblebeam-puzzle-invite.png', { type: 'image/png' }); }).catch(function () { /* Share sends the words */ });
    }, function () { $('inv-qr').textContent = 'QR code unavailable'; });
  }
  // "Transparent" (bb-qr-clear, on by default): the saved and shared image on a clear ground, else on the ground it has
  // here (ui qr.js o.ground), the same size
  function qrClear() { return store('bb-qr-clear') !== '0'; }
  function qrOpts() { return qrClear() ? undefined : { ground: true }; }
  // the QR library (48 KB) loads only where an invite is shown
  var qrP = null;
  function qrLib() {
    if (window.QRCodeStyling) return Promise.resolve();
    if (!qrP) qrP = new Promise(function (ok, no) {
      var mine = document.querySelector('script[src*="/ui/components/qr.js"]'), v = mine ? mine.getAttribute('src').replace(/^[^?]*/, '') : '';
      var s = document.createElement('script');
      s.src = '/ui/vendor/qr-code-styling.js' + v; s.onload = ok; s.onerror = function () { qrP = null; no(new Error('no QR library')); };
      document.head.appendChild(s);
    });
    return qrP;
  }

  // ---------- the searcher's numbers ----------
  var BADGES = [
    ['keys', 1e9, 'a billion keys'], ['keys', 1e10, '10 billion'], ['keys', 1e11, '100 billion'], ['keys', 1e12, 'a trillion keys'],
    ['pieces', 1, 'first piece'], ['pieces', 10, '10 pieces'], ['pieces', 100, '100 pieces'], ['pieces', 1000, '1,000 pieces'],
    ['refs', 1, 'first invite'], ['refs', 10, '10 invited'], ['refs', 100, '100 invited'],
  ];
  // Early bird (api/pool.js POOL_EARLY_BIRD): given with a credited piece or slice while the pool is young, kept for
  // good; once the pool stops giving it (/api/pool early_bird false) an address without it shows none
  var lastMe = null, lastMeFor = null;
  // the badges again once /api/pool has come (whether the Early bird is still given), for the numbers last read
  function badges() {
    if (!lastMe || lastMeFor !== pageAddr || !$('me-badges')) return;
    $('me-badges').innerHTML = early(lastMe) + BADGES.map(function (b) { var ok = (lastMe[b[0]] || 0) >= b[1]; return '<span class="badge ' + (ok ? 'ok' : 'dimmed') + '">' + esc(b[2]) + '</span>'; }).join('');
  }
  function early(m) {
    if (m.early) return '<span class="badge early ok tipped" title="Searched for the pool while it was young: since ' + esc(day(m.early)) + '. Kept for good.">🐦 early bird</span>';
    if (stats && stats.early_bird === false) return '';
    return '<span class="badge early dimmed tipped" title="' + esc('Given to every searcher who has checked ' + (stats && stats.early_bird_keys ? P.sci(stats.early_bird_keys) + ' keys (as many as ' + P.int(Math.round(stats.early_bird_keys / (stats.chunk_keys || Math.pow(2, 33)))) + ' pieces)' : 'as many keys as 1,000 pieces') + ' while the pool is young. It stops being given some day, and whoever has it keeps it.') + '">🐦 early bird</span>';
  }
  // the first value fades in over the loader (head.js)
  function put(id, text) { window.BB.put($(id), text); }
  // local time: 20.11.2026
  function day(t) { return window.BB.day(t * 1000); }
  var at = window.BB.at, atTip = window.BB.atTip;
  function me() {
    if (!onPool() || !pageAddr) return;
    var a = pageAddr;
    P.get('/api/pool/me?addr=' + encodeURIComponent(a)).then(function (m) {
      if (a !== pageAddr) return; // another page meanwhile
      m.pieces = (m.chunks || 0) + (m.slices || 0) / 512; // the badges: slices as their share of a piece
      // under it: the place on the puzzle searched now and what a find now would pay it (the top 50 only)
      $('m-rank-s').innerHTML = m.puzzle_rank ? 'on <a href="/puzzle/' + esc(m.puzzle) + '">puzzle #' + esc(m.puzzle) + '</a>' : m.rank ? 'by keys checked' : 'after the first piece';
      // the place on the puzzle searched now (each puzzle counts from zero); none there yet: the place over all
      put('m-rank', m.puzzle_rank ? '#' + m.puzzle_rank : m.rank ? '#' + m.rank : 'not yet');
      // what a find now would pay it: its work share in the top 50, and with the finder's bonus if it finds the key
      var bonus = stats && stats.finder_btc ? Math.round(stats.finder_btc * 1e8) : 1e8, sh = m.share_sats || 0;
      var bs = function (v) { return v >= 1e4 ? (Math.floor(v / 1e4) / 1e4).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + ' BTC' : P.int(v) + ' sats'; };
      put('m-reward', sh > 0 ? bs(sh) : 'none yet');
      $('m-reward-s').innerHTML = sh > 0 ? 'as the finder <b class="accent-text">' + esc(bs(sh + bonus)) + '</b>' : 'not in the top 50 yet';
      put('m-keys', P.sci(m.keys)); $('m-keys-s').textContent = m.first ? 'since ' + day(m.first) : 'no piece finished yet';
      put('m-pieces', P.int(m.chunks || 0)); $('m-pieces-s').textContent = (stats && stats.chunk_keys && stats.chunk_keys !== Math.pow(2, 33) ? P.sci(stats.chunk_keys) : '8.6 billion') + ' keys each';
      var ns = m.slices || 0, eqv = ns / 512;
      put('m-slices', P.int(ns)); $('m-slices-s').textContent = ns ? 'as ' + (eqv >= 100 ? P.int(Math.round(eqv)) : eqv.toFixed(eqv >= 10 ? 1 : 2)) + (eqv === 1 ? ' piece' : ' pieces') : '1/512 of a piece each';
      put('m-refs', P.int(m.refs)); $('m-refs-s').textContent = m.refs ? P.sci(m.ref_keys) + ' keys by them' : 'nobody yet';
      var R = m.referrals || [];
      $('ref-meta').textContent = R.length ? R.length + ' invited | ' + P.sci(m.ref_keys) + ' keys by them' : 'your link carries your address';
      $('ref-rows').innerHTML = R.length ? R.map(function (r) {
        return '<tr><td><a class="mono" href="/pool/' + encodeURIComponent(r.addr) + '" title="' + esc(r.addr) + '">' + esc(short(r.addr)) + '</a></td><td class="num">' + (r.chunks || r.slices ? P.sci(r.keys) : '<span class="dim">no piece yet</span>') + '</td><td class="num">' + P.int(r.chunks || 0) + '</td><td class="num' + (r.slices ? '' : ' dim') + '">' + P.int(r.slices || 0) + '</td><td class="dim">' + day(r.first) + '</td><td class="dim" title="' + esc(atTip(r.last)) + '">' + at(r.last) + '</td></tr>';
      }).join('') : '<tr><td colspan="6" class="dim">Nobody yet: share your link or the QR code</td></tr>';
      $('j-ref').textContent = mode === 'own' && m.ref ? 'invited by ' + m.ref : '';
      lastMe = m; lastMeFor = a;
      badges();
      mergeNotes(m);
    }).catch(function (err) {
      if (a !== pageAddr) return;
      // too many requests (nginx's zone for a network's reads: a farm's tabs): the numbers shown stay, asked again
      // soon; else the API is down: empty, not loaders
      if (busy(err)) later('me', me); else if (window.BBNoData) window.BBNoData($('me-tiles'));
    });
  }
  // ---------- merging another address of the owner into this one (POST /api/pool/merge) ----------
  // the notes over the tiles: this address went into another one, or others came into it
  function mergeNotes(m) {
    var out = $('s-merged'), inn = $('s-merged-in');
    if (!out || !inn) return;
    // an address merged away: its page is only this note (html[data-merged], puzzle.css), in any browser
    if (m.merged_into) {
      $('s-merged-t').innerHTML = 'Merged into <a class="mono" href="/pool/' + encodeURIComponent(m.merged_into) + '" title="' + esc(m.merged_into) + '">' + esc(short(m.merged_into)) + '</a>' + (m.merged_at ? ' (' + esc(day(m.merged_at)) + ')' : '') + '. Its work counts there, and it gets no new pieces: search under that address. <a href="/api/pool/merges" target="_blank" rel="noopener">Every merge with its signatures</a>';
      out.hidden = false;
    } else out.hidden = true;
    if (m.merged_into) document.documentElement.setAttribute('data-merged', ''); else document.documentElement.removeAttribute('data-merged');
    var M = m.merged || [];
    // one paragraph a merged address, then the link to every merge
    $('s-merged-in-t').innerHTML = M.length ? '<p>Merged into this address:</p>' + M.map(function (x) { return '<p><a class="mono" href="/pool/' + encodeURIComponent(x.addr) + '" title="' + esc(x.addr) + '">' + esc(short(x.addr)) + '</a> <span class="dim">(' + esc(day(x.at)) + ')</span></p>'; }).join('') + '<p><a href="/api/pool/merges" target="_blank" rel="noopener">Every merge with its signatures</a></p>' : '';
    inn.hidden = !M.length;
    $('mg-done').innerHTML = M.length ? '<p>Merged into this address:</p>' + M.map(function (x) { return '<p><a class="mono" href="/pool/' + encodeURIComponent(x.addr) + '" title="' + esc(x.addr) + '">' + esc(short(x.addr)) + '</a> <span class="dim">(' + esc(day(x.at)) + ')</span></p>'; }).join('') + '<p><a href="/api/pool/merges" target="_blank" rel="noopener">Every merge with its signatures</a></p>' : '';
    $('mg-done').hidden = !M.length;
    // on the searcher's own page only (puzzle.css hides it on another's), never on an address merged away
    $('merge-panel').hidden = !!m.merged_into;
  }
  // the form: the address to merge -> the exact message (the server's, GET /api/pool/merge) -> both signatures
  var mgFor = null, mgMsg = null;
  function mgN(n, one, many) { return P.int(n) + ' ' + (n === 1 ? one : many); }
  function mergeWire() {
    mgFor = null; mgMsg = null; // (another address's page before: nothing of its form is kept)
    var from = $('mg-from'), sf = $('mg-sig-from'), st = $('mg-sig-to'), go = $('mg-go'), outEl = $('mg-out');
    function say(text, kind) { outEl.className = 'note' + (kind ? ' ' + kind : ''); outEl.textContent = text; outEl.hidden = !text; }
    function ready() { go.disabled = !(mgMsg && sf.value.trim() && st.value.trim()); }
    var MSG0 = $('mg-msg').textContent, WHAT0 = $('mg-what').textContent;
    // the message box and the info line back to their first words (no address, or not a good one)
    function blank(what) { var m = $('mg-msg'); m.textContent = MSG0; m.className = 'dim'; $('mg-copy').disabled = true; $('mg-what').textContent = what || WHAT0; }
    var seq = 0;
    function look() {
      var a = window.BBKeep.norm(from.value.trim()), mine = ++seq;
      mgMsg = null; blank(); say(''); ready();
      if (!a) return;
      if (!T.isAddress(a)) { blank('Not a Bitcoin address.'); return; }
      if (a === pageAddr) { blank('That is this address: paste the other one.'); return; }
      P.get('/api/pool/merge?from=' + encodeURIComponent(a) + '&to=' + encodeURIComponent(pageAddr)).then(function (r) {
        if (mine !== seq) return;
        mgFor = a; mgMsg = r.message;
        $('mg-msg').textContent = r.message; $('mg-msg').className = ''; $('mg-copy').disabled = false;
        var hi = function (t) { return '<span class="accent-text">' + esc(t) + '</span>'; };
        $('mg-what').innerHTML = 'Moves ' + hi(P.sci(r.keys) + ' keys') + ' to this address: ' + hi(mgN(r.chunks, 'piece', 'pieces')) + ', ' + hi(mgN(r.slices, 'slice', 'slices')) + '. Sign the text above, exactly as it is, with both addresses.';
        ready();
      }, function (e) { if (mine === seq) blank(e && e.message ? e.message.charAt(0).toUpperCase() + e.message.slice(1) + '.' : 'The pool did not answer: try again.'); });
    }
    from.addEventListener('input', look);
    sf.addEventListener('input', ready); st.addEventListener('input', ready);
    $('mg-copy').addEventListener('click', function () {
      var b = this;
      if (!mgMsg || !navigator.clipboard) return;
      navigator.clipboard.writeText(mgMsg).then(function () { b.classList.add('done'); setTimeout(function () { b.classList.remove('done'); }, 1500); }, function () { /* select it by hand */ });
    });
    go.addEventListener('click', function () {
      if (go.disabled || !mgMsg) return;
      if (!window.confirm('Move all the work of ' + short(mgFor) + ' to ' + short(pageAddr) + ' for good?\n\nThe two addresses and both signatures are listed in public from then on: anyone can see that they are one searcher\'s.')) return;
      go.disabled = true; say('Checking the signatures…');
      P.post('/api/pool/merge', { from: mgFor, to: pageAddr, sig_from: sf.value.trim(), sig_to: st.value.trim() }).then(function (r) {
        say('Merged: ' + mgN(r.chunks, 'piece', 'pieces') + ' and ' + mgN(r.slices, 'slice', 'slices') + ' of ' + short(r.from) + ' count for this address now.', 'ok');
        sf.value = ''; st.value = ''; from.value = ''; mgMsg = null; blank();
        me();
      }, function (e) { say(e && e.message ? e.message : 'the pool did not answer: try again', 'bad'); ready(); });
    });
  }
  // ---------- the chart (Search panel) and the Devices panel: the address on all its devices ----------
  // One chart: live is this browser's search second by second while it runs here, else the speed of every device of
  // the address (a point at each Devices read); 24h..all the address's speed from its credited pieces
  // (/api/pool/me/history). The native client's cards, boards and other browsers show, not only this tab
  var S_RANGES = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', all: 'all the time there is' };
  var sRange = Object.hasOwn(S_RANGES, store('bb-me-range') || '') ? store('bb-me-range') : 'live', sHist = null;
  // every device's speed now, from the Devices reads (the last hour)
  var addrLive = { pts: [], addr: null };
  // a speed as 40.78 k/s (the tiles keep their own words)
  // a chart's axis and pill as before (40.78 k), its max and the tables with /s (P.rateS)
  var rateLabel = P.rateS, axisLabel = function (v) { return P.rate(v, ' ').trim(); }, pos = function (x) { return x[1] > 0; };
  function blank(box, msg) { box.innerHTML = BBCharts.frame(msg, { labelChars: 8 }); box.dataset.on = ''; }
  function line(box, pts, title, more) {
    if (!box.dataset.on) { window.BB.fade(box); box.dataset.on = '1'; }
    box.innerHTML = BBCharts.line(pts, Object.assign({ label: axisLabel, peakLabel: function (v) { return P.rate(v); }, peak: true, labelChars: 8, title: title }, more));
  }
  function sChartDraw() {
    var box = $('j-chart');
    if (!onPool() || !box || !window.BBCharts) return;
    if (sRange === 'live') {
      if (running || live.pts.length >= 2) {
        if (live.pts.length < 2) blank(box, 'starting…'); else line(box, live.pts, 'This browser', { xLabel: clock, marks: live.marks, markVertical: true });
        return;
      }
      var L = mode === 'own' && addrLive.addr === pageAddr ? addrLive.pts : [], last = L.length ? L[L.length - 1][1] : null;
      if (L.length >= 2 && L.some(pos)) line(box, L, 'All devices', { xLabel: function (t) { return clockAt(t * 1000); } });
      else blank(box, mode !== 'own' ? 'press Start to search in this browser' : last === 0 ? 'nothing searches for this address now: press Start to search in this browser' : 'reading the speed of all your devices…');
      return;
    }
    if (!sHist || sHist.addr !== pageAddr || sHist.range !== sRange) { blank(box, ''); return; }
    // the running bucket is over the part of it gone by (the server), so it is kept; the line ends with the speed now
    var pts = sHist.points.slice(0, -1).concat([sHist.now]);
    if (pts.length < 2 || !pts.some(pos)) blank(box, sRange === 'all' ? 'no piece finished yet' : 'no piece finished in ' + S_RANGES[sRange]);
    else line(box, pts, 'All devices');
  }
  // the switch shown, the chart drawn, and a range's history read (on the searcher's own page only)
  function sChart() {
    if (!onPool() || !pageAddr || !$('s-range')) return;
    Array.prototype.forEach.call($('s-range').querySelectorAll('button'), function (b) { b.classList.toggle('on', b.dataset.r === sRange); });
    sChartDraw();
    if (sRange === 'live' || mode !== 'own') return;
    var a = pageAddr, want = sRange;
    P.get('/api/pool/me/history?addr=' + encodeURIComponent(a) + '&range=' + want).then(function (h) {
      if (a !== pageAddr || want !== sRange) return;
      sHist = h; sChartDraw();
    }).catch(function (err) { if (busy(err)) later('mehist', sChart); });
  }
  // a device: what it is (client | card), a dot (searching now, a piece credited in the last 10 minutes, else
  // quiet) and its id
  var DOT = { on: 'searching now', idle: 'a piece credited in the last 10 minutes', '': 'not searching now' };
  // the worker names whose devices are folded (bb-dev-fold, this browser)
  function devFolded() { try { var v = JSON.parse(store('bb-dev-fold') || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; } }
  function devFold(key, shut) { var v = devFolded().filter(function (k) { return k !== key; }); if (shut) v.push(key); store('bb-dev-fold', v.length ? JSON.stringify(v.slice(-100)) : null); }
  function devRow(d, inGroup, shut) {
    var st = d.speed > 0 ? 'on' : d.last && Date.now() / 1000 - d.last < 600 ? 'idle' : '';
    var label = (d.app ? d.app + ' | ' : '') + (d.gpu || (d.app ? 'unknown device' : 'unknown card'));
    return '<tr' + (inGroup ? ' class="dev-in"' : '') + (shut ? ' hidden' : '') + '><td><span class="dev-name"><i class="dot ' + st + '" title="' + DOT[st] + '"></i>' + esc(label) + ' <span class="dev-id">' + esc(d.id || '') + '</span></span></td>' +
      '<td class="num">' + (d.keys ? P.sci(d.keys) : '<span class="dim">0</span>') + '</td><td class="num">' + (d.speed > 0 ? esc(rateLabel(d.speed)) : '<span class="dim">0</span>') + '</td>' +
      '<td class="num">' + P.int(d.pieces || 0) + '</td><td class="num' + (d.slices ? '' : ' dim') + '">' + P.int(d.slices || 0) + '</td><td class="dim" title="' + (d.last ? esc(atTip(d.last)) : '') + '">' + (d.last ? at(d.last) : 'none yet') + '</td></tr>';
  }
  // the Devices panel, grouped by worker name (those without one last, under a heading of their own when others have
  // one); its speeds also feed the live chart
  function devices() {
    if (!onPool() || !pageAddr || mode !== 'own' || !$('dev-rows')) return;
    var a = pageAddr;
    P.get('/api/pool/me/devices?addr=' + encodeURIComponent(a)).then(function (r) {
      if (a !== pageAddr) return;
      var D = r.devices || [], byName = new Map(), groups = [], html = '';
      D.forEach(function (d) { var g = byName.get(d.worker || null); if (!g) { byName.set(d.worker || null, g = { name: d.worker || null, list: [] }); groups.push(g); } g.list.push(d); });
      groups.sort(function (x, y) { return (x.name === null) - (y.name === null); });
      var sum = function (L, k) { return L.reduce(function (x, d) { return x + (d[k] || 0); }, 0); };
      var heads = groups.length > 1 || (groups[0] && groups[0].name !== null);
      groups.forEach(function (g) {
        var sp = sum(g.list, 'speed'), key = g.name === null ? '' : g.name, shut = heads && devFolded().indexOf(key) >= 0;
        if (heads) html += '<tr class="dev-group" data-g="' + esc(key) + '"><td><button type="button" class="dev-fold" aria-expanded="' + !shut + '" title="' + (shut ? 'Show' : 'Hide') + ' its devices"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2.5 7.5 6 4 9.5"/></svg></button>' + (g.name === null ? '<span class="dim">no worker name</span>' : esc(g.name)) + ' <span class="dim">' + g.list.length + (g.list.length === 1 ? ' device' : ' devices') + '</span></td><td class="num">' + P.sci(sum(g.list, 'keys')) + '</td><td class="num">' + (sp > 0 ? esc(rateLabel(sp)) : '<span class="dim">0</span>') + '</td><td class="num">' + P.int(sum(g.list, 'pieces')) + '</td><td class="num">' + P.int(sum(g.list, 'slices')) + '</td><td></td></tr>';
        html += g.list.map(function (d) { return devRow(d, heads, shut); }).join('');
      });
      $('dev-rows').innerHTML = html || '<tr><td colspan="6" class="dim">No device has searched for this address in the last 24 hours.</td></tr>';
      var on = D.filter(function (d) { return d.speed > 0; }).length;
      $('dev-meta').textContent = D.length ? on + ' of ' + D.length + ' searching now, 24 h' : '';
      var t = Date.now() / 1000;
      if (addrLive.addr !== a) addrLive = { pts: [], addr: a };
      addrLive.pts.push([t, sum(D, 'speed')]);
      while (addrLive.pts[0][0] < t - 3600) addrLive.pts.shift();
      if (sRange === 'live') sChartDraw();
    }).catch(function (err) { if (busy(err)) later('devices', devices); });
  }
  // the prize split and puzzle number for the log
  function refresh() { P.get('/api/pool').then(function (s) { stats = s; paint(); badges(); }).catch(function (err) { if (busy(err)) later('pool', refresh); /* else later */ }); }
  // a read answered 429 (P.get's .status): asked again in 10-15 s, once per kind
  function busy(err) { return !!err && err.status === 429; }
  var again = {};
  function later(k, f) { if (again[k]) return; again[k] = setTimeout(function () { again[k] = 0; f(); }, 10000 + Math.floor(Math.random() * 5000)); }
  // after each credited piece: the searcher's numbers and the pool's, at most once in READ_GAP: a farm's tabs are
  // each credited a piece every few seconds, and two reads for each would fill nginx's zone for a network's reads
  var READ_GAP = 5000, readAt = 0, readT = 0;
  function reread() {
    if (readT) return;
    readT = setTimeout(function () { readT = 0; readAt = Date.now(); me(); refresh(); }, Math.max(0, readAt + READ_GAP - Date.now()));
  }

  // ---------- the run's view: kept here, painted whenever the page is shown ----------
  var view = { gpu: '', piece: '', range: 'press Start', rate: '', done: '0 pieces', keys: '\u00a0', bar: 0 };
  var WAIT = '<span class="bb-wait"><i></i><i></i><i></i></span>';
  // text, the loader while starting, else blank
  function val(id, text) {
    var el = $(id), want = text ? 'text' : running ? 'wait' : 'blank', had = el.dataset.v || '';
    if (text) {
      if (el.textContent !== text) el.textContent = text;
      if (had !== 'text') { el.classList.remove('bb-fade'); void el.offsetWidth; el.classList.add('bb-fade'); }
    } else if (had !== want) el.innerHTML = want === 'wait' ? WAIT : '&nbsp;';
    el.dataset.v = want;
  }
  // Why Start cannot start a search now, in words ('' when it can): the payout address, WebGPU, a find that holds it,
  // the card paused after faults. The page's own address while storage keeps nothing is in memory (head.js BB.addr)
  function startWhy() {
    if (!addr()) return window.BB.noStorage() ? 'This browser keeps nothing for this site (a private window, or storage turned off), so it does not know this address is yours: enter it on the Pool page and press Start there (it is kept while this tab is open).' : 'Searching needs your payout address: add it on the Pool page.';
    if (engKind() === 'gpu' && !P.hasGpu()) return P.noGpuWhy();
    var f = findBlocks();
    if (f) return 'A key was found in this browser (puzzle #' + f + '): its card is below. Start works again once its claim is in a block and the pool has moved on to the next puzzle.';
    if (tooSlow) return slowWhy();
    var until = pausedNow();
    if (until) return 'The graphics card computed wrong results ' + CARD.get().length + ' times in the last 30 minutes, so the search is paused: it starts again by itself ' + (until > Date.now() ? 'at ' + hhmm(until / 1000) : 'soon') + ', with a full test of the card first.' + (testingNow ? ' Testing the card now…' : ' Or test the card now:');
    return '';
  }
  // ---------- what searches: the graphics card (WebGPU) or the processor (bb-engine) ----------
  // The processor searches slices (1/512 of a piece, 2^24 keys: ~100 K keys/s a thread, a slice in seconds to minutes)
  // under a token of its own (bb-who-cpu): its own row in Devices, and the pool hands slices to that token, not the
  // pieces a graphics card proved it can search. Its load is the share of the threads it uses
  function engKind(v) {
    if (v !== undefined) store('bb-engine', v);
    var k = store('bb-engine');
    return k === 'cpu' || !P.hasGpu() ? 'cpu' : 'gpu';
  }
  // this browser can search with what is chosen
  function canSearch() { return engKind() === 'cpu' || P.hasGpu(); }
  function cpuThreads() { return Math.max(1, Math.round(P.threads() * gpuLoad())); }
  function cpuEngine() {
    return {
      cpu: true,
      // a piece kept by a Stop goes on where each worker was, with as many workers (its pos says)
      search: function (from, to, targets, onProgress, o) {
        var r = o.resume && o.resume.cpu ? o.resume : null, n = r ? r.n : cpuThreads(), at = gpuLoad();
        // the load chosen when it started set its threads; a change while it runs takes at once as a share of the time
        // (a lower load rests the threads in turn, a higher one than at the start runs them all the time)
        var h = P.cpuSearch(from, to, targets, n, onProgress, o.onHit, r, function () { return gpuLoad() / at; });
        // a thread that stopped is a fault, never a search that ended: not reported (its keys were not all searched)
        return { done: h.done.then(function (k) { if (h.failed && k == null) throw h.failed; return k; }), stop: h.stop };
      },
    };
  }
  // ---------- the graphics card's load: a share of its full speed (gpu.js opts.load), in bb-load ----------
  var LOADS = [[1, 'Full', 'The card searches at full speed'], [0.5, 'Eco', 'About half the speed and power: less heat and noise'], [0.25, 'Quiet', 'About a quarter of the speed: the coolest and quietest']];
  // the processor's words for them: a share of its threads
  function loadNote(v) { return engKind() === 'cpu' ? (v === 1 ? 'All but one of the processor\'s threads (' : v === 0.5 ? 'Half of them (' : 'A quarter of them (') + Math.max(1, Math.round(P.threads() * v)) + ')' : loadOf(v)[2]; }
  var loadMem = 1;
  function loadOf(v) { for (var i = 0; i < LOADS.length; i++) if (LOADS[i][0] === v) return LOADS[i]; return null; }
  function gpuLoad(v) {
    if (v === undefined) { var x = store('bb-load'), n = x === null ? loadMem : Number(x); return loadOf(n) ? n : 1; }
    if (!loadOf(v)) return gpuLoad();
    var was = gpuLoad();
    loadMem = v; store('bb-load', String(v));
    // a card too slow at a lighter load may search at a heavier one
    if (tooSlow && v > (tooSlow.load || 1)) tooSlow = null;
    if (running && v !== was) log(engKind() === 'cpu' ? 'Processor load: ' + loadOf(v)[1] + ' | ' + loadNote(v) : 'Graphics card load: ' + loadOf(v)[1] + ' | ' + loadNote(v));
    paint();
    return v;
  }
  // A card too slow to finish a piece while the pool holds it (pings extend a lease to 4 x its minutes, 6 hours): such
  // a search never ends, so it stops and Start says why (until a reload). Judged by three minutes of searching in a
  // row, each at under 80% of the speed a piece needs in that time: a slow minute alone (the computer asleep, another
  // program on the card for a while) is not enough, nor a speed near the line; minutes in a hidden tab do not count.
  // tooSlow: { rate, keys }
  var tooSlow = null;
  function holdS() { return 4 * ((stats && stats.lease_minutes) || 90) * 60; }
  function slowWhy() {
    if (tooSlow.load < 1) return 'At the ' + loadOf(tooSlow.load)[1] + ' load this graphics card searches about ' + P.rate(tooSlow.rate).trim() + ': a piece of the pool (' + P.words(tooSlow.keys) + ' keys) would take it ' + P.dur(tooSlow.keys / tooSlow.rate) + ', longer than the ' + P.dur(holdS()) + ' the pool holds a piece for. Choose a heavier load to search.';
    return 'This graphics card searches about ' + P.rate(tooSlow.rate).trim() + ': a piece of the pool (' + P.words(tooSlow.keys) + ' keys) would take it ' + P.dur(tooSlow.keys / tooSlow.rate) + ', longer than the ' + P.dur(holdS()) + ' the pool holds a piece for, so it would never be finished. A faster device can search; if another program was using the graphics card (a game, video), close it and reload this page to try again.';
  }
  // the card's pause, while it lasts (once over, Start runs the test the automatic try would)
  // (the card's pause: none when the processor searches)
  function pausedNow() { if (engKind() === 'cpu') return 0; var u = CARD.paused(); return u > Date.now() ? u : 0; }
  // A find kept here holds Start (its puzzle's number) until the pool has moved past its puzzle (its claim in a block:
  // /api/pool's target is another one) or its key is published. One our server refused for good holds nothing: its
  // card stays, with the reason. 0: Start is free
  function findBlocks() {
    if (!winData) return 0;
    var r = window.BBKeep.get('pool'), pz = (r && r.puzzle) || (winData.L && winData.L.puzzle) || 0;
    // (no record: the key is still in this page, being sealed)
    if (r && (r.refused || r.done)) return 0;
    if (stats && stats.puzzle && pz && stats.puzzle !== pz) return 0;
    return pz || -1;
  }
  // writes only on change: paint() runs on every engine report
  function prop(id, k, v) { var el = $(id); if (el[k] !== v) el[k] = v; }
  function prop2(el, a, v) { if (el.getAttribute(a) !== v) el.setAttribute(a, v); }
  function paint() {
    // "a GPU search runs" (nothing animates, the home page's lucky key draws nothing) on every page of the site, set
    // and cleared here whatever page is shown: a search that ended on another page left it on
    P.quiet(running);
    // other pages (/play) use the same element ids for their own things
    if (!onPool()) { cta(); return; }
    var why = running ? '' : startWhy();
    prop('j-start', 'disabled', running || !!why); prop('j-start', 'title', why);
    // the reason under the buttons too (a disabled button shows no tooltip on a phone); while paused, the test
    prop('j-why', 'hidden', !why); prop('j-why-t', 'textContent', why);
    prop('j-test', 'hidden', running || !pausedNow() || !!findBlocks() || !addr() || !P.hasGpu()); prop('j-test', 'disabled', testingNow);
    prop('j-stop', 'disabled', !running);
    prop('r-gpu', 'textContent', view.gpu || '\u00a0');
    var gl = gpuLoad();
    Array.prototype.forEach.call(document.querySelectorAll('#j-load button[data-load]'), function (b) { var on = Number(b.getAttribute('data-load')) === gl; if (b.classList.contains('on') !== on) b.classList.toggle('on', on); prop2(b, 'aria-pressed', on ? 'true' : 'false'); });
    prop('j-load-s', 'textContent', loadNote(gl));
    // the card's full speed, once measured, in the line naming it
    if (engine && engine.fullRate !== shownFull) { shownFull = engine.fullRate; device(); }
    Array.prototype.forEach.call(document.querySelectorAll('#j-eng button[data-eng]'), function (b) { var on = b.getAttribute('data-eng') === engKind(); if (b.classList.contains('on') !== on) b.classList.toggle('on', on); b.disabled = running || (b.getAttribute('data-eng') === 'gpu' && !P.hasGpu()); });
    val('r-piece', view.piece); prop('r-range', 'textContent', view.range);
    val('r-rate', view.rate);
    prop('r-done', 'textContent', view.done); prop('r-keys', 'textContent', view.keys);
    barKick();
    cta();
  }
  function set(k, v) { view[k] = v; paint(); }
  // the bar glides between engine reports; a kept piece eases up to where it stopped; a new one starts at 0
  var bar = { shown: 0, from: 0, t0: 0, dur: 0, raf: 0 };
  function barFill(ms) { bar.from = bar.shown; bar.t0 = performance.now(); bar.dur = ms; barKick(); }
  // while searching (quiet) it jumps to each report instead: no frame drawn between them
  function barKick() {
    if (running && !bar.dur && onPool()) { if (bar.raf) { cancelAnimationFrame(bar.raf); bar.raf = 0; } bar.shown = view.bar; $('r-bar').style.width = bar.shown + '%'; return; }
    if (!bar.raf) bar.raf = requestAnimationFrame(barTick);
  }
  function barTick() {
    bar.raf = 0;
    if (!onPool()) return;
    var target = view.bar, now = performance.now();
    if (target < bar.shown - 0.5) { bar.shown = target; bar.dur = 0; }
    else if (bar.dur && now - bar.t0 < bar.dur) { var t = (now - bar.t0) / bar.dur; bar.shown = bar.from + (target - bar.from) * (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(2 - 2 * t, 3) / 2); }
    else { bar.dur = 0; bar.shown += (target - bar.shown) * 0.15; if (Math.abs(target - bar.shown) < 0.02) bar.shown = target; }
    $('r-bar').style.width = bar.shown + '%';
    if (bar.shown !== target || bar.dur) barKick();
  }
  // the header's button on every page; ctaPct is for pooldash.js via state()
  var ctaPct = -1;
  function cta() {
    var b = document.querySelector('.top .cta-top');
    if (!b) return;
    var t = running ? 'Searching' : winData ? '★ Your key' : 'Start puzzle';
    if (b.textContent !== t) b.textContent = t;
  }

  // ---------- the live speed chart: a point a second over the last half second, ten minutes shown ----------
  var live = { pts: [], marks: [], t0: 0, w0: Date.now() };
  function liveStart() { live = { pts: [], marks: [], t0: performance.now(), w0: Date.now() }; sChartDraw(); }
  function liveFeed(mark) {
    var hist = [];
    return function (keys, sec) {
      hist.push([sec, keys]);
      while (hist.length > 2 && sec - hist[1][0] >= 0.5) hist.shift();
      var now = (performance.now() - live.t0) / 1000, last = live.pts.length ? live.pts[live.pts.length - 1][0] : -1;
      if (hist.length < 2 || sec - hist[0][0] < 0.3 || now - last < 1) return;
      var r = (keys - hist[0][1]) / (sec - hist[0][0]);
      if (!isFinite(r) || r <= 0) return;
      live.pts.push([now, r]);
      if (mark) { live.marks.push([now, mark]); mark = null; }
      while (live.pts.length && live.pts[0][0] < now - 600) live.pts.shift();
      live.marks = live.marks.filter(function (m) { return m[0] >= live.pts[0][0]; });
      if (sRange === 'live') sChartDraw(); // (another range's chart is read from the server, not drawn anew each second)
    };
  }
  // the time axis: this device's clock (HH:MM:SS), not the seconds since Start (which ran into "848:49" after hours)
  function clockAt(ms) { var d = new Date(ms), two = window.BB.two; return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()); }
  function clock(t) { return clockAt(live.w0 + t * 1000); }
  // gpuname.js drops names that name no card ("ANGLE", "Mozilla": browsers that hide the model)
  var gpuSeen = '', shownFull = null;
  function seen(name) { if (name) gpuSeen = name; device(); }
  function device() {
    var el = $('j-dev');
    if (engKind() === 'cpu') { el.innerHTML = 'Processor: <b>' + P.threads() + ' threads</b>' + (P.hasGpu() ? '' : ' (no WebGPU here)'); return; }
    var n = gpuSeen && window.BBGpuName && BBGpuName.of(gpuSeen, navigator.userAgent);
    el.innerHTML = 'Graphics card: <b>' + esc(n ? n.name : gpuSeen === 'none found' ? 'none found' : gpuSeen ? 'not named by this browser' : 'looking…') + '</b>' + (n && !n.sure ? ', not sure' : '') + (engine && engine.fullRate ? ' | full speed ' + esc(P.rate(engine.fullRate).trim()) : '');
  }
  if (P.hasGpu()) navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).then(function (a) { if (!gpuSeen) seen(a ? P.gpuName({ info: a.info || {} }) : 'none found'); }).catch(function () { if (!gpuSeen) seen('none found'); });

  // ---------- the loop ----------
  // per Start: a loop left over from an earlier Start (still awaiting the GPU or the server) sees it is stale and
  // ends, giving back its piece, instead of running beside the new one
  var runId = 0;
  var running = false, current = null, lease = null, frac = 0, session = { pieces: 0, slices: 0, keys: 0, t0: 0, started: 0 }, winData = null, engine = null;
  // asked for at half the current piece, so the GPU goes straight on (an idle gap lets a laptop GPU drop its
  // clock): { p, L, err }
  var next = null;
  // a piece given back by a Stop before its first progress, held until its search has ended: { h, L }
  var releaseAfter = null;
  function askNext() {
    var n = { L: null, err: null };
    n.p = api(post('/api/pool/lease', leaseBody()), isLease).then(function (L) { n.L = L; return n; }, function (e) { n.err = e; return n; });
    return n;
  }
  function dropNext() {
    var n = next; next = null;
    if (n) n.p.then(function () { if (n.L) release(n.L.lease); });
  }
  // who: this browser's random token (a failed report sends back only the pieces credited under it); without
  // storage, one for as long as the page lives
  var whoMem = null;
  var whoMemCpu = null, BATCH_S = 600;
  function leaseBody() {
    var cpu = engine && engine.cpu, k = cpu ? 'bb-who-cpu' : 'bb-who', w = store(k), mem = cpu ? whoMemCpu : whoMem;
    if (!/^[0-9a-f]{32}$/.test(w || '')) { w = mem || S.toHex(crypto.getRandomValues(new Uint8Array(16))); store(k, w); }
    if (cpu) whoMemCpu = w; else whoMem = w;
    var b = { addr: runAddr, ref: store('bb-ref'), slots: window.BBGpu.maxTargets, who: w }, wk = devName();
    if (wk) b.worker = wk;
    // the processor: slices, as many in a row as take it about BATCH_S at its last speed (the pool caps them by what
    // this browser proved; the first is one)
    if (cpu) { b.size = 'slice'; b.slices = Math.max(1, Math.min(64, Math.round((engine.rate || 0) * BATCH_S / Math.pow(2, 24)))); }
    return b;
  }
  // this browser's name on the searcher's page (bb-worker, optional), cleaned as the pool keeps it (api/pool.js lease)
  function devName() { return (store('bb-worker') || '').trim(); }
  function setDevName(v) {
    v = String(v).replace(/[^A-Za-z0-9._ -]/g, '-').trim().slice(0, 32);
    store('bb-worker', /[A-Za-z0-9]/.test(v) ? v : null);
    return devName();
  }
  // the last moment the server takes a lease's report (its end + 10 minutes), ms. While this page cannot reach the API
  // (its last ping or report got no answer of the API's own: no network, a proxy's page, a 5xx: L.unreached), the
  // server may be holding the lease for an outage in front of it, up to L.hold more (the server's word, in the lease
  // and every ping's answer: api/pool.js HOLD_MAX less what it held the lease for already): the piece is searched on
  // and its report sent until then, never dropped before. HOLD_S: for a piece kept before the server said it
  // (pool.test.js checks it is HOLD_MAX)
  var HOLD_S = 1800;
  function reportDeadline(L) { return (L.expires + 600 + (L.unreached ? (typeof L.hold === 'number' ? L.hold : HOLD_S) : 0)) * 1000; }
  // runs while the next piece is searched. Anything but a final refusal (a proxy's 429, a 5xx, no network) is sent
  // again, 5 s, 10, 20 .. then every 2 minutes, while the server still takes it (reportDeadline). Kept in
  // bb-pieces (`report`: what is sent) until the server answers for good, so a tab closed meanwhile sends it on the
  // next visit (resend). Only what this browser would send anyway: the server checks it as any report.
  // saved: an entry left by an earlier page (no piece number: not this session's)
  var sending = {};
  // what a lease is called in the log and the tiles: Piece 3, Slice 3, Run 3 (64 slices)
  // the noun for what a lease holds: piece, slice, slices
  function nounOf(L) { return L && L.size === 'slice' ? (L.slices > 1 ? 'slices' : 'slice') : 'piece'; }
  function partOf(L) { return L.size !== 'slice' ? 'Piece' : L.slices > 1 ? 'Run' : 'Slice'; }
  function partName(L, no) { return partOf(L) + ' ' + no + (partOf(L) === 'Run' ? ' (' + L.slices + ' slices)' : ''); }
  // this session's count: 2 pieces, 64 slices, or both
  function sessionDone() {
    var a = [];
    if (session.pieces || !session.slices) a.push(P.int(session.pieces) + (session.pieces === 1 ? ' piece' : ' pieces'));
    if (session.slices) a.push(P.int(session.slices) + (session.slices === 1 ? ' slice' : ' slices'));
    return a.join(', ');
  }
  function report(L, checks, rate, pieceNo, resumed, took, saved) {
    var tries = 0, stats = saved ? saved.report.stats : P.takeFaults(), gpu = saved ? saved.report.gpu : engine && !engine.cpu ? P.gpuName(engine) : '';
    var what = saved ? 'the ' + partOf(L).toLowerCase() + ' searched before (' + L.from.slice(0, 12) + '…)' : partName(L, pieceNo).replace(/^[A-Z]/, function (c) { return c.toLowerCase(); });
    sending[L.lease] = true;
    var addr0 = saved ? saved.addr : runAddr || '', end = function () { delete sending[L.lease]; dropKept(L.lease); };
    // t: the last try, so another tab of this browser leaves it to this one while it is being sent
    var save = function () { keepOne({ L: L, checks: checks, addr: addr0, report: { rate: rate, stats: stats, gpu: gpu, t: Date.now() } }); };
    (function again() {
      save();
      api(post('/api/pool/report', { lease: L.lease, keys: checks, rate: rate, stats: stats, gpu: gpu })).then(credited, function (err) {
        var wait = Math.min(120000, 5000 * Math.pow(2, Math.min(5, tries)));
        // no answer of the API's own: kept up to the server's bound in an outage, in bb-pieces too at once (a tab
        // closed before the next try sends it on the next visit until then, not only until its end + 10 minutes)
        if (!err.refused && !L.unreached) { L.unreached = true; save(); }
        if (!err.refused && P.serverNow() + wait < reportDeadline(L)) {
          if (!tries++) log('Report of ' + what + ': ' + err.message + '; sent again shortly.');
          setTimeout(again, wait); return;
        }
        // the API's "this lease is done": this report was credited before (its answer lost on the way, or sent from
        // another tab: credited there, and said there)
        if (err.refused && err.status === 409 && / is done$/.test(err.message)) { if (saved) end(); else credited(); return; }
        end();
        // (another tab's answer: said there)
        if (saved && err.refused && err.status === 409) return;
        log('✗ Report of ' + what + ': ' + err.message);
        // (the processor's slices: nothing of the card's; the pool searches them again)
        if (err.status === 422 && L.size !== 'slice') cardFault('The pool’s hidden checks found keys missing in ' + what + ' (the pool searches it again, and the last pieces this browser was credited for): this graphics card may skip keys.');
      });
    })();
    function credited() {
      end();
      if (!saved) {
        if (L.size === 'slice') session.slices += L.slices || 1; else session.pieces++;
        session.keys += L.keys;
        view.done = sessionDone(); view.keys = P.sci(session.keys) + ' keys'; paint();
      }
      log('✓ ' + (saved ? 'The report of ' + what + ' got through: credited.' : partName(L, pieceNo) + ' done' + (resumed ? '' : ' in ' + P.dur(took)) + ' at ' + P.rate(rate) + ', credited. ' + odds(L) + '.'));
      reread();
    }
  }
  // the reports an earlier page left unanswered, sent while the server still takes them; one another tab tried in the
  // last RESEND_GAP (its longest pause) is left to it, and looked at again after that
  var RESEND_GAP = 150000, resendTimer = 0;
  function resend() {
    var soon = Infinity;
    keptList().forEach(function (k) {
      if (!k.report || sending[k.L.lease]) return;
      if (P.serverNow() >= reportDeadline(k.L)) { dropKept(k.L.lease); return; }
      var age = Date.now() - (Number(k.report.t) || 0);
      if (age >= 0 && age < RESEND_GAP) { soon = Math.min(soon, RESEND_GAP - age); return; }
      report(k.L, k.checks, k.report.rate, 0, true, 0, k);
    });
    clearTimeout(resendTimer);
    if (soon < Infinity) resendTimer = setTimeout(resend, soon + 1000);
  }
  // ---------- a card that computes wrong results: recovered with no click ----------
  // A hard fault (the engine's checks failed for good, a report failed, the self-test failed, the card was lost) is
  // counted for 30 minutes, across reloads (P.card). After one, the piece in progress and every piece kept (also by
  // another tab) are kept to be searched again from their start, and the card is tested in full (every thread, keys
  // in random places) before it searches again. At the third the search pauses for 10 minutes and then starts again
  // by itself, in this tab (also after a reload of it), with the full test first; one that comes after a Stop leaves
  // the search stopped, and the next Start tests the card. (tests: window.BBPauseMs shortens the pause)
  var CARD = P.card, PAUSE_MS = window.BBPauseMs || 600000;
  // the wait after the API's "too many pieces given back" (429) before a lease is asked again (tests: window.BBBackMs)
  var BACK_MS = window.BBBackMs || 900000;
  // the wait after a 429 "too many requests" (the API's leases a minute, or nginx's zone): RATE_MS plus up to
  // RATE_JITTER_MS at random
  var RATE_MS = 10000, RATE_JITTER_MS = 5000;
  // "Test the card now" while paused: one test at a time (the engine's own serial() too)
  var testingNow = false;
  // a fault seen while a piece is searched (a failed report): the search stops, and the loop recovers
  var faultWhy = null, paused = null;
  function cardFault(why) {
    // the kept pieces now (one being searched: when its search has stopped, below)
    restartKept();
    if (!running) { CARD.fault(); log('✗ ' + why + ' The card is tested before it searches again.'); return; }
    faultWhy = why;
    if (current) { paused = current; current.stop(); }
  }
  // the full self-test: null if passed, else why not
  async function testCard(e) {
    var b = log.busy('Testing the graphics card with keys in random places, every thread working'), why = null;
    // the keys it got wrong at a gpu-wrong are asked for again in this test (gpu.js selftest0)
    var replay = !!(e.failed && e.failed.length);
    try { await e.selftest(); } catch (err) { if (e.lostReason && e.lostReason()) { b.done(); throw err; } why = 'The graphics card failed the self-test: ' + String(err && err.message || err).replace(/^self-test: /, '') + '.'; }
    b.done();
    if (!why) { CARD.suspect = false; if (replay) CARD.replayed(); log('✓ The graphics card passed the self-test: the search goes on.'); }
    return why;
  }
  // after a hard fault: counted, then the card tested in full (a failed test is a fault as any); false once the
  // search pauses
  async function recover(e, why) {
    while (why) {
      log('✗ ' + why);
      if (CARD.fault()) { pauseCard(); return false; }
      why = await testCard(e);
    }
    return true;
  }
  // a gpu-wrong soon after a passed test of the keys the card got wrong: logged and counted (CARD.wrong)
  function relapsed(fault) {
    var m = fault && fault.code === 'gpu-wrong' ? CARD.wrong() : -1;
    if (m >= 0) log('✗ Wrong again ' + (m ? m + ' min' : 'less than a minute') + ' after the card passed the test of the keys it had got wrong: that test walks them one step at a time, so a fault that comes only in longer runs passes it. Counted for the pool\'s statistics of graphics cards.');
  }
  var resumeTimer = 0;
  function pauseCard() {
    P.countFault('pauses');
    CARD.pause(Date.now() + PAUSE_MS);
    log('✗ The graphics card computed wrong results ' + CARD.get().length + ' times in the last 30 minutes. A card that computes wrong results could skip the key, so the search pauses for 10 minutes and then starts again by itself (with a full test first). Restarting the browser, updating the graphics driver or undoing an overclock may help.');
    if (running) stop(true);
    resumeLater();
  }
  // a search paused by faults starts again by itself once its pause is over (this tab's own pause: after a reload too)
  function resumeLater() {
    var until = CARD.paused();
    clearTimeout(resumeTimer);
    if (until) resumeTimer = setTimeout(function () { if (!running && !testingNow && !findBlocks() && ownHere() && P.hasGpu() && CARD.paused()) go(); }, Math.max(0, until - Date.now()) + 1000);
    paint();
  }
  // "Test the card now": the full self-test at once (every thread, keys in random places, and the keys it got wrong
  // last, as gpu.js's selftest asks). Passed: the pause is over and the search goes on, as the automatic try's does.
  // Failed: a fault counted as that try's, the pause kept, its next automatic try told. Nothing searches before a
  // passed test: start() runs only after one
  async function testNow() {
    if (testingNow || running || !pausedNow() || findBlocks() || mode !== 'own' || !addr() || !P.hasGpu()) return;
    testingNow = true; clearTimeout(resumeTimer); paint();
    var why = null, counted = false;
    try {
      // a new engine (after a reload, or a card lost) is tested in full as it starts (common.js gpu()), and once more here
      var e = await P.gpuQuiet(log);
      engine = e;
      why = await testCard(e);
    } catch (err) {
      // its start-up test failed at the limit of faults: counted there (common.js gpu())
      if (err && err.paused) counted = true;
      else why = 'The graphics card could not be tested: ' + String(err && err.message || err).replace(/\.$/, '') + '.';
    }
    testingNow = false;
    if (!why && !counted) { log('The search goes on now.'); CARD.unpause(); go(); return; }
    if (why) { log('✗ ' + why); CARD.fault(); }
    log('The search stays paused: it starts again by itself at ' + hhmm(Math.max(CARD.paused(), Date.now()) / 1000) + ', with a full test of the card first.');
    resumeLater();
  }
  // L: the lease just credited, whose puzzle it is
  function odds(L) {
    var n = (L && L.puzzle) || (stats && stats.puzzle), range = Math.pow(2, n - 1);
    if (!n) return 'Odds this session: tiny';
    return 'Odds this session: 1 in ' + P.words(range / Math.max(1, session.keys));
  }
  // ---------- kept pieces: Stop or closing the tab keeps the lease and position; the next Start under the same
  // address continues it while the lease lasts ----------
  var piece = null; // { L, pos, pct, checks }
  // a list by lease, as several tabs may each keep one; a Start takes its piece out, so two tabs never continue the
  // same piece. 'bb-piece' is the old single-piece key, migrated here
  function keptList() {
    var list = [];
    try { list = JSON.parse(store('bb-pieces') || '[]'); } catch (_) { list = []; }
    var one = null;
    try { one = JSON.parse(store('bb-piece') || 'null'); } catch (_) { one = null; }
    if (one) { store('bb-piece', null); list.push(one); }
    return list.filter(function (k) { return k && typeof k === 'object' && k.L && typeof k.L.lease === 'string' && (k.pos || (k.report && typeof k.report === 'object')) && Array.isArray(k.checks); });
  }
  function keptSave(list) { store('bb-pieces', list.length ? JSON.stringify(list) : null); }
  function keepOne(k) { keptSave(keptList().filter(function (x) { return x.L.lease !== k.L.lease; }).concat([k])); }
  function dropKept(lease) { keptSave(keptList().filter(function (x) { return x.L.lease !== lease; })); }
  // a pos at a piece's start
  function startPos(shape) { return { chunk: '0', done: 0, shape: shape }; }
  // a piece kept to be searched again from its start (x: { L, addr }): with no check keys, as the run that failed is
  // not trusted with them (the server takes a report only with all of them); the new run finds them itself
  function restartEntry(x, shape) { return { L: x.L, pos: startPos(shape), pct: 0, checks: [], addr: x.addr }; }
  // after a fault of the card: every kept piece not finished (this tab's, another tab's: the same card searched them)
  // is searched again from its start, as the piece searched when the fault came is
  // (the card's: the processor's kept slices are nothing of the card's and go on as they were)
  function restartKept() { keptSave(keptList().map(function (k) { return k.report || keptKind(k) === 'cpu' ? k : restartEntry(k, k.pos.shape); })); }
  // lease L is no longer the one searched here
  function forget(L) { if (piece && piece.L === L) piece = null; if (lease === L) lease = null; }
  // this tab's id (sessionStorage): kept over a reload of the tab, so a tab that crashed continues its own live piece
  // at once. Only a reload keeps it: a duplicated tab copies sessionStorage, and must not take the live piece of the
  // tab it was copied from
  // prevTab: the id this tab had before this load (the resume below takes it back once the tab is shown to be the
  // same one, not a copy: a tab the browser discarded and brought back is not a reload)
  var prevTab = null;
  var TAB = (function () {
    var id = null, nav = null;
    try { nav = performance.getEntriesByType('navigation')[0]; } catch (_) { nav = null; }
    try { id = sessionStorage.getItem('bb-tab'); } catch (_) { id = null; }
    prevTab = /^[0-9a-f]{16}$/.test(id || '') ? id : null;
    if (!/^[0-9a-f]{16}$/.test(id || '') || !nav || nav.type !== 'reload') {
      id = S.toHex(crypto.getRandomValues(new Uint8Array(8)));
      try { sessionStorage.setItem('bb-tab', id); } catch (_) { /* no storage: this page's own */ }
    }
    return id;
  })();
  // "This tab searches": sessionStorage bb-autorun, held while a search runs here or is about to again (set at Start;
  // cleared by a Stop, a find, a refusal; kept through a pause of the card or a card lost), so a tab loaded afresh
  // mid-search (a reload, a link nav.js could not keep because a new release is out, the browser restoring its tabs or
  // bringing back one it discarded to save memory) goes on searching on whatever page of the site it opens (nav.js's
  // resume() loads this script there). Its value is the run's token. Meanwhile the tab holds two Web Locks: its
  // token's ('bb-search-<token>', exclusive) and 'bb-searching' (shared). A duplicated tab copies sessionStorage: its
  // token's lock held means the tab it was copied from is still there (even frozen), and it does not search beside it.
  // "Start by itself" does not start while any tab holds 'bb-searching'
  var token = null, held = null;
  function lockOn(t) {
    if (!window.navigator.locks || (held && held.t === t)) return;
    lockOff();
    var done, p = new Promise(function (r) { done = r; });
    held = { t: t, done: done };
    navigator.locks.request('bb-search-' + t, function () { return p; }).catch(function () { /* none */ });
    navigator.locks.request('bb-searching', { mode: 'shared' }, function () { return p; }).catch(function () { /* none */ });
  }
  function lockOff() { if (held) { held.done(); held = null; } }
  function flag(on) {
    if (on && !token) token = S.toHex(crypto.getRandomValues(new Uint8Array(8)));
    if (on) lockOn(token); else lockOff();
    if (!on) token = null;
    try { if (on) sessionStorage.setItem('bb-autorun', token); else sessionStorage.removeItem('bb-autorun'); } catch (_) { /* no storage */ }
  }
  // true when a tab of this browser holds token t's lock ('*': any tab searching or about to); false without Web Locks.
  // Held at every look over 1.5 s: the page this one replaced (a reload) lets its locks go a moment after it is gone
  function taken(t, n) {
    if (!window.navigator.locks || !t) return Promise.resolve(false);
    var name = t === '*' ? 'bb-searching' : 'bb-search-' + t;
    n = n === undefined ? 4 : n;
    return navigator.locks.query().then(function (s) { return (s.held || []).some(function (l) { return l.name === name; }); }, function () { return false; }).then(function (h) {
      if (!h || n <= 1) return h;
      return new Promise(function (r) { setTimeout(r, 500); }).then(function () { return taken(t, n - 1); });
    });
  }
  // live: kept while this tab still searches it (KEEP_MS below), so a tab that crashes or is killed loses little
  function keep(live) {
    if (!piece || !piece.pos) return false;
    var k = { L: piece.L, pos: piece.pos, pct: piece.pct || 0, checks: piece.checks.slice(), addr: runAddr || '' };
    if (live) { k.live = Date.now(); k.tab = TAB; }
    keepOne(k);
    return true;
  }
  // how often a piece being searched keeps its place in bb-pieces (tests: window.BBKeepMs)
  var KEEP_MS = window.BBKeepMs || 30000;
  // what searched a kept piece: the processor's are slices (its pos says cpu)
  function keptKind(k) { return (k.pos && k.pos.cpu) || k.L.size === 'slice' ? 'cpu' : 'gpu'; }
  // takes this address's piece out of the list; ones about to expire go back to the pool
  function kept(kind) {
    var list = keptList(), mine = null, now = nowS();
    list = list.filter(function (k) {
      // a finished piece whose report waits (resend): never searched again nor given back
      if (k.report) return true;
      // one another tab is searching now (it keeps its place every KEEP_MS: below): not taken from under it, nor
      // given back whatever its deadline kept here says (that tab's pings move it; a piece it finds must stay its
      // lease). This tab's own (a reload after a crash) is continued at once
      if (k.live && Date.now() - k.live < 3 * KEEP_MS && k.live <= Date.now() && k.tab !== TAB) return true;
      if (k.L.expires < now + 120) { release(k.L.lease); return false; }
      // only what this engine searches: a card's piece is not for the processor, nor a processor's slices for the card
      if (!mine && k.addr === (runAddr || '') && keptKind(k) === kind) { mine = k; return false; }
      return true;
    });
    keptSave(list);
    return mine;
  }
  // Kept pieces of a puzzle the pool has moved past because it is solved (its find's claim in a block, or its coins
  // taken): dropped, not searched for nothing (the server refuses their pings and reports: 410). Asked only when a
  // piece of another puzzle than the pool's is kept; a lookup that fails keeps them (a 410 still stops one)
  async function dropSolved() {
    var other = keptList().filter(function (k) { return !k.report; });
    if (!other.length || (stats && other.every(function (k) { return k.L.puzzle === stats.puzzle; }))) return;
    try {
      var s = await P.get('/api/pool'), solved = {}, q;
      stats = s;
      for (var i = 0; i < other.length; i++) {
        var n = other[i].L.puzzle;
        if (n === s.puzzle || n in solved) continue;
        // (an address not read yet says solved with unread: true: it may be open)
        solved[n] = !!(s.found && s.found.puzzle === n) || ((q = await P.get('/api/puzzles/' + encodeURIComponent(n))).status === 'solved' && !q.unread);
      }
      var list = keptList(), left = list.filter(function (k) { return k.report || !solved[k.L.puzzle]; });
      if (left.length === list.length) return;
      keptSave(left);
      log('Puzzle #' + list.filter(function (k) { return left.indexOf(k) < 0; })[0].L.puzzle + ' is solved: the piece of it kept here is dropped' + (s.puzzle ? ', the search goes on with puzzle #' + s.puzzle : '') + '.');
    } catch (_) { /* kept: the server's answer to its ping decides */ }
  }
  // what a find pays this address (the finder's bonus) and the top (the work part), from /api/pool
  function split() {
    if (!(stats && stats.puzzle && stats.finder_btc != null)) return 'the finder\'s bonus goes to this address, and the top searchers by keys checked share the work part (this address among them if its keys put it there)';
    var f = stats.finder_btc, w = stats.work_btc, top = stats.work_top;
    return f + ' BTC go' + (f === 1 ? 'es' : '') + ' to this address' + (w ? ', and the top ' + top + ' by keys checked share ' + w + ' BTC (this address among them if its keys put it there)' : '');
  }
  function hhmm(t) { var d = new Date(t * 1000); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }

  // ---------- a new release: the page loads it between two pieces, and the search goes on by itself ----------
  // This page's release: its scripts' ?v= (puzzle-web's Dockerfile writes the release there; 'dev' locally). /api/pool
  // names the release served now (`release`): once it is another, the next moment between two pieces while nobody uses
  // the page (the tab hidden, or no click or key for IDLE_MS) reloads it; flag() continues the search. Once per release
  // (bb-release): a page that still comes back old (a cache) is not reloaded over and over
  // (tests: window.BBVerTest stands for the page's release)
  var myVer = window.BBVerTest || ((function () { var el = document.querySelector('script[src*="/pool.js"]'), m = el && /[?&]v=([^&]+)/.exec(el.getAttribute('src') || ''); return m ? decodeURIComponent(m[1]) : ''; })());
  var lastInput = Date.now(), IDLE_MS = window.BBIdleMs || 60000;
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (t) { window.addEventListener(t, function () { lastInput = Date.now(); }, { passive: true, capture: true }); });
  function session1(k, v) { try { if (v === undefined) return sessionStorage.getItem(k); sessionStorage.setItem(k, v); return v; } catch (_) { return null; } }
  function canResume() { try { sessionStorage.setItem('bb-test', '1'); var ok = sessionStorage.getItem('bb-test') === '1'; sessionStorage.removeItem('bb-test'); return ok; } catch (_) { return false; } }
  // Not while a report is on its way (a load would cut it off), nor while the piece asked for ahead is still coming, nor
  // in a page loaded less than RELEASE_AGE ago (the API reads the release once a minute: just after a deploy it still
  // names the one before). Once per release, again after 5 minutes if the page that came back was still the old one
  var RELEASE_AGE = typeof window.BBReleaseAgeMs === 'number' ? window.BBReleaseAgeMs : 180000;
  function releaseDue() {
    var r = stats && typeof stats.release === 'string' ? stats.release : '';
    if (!r || !myVer || myVer === 'dev' || r === myVer || !canResume() || performance.now() < RELEASE_AGE) return false;
    var was = String(session1('bb-release') || '').split('|');
    if (was[0] === r && Date.now() - Number(was[1] || 0) < 300000) return false;
    if (Object.keys(sending).length || (next && !next.L && !next.err)) return false;
    if (window.BBKeep.pending && window.BBKeep.pending()) return false;
    return document.visibilityState === 'hidden' || Date.now() - lastInput >= IDLE_MS;
  }
  // the page loaded afresh with the search going on (flag()); mark: what keeps it from doing so again for the same cause
  function reloadNow(why, mark, val) {
    session1(mark, val);
    log(why);
    // the piece asked for ahead goes back by beacon (a plain request would be cut off by the load)
    if (next && next.L) release(next.L.lease, true);
    next = null;
    flag(true);
    location.reload();
    // a load that did not happen (a dialog held it): the search goes on here
    setTimeout(function () { if (running && !current) { running = false; go(); } }, 10000);
  }

  var runAddr = null; // fixed at Start
  async function start() {
    if (running) return;
    var my = ++runId;
    function stale() { return !running || my !== runId; }
    // one's own page: its address; elsewhere (another page of the site, someone else's: a search going on after a load
    // there) this browser's own
    runAddr = onPool() && mode === 'own' ? addr() : ownAddr();
    // no search without a payout address: it goes into the commitment the moment a key is found
    if (!runAddr) { running = false; flag(false); log('✗ Searching needs your payout address: enter it on the Pool page and press Start there.'); return; }
    var cpu = engKind() === 'cpu';
    if (!cpu && !P.hasGpu()) { flag(false); log('✗ No WebGPU here: choose the processor to search. ' + P.noGpuWhy()); return; }
    if (findBlocks() || testingNow || tooSlow) { paint(); return; }
    running = true; ctaPct = -1;
    flag(true);
    // the bar stays until the piece is known
    view.piece = ''; view.rate = ''; view.range = 'starting';
    // Start shows this browser's live line (the switch is not stored: the next visit opens as chosen)
    if (sRange !== 'live') { sRange = 'live'; sChart(); }
    liveStart(); paint();
    if (!cpu) { CARD.unpause(); clearTimeout(resumeTimer); }
    var e;
    if (cpu) e = cpuEngine();
    else try { e = await P.gpuQuiet(log); } catch (err) {
      log('✗ ' + (err.message || err));
      if (stale()) return;
      // its start-up self-test failed at the limit of faults: paused, on again by itself
      if (err.paused) pauseCard(); else stop();
      return;
    }
    if (stale()) return;
    engine = e;
    if (cpu) { device(); set('gpu', cpuThreads() + ' processor threads, slices of ' + P.words(Math.pow(2, 24)) + ' keys'); }
    else { seen(P.gpuName(e)); set('gpu', (2 * e.K + 1) + ' keys a step'); }
    log('Searching for ' + short(runAddr) + '. If ' + (cpu ? 'your slices hold' : 'your piece holds') + ' the key, ' + split() + ', in the claim our server sends.');
    session = { pieces: 0, slices: 0, keys: 0, t0: performance.now(), started: 0 };
    view.done = cpu ? '0 slices' : '0 pieces'; view.keys = ' '; paint();
    while (!stale()) {
      // a fault seen between pieces; a card with a fault since its last full test is tested before it searches
      // (the card's faults and tests are the card's: the processor searches on whatever they were)
      var fw = e.cpu ? null : faultWhy || (CARD.suspect ? await testCard(e) : null);
      faultWhy = null;
      if (stale() || !(await recover(e, fw)) || stale()) return;
      await dropSolved();
      if (stale()) return;
      if (releaseDue()) { reloadNow('A new release of the site is out (' + stats.release + '): this page loads it now, and the search goes on by itself.', 'bb-release', stats.release + '|' + Date.now()); return; }
      // (a piece kept for the engine this run searches with: bb-engine is every tab's, this run's engine its own)
      var got, resume = kept(e.cpu ? 'cpu' : 'gpu'), ask = null, nx = next;
      next = null;
      // a piece asked for ahead that is near its end (a long pause): back to the pool, a fresh one instead
      if (nx && nx.L && nx.L.expires < nowS() + 600) { next = nx; dropNext(); nx = null; }
      if (resume) { got = resume.L; if (nx) { next = nx; dropNext(); } }
      else try {
        if (!nx || (!nx.L && !nx.err)) ask = log.busy('Asking the pool for ' + (e.cpu ? 'slices' : 'a piece'));
        got = nx ? await nx.p.then(function (n) { if (n.err) throw n.err; return n.L; }) : await api(post('/api/pool/lease', leaseBody()), isLease);
        if (ask) ask.done();
      } catch (err) {
        if (!ask) ask = log.busy('');
        // the API's own refusal (426: this page's engine is older than the pool's, a reload helps; 400: the address)
        // does not change by asking again every 30 s
        // 426 once in 10 minutes: the page loads the new one itself and searches on (flag()); again so soon, it stops
        if (err.status === 426 && canResume() && !(Date.now() - Number(session1('bb-426') || 0) < 600000)) { ask.done('✗ ' + err.message + '.'); reloadNow('This page is older than the pool: it loads the new one now, and the search goes on by itself.', 'bb-426', String(Date.now())); return; }
        if (err.refused || err.status === 426) { ask.done('✗ ' + err.message + '.'); stop(); return; }
        ask.done('✗ No ' + (e.cpu ? 'slices' : 'piece') + ': ' + err.message + '.');
        // too many pieces given back unsearched (the API's 429): that count only falls as the day's pieces age or
        // pieces are finished, so asking every 30 s changes nothing: much later. Too many requests (the API's 429 for
        // leases a minute, or nginx's): a refusal does not count toward the limit, so soon, 10-15 s at random (the
        // tabs of one network spread out). Too many pieces open, anything else: 30 s
        var r429 = err.status === 429, back = r429 && /given back/.test(err.message), soon = r429 && !back && !/pieces open/.test(err.message);
        var ms = back ? BACK_MS : soon ? RATE_MS + Math.floor(Math.random() * RATE_JITTER_MS) : 30000;
        var wait = log.busy(back ? 'This browser or its address gave back too many pieces before searching them to the end. Trying again in ' + Math.round(ms / 60000) + ' min' : 'Trying again in ' + Math.round(ms / 1000) + ' s');
        for (var until = Date.now() + ms; Date.now() < until && !stale();) await new Promise(function (r) { setTimeout(r, Math.min(1000, Math.max(0, until - Date.now()))); });
        wait.done();
        continue;
      }
      if (stale()) { if (!resume) release(got.lease); else keepOne(resume); return; }
      lease = got;
      // a continued piece keeps only the check keys found before its pos: the steps after it are walked again
      var L = lease, from = BigInt(L.from), to = BigInt(L.to), checks = resume ? resume.checks.filter(function (k) { return !e.again || !e.again(from, to, resume.pos, k); }) : [], won = null, wonPz = null, wonKept = null, t0 = performance.now(), lastRate = 0;
      // the server is not trusted with the target: it must be the puzzle's own address, built into the page
      var PZ = window.BBPuzzles;
      if (!PZ || L.address !== PZ.address(L.puzzle) || String(L.targets[0]).toLowerCase() !== PZ.hash160(L.puzzle)) {
        log('✗ The server sent a piece for an address that is not puzzle #' + L.puzzle + '’s. Stopped: please tell support@bumblebeam.org.');
        stop(); return;
      }
      if (resume) barFill(1000);
      else view.bar = 0;
      view.piece = L.size === 'slice' ? (L.slices > 1 ? L.slices + ' slices' : 'a slice') : P.sci(L.keys) + ' keys'; view.range = L.from.slice(0, 10) + '… of #' + L.puzzle;
      prop('r-piece-k', 'textContent', L.size === 'slice' ? (L.slices > 1 ? 'These slices' : 'This slice') : 'This piece');
      paint();
      var pieceNo = ++session.started, feed = liveFeed(pieceNo > 1 ? partName(L, pieceNo).replace(/^[A-Z]/, function (c) { return c.toLowerCase(); }) : '');
      // a pos of another shape than the engine's: its search starts at that pos's chunk, from its start (gpu.js), and
      // the check keys were kept for that; the pos kept says so too, so a Stop before its first progress keeps them agreed
      var rpos = resume ? resume.pos : null;
      if (rpos && e.shape && rpos.shape !== e.shape(from, to)) rpos = { chunk: rpos.chunk, done: 0, shape: e.shape(from, to) };
      piece = { L: L, pos: rpos, checks: checks };
      if (resume && resume.pos.done && e.shape && resume.pos.shape !== e.shape(from, to)) log(partName(L, pieceNo) + ': the piece you stopped, searched again from its start (the shape of the engine changed since, and its steps would leave keys out).');
      else if (resume) log(partName(L, pieceNo) + ': continuing the ' + (L.size === 'slice' ? 'slices' : 'piece') + ' you stopped' + (resume.pct ? ' at ' + resume.pct + '%' : '') + '.');
      else log(partName(L, pieceNo) + ': ' + P.words(L.keys) + ' keys from ' + L.from.slice(0, 12) + '…, nobody else gets it.');
      // a ping with the speed since the last one: the first after 5 s, then as often as the pool asks (`ping_s`; 5 s
      // when it does not say); a continued piece pings at once
      var lastPing = performance.now(), lastChecked = resume ? -1 : 0, gone = false, h = null, pingWait = 5000, lastKeep = performance.now();
      // the speed by the minute of searching (paused time not counted), and minutes in a row too slow (tooSlow)
      var minute = { s: 0, c: -1, n: 0 }, slow = null;
      if (resume) post('/api/pool/ping', { lease: L.lease, rate: 0 }).catch(function (err) { if (err.refused && lease === L && h) { gone = err; h.stop(); } });
      var busy = log.busy('Searching ' + partName(L, pieceNo).replace(/^[A-Z]/, function (c) { return c.toLowerCase(); }));
      h = current = e.search(from, to, L.targets, function (x) {
        frac = Number(x.checked) / Number(x.total);
        // (the processor at 95%: its next run is a long one, not worth holding while this one runs)
        if (frac >= (e.cpu ? 0.95 : 0.5) && !next && lease === L && !stale()) next = askNext();
        if (lease === L) { piece.pos = x.pos; piece.pct = Math.floor(frac * 100); }
        // its place kept every KEEP_MS while searched (Stop and closing the tab keep it too)
        if (lease === L && piece && piece.L === L && x.pos && performance.now() - lastKeep >= KEEP_MS) { lastKeep = performance.now(); keep(true); }
        if (x.rate > 0) lastRate = x.rate;
        busy.set('Searching ' + partName(L, pieceNo).replace(/^[A-Z]/, function (c) { return c.toLowerCase(); }) + ': ' + Math.floor(frac * 100) + '%' + (x.rate > 0 && frac > 0.01 ? ', about ' + P.dur(Number(x.total - x.checked) / x.rate) + ' left' : ''));
        var tn = performance.now();
        // past the lease's last moment for a report (its end + 10 minutes): no use searching it further
        if (P.serverNow() > reportDeadline(L) && lease === L && h && !gone) { gone = true; h.stop(); }
        // (counted only while the tab is seen: a hidden one's readbacks may be held back by the browser)
        if (minute.c < 0 || document.visibilityState === 'hidden') minute = { s: x.seconds, c: Number(x.checked), n: 0 };
        else if (x.seconds - minute.s >= 60) {
          var mr = (Number(x.checked) - minute.c) / (x.seconds - minute.s);
          minute = { s: x.seconds, c: Number(x.checked), n: mr < 0.8 * L.keys / holdS() ? minute.n + 1 : 0 };
          if (minute.n >= 3 && lease === L && h && !slow) { slow = { rate: Math.max(1, x.rate > 0 ? x.rate : mr), keys: L.keys, load: gpuLoad() }; h.stop(); }
        }
        if (tn - lastPing >= pingWait && lease === L) {
          var c = Number(x.checked), r = lastChecked < 0 ? x.rate : (c - lastChecked) / ((tn - lastPing) / 1000);
          lastPing = tn; lastChecked = c;
          // the answer may extend the lease; the API's own refusal means the lease is gone (expired, or given away while
          // this browser was silent): stop searching it for nothing. A proxy's 429 or 403, a 5xx or no network: the
          // search goes on and the next ping waits longer (up to a minute); the server's deadlines still rule
          // (its end and the hold left, always: at its cap after an outage the end is the one the outage moved on)
          api(post('/api/pool/ping', { lease: L.lease, rate: r })).then(function (a) { pingWait = 1000 * Math.max(5, Math.min(60, Number(a.ping_s) || 5)); L.unreached = false; if (a.expires) L.expires = a.expires; if (typeof a.hold === 'number') L.hold = a.hold; }).catch(function (err) {
            if (err.refused && lease === L && h) { gone = err; h.stop(); return; }
            L.unreached = true;
            pingWait = Math.min(60000, pingWait * 2);
          });
        }
        ctaPct = Math.floor(frac * 100);
        feed(Number(x.checked), x.seconds);
        view.rate = P.rate(x.rate); view.bar = 100 * frac; paint();
      }, {
        isPaused: P.hidden,
        load: gpuLoad,
        resume: rpos,
        onCheck: function () { P.countFault('checks'); }, onRepair: function () { P.countFault('repairs'); },
        // a key of any puzzle's address is a win and stays here, whatever the server called it; sealed and kept by
        // keep.js at once, not after the search ends (its last readback can still fail)
        onHit: function (key, i) {
          var pz = i === 0 ? null : PZ.which(S.hash160OfKey(key));
          if (i === 0 || pz) {
            if (won == null) {
              won = key; wonPz = pz;
              var wp = pz || L.puzzle;
              wonKept = window.BBKeep.take({ source: 'pool', key: key, puzzle: wp, address: PZ.address(wp), payout: runAddr, lease: L.lease });
              wonKept.catch(function () { /* win() says it */ });
            }
            return;
          }
          // dedupe: a resumed search walks again the steps after its last checked one
          var hx = '0x' + key.toString(16);
          if (checks.indexOf(hx) < 0) checks.push(hx);
        },
      });
      var key = null, fault = null;
      try { key = await h.done; } catch (err) { fault = err; }
      // a Stop and a new Start meanwhile: `current` is the new run's search now, and stays
      if (current === h) current = null;
      busy.done();
      // given back only now that its search is over: a readback already on its way when Stop was pressed can still
      // bring the key, and a piece given back has its find refused (409)
      if (releaseAfter && releaseAfter.h === h) { releaseAfter = null; if (key == null && won == null) release(L.lease); }
      if (slow && key == null && won == null) {
        dropKept(L.lease); forget(L); release(L.lease);
        tooSlow = slow;
        log('✗ ' + partName(L, pieceNo) + ' given back to the pool. ' + slowWhy());
        stop(); return;
      }
      if (gone && key == null && won == null) {
        dropKept(L.lease);
        // 410: its puzzle is solved, or the lease ran out (its end and grace passed while this browser was not heard):
        // the server's words. Else (404) the lease is gone
        log('✗ ' + partName(L, pieceNo) + (gone.status === 410 ? ': ' + gone.message + '. The ' + nounOf(L) + (nounOf(L) === 'slices' ? ' end' : ' ends') + ' here, without credit.' : (nounOf(L) === 'slices' ? ' are' : ' is') + ' no longer yours (the pool did not hear from this browser for a while): the next one.'));
        forget(L);
        continue;
      }
      // a find stands whatever came after it
      if (key != null || won != null) {
        piece = null; dropKept(L.lease);
        var wk = won != null ? won : key, pz = (won != null && wonPz) || PZ.which(S.hash160OfKey(wk)) || L.puzzle;
        win(wk, Object.assign({}, L, { puzzle: pz, address: PZ.address(pz) }), won != null ? wonKept : null);
        return;
      }
      // the engine's checks found wrong results for good, or a failed report stopped this search: the piece kept to be
      // searched again from its start (keys may be missing before its pos), the card recovered, then on
      // a processor thread that stopped: its slices kept where they were searched to (the last place kept), and the
      // search stops; Start goes on from there
      if (fault && fault.code === 'cpu-worker') {
        if (stale()) return;
        log('✗ ' + partName(L, pieceNo) + ': ' + fault.message + '. The search stops here; Start goes on where it was (reloading the page may help).');
        stop(); return;
      }
      var why2 = fault && fault.code === 'gpu-wrong' ? 'Piece ' + pieceNo + ': ' + fault.message + '.' : paused === h ? faultWhy : null;
      if (fault && !why2) throw fault;
      if (paused === h) { paused = null; faultWhy = null; }
      // stopped meanwhile (the checks of the walk under way failed after the Stop): still searched again from its
      // start and the card counted and tested before it searches again. The piece Stop kept is replaced; one a new
      // Start has taken already is stopped there and recovered by that run
      if (why2 && stale()) {
        if (lease && lease.lease === L.lease && current && current !== h) { faultWhy = why2; paused = current; current.stop(); return; }
        var was = keptList().filter(function (k) { return k.L.lease === L.lease && !k.report; })[0];
        restartKept();
        log('✗ ' + why2 + (was ? ' The piece is searched again from its start;' : '') + ' the card is tested before it searches again.');
        relapsed(fault);
        // the visitor's Stop stands: no pause that would start the search again by itself (the next Start tests the
        // card in full, as the end of a pause would). A new Start searching another piece meanwhile is paused, as at
        // any third fault
        if (CARD.fault()) { if (running) { pauseCard(); return; } P.countFault('pauses'); log('✗ The graphics card computed wrong results ' + CARD.get().length + ' times in the last 30 minutes. The search stays stopped; the next Start tests the card in full first. Restarting the browser, updating the graphics driver or undoing an overclock may help.'); }
        return;
      }
      if (why2) {
        restartKept();
        keepOne(restartEntry({ L: L, checks: checks, addr: runAddr || '' }, e.shape ? e.shape(from, to) : undefined));
        forget(L);
        relapsed(fault);
        if (!(await recover(e, why2))) return;
        continue;
      }
      if (stale()) return;
      // a fault seen as this piece ended: it is not reported until the card passes its test, then searched again
      if (!e.cpu && (faultWhy || CARD.suspect)) {
        keepOne(restartEntry({ L: L, checks: checks, addr: runAddr || '' }, e.shape ? e.shape(from, to) : undefined));
        forget(L);
        continue;
      }
      // done: every walk of it passed its checks (each thread's centre, a sentinel in every lane, every hit)
      forget(L);
      if (e.cpu && lastRate) e.rate = lastRate;
      report(L, checks, lastRate, pieceNo, !!resume, (performance.now() - t0) / 1000);
    }
  }
  // byFaults: paused by the card's faults (it starts again by itself); else the visitor's Stop
  function stop(byFaults) {
    if (byFaults !== true) { CARD.unpause(); clearTimeout(resumeTimer); flag(false); }
    running = false; if (!view.piece) view.range = 'press Start';
    log.idle();
    if (current) current.stop();
    dropNext();
    // a started piece is kept; one not started yet goes back, once its search (if any) has ended without the key
    var held = lease && piece && piece.L === lease && keep();
    if (lease && !held) { if (current) releaseAfter = { h: current, L: lease }; else release(lease.lease); }
    // so the pool's speed drops at once
    if (held) idle(lease.lease);
    var heldL = held ? lease : null;
    lease = null; piece = null;
    paint(); sChartDraw();
    if (session.t0) log('Stopped. This session: ' + sessionDone() + ', ' + P.words(session.keys) + ' keys in ' + P.dur((performance.now() - session.t0) / 1000) + '.');
    // (the lease's end on this device's clock)
    if (heldL) log('Your ' + (heldL.size === 'slice' ? (heldL.slices > 1 ? 'slices are' : 'slice is') : 'piece is') + ' kept until ' + hhmm(heldL.expires - (P.serverNow() - Date.now()) / 1000) + ': Start continues it where it stopped. After that it goes back to the pool.');
  }
  window.addEventListener('pagehide', function () {
    // a full page load mid-search: the search continues by itself on return (held since Start: flag())
    if (running) flag(true);
    // the piece asked for ahead was never searched: back to the pool, whatever happens to the current one
    if (next && next.L) { release(next.L.lease, true); next = null; }
    if (lease && piece && piece.L === lease && keep()) { idle(lease.lease, true); return; }
    // one whose search has not ended (also after a Stop: releaseAfter) is not given back: a readback on its way can
    // still bring the key, and a release that reached the server first would have the find refused (409). It goes
    // back by itself (silent for 5 minutes, or at its end)
    if (lease && !current) release(lease.lease, true);
  });
  // keep.js seals and keeps the find before any network (keptP: already asked to, from onHit); found while another
  // page is shown, the site goes back here
  function win(key, L, keptP) {
    if (current) current.stop();
    running = false; flag(false);
    dropNext();
    // the piece that holds the key is never given back nor kept, not even on closing the tab
    if (L && L.lease) dropKept(L.lease);
    lease = null; piece = null;
    winData = { L: L, payout: runAddr };
    // the key stays in this page until keep.js has sealed and kept the find: a seal that fails is tried again every
    // 10 s while the tab is open (keep.js hold(), as /play and the lucky key; keep.js only seals and stores here, it
    // sends once that is done). The first try is onHit's take() when it asked for one
    var o = { source: 'pool', key: key, puzzle: L.puzzle, address: L.address, payout: runAddr, lease: L.lease };
    log('★ ' + (nounOf(L) === 'slices' ? 'These slices' : 'This ' + nounOf(L)) + ' found the key of the puzzle. It is sealed for our server and kept in this browser, then sent: our server sends the claim. The key stays hidden until it is published.');
    paint();
    window.BBKeep.hold(o, {
      first: keptP,
      kept: function () {
        key = null; // kept by keep.js now, sealed; not here (hold() has dropped o.key)
        if (onPool() && mode !== 'other') showFind(true);
        else if (window.BBNav) window.BBNav.go(ownPath(), true, true);
      },
      failed: function (e) {
        log('✗ The find could not be sealed in this browser yet (' + (e && e.message || e) + '): it is tried again every 10 s. Keep this tab open; if this goes on, write to support@bumblebeam.org.');
      },
    });
  }
  function ownPath() { var a = (winData && winData.payout) || runAddr; return a ? '/pool/' + a : '/pool'; }
  var cardTimer = 0;
  function showFind(scroll) {
    if (!winData || !onPool() || mode === 'other') return;
    window.BBKeep.card().then(function () {
      if (!winData || !onPool() || mode === 'other') return;
      window.BBFound.show($('claim'));
      if (scroll) $('claim').scrollIntoView({ behavior: 'smooth' });
    }).catch(function () {
      if (!winData || !onPool()) return;
      $('claim').hidden = false; $('claim').textContent = 'Your find is sealed and kept in this browser, but its card could not be loaded: tried again in 10 s, or reload the page.';
      // (the scripts that failed are asked for again: keep.js drops their tags)
      clearTimeout(cardTimer); cardTimer = setTimeout(function () { showFind(false); }, 10000);
    });
  }
  // a find kept by keep.js (until a week after publication)
  (function () {
    var w = window.BBKeep.get('pool');
    if (w) winData = { L: { puzzle: w.puzzle, address: w.address }, payout: w.payout };
    // (a refusal or the key's publication frees Start: painted again)
    window.BBKeep.on(function (src, r) { if (src !== 'pool') return; if (!r && winData) winData = null; paint(); });
  })();

  // whatever goes wrong in the loop ends up in the log, never in silence
  function go() { window.BBKeep.card().catch(function () { /* at the find, again */ }); start().catch(function (err) {
    log('✗ ' + (err && err.message || err));
    // a card lost restarts by itself (lost()): this tab still counts as searching meanwhile (flag())
    if (running) stop(engine && engine.lostReason && engine.lostReason() ? true : undefined);
    lost();
  }); }
  // device lost (driver reset etc.): a hard fault; the piece is kept and the search restarts on a fresh device,
  // tested in full first; at the limit of faults it pauses
  function lost() {
    var why = engine && engine.lostReason && engine.lostReason();
    if (!why) return;
    engine = null;
    if (CARD.fault()) { log('The graphics card was lost (' + why + ').'); pauseCard(); return; }
    log('The graphics card was lost (' + why + '): starting it again in 5 s (tested in full first), your piece continues.');
    setTimeout(function () { if (!running && !findBlocks() && ownHere()) go(); else if (!running) flag(false); }, 5000);
  }

  // one log line on return, not one per switch
  var away = null;
  document.addEventListener('visibilitychange', function () {
    if (!running) { away = null; return; }
    if (document.visibilityState === 'hidden') {
      away = { t: performance.now(), pieces: session.pieces + session.slices, frac: frac, bg: P.background(), noun: nounOf(lease) };
      if (!away.bg) log('Paused: the tab is hidden (the ' + away.noun + (away.noun === 'slices' ? ' are' : ' is') + ' at ' + Math.round(frac * 100) + '%).');
      // paused: tell the server the piece is kept (a browser silent for 5 minutes loses it)
      if (!away.bg && lease) idle(lease.lease);
      return;
    }
    if (!away) return;
    if (!away.bg && lease) post('/api/pool/ping', { lease: lease.lease, rate: 0 }).catch(function () {});
    var sec = (performance.now() - away.t) / 1000, n = session.pieces + session.slices - away.pieces, w = away.noun === 'piece' ? 'piece' : 'slice';
    if (!away.bg) log('Resumed after ' + P.dur(sec) + '.');
    else if (sec >= 60) log('While you were away (' + P.dur(sec) + '): ' + (n ? n + ' ' + w + (n === 1 ? '' : 's') + ' done' : 'the ' + away.noun + ' went from ' + Math.round(away.frac * 100) + '% to ' + Math.round(frac * 100) + '%') + '.');
    away = null;
  });

  // ---------- the page, attached each time it is shown ----------
  function whose() {
    // bech32 lowercased: one searcher, and the address in the commitment must match the server's (keep.js)
    pageAddr = window.BBKeep.norm((location.pathname.match(/^\/pool\/([A-Za-z0-9]{25,90})$/) || [])[1] || '') || null;
    if (pageAddr && !T.isAddress(pageAddr)) pageAddr = null;
    mode = (window.BBPoolMode && window.BBPoolMode()) || 'other';
    var bad = !pageAddr;
    if (bad) mode = 'other';
    var title = mode === 'own' ? 'Your search' : bad ? 'Not a Bitcoin address' : 'Searcher ' + short(pageAddr);
    if (bad && window.BBNoData) window.BBNoData($('me-tiles'), 'Not a Bitcoin address: check the link');
    $('s-title').textContent = title;
    document.title = (mode === 'own' ? 'Your search, ' + short(pageAddr) : title) + ' | BumbleBeam Puzzle';
    $('s-addr').textContent = pageAddr || '\u00a0';
    $('s-copy').title = pageAddr || '';
    $('s-bal').href = pageAddr ? '/api/go/address/' + encodeURIComponent(pageAddr) : '/pool';
  }
  function isPuzzle(a) { try { return !!(a && window.BBPuzzles && T.isAddress(a) && BBPuzzles.of(a)); } catch (_) { return false; } }
  // "Start by itself when this page opens" (bb-auto, off by default; in memory where storage keeps nothing)
  var attached = false, autoMem = false;
  function auto(on) {
    if (on === undefined) { var v = store('bb-auto'); return v === null ? autoMem : v === '1'; }
    autoMem = !!on; store('bb-auto', on ? '1' : '0');
    autoBox();
  }
  function autoBox() { document.querySelectorAll('input[data-auto]').forEach(function (cb) { cb.checked = auto(); }); }
  document.addEventListener('change', function (e) { if (e.target && e.target.matches && e.target.matches('input[data-auto]')) auto(e.target.checked); });
  function attach() {
    document.documentElement.removeAttribute('data-merged'); // (the page before was a merged address's)
    if (!onPool()) { cta(); return; }
    var q = new URLSearchParams(location.search);
    whose();
    // "this address is mine" on someone else's page (a new browser)
    $('s-mine').addEventListener('click', function (e) {
      e.preventDefault();
      if (running) return;
      // a puzzle's own address is nobody's payout address
      if (isPuzzle(pageAddr)) { this.parentNode.textContent = 'This is the address of puzzle #' + window.BBPuzzles.of(pageAddr) + ', not a searcher\'s: no share of a prize can go to it.'; return; }
      window.BB.addr(pageAddr);
      var nav = document.getElementById('nav-my'); if (nav) { nav.hidden = false; nav.href = '/pool/' + pageAddr; }
      whose(); invite(); me(); paint(); sChart(); devices();
    });
    mergeWire();
    $('s-range').addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button[data-r]');
      if (!b || b.dataset.r === sRange) return;
      sRange = b.dataset.r; store('bb-me-range', sRange); sChart();
    });
    $('s-copy').addEventListener('click', function () {
      var b = this, ICON = b.innerHTML;
      if (!pageAddr || !navigator.clipboard) return;
      navigator.clipboard.writeText(pageAddr).then(function () {
        b.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'; b.classList.add('done');
        setTimeout(function () { b.innerHTML = ICON; b.classList.remove('done'); }, 2000);
      }).catch(function () { /* not allowed here */ });
    });
    $('inv-copy').addEventListener('click', function () {
      var b = this;
      navigator.clipboard.writeText($('inv-link').textContent).then(function () {
        b.classList.add('done'); clearTimeout(b._t); b._t = setTimeout(function () { b.classList.remove('done'); }, 2000);
      }).catch(function () { /* not allowed here */ });
    });
    // Share: the png and link where files can be shared, else the words, else copied (navigator.share needs https)
    $('inv-png').addEventListener('click', function () { var a = addr(); if (a && window.BB && BB.qrSave) BB.qrSave(inviteLink(a), 'bumblebeam-puzzle-invite', $('inv-qr'), qrOpts()); });
    $('inv-clear').checked = qrClear();
    // (the png for Share made again: a phone shares a file only synchronously from the tap)
    $('inv-clear').addEventListener('change', function () { store('bb-qr-clear', this.checked ? '1' : '0'); invite(); });
    $('inv-share').addEventListener('click', function () {
      var b = this, a = addr(); if (!a) return;
      var link = inviteLink(a), title = stats && stats.puzzle ? 'Search Bitcoin Puzzle #' + stats.puzzle + ' together' : 'Search the Bitcoin puzzle together', text = 'Join me in the search for the next key of the Bitcoin puzzle, right in your browser';
      function copied() {
        var t = text + ': ' + link, done = function () { b.classList.add('done'); clearTimeout(b._t); b._t = setTimeout(function () { b.classList.remove('done'); }, 2000); };
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).then(done).catch(function () {}); else done();
      }
      if (!navigator.share) { copied(); return; }
      var words = function () { navigator.share({ title: title, text: text, url: link }).catch(function () { /* closed */ }); };
      if (invBlob && navigator.canShare && navigator.canShare({ files: [invBlob] })) navigator.share({ files: [invBlob], title: title, text: text + ': ' + link }).catch(function () { /* closed */ });
      else words();
    });
    // this browser's name on the page (optional): kept as typed, cleaned on leaving the field, sent with the next piece
    var dn = $('j-name');
    dn.value = devName();
    dn.addEventListener('change', function () { dn.value = setDevName(dn.value); });
    $('j-start').addEventListener('click', go);
    $('j-stop').addEventListener('click', function () { stop(); });
    // a worker's devices folded or shown by the arrow before its name (remembered in this browser)
    $('dev-rows').addEventListener('click', function (e) {
      var bt = e.target.closest && e.target.closest('.dev-fold');
      if (!bt) return;
      var tr = bt.closest('tr'), key = tr.getAttribute('data-g'), shut = bt.getAttribute('aria-expanded') === 'true';
      bt.setAttribute('aria-expanded', String(!shut)); bt.title = (shut ? 'Show' : 'Hide') + ' its devices';
      for (var r = tr.nextElementSibling; r && !r.classList.contains('dev-group'); r = r.nextElementSibling) r.hidden = shut;
      devFold(key, shut);
    });
    $('j-eng').addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('button[data-eng]'); if (b && !running && !b.disabled) { engKind(b.getAttribute('data-eng')); tooSlow = null; device(); paint(); } });
    $('j-load').addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('button[data-load]'); if (b) gpuLoad(Number(b.getAttribute('data-load'))); });
    $('j-test').addEventListener('click', function () { testNow().catch(function (err) { testingNow = false; log('✗ ' + (err && err.message || err)); resumeLater(); }); });
    log.attach($('r-log'));
    paint(); device();
    invite(); me(); refresh(); sChart(); devices();
    // while the tab is seen (head.js); the search itself goes on hidden
    var timer = window.BBLive.every(function () { me(); if (winData) refresh(); }, 30000);
    // the devices (and so the live chart of all of them) every 10 s, a range's history every minute
    var dTimer = window.BBLive.every(devices, 10000), hTimer = window.BBLive.every(function () { if (sRange !== 'live') sChart(); }, 60000);
    // the chart is drawn for a narrow or a wide window (charts.js: 700 px): drawn again when that changes
    var mq = window.matchMedia ? matchMedia('(max-width: 700px)') : null;
    if (mq) mq.addEventListener('change', sChartDraw);
    window.addEventListener('bb:leave', function () { timer.stop(); dTimer.stop(); hTimer.stop(); if (mq) mq.removeEventListener('change', sChartDraw); }, { once: true });
    if (winData) showFind(false);
    // the card's code, loaded in idle time before any find
    else if (mode === 'own') window.BBKeep.idle();
    // sent here by Start on /pool
    var want = null;
    try { want = sessionStorage.getItem('bb-start'); sessionStorage.removeItem('bb-start'); } catch (_) { /* no storage */ }
    // (no storage: pooldash.js left it in memory, the move made by nav.js)
    if (!want && window.BB.startAt) { want = window.BB.startAt; window.BB.startAt = null; }
    var first = !attached; attached = true;
    autoBox();
    if (want === location.pathname && mode !== 'other' && !running && !findBlocks() && !pausedNow() && canSearch()) go();
    // "Start by itself" (bb-auto): one's own page opened afresh (after a browser restart, from a bookmark) starts the
    // search with no click, unless another tab of this browser searches already. Only as the page loads: not again
    // after a Stop and an in-site move back here
    else if (first && auto() && mode === 'own' && !running && !findBlocks() && !pausedNow() && !tooSlow && canSearch()) {
      // after a moment: tabs the browser restores at the same time take their locks as their scripts load
      new Promise(function (r) { setTimeout(r, window.BBAutoWaitMs || 3000); }).then(function () { return taken('*'); }).then(function (busy) {
        if (busy) { log('Another tab of this browser is searching already, so this one does not start by itself.'); return; }
        if (!running && !findBlocks() && !pausedNow() && !tooSlow && mode === 'own' && onPool()) { log('Starting by itself ("Start by itself when this page opens" is on).'); go(); }
      });
    }
    // paused by the card's faults (in this tab, before a reload of it): on again by itself once the pause is over
    else if (mode === 'own' && !running && !findBlocks() && P.hasGpu() && CARD.paused()) { log('The search paused after the graphics card computed wrong results: it starts again by itself ' + (CARD.paused() > Date.now() ? 'at ' + hhmm(CARD.paused() / 1000) : 'now') + ', with a full test first.'); resumeLater(); }
  }

  // read by pooldash.js and head.js
  window.BBPool = {
    running: function () { return running; }, attach: attach,
    runAddr: function () { return runAddr; },
    // part: what is being searched now, as the log names it (piece 3, slice 3, run 4 (64 slices))
    state: function () { return { running: running, addr: runAddr, pct: ctaPct, rate: view.rate, pieces: session.pieces, part: lease ? partName(lease, session.started).replace(/^[A-Z]/, function (c) { return c.toLowerCase(); }) : null, won: !!winData, path: running || winData ? ownPath() : null }; },
  };
  attach();
  // A tab that was searching, loaded afresh (flag(): a reload, a new release, a link nav.js could not keep, the browser
  // restoring its tabs or bringing back one it had discarded): the search goes on without a click, on this page or on
  // any other of the site (nav.js resume()). Not in a duplicated tab whose original still searches (taken()), not while
  // the card's faults pause it (the pause ends by itself), not while a find holds Start
  (function () {
    var t = null;
    try { t = sessionStorage.getItem('bb-autorun'); } catch (_) { /* no storage */ }
    if (!t || running || !canSearch()) return;
    taken(t).then(function (busy) {
      if (busy) { try { sessionStorage.removeItem('bb-autorun'); } catch (_) { /* no storage */ } return; }
      // the same tab (no tab holds its token): its token, its lock and its id again (its live piece is its own)
      token = t; lockOn(t);
      if (prevTab && prevTab !== TAB) { TAB = prevTab; try { sessionStorage.setItem('bb-tab', TAB); } catch (_) { /* no storage */ } }
      if (running || findBlocks() || tooSlow || !ownHere()) { if (!running) flag(false); return; }
      if (pausedNow()) { resumeLater(); return; }
      log(document.wasDiscarded ? 'The browser had unloaded this tab to save memory: the search goes on. To keep it from happening, add this site to the sites the browser always keeps active (Chrome: Settings, Performance).' : 'This tab was searching: the search goes on.');
      go();
    });
  })();
  resend();
})();
