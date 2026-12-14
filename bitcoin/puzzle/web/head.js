/* Every page's header and footer: BTC price, status pill (/api/health, /api/price), the address search, My stats,
   and html[data-pool] for the pool pages. Loaded right after the header, so the requests start at once. */
(function () {
  'use strict';
  var st = {};
  function $(id) { return document.getElementById(id); }

  // The pages' live numbers only while the tab is seen: a hidden tab asks the server nothing and holds no stream open,
  // and is brought up to date at once when it is shown again. every(fn, ms): fn every ms while visible (and at once
  // on return); stream(url, onMessage, onError): an EventSource open only while visible (.open(): connected now).
  // Each gives stop() (nav.js's bb:leave). The search and a find's delivery (pool.js, common.js, keep.js) go on hidden.
  function every(fn, ms) {
    var t = 0, on = true;
    function arm() { clearInterval(t); t = document.hidden ? 0 : setInterval(fn, ms); }
    function vis() { if (!on) return; if (!document.hidden) fn(); arm(); }
    document.addEventListener('visibilitychange', vis);
    arm();
    return { stop: function () { on = false; clearInterval(t); document.removeEventListener('visibilitychange', vis); } };
  }
  // events: { name: fn } for the stream's named events (event: name)
  function stream(url, onMessage, onError, events) {
    if (!window.EventSource) return null;
    var es = null, on = true;
    function sync() {
      if (on && !document.hidden) {
        if (es) return;
        es = new EventSource(url);
        es.onmessage = onMessage;
        Object.keys(events || {}).forEach(function (k) { es.addEventListener(k, events[k]); });
        var mine = es;
        es.onerror = function () { if (onError && mine === es) onError(mine); };
      } else if (es) { es.close(); es = null; }
    }
    document.addEventListener('visibilitychange', sync);
    sync();
    return {
      open: function () { return !!es && es.readyState === 1; },
      stop: function () { on = false; sync(); document.removeEventListener('visibilitychange', sync); },
    };
  }
  // innerHTML written only when the markup differs from what was last written there (the first time: from the page's
  // own, the server's): tips.js moves titles into data-tip, so the DOM never reads back as written, and comparing with
  // it would build a table again on every refresh. True if written
  function html(el, h) {
    if (!el) return false;
    if (el.__bbHtml === undefined && el.innerHTML === h) el.__bbHtml = h;
    if (el.__bbHtml === h) return false;
    el.innerHTML = h; el.__bbHtml = h;
    return true;
  }
  // an API read: its JSON, else an Error with the status as its message and .status
  function get(path) {
    return fetch(path, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) { var e = new Error(r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }
  window.BBLive = { every: every, stream: stream, html: html, get: get };

  // Small helpers the page scripts share (every page loads head.js before them; nav.js keeps it across pages).
  // store(k): localStorage's value or null; store(k, v): written (null: removed); never throws (no storage: nothing)
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) { /* no storage */ } return null; }
  // the payout address (bb-addr). Where storage keeps nothing (a private window, storage blocked) it is kept in memory
  // for the page's life (nav.js's moves included), so searching still works; noStorage() tells that case
  var addrMem = null, noStore = null;
  function noStorage() {
    if (noStore === null) { try { localStorage.setItem('bb-test', '1'); noStore = localStorage.getItem('bb-test') !== '1'; localStorage.removeItem('bb-test'); } catch (_) { noStore = true; } }
    return noStore;
  }
  function addr(a) {
    if (a === undefined) return store('bb-addr') || addrMem;
    addrMem = a; store('bb-addr', a);
    return a;
  }
  function two(n) { return (n < 10 ? '0' : '') + n; }
  // local time from ms: 20.11.2026; when: 20.11.2026, 14:05:09
  function day(t) { var d = new Date(t); return two(d.getDate()) + '.' + two(d.getMonth() + 1) + '.' + d.getFullYear(); }
  function when(t) { var d = new Date(t); return day(t) + ', ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()); }
  // unix seconds as a time of this browser's clock: "14:05:09" today, "13.12 14:05" before, the year too past this
  // one; in UTC (said so) when the browser names no time zone. tip: the whole date and time with the zone, for a title
  var tzName = (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } })();
  function atT(t) {
    var d = new Date(t * 1000), utc = !tzName, now = new Date();
    var g = function (f) { return utc ? d['getUTC' + f]() : d['get' + f](); }, gn = function (f) { return utc ? now['getUTC' + f]() : now['get' + f](); };
    var hms = two(g('Hours')) + ':' + two(g('Minutes')), same = g('FullYear') === gn('FullYear') && g('Month') === gn('Month') && g('Date') === gn('Date');
    var s = same ? hms + ':' + two(g('Seconds')) : two(g('Date')) + '.' + two(g('Month') + 1) + (g('FullYear') === gn('FullYear') ? '' : '.' + g('FullYear')) + ' ' + hms;
    return utc ? s + ' UTC' : s;
  }
  function atTip(t) { return tzName ? when(t * 1000) + ' (' + tzName + ')' : new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'; }
  // unix seconds: "just now", "5 min ago", "3 h ago", "2 d ago"
  function agoT(t) {
    var x = Math.max(0, Date.now() / 1000 - t);
    return x < 60 ? 'just now' : x < 3600 ? Math.floor(x / 60) + ' min ago' : x < 86400 ? Math.floor(x / 3600) + ' h ago' : Math.floor(x / 86400) + ' d ago';
  }
  // an element faded in again; put(): its text, written only on change, faded in the first time (over a .bb-wait loader)
  function fade(el) { el.classList.remove('bb-fade'); void el.offsetWidth; el.classList.add('bb-fade'); }
  function put(el, text) {
    if (!el) return;
    var first = !!el.querySelector('.bb-wait');
    if (el.textContent !== String(text) || first) el.textContent = text;
    if (first) fade(el);
  }
  Object.assign(window.BB, { store: store, addr: addr, noStorage: noStorage, two: two, day: day, when: when, ago: agoT, at: atT, atTip: atTip, fade: fade, put: put });
  function ago(s) { return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago'; }

  function showPrice() {
    var v = $('btc-price-v');
    if (v && st.priced) v.textContent = st.usd ? '$' + Math.round(st.usd).toLocaleString('en-US') : 'not known';
  }
  function showStatus() {
    var el = $('foot-status'), t = $('foot-status-text');
    if (!el || !t) return;
    if (st.down || !st.poll) {
      el.className = 'pill-status off';
      t.textContent = st.down ? 'offline' : 'connecting…';
      el.setAttribute('data-tip', 'Our server cannot be reached right now.');
      return;
    }
    var age = Math.max(0, Math.floor(Date.now() / 1000 - st.poll)), stale = age > 300;
    el.className = 'pill-status' + (stale ? ' demo' : '');
    t.textContent = (stale ? 'stale' : 'live') + (st.tip ? ' → ' + Number(st.tip).toLocaleString('en-US') : '');
    // data-tip, not title: our tooltip (tips.js) reads it, the browser's own never shows
    el.setAttribute('data-tip', 'How fresh the numbers are. Once a minute our server reads every puzzle address from a Bitcoin node. The last read was ' + ago(age) + '. Green means up to date, yellow means more than five minutes old, grey means the server cannot be reached. The number is the Bitcoin block height.');
  }
  function load() {
    fetch('/api/health', { cache: 'no-cache' }).then(function (r) { return r.json(); }).then(function (h) {
      st.down = !h.last_poll; if (h.last_poll) st.poll = h.last_poll; if (h.tip) st.tip = h.tip; showStatus();
    }).catch(function () { st.down = true; showStatus(); });
    fetch('/api/price', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (p) {
      if (p && p.usd) st.usd = p.usd;
      st.priced = true; showPrice();
    }).catch(function () { st.priced = true; showPrice(); });
  }
  var form = $('search'), input = $('search-input');
  var ADDR = /^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/i;
  if (form && input) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = input.value.trim();
      if (!v) return;
      if (!ADDR.test(v)) { form.classList.add('bad'); input.setAttribute('aria-invalid', 'true'); return; }
      // nav.js keeps a running search alive on the way there
      if (window.BBNav) window.BBNav.go('/pool/' + encodeURIComponent(v)); else location.href = '/pool/' + encodeURIComponent(v);
    });
    input.addEventListener('input', function () { form.classList.remove('bad'); input.removeAttribute('aria-invalid'); });
  }
  // set before the pool pages are drawn, so no part shows and then goes: html[data-pool] "all" on /pool, "own" on
  // /pool/<this browser's address>, "other" on someone else's. nav.js and pool.js call it again after a change
  function poolMode() {
    var p = location.pathname, m = p.match(/^\/pool\/([A-Za-z0-9]{25,90})$/), saved = addr(), run = null;
    if (window.BBPool && window.BBPool.running()) run = window.BBPool.runAddr();
    // a bech32 address in capitals is the same address (the saved one is in small letters)
    var a = m ? (/^bc1/i.test(m[1]) ? m[1].toLowerCase() : m[1]) : null;
    var mode = p === '/pool' ? 'all' : m ? (a === saved || a === run ? 'own' : 'other') : null;
    if (mode) document.documentElement.setAttribute('data-pool', mode); else document.documentElement.removeAttribute('data-pool');
    var pl = document.querySelector('.top .main-nav a[href="/pool"]'), my = document.getElementById('nav-my');
    if (mode) {
      var own = mode === 'own' && my && !my.hidden && my.getAttribute('href') === '/pool/' + a;
      if (pl) pl.classList.toggle('active', !own);
      if (my) my.classList.toggle('active', !!own);
    }
    // /pool's way in (pooldash.js)
    var won = null;
    try { won = localStorage.getItem('bb-win'); } catch (_) { /* no storage */ }
    if (mode === 'all') document.documentElement.setAttribute('data-pool-st', run || won || (window.BBPool && window.BBPool.running()) ? 'run' : saved && ADDR.test(saved) ? 'back' : 'new');
    return mode;
  }
  window.BBPoolMode = poolMode;
  poolMode();
  // reserve the home table's height before its rows come: the open-puzzle count this browser saw last (puzzle.css)
  try { var rows = Number(localStorage.getItem('bb-open-rows')); if (rows > 0 && rows <= 160) document.documentElement.style.setProperty('--open-rows', String(rows)); } catch (_) { /* no storage */ }

  // the API did not answer: every loader still turning in `root` stops and leaves the place empty (its height kept), so
  // nothing waits for ever; no dash where there is no number
  window.BBNoData = function (root, why) {
    Array.prototype.forEach.call((root || document.querySelector('main') || document).querySelectorAll('.bb-wait'), function (w) {
      var el = w.parentNode;
      el.textContent = '\u00a0';
      el.title = why || 'Not available right now: the server of the site is not answering';
    });
  };

  var my = $('nav-my'), mine = addr();
  if (my && mine && ADDR.test(mine)) {
    my.hidden = false;
    my.href = '/pool/' + encodeURIComponent(mine);
    if (location.pathname === '/pool/' + mine) {
      my.classList.add('active');
      var cta = document.querySelector('.cta-top'); if (cta) cta.classList.remove('active');
      var pl = document.querySelector('.main-nav a[href="/pool"]'); if (pl) pl.classList.remove('active');
    }
  }

  poolMode(); // again, now that My stats has its link

  var won = null;
  try { won = localStorage.getItem('bb-win'); } catch (_) { /* no storage */ }
  if (won) { var top = document.querySelector('.top .cta-top'); if (top) top.textContent = '★ Your key'; }

  // the footer's link to /verify names this page's release: its scripts' ?v= (puzzle-web's build writes it there)
  // (once the footer is there: this runs in the header)
  var me = document.querySelector('script[src*="/head.js"]'), rv = me && /[?&]v=([^&]+)/.exec(me.getAttribute('src') || '');
  function footVer() { var fv = $('foot-ver'); if (fv && rv && rv[1] !== 'dev') fv.textContent = 'release ' + decodeURIComponent(rv[1]); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', footVer); else footVer();

  load();
  every(load, 60000);
  every(showStatus, 15000);
})();
