/* In-page navigation while the pool search runs (a normal link would end the GPU work in this page): swaps in the
   next page's <main>, head tags and menu state and runs its page script. Links work normally when nothing runs.
   Page scripts end their timers/connections on window 'bb:leave'; libraries load once and stay. Exposes BBNav.go. */
(function () {
  'use strict';
  if (window.BBNav) return;
  var PAGE = /^\/(app|video|play|learn|bench|pool|pooldash|proof|puzzle|send|verify|donate)\.js$/; // page scripts: run again on every visit
  var ROUTE = /^\/(|pool|pool\/[A-Za-z0-9]{25,90}|puzzle\/\d{1,3}|play|learn|bench|rules|proof|send|verify|donate|api|bprx)$/;
  // read the loaded scripts at move time, not now (this runs in the header, before the page's libraries exist),
  // or a move would run every library a second time beside the search
  var loaded = {};
  function path(src) { try { return new URL(src, location.href).pathname; } catch (_) { return src; } }
  var loadedV = {}, shownAt = location.pathname + location.search;
  function ver(src) { var m = /[?&]v=([^&]*)/.exec(src); return m ? m[1] : ''; }
  function scan() { Array.prototype.forEach.call(document.querySelectorAll('script[src]'), function (s) { var p = path(s.src); loaded[p] = true; if (loadedV[p] === undefined) loadedV[p] = ver(s.getAttribute('src')); }); }
  var used = false, busy = 0;

  // a search running, or a found key not yet sealed and kept, or not yet taken by the server (keep.js): this page must
  // not unload mid-send
  function active() { return !!(window.BBPool && window.BBPool.running()) || !!(window.BBKeep && window.BBKeep.pending()); }
  function same(u) { return u.origin === location.origin && ROUTE.test(u.pathname); }

  // integ: the page's integrity="sha384-…" for it (release.js pins every script of a release), kept on the new tag
  function load(src, integ) {
    Array.prototype.forEach.call(document.querySelectorAll('script[src]'), function (o) { if (PAGE.test(path(o.src)) && path(o.src) === path(src)) o.remove(); });
    return new Promise(function (ok, no) {
      var s = document.createElement('script');
      if (integ) s.integrity = integ;
      s.src = src; s.onload = ok; s.onerror = no;
      document.body.appendChild(s);
    });
  }
  function menu(doc) {
    var mine = document.getElementById('nav-my');
    var fresh = {};
    // Start and Pool both link to /pool: each keeps its own mark
    function key(a) { return (a.classList.contains('cta-top') ? 'cta ' : '') + a.getAttribute('href'); }
    Array.prototype.forEach.call(doc.querySelectorAll('.top .cta-top, .top .main-nav a:not(#nav-my)'), function (a) { fresh[key(a)] = a.classList.contains('active'); });
    Array.prototype.forEach.call(document.querySelectorAll('.top .cta-top, .top .main-nav a:not(#nav-my)'), function (a) { a.classList.toggle('active', !!fresh[key(a)]); });
    if (mine) {
      var me = !mine.hidden && location.pathname === mine.getAttribute('href');
      mine.classList.toggle('active', me);
      if (me) { var cta = document.querySelector('.top .cta-top'); if (cta) cta.classList.remove('active'); var pl = document.querySelector('.top .main-nav a[href="/pool"]'); if (pl) pl.classList.remove('active'); }
    }
  }

  // the next page could not be had (offline, our server down): nothing of this page changed yet
  function unreached(e) { e = e instanceof Error ? e : new Error(String(e)); e.unreached = true; return e; }
  async function show(url, push) {
    var n = ++busy, r, html;
    try { r = await fetch(url, { cache: 'no-cache' }); } catch (e) { throw unreached(e); }
    if (!r.ok) throw unreached(r.status);
    try { html = await r.text(); } catch (e) { throw unreached(e); }
    if (n !== busy) return; // a newer move started meanwhile
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var main = doc.querySelector('main');
    if (!main) throw unreached('no main');
    window.dispatchEvent(new Event('bb:leave'));
    if (push) history.pushState({ bbnav: 1 }, '', url);
    used = true;
    document.title = doc.title;
    var d = doc.querySelector('meta[name="description"]'), m = document.querySelector('meta[name="description"]');
    if (d && m) m.setAttribute('content', d.getAttribute('content'));
    var SEO = 'link[rel="canonical"], meta[property^="og:"], meta[name^="twitter:"], meta[name="robots"], script[type="application/ld+json"]';
    Array.prototype.forEach.call(document.head.querySelectorAll(SEO), function (x) { x.remove(); });
    Array.prototype.forEach.call(doc.head.querySelectorAll(SEO), function (x) { document.head.appendChild(document.adoptNode(x)); });
    if (window.BBPoolMode) window.BBPoolMode(); // before the swap, so no part flashes (head.js)
    document.querySelector('main').replaceWith(document.adoptNode(main));
    menu(doc);
    if (window.BBPoolMode) window.BBPoolMode();
    if (window.BBP && window.BBP.syncBg) window.BBP.syncBg();
    var u = new URL(url, location.href);
    if (u.hash && document.getElementById(u.hash.slice(1))) document.getElementById(u.hash.slice(1)).scrollIntoView();
    else window.scrollTo(0, 0);
    // focus the heading, as a page load would for keyboard and screen reader users
    var h1 = document.querySelector('main h1');
    if (h1 && !u.hash) { h1.setAttribute('tabindex', '-1'); h1.focus({ preventScroll: true }); }
    shownAt = location.pathname + location.search;
    // missing libraries in order, then the page script; a newer move stops this (wrong page's elements)
    scan();
    var tags = Array.prototype.slice.call(doc.querySelectorAll('body script[src]'));
    var srcs = tags.map(function (s) { return s.getAttribute('src'); });
    for (var i = 0; i < srcs.length; i++) {
      if (n !== busy) return;
      var p = path(srcs[i]);
      // a library with another ?v= than the one running: a full load, never a mix of releases
      if (!PAGE.test(p) && loaded[p] && loadedV[p] !== undefined && loadedV[p] !== ver(srcs[i])) { location.href = url; return; }
      if (PAGE.test(p)) await load(srcs[i], tags[i].getAttribute('integrity'));
      else if (!loaded[p]) { loaded[p] = true; loadedV[p] = ver(srcs[i]); await load(srcs[i], tags[i].getAttribute('integrity')); }
    }
  }
  // A move that failed: a full load, unless a search runs or a find is not yet with our server, and the page could
  // not be had at all: a load would end the search (and, without storage, lose the find) for a page that is not
  // there either. This page stays, saying so
  function failed(e, href) {
    if (!(e && e.unreached && active())) { location.href = href; return; }
    var main = document.querySelector('main'); if (!main) return;
    var note = document.getElementById('nav-stuck');
    if (!note) {
      note = document.createElement('div'); note.id = 'nav-stuck'; note.className = 'note warn closable'; note.setAttribute('role', 'alert');
      note.innerHTML = '<button class="note-x" type="button" aria-label="Close">×</button><span></span>';
      note.querySelector('.note-x').addEventListener('click', function () { note.remove(); });
      main.insertBefore(note, main.firstChild);
    }
    note.querySelector('span').textContent = 'That page cannot be opened right now (no connection, or our server is not answering). You stay here: ' +
      (window.BBPool && window.BBPool.running() ? 'your search goes on' : 'your find is still being sent') + '. Try again in a moment.';
    note.scrollIntoView({ block: 'nearest' });
  }
  // force: move this way even with no search running (pool.js, to show the claim after a find)
  function go(url, push, force) {
    if (push === undefined) push = true;
    var u = new URL(url, location.href);
    if ((!active() && !force) || !same(u)) { location.href = u.href; return; }
    show(u.pathname + u.search + u.hash, push).catch(function (e) { failed(e, u.href); });
  }

  document.addEventListener('click', function (ev) {
    if (!active() || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var a = ev.target.closest && ev.target.closest('a[href]');
    if (!a) return;
    // getAttribute: an SVG link (/learn's comb cells) has objects for href and target
    var tgt = a.getAttribute('target');
    if (!a || (tgt && tgt !== '_self') || a.hasAttribute('download')) return;
    var u = new URL(a.getAttribute('href'), location.href);
    if (!same(u)) return;
    if (u.pathname === location.pathname && u.search === location.search && u.hash) return; // an anchor on this page
    ev.preventDefault();
    go(u.href);
  });
  // Back/Forward after an in-page move: the same way, or a full load once nothing runs
  window.addEventListener('popstate', function () {
    if (!used) return;
    if (location.pathname + location.search === shownAt) return; // only the #anchor changed: the browser scrolls
    if (active() && same(new URL(location.href))) {
      show(location.pathname + location.search + location.hash, false).catch(function (e) {
        // staying: the address bar back to the page shown
        if (e && e.unreached && active()) history.replaceState({ bbnav: 1 }, '', shownAt);
        failed(e, location.href);
      });
    } else location.reload();
  });

  // A tab that was searching and is loaded afresh on a page without the search (a reload there, a link this script
  // could not keep because a new release is out, the browser restoring the tab): pool.js holds sessionStorage
  // bb-autorun while it searches; the search's scripts are loaded here, those this page lacks, in searcher.html's
  // order (nav.test.js holds the two lists equal), and pool.js goes on by itself (its flag()). Same release as this page
  var SEARCH = ['/ui/components/bb.js', '/head.js', '/nav.js', '/keep.js', '/ui/components/tips.js', '/ui/components/keys.js',
    '/ui/components/qr.js', '/ui/components/confetti.js', '/sharecard.js', '/engine/secp.js', '/engine/tx.js', '/engine/puzzles.js',
    '/engine/seal.js', '/engine/gpu.js', '/ui/charts/charts.js', '/engine/gpuname.js', '/common.js', '/pool.js'];
  async function resume() {
    var t = null;
    try { t = sessionStorage.getItem('bb-autorun'); } catch (_) { return; }
    if (!t || window.BBPool || !navigator.gpu) return;
    var mine = document.querySelector('script[src*="/nav.js"]'), v = mine ? ver(mine.getAttribute('src')) : '';
    var have = {};
    Array.prototype.forEach.call(document.querySelectorAll('script[src]'), function (s) { have[path(s.src)] = true; });
    // their pins, as searcher.html of this release has them (its file as text: /_raw/, never rewritten on the way), so
    // the browser runs none whose bytes differ; a page that cannot be had: loaded unpinned, as before
    var pins = {};
    try {
      var r = await fetch('/_raw/searcher.html' + (v ? '?v=' + encodeURIComponent(v) : ''));
      if (r.ok) { var t = await r.text(), m, re = /<script src="(\/[^"?]+)[^"]*" integrity="([^"]+)"><\/script>/g; while ((m = re.exec(t))) pins[m[1]] = m[2]; }
    } catch (_) { /* unpinned */ }
    try {
      for (var i = 0; i < SEARCH.length; i++) {
        if (have[SEARCH[i]]) continue;
        await new Promise(function (ok, no) {
          var s = document.createElement('script');
          if (pins[SEARCH[i]]) s.integrity = pins[SEARCH[i]];
          s.src = SEARCH[i] + (v ? '?v=' + encodeURIComponent(v) : ''); s.onload = ok; s.onerror = no;
          document.body.appendChild(s);
        });
      }
    } catch (_) { /* a script that did not load: the search stays stopped, as before */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', resume); else resume();

  window.BBNav = { go: go, resume: resume, SEARCH: SEARCH };
})();
