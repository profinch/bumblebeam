/* /verify: the release served (/version.json, /api/version) against GitHub's files of its commit, as tools/verify.js
   does from a copy of the repository (which trusts nothing of this site):
   - the list: every text file of the commit (GitHub's tree of it) and no other;
   - every listed file (pages as their files, as plain text from /_raw/, which the CDN does not rewrite; each with the
     release's ?v=, as the pages ask for them) against the sha256 the release lists and against GitHub's file made the
     way the build makes it (release.js: a page gets the release in its ?v= and its pins);
   - every page at its address (release.js ROUTES): its file's bytes as built (the pages filled with live numbers: the
     same pins), no script it does not pin, and the Content-Security-Policy default.conf of the commit sends. */
(function () {
  'use strict';
  var R = window.BBRelease, esc = window.BB.esc;
  var REPO = 'https://github.com/profinch/bumblebeam', RAW = 'https://raw.githubusercontent.com/profinch/bumblebeam/';
  var TREE = 'https://api.github.com/repos/profinch/bumblebeam/git/trees/', CONF = 'deploy/docker/containers/puzzle-web/default.conf';
  var gone = false;
  window.addEventListener('bb:leave', function () { gone = true; }, { once: true });
  function $(id) { return document.getElementById(id) || document.createElement('div'); }
  function put(id, t) { window.BB.put($(id), t); }
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  function b64(buf) { var s = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
  function sha(alg, bytes) { return crypto.subtle.digest(alg, bytes); }
  function bytes(url, opts) {
    return fetch(url, opts).then(function (r) {
      if (!r.ok) { var e = new Error('answered ' + r.status); e.status = r.status; throw e; }
      return r.arrayBuffer();
    }).then(function (b) { return new Uint8Array(b); });
  }
  function size(n) { return n < 1024 ? n + ' B' : (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
  function badge(ok, text, title) { return '<span class="badge ' + (ok ? 'ok' : 'bad') + '" title="' + esc(title || '') + '">' + esc(text) + '</span>'; }

  // GitHub's files of the commit (a served path, or a repository path: conf), each fetched once
  var gh = {};
  function ghRepo(commit, p) {
    if (!gh[p]) gh[p] = bytes(RAW + commit + '/' + p, { cache: 'force-cache' });
    return gh[p];
  }
  function ghFile(commit, served) { return ghRepo(commit, R.source(served)); }
  // what the build makes of GitHub's file: a page stamped with the release and its pins (each pinned file's sha384
  // from GitHub too; one GitHub does not have is left unpinned, as the build leaves a file the site lacks)
  async function made(commit, version, served) {
    var b = await ghFile(commit, served);
    if (!/\.html$/.test(served)) return b;
    var text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(b), pins = {};
    await Promise.all(R.refs(text).map(function (p) {
      return ghFile(commit, p).then(function (x) { return sha('SHA-384', x); }).then(function (h) { pins[p] = 'sha384-' + b64(h); }, function () { pins[p] = null; });
    }));
    return new TextEncoder().encode(R.stamp(text, version, function (p) { return pins[p] || null; }));
  }
  async function run() {
    var v = null, api = null;
    try { api = await fetch('/api/version', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }); } catch (_) { api = null; }
    if (api && api.api) {
      put('v-api', api.api.version || '—');
      $('v-api-s').textContent = 'code ' + (api.api.code || 'unknown') + (api.api.commit ? ', commit ' + api.api.commit.slice(0, 7) : '');
    } else put('v-api', 'no answer');
    try { v = await fetch('/version.json', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('answered ' + r.status); return r.json(); }); } catch (e) {
      put('v-rel', 'none'); put('v-commit', '—'); put('v-match', '—');
      var s = $('v-sum'); s.className = 'note warn';
      s.textContent = 'This copy of the site has no release file (/version.json: ' + e.message + '): a local build, nothing to compare.';
      return;
    }
    if (gone) return;
    put('v-rel', v.version);
    $('v-rel-s').textContent = v.built ? 'built ' + window.BB.when(Date.parse(v.built)) : ' ';
    var c = $('v-commit');
    if (v.commit && /^[0-9a-f]{40}$/.test(v.commit)) { c.innerHTML = '<a href="' + REPO + '/commit/' + v.commit + '" target="_blank" rel="noopener">' + v.commit.slice(0, 7) + '</a>'; $('v-commit-s').innerHTML = '<a href="' + REPO + '/tree/' + v.commit + '/bitcoin/puzzle" target="_blank" rel="noopener">the source of this release</a>'; }
    else { put('v-commit', 'none'); $('v-commit-s').textContent = 'built without a commit: nothing to compare'; }
    if (api && api.release && api.release !== v.version) $('v-api-s').textContent += ' (the site is ' + v.version + ')';
    var all = Object.keys(v.files || {}).sort(), names = all.filter(R.plain), rows = $('v-rows'), sum = $('v-sum');
    $('v-meta').textContent = names.length + ' files';
    rows.innerHTML = names.map(function (n, i) { return '<tr id="vr-' + i + '"><td class="mono"><a href="' + esc('/' + String(n).replace(/^\/+/, '')) + '" target="_blank" rel="noopener">' + esc(n) + '</a></td><td class="num dim">…</td><td>…</td><td>…</td></tr>'; }).join('');
    if (!v.commit || !/^[0-9a-f]{40}$/.test(v.commit)) return;
    var good = 0, bad = 0, i = 0, failed = [];
    async function one(k) {
      var n = names[k], row = document.getElementById('vr-' + k);
      var ours = null, mine = '', theirs = '';
      try {
        ours = await bytes((/\.html$/.test(n) ? '/_raw' + n : n) + '?v=' + encodeURIComponent(v.version), { cache: 'no-store' });
        var h = hex(await sha('SHA-256', ours));
        mine = h === v.files[n] ? badge(true, 'as listed', 'sha256 ' + h) : badge(false, 'not as listed', 'sha256 ' + h + ', the release lists ' + v.files[n]);
        var g = hex(await sha('SHA-256', await made(v.commit, v.version, n)));
        theirs = g === h ? badge(true, 'same', 'GitHub\'s file at ' + v.commit.slice(0, 7) + ' (built as the release builds it): sha256 ' + g) : badge(false, 'differs', 'GitHub\'s: sha256 ' + g + '; this site\'s: ' + h);
        if (g === h && h === v.files[n]) good++; else { bad++; failed.push(n); }
      } catch (e) {
        bad++; failed.push(n);
        if (!mine) mine = badge(false, 'not served', e.message);
        theirs = badge(false, e.status === 404 ? 'not on GitHub' : 'not fetched', e.message);
      }
      if (gone || !row) return;
      row.children[1].textContent = ours ? size(ours.length) : '—';
      row.children[2].innerHTML = mine; row.children[3].innerHTML = theirs;
      put('v-match', good + ' of ' + names.length);
      $('v-match-s').textContent = bad ? bad + ' not matching' : ' ';
    }
    async function worker() { while (i < names.length && !gone) await one(i++); }
    var listing = list(v, all), pages = routes(v);
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    var L = await listing, P = await pages;
    if (gone) return;
    all.filter(function (n) { return !R.plain(n); }).forEach(function (n) { bad++; failed.push(JSON.stringify(n)); });
    var probs = [];
    if (bad) probs.push(bad + ' of ' + all.length + ' files do not match GitHub\'s (' + failed.slice(0, 5).join(', ') + (failed.length > 5 ? ', …' : '') + ')');
    if (L.missing.length) probs.push('the release does not list ' + L.missing.length + ' file(s) of the commit (' + L.missing.slice(0, 3).join(', ') + ')');
    if (L.extra.length) probs.push('it lists ' + L.extra.length + ' file(s) the commit does not have (' + L.extra.slice(0, 3).join(', ') + ')');
    if (P.bad) probs.push(P.bad + ' of ' + R.ROUTES.length + ' pages at their addresses are not as they should be');
    if (!probs.length) { sum.className = 'note ok'; sum.textContent = 'All ' + all.length + ' files are those of commit ' + v.commit.slice(0, 7) + ' on GitHub, built as the release builds them' + (L.checked ? ', and the release lists exactly the commit\'s files' : ' (the list of the commit\'s files could not be had from GitHub just now: not compared)') + '; all ' + R.ROUTES.length + ' pages at their addresses are the release\'s, with no other script and that commit\'s security policy.'; }
    else { sum.className = 'note bad'; sum.textContent = probs.join('; ') + '. A network that changes pages on the way (a proxy, an extension) can cause this; if it stays, please tell support@bumblebeam.org.'; }
  }
  // the commit's list of files (GitHub's tree of it) against the release's: { checked, missing, extra }
  async function list(v, all) {
    try {
      var t = await fetch(TREE + v.commit + '?recursive=1', { cache: 'force-cache' }).then(function (r) { if (!r.ok) throw new Error('answered ' + r.status); return r.json(); });
      if (t.truncated) throw new Error('a list too long');
      var want = R.served((t.tree || []).filter(function (x) { return x.type === 'blob'; }).map(function (x) { return x.path; }));
      var out = { checked: true, missing: want.filter(function (n) { return all.indexOf(n) < 0; }), extra: all.filter(function (n) { return want.indexOf(n) < 0; }) };
      $('v-meta').textContent = all.length + ' files' + (out.missing.length || out.extra.length ? ', the list differs from the commit\'s' : ', exactly the commit\'s');
      return out;
    } catch (e) {
      $('v-meta').textContent = all.length + ' files (the commit\'s list not compared: GitHub ' + e.message + ')';
      return { checked: false, missing: [], extra: [] };
    }
  }
  // every page at its address: { bad }
  async function routes(v) {
    var bad = 0, conf = null;
    var tb = $('v-live');
    tb.innerHTML = R.ROUTES.map(function (r, k) { return '<tr id="vl-' + k + '"><td class="mono"><a href="' + esc(r.url) + '">' + esc(r.url.length > 28 ? r.url.slice(0, 26) + '…' : r.url) + '</a></td><td>…</td><td>…</td><td>…</td></tr>'; }).join('');
    try { conf = new TextDecoder().decode(await ghRepo(v.commit, CONF)); } catch (_) { conf = null; }
    await Promise.all(R.ROUTES.map(async function (r, k) {
      var c1 = '', c2 = '', c3 = '', fine = true;
      try {
        var res = await fetch(r.url, { cache: 'no-store', redirect: 'manual' }), body0 = new Uint8Array(await res.arrayBuffer()), html = new TextDecoder('utf-8', { ignoreBOM: true }).decode(body0);
        var m = await made(v.commit, v.version, r.file), want = new TextDecoder('utf-8', { ignoreBOM: true }).decode(m);
        var st = res.status === (r.status || 200);
        if (r.live) { var a = R.pinned(html), b = R.pinned(want); fine = st && a.length && a.join('\n') === b.join('\n'); c1 = fine ? badge(true, 'the release\'s pins', a.length + ' pinned tags, as in ' + r.file) : badge(false, st ? 'other pins' : 'answered ' + res.status, 'this page: ' + a.length + ' tags; ' + r.file + ': ' + b.length); }
        else { var same = st && hex(await sha('SHA-256', body0)) === hex(await sha('SHA-256', m)); fine = same; c1 = same ? badge(true, 'its file', r.file + ' as the release builds it, byte for byte') : badge(false, st ? 'differs' : 'answered ' + res.status, 'not ' + r.file + ' as the release builds it'); }
        var o = R.others(html);
        c2 = o.length ? o.map(function (x) { return badge(false, x, 'a script this page does not pin'); }).join(' ') : badge(true, 'none', 'every script on the page is pinned');
        if (o.length) fine = false;
        var pol = conf && R.csp(conf, r.file), got = res.headers.get('content-security-policy');
        if (!pol) c3 = badge(false, 'not compared', 'the server configuration of the commit could not be had from GitHub');
        else if (got === pol) c3 = badge(true, 'the commit\'s', got);
        else { c3 = badge(false, 'differs', 'sent: ' + (got || 'none') + '\n' + CONF + ' of the commit: ' + pol); fine = false; }
      } catch (e) { c1 = badge(false, 'not fetched', e.message); fine = false; }
      if (!fine) bad++;
      var row = document.getElementById('vl-' + k);
      if (row && !gone) { row.children[1].innerHTML = c1; row.children[2].innerHTML = c2; row.children[3].innerHTML = c3; }
    }));
    $('v-routes-meta').textContent = (R.ROUTES.length - bad) + ' of ' + R.ROUTES.length + ' as they should be';
    return { bad: bad };
  }
  run().catch(function (e) { var s = $('v-sum'); s.className = 'note bad'; s.textContent = 'The check stopped: ' + (e && e.message || e); });
})();
