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
  // unix seconds as a time of this browser's clock: "14:05:09" today, "13.12.2026 14:05" before; in UTC (said so)
  // when the browser names no time zone. tip: the whole date and time with the zone, for a title
  var tzName = (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } })();
  function atT(t) {
    var d = new Date(t * 1000), utc = !tzName, now = new Date();
    var g = function (f) { return utc ? d['getUTC' + f]() : d['get' + f](); }, gn = function (f) { return utc ? now['getUTC' + f]() : now['get' + f](); };
    var hms = two(g('Hours')) + ':' + two(g('Minutes')), same = g('FullYear') === gn('FullYear') && g('Month') === gn('Month') && g('Date') === gn('Date');
    var s = same ? hms + ':' + two(g('Seconds')) : two(g('Date')) + '.' + two(g('Month') + 1) + '.' + g('FullYear') + ' ' + hms;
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
  // The address search: from the first letter the field unfolds downwards (ui/ .search-drop) with the searchers of the
  // top 50, the pool's public list, whose address has what is typed: seven in sight, the rest in the list's scroll.
  // Anyone else is shown for a whole address only (the pool knows whether it is one, by its checksum), never for a part
  // of it. With nobody to show it stays shut, and only Enter says why.
  function search() {
    var drop = document.createElement('div'), list = document.createElement('ul'), live = document.createElement('span'), shown = [], top = null, seen = {}, opts = [], on = -1, seq = 0;
    list.className = 'search-list'; list.id = 'search-list'; drop.className = 'search-drop'; list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Searchers');
    form.classList.add('live'); drop.appendChild(list); form.appendChild(drop);
    live.className = 'search-live'; live.setAttribute('role', 'status'); form.appendChild(live);
    [['role', 'combobox'], ['aria-autocomplete', 'list'], ['aria-controls', 'search-list'], ['aria-expanded', 'false']].forEach(function (x) { input.setAttribute(x[0], x[1]); });
    function typed() { var v = input.value.trim(); return /^bc1/i.test(v) ? v.toLowerCase() : v; }
    // a whole address, by its own checksum, worked out here (engine/tx.js is not on every page): a part of one, typed
    // or being deleted, is never sent to the pool
    async function whole(v) {
      if (!ADDR.test(v)) return false;
      var i, k, c, A = /^bc1/.test(v) ? 'qpzry9x8gf2tvdw0s3jn54khce6mua7l' : '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      if (/^bc1/.test(v)) {
        var G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3], d = [3, 3, 0, 2, 3]; // "bc", spread
        for (i = 3; i < v.length; i++) d.push(A.indexOf(v[i]));
        for (c = 1, i = 0; i < d.length; i++) { var t = c >>> 25; c = (c & 0x1ffffff) << 5 ^ d[i]; for (k = 0; k < 5; k++) if (t >>> k & 1) c ^= G[k]; }
        return (v.length === 42 || v.length === 62) && c === (d[5] ? 0x2bc830a3 : 1); // version 0: bech32, later ones: bech32m
      }
      var b = new Uint8Array(25); // base58check: 21 bytes and the first 4 of their double SHA-256
      for (i = 0; i < v.length; i++) { c = A.indexOf(v[i]); for (k = 24; k >= 0; k--) { c += b[k] * 58; b[k] = c & 255; c >>= 8; } if (c) return false; }
      for (i = 0; v[i] === '1'; i++) if (b[i]) return false; // as many zero bytes in front as there are 1s
      if (b[i] === 0) return false;
      try { var h = await crypto.subtle.digest('SHA-256', b.slice(0, 21)); h = new Uint8Array(await crypto.subtle.digest('SHA-256', h)); } catch (_) { return false; }
      return h[0] === b[21] && h[1] === b[22] && h[2] === b[23] && h[3] === b[24];
    }
    function get(u) { return fetch(u, { cache: 'no-cache' }); }
    // the top 50 with v in their address, by rank: { l }; the list is asked for once a minute at most
    function players(v) {
      if (!top || Date.now() - top.t > 60000) {
        top = { t: Date.now(), p: get('/api/pool/top').then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
          .then(function (t) { return { l: t.players.map(function (p, i) { return { addr: p.addr, rank: i + 1, keys: p.keys }; }) }; })
          .catch(function () { top = null; return { l: [], down: true }; }) };
      }
      return top.p.then(function (r) { return { down: r.down, l: r.l.filter(function (p) { return p.addr.toLowerCase().indexOf(v) >= 0; }) }; });
    }
    // a whole address: { addr, rank, keys } (merged into another: that one); the pool not answering: only { addr }, its
    // page says the rest. Kept a minute
    function look(v) {
      var k = seen[v];
      if (k && Date.now() - k.t < 60000) return k.p;
      var p = get('/api/pool/me?addr=' + encodeURIComponent(v)).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return r.json().then(function (m) { return m.merged_into ? { addr: m.merged_into } : { addr: v, rank: m.puzzle_rank, keys: m.puzzle_keys || m.keys || 0 }; });
      }).catch(function () { delete seen[v]; return { addr: v }; });
      seen[v] = { t: Date.now(), p: p };
      return p;
    }
    function short(a) { return a.length > 24 ? a.slice(0, 12) + '…' + a.slice(-6) : a; }
    // 2.46 × 10^12 keys, as the pool page writes them
    function keysOf(n) {
      var d = document.createElement('small'), e = n >= 1e6 ? Math.floor(Math.log10(n)) : 0;
      d.textContent = n == null ? '' : !n ? 'no keys yet' : (e ? (n / Math.pow(10, e)).toFixed(2).replace(/\.?0+$/, '') + ' × 10' : n);
      if (e) { var u = document.createElement('sup'); u.textContent = e; d.appendChild(u); }
      if (n) d.appendChild(document.createTextNode(' keys'));
      return d;
    }
    function isOpen() { return form.classList.contains('open'); }
    // the drop's height follows what is in it, so it unfolds, grows and shrinks smoothly (ui/)
    // (folding: the field stays one box with the drop until the drop is gone, only then it gets its lower corners back)
    var SEEN = 7, folding = 0;
    function fit(open) {
      if (open || isOpen()) {
        clearTimeout(folding); form.classList.toggle('folding', !open);
        if (!open) folding = setTimeout(function () { form.classList.remove('folding'); }, 240);
      }
      form.classList.toggle('open', open); input.setAttribute('aria-expanded', String(open));
      var o = list.querySelectorAll('[role="option"]'), last = o[SEEN - 1];
      list.style.maxHeight = o.length > SEEN ? list.clientTop + last.offsetTop + last.offsetHeight + 1 + 'px' : '';
      list.classList.toggle('deep', o.length > SEEN); edge();
      drop.style.height = open ? list.offsetHeight + 'px' : '0px';
    }
    // the last row in sight fades while there is more under it
    function edge() { list.classList.toggle('below', list.classList.contains('deep') && list.scrollTop + list.clientHeight < list.scrollHeight - 4); }
    function close() { fit(false); on = -1; shown = []; input.removeAttribute('aria-activedescendant'); }
    function mark(i) {
      on = i;
      Array.prototype.forEach.call(list.querySelectorAll('[role="option"]'), function (li, k) { li.classList.toggle('active', k === i); li.setAttribute('aria-selected', k === i); });
      if (i >= 0) { input.setAttribute('aria-activedescendant', 'search-o' + i); $('search-o' + i).scrollIntoView({ block: 'nearest' }); } else input.removeAttribute('aria-activedescendant');
    }
    function draw(l, say) {
      var low = typed().toLowerCase(), wide = form.offsetWidth > 620, n = 0;
      opts = l; list.textContent = ''; list.scrollTop = 0;
      l.forEach(function (o, i) {
        var li = document.createElement('li'), r = document.createElement('i'), a = document.createElement('span');
        li.id = 'search-o' + i; li.setAttribute('role', 'option'); li.setAttribute('data-a', o.addr);
        r.textContent = o.rank ? '#' + o.rank : '';
        // the letters typed, lit up where the address has them
        var t = wide ? o.addr : short(o.addr), at = low ? t.toLowerCase().indexOf(low) : -1;
        if (at >= 0) { a.appendChild(document.createTextNode(t.slice(0, at))); var b = document.createElement('b'); b.textContent = t.slice(at, at + low.length); a.appendChild(b); a.appendChild(document.createTextNode(t.slice(at + low.length))); } else a.textContent = t;
        li.appendChild(r); li.appendChild(a); li.appendChild(keysOf(o.keys)); list.appendChild(li);
        // one after the other, only those that were not there a letter ago
        if (shown.indexOf(o.addr) < 0 && i < SEEN) { li.classList.add('in'); li.style.animationDelay = (n++ * 45) + 'ms'; }
      });
      if (say) { var p = document.createElement('li'); p.className = 'say in'; p.setAttribute('role', 'presentation'); p.textContent = say; list.appendChild(p); }
      live.textContent = say || (l.length ? l.length + (l.length === 1 ? ' searcher' : ' searchers') : ''); // for screen readers
      shown = l.map(function (o) { return o.addr; });
      mark(-1);
      if (document.activeElement === input && list.children.length) fit(true); else close();
    }
    function bad(is) { form.classList.toggle('bad', is); if (is) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
    // what the field holds now: resolves once it is drawn (undefined: something else was typed meanwhile). asked: by
    // Enter, so the reason for an empty list is said
    async function find(asked) {
      var v = typed(), mine = ++seq;
      bad(false);
      if (!v) { opts = []; close(); return; }
      var is = await whole(v), one = is && mine === seq ? await look(v) : null;
      if (mine !== seq) return;
      if (one) { draw([one]); return true; }
      var r = await players(v.toLowerCase());
      if (mine !== seq) return;
      if (!r.l.length && !asked) { opts = []; close(); return true; }
      draw(r.l, r.l.length ? '' : r.down ? 'The pool is not answering right now. Try again in a moment.' : v.length >= 26 ? 'Not a whole Bitcoin address: check it, letter by letter.' : 'Nobody in the top 50 has this in their address. Paste a whole address to open any searcher.');
      return true;
    }
    function open(a) {
      input.value = ''; opts = []; bad(false); close(); input.blur(); seq++;
      // nav.js keeps a running search alive on the way there
      if (window.BBNav) window.BBNav.go('/pool/' + encodeURIComponent(a)); else location.href = '/pool/' + encodeURIComponent(a);
    }
    var wait = 0;
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (on >= 0 && opts[on]) { open(opts[on].addr); return; }
      clearTimeout(wait);
      var v = typed();
      if (await whole(v)) { open(v); return; } // at once, whatever the pool answers
      if (v !== typed() || !v || !(await find(true))) return;
      if (opts.length === 1) open(opts[0].addr);
      else if (opts.length) mark(0); // several: the first is marked, Enter again opens it
      else bad(true);
    });
    input.addEventListener('input', function () { seq++; mark(-1); bad(false); clearTimeout(wait); if (typed()) wait = setTimeout(find, 120); else find(); });
    input.addEventListener('focus', function () { find(); });
    input.addEventListener('blur', close);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen()) { e.preventDefault(); seq++; opts = []; close(); return; }
      if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !isOpen() || !opts.length) return;
      e.preventDefault(); mark((on + (e.key === 'ArrowDown' ? 1 : on < 0 ? 0 : -1) + opts.length) % opts.length);
    });
    list.addEventListener('scroll', edge);
    list.addEventListener('mousedown', function (e) { e.preventDefault(); }); // the field keeps the cursor, or the list would close first
    list.addEventListener('click', function (e) { var li = e.target.closest('[role="option"]'); if (li) open(li.getAttribute('data-a')); });
    window.addEventListener('resize', function () { if (isOpen()) fit(true); });
  }
  if (form && input) search();
  // set before the pool pages are drawn, so no part shows and then goes: html[data-pool] "all" on /pool, "own" on
  // /pool/<this browser's address>, "other" on someone else's. nav.js and pool.js call it again after a change
  function poolMode() {
    var p = location.pathname, m = p.match(/^\/pool\/([A-Za-z0-9]{25,90})$/), saved = addr(), run = null;
    if (window.BBPool && window.BBPool.running()) run = window.BBPool.runAddr();
    // a bech32 address in capitals is the same address (the saved one is in small letters)
    var a = m ? (/^bc1/i.test(m[1]) ? m[1].toLowerCase() : m[1]) : null;
    var mode = p === '/pool' ? 'all' : m ? (a === saved || a === run ? 'own' : 'other') : null;
    if (mode) document.documentElement.setAttribute('data-pool', mode); else document.documentElement.removeAttribute('data-pool');
    // the pool's second row: Overview on /pool, My stats (once this browser has an address) on its own page, neither on
    // someone else's
    var my = $('nav-my');
    if (my) {
      if (saved && ADDR.test(saved)) { my.hidden = false; my.setAttribute('href', '/pool/' + encodeURIComponent(saved)); }
      tab(my, mode === 'own' && !my.hidden && my.getAttribute('href') === '/pool/' + a);
    }
    // /pool's way in (pooldash.js)
    var won = null;
    try { won = localStorage.getItem('bb-win'); } catch (_) { /* no storage */ }
    if (mode === 'all') document.documentElement.setAttribute('data-pool-st', run || won || (window.BBPool && window.BBPool.running()) ? 'run' : saved && ADDR.test(saved) ? 'back' : 'new');
    return mode;
  }
  function tab(el, on) { el.classList.toggle('on', on); if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); }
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

  var won = null;
  try { won = localStorage.getItem('bb-win'); } catch (_) { /* no storage */ }
  if (won) { var top = document.querySelector('.top .cta-top'); if (top) top.textContent = '★ Your key'; }

  // the footer's link to /verify names this page's release: its scripts' ?v= (puzzle-web's build writes it there)
  // (once the footer is there: this runs in the header)
  var me = document.querySelector('script[src*="/head.js"]'), rv = me && /[?&]v=([^&]+)/.exec(me.getAttribute('src') || '');
  function footVer() { var fv = $('foot-ver'); if (fv && rv && rv[1] !== 'dev') fv.textContent = 'release ' + decodeURIComponent(rv[1]); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', footVer); else footVer();

  // the 404 page of an address cut short in a link (/pool/bc1qhk): says so
  function notFound() {
    var t = document.querySelector('.nf-t');
    if (!t || !/^\/pool\/./.test(location.pathname)) return;
    document.querySelector('.page-title').textContent = 'Not a Bitcoin address';
    document.title = 'Not a Bitcoin address | BumbleBeam Puzzle';
    t.textContent = 'This link has no whole Bitcoin address in it. Check it, letter by letter, or paste the address into the search above.';
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', notFound); else notFound();

  load();
  every(load, 60000);
  every(showStatus, 15000);
})();
