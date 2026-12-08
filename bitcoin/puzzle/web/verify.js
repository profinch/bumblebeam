/* /verify: the release served (/version.json, /api/version) against GitHub's files of its commit, as tools/verify.js
   does from a copy of the repository (which trusts nothing of this site):
   - the list: every text file of the commit (GitHub's tree of it) and no other;
   - every listed file (pages as their files, as plain text from /_raw/, which the CDN does not rewrite; each with the
     release's ?v=, as the pages ask for them) against the sha256 the release lists and against GitHub's file made the
     way the build makes it (release.js: a page gets the release in its ?v= and its pins);
   - every page at its address (release.js ROUTES): its file's bytes as built (the pages filled with live numbers: the
     same pins), no script it does not pin, and the Content-Security-Policy default.conf of the commit sends.
   The check shows as it goes: a bar, what it compares now, each row's loader until its answer fades in; the verdict
   in the info tile. (tests: window.BBVerifyGh { raw, tree } stand in for GitHub's addresses) */
(function () {
  'use strict';
  var R = window.BBRelease, esc = window.BB.esc;
  var REPO = 'https://github.com/profinch/bumblebeam';
  var GH = window.BBVerifyGh || {};
  var RAW = GH.raw || 'https://raw.githubusercontent.com/profinch/bumblebeam/';
  var TREE = GH.tree || 'https://api.github.com/repos/profinch/bumblebeam/git/trees/', CONF = 'deploy/docker/containers/puzzle-web/default.conf';
  var WAIT = '<span class="bb-wait"><i></i><i></i><i></i></span>';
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
  // a cell's answer, faded in over its loader
  function cell(td, html) { if (!td) return; td.innerHTML = html; window.BB.fade(td); }
  // a name in the site's code style; a list of them
  function code(x) { return '<code class="mark">' + esc(x) + '</code>'; }
  function codes(list, max) { return list.slice(0, max).map(code).join(', ') + (list.length > max ? ' and ' + (list.length - max) + ' more' : ''); }
  function short(u) { return u.length > 30 ? u.slice(0, 28) + '…' : u; }

  // ---------- the check as it goes ----------
  var prog = { done: 0, of: 0, t0: 0 };
  function step(what) {
    prog.done++;
    var pct = prog.of ? Math.min(100, 100 * prog.done / prog.of) : 0;
    $('v-bar').style.width = pct.toFixed(1) + '%';
    $('v-scan-n').textContent = prog.done + ' / ' + prog.of;
    if (what) $('v-scan-now').textContent = what;
  }
  function now(what) { $('v-scan-now').textContent = what; }
  // the verdict: the info tile ("i"); bad: the site's attention block ("!", its lead in red, as a find's card has it)
  // html: its markup (names in code() already escaped), lead: plain text
  function verdict(bad, html, lead) {
    var s = $('v-sum');
    s.classList.toggle('attn', !!bad);
    s.querySelector('.key-info-badge').textContent = bad ? '!' : 'i';
    $('v-sum-t').innerHTML = (bad ? '<b>' + esc(lead || 'Not all as it should be') + '</b> ' : '') + html;
    s.hidden = false; window.BB.fade(s);
    $('v-dot').classList.remove('on');
    $('v-scan-t').textContent = bad ? 'Checked: not all as it should be' : 'Checked';
    now(prog.t0 ? 'done in ' + ((performance.now() - prog.t0) / 1000).toFixed(1) + ' s' : ' ');
  }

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
      put('v-api', api.api.version || '\u00a0');
      $('v-api-s').textContent = 'code ' + (api.api.code || 'unknown') + (api.api.commit ? ', commit ' + api.api.commit.slice(0, 7) : '');
    } else put('v-api', 'no answer');
    try { v = await fetch('/version.json', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('answered ' + r.status); return r.json(); }); } catch (e) {
      put('v-rel', 'none'); put('v-commit', '\u00a0'); put('v-match', '\u00a0');
      verdict(true, 'This copy of the site has no release file (' + code('/version.json') + ' ' + esc(e.message) + '). It is a local build, with nothing to compare.', 'No release to check');
      return;
    }
    if (gone) return;
    put('v-rel', v.version);
    $('v-rel-s').textContent = v.built ? 'built ' + window.BB.when(Date.parse(v.built)) : ' ';
    var c = $('v-commit'), ok40 = !!(v.commit && /^[0-9a-f]{40}$/.test(v.commit));
    if (ok40) { c.innerHTML = '<a href="' + REPO + '/commit/' + v.commit + '" target="_blank" rel="noopener">' + v.commit.slice(0, 7) + '</a>'; window.BB.fade(c); $('v-commit-s').innerHTML = '<a href="' + REPO + '/tree/' + v.commit + '/bitcoin/puzzle" target="_blank" rel="noopener">the source of this release</a>'; }
    else { put('v-commit', 'none'); $('v-commit-s').textContent = 'built without a commit: nothing to compare'; }
    if (api && api.release && api.release !== v.version) $('v-api-s').textContent += ' (the site is ' + v.version + ')';
    var all = Object.keys(v.files || {}).sort(), names = all.filter(R.plain);
    $('v-rows').innerHTML = names.map(function (n, i) { return '<tr id="vr-' + i + '"><td class="mono"><a href="' + esc(n) + '" target="_blank" rel="noopener">' + esc(n) + '</a></td><td class="num dim">' + WAIT + '</td><td>' + WAIT + '</td><td>' + WAIT + '</td></tr>'; }).join('');
    $('v-live').innerHTML = R.ROUTES.map(function (r, k) { return '<tr id="vl-' + k + '"><td class="mono"><a href="' + esc(r.url) + '">' + esc(short(r.url)) + '</a></td><td>' + WAIT + '</td><td>' + WAIT + '</td><td>' + WAIT + '</td></tr>'; }).join('');
    if (!ok40) { verdict(true, 'This release names no commit, so there is nothing to compare.', 'No release to check'); return; }
    // the steps: the list, every file, every page
    prog = { done: 0, of: 1 + names.length + R.ROUTES.length, t0: performance.now() };
    $('v-scan-n').textContent = '0 / ' + prog.of;
    var good = 0, bad = 0, i = 0, failed = [];
    async function one(k) {
      var n = names[k], row = document.getElementById('vr-' + k);
      if (row) row.classList.add('v-now');
      now(n);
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
      step(n);
      if (gone || !row) return;
      row.classList.remove('v-now');
      cell(row.children[1], ours ? size(ours.length) : '');
      cell(row.children[2], mine); cell(row.children[3], theirs);
      put('v-match', good + ' of ' + all.length);
      $('v-match-s').textContent = bad ? bad + ' not matching' : ' ';
    }
    async function worker() { while (i < names.length && !gone) await one(i++); }
    var listing = list(v, all);
    await Promise.all([worker(), worker(), worker(), worker()]);
    var P = await routes(v), L = await listing;
    if (gone) return;
    all.filter(function (n) { return !R.plain(n); }).forEach(function (n) { bad++; failed.push(JSON.stringify(n)); });
    var probs = [], n = function (k, one, many) { return k + ' ' + (k === 1 ? one : many); };
    if (bad) probs.push(bad + ' of ' + all.length + ' files ' + (bad === 1 ? 'differs' : 'differ') + ' from GitHub\'s: ' + codes(failed, 5) + '.');
    if (L.missing.length) probs.push('The release does not list ' + n(L.missing.length, 'file', 'files') + ' of the commit: ' + codes(L.missing, 3) + '.');
    if (L.extra.length) probs.push('It lists ' + n(L.extra.length, 'file', 'files') + ' the commit does not have: ' + codes(L.extra, 3) + '.');
    if (P.bad.length) probs.push(P.bad.length + ' of ' + R.ROUTES.length + ' pages at their addresses ' + (P.bad.length === 1 ? 'is' : 'are') + ' not as they should be: ' + codes(P.bad, 4) + '.');
    if (!probs.length) verdict(false, 'All ' + all.length + ' files are those of commit ' + code(v.commit.slice(0, 7)) + ' on GitHub, built as the release builds them. ' + (L.checked ? 'The release lists exactly the commit\'s files. ' : 'The commit\'s list of files could not be had from GitHub just now, so it was not compared. ') + 'All ' + R.ROUTES.length + ' pages at their addresses are the release\'s, with no other script and that commit\'s security policy.');
    else verdict(true, probs.join(' ') + ' A proxy or a browser extension that changes pages on the way can cause this. If it stays, please write to <a href="mailto:support@bumblebeam.org">support@bumblebeam.org</a>.', 'This site does not match GitHub');
  }
  // the commit's list of files (GitHub's tree of it) against the release's: { checked, missing, extra }
  async function list(v, all) {
    var out = { checked: false, missing: [], extra: [] };
    try {
      var t = await fetch(TREE + v.commit + '?recursive=1', { cache: 'force-cache' }).then(function (r) { if (!r.ok) throw new Error('answered ' + r.status); return r.json(); });
      if (t.truncated) throw new Error('a list too long');
      var want = R.served((t.tree || []).filter(function (x) { return x.type === 'blob'; }).map(function (x) { return x.path; }));
      out = { checked: true, missing: want.filter(function (n) { return all.indexOf(n) < 0; }), extra: all.filter(function (n) { return want.indexOf(n) < 0; }) };
    } catch (_) { /* said in the verdict */ }
    step('the list of files');
    return out;
  }
  // every page at its address, one after another: { bad }
  async function routes(v) {
    var bad = [], conf = null;
    try { conf = new TextDecoder().decode(await ghRepo(v.commit, CONF)); } catch (_) { conf = null; }
    for (var k = 0; k < R.ROUTES.length && !gone; k++) {
      var r = R.ROUTES[k], row = document.getElementById('vl-' + k), c1 = '', c2 = '', c3 = '', fine = true;
      if (row) row.classList.add('v-now');
      now(r.url);
      try {
        var res = await fetch(r.url, { cache: 'no-store', redirect: 'manual' }), body0 = new Uint8Array(await res.arrayBuffer()), html = new TextDecoder('utf-8', { ignoreBOM: true }).decode(body0);
        var m = await made(v.commit, v.version, r.file), want = new TextDecoder('utf-8', { ignoreBOM: true }).decode(m);
        var st = res.status === (r.status || 200);
        if (r.live) { var a = R.pinned(html), b = R.pinned(want); fine = !!(st && a.length && a.join('\n') === b.join('\n')); c1 = fine ? badge(true, 'its pins', a.length + ' pinned tags, as in ' + r.file) : badge(false, st ? 'other pins' : 'answered ' + res.status, 'this page: ' + a.length + ' tags; ' + r.file + ': ' + b.length); }
        else { fine = st && hex(await sha('SHA-256', body0)) === hex(await sha('SHA-256', m)); c1 = fine ? badge(true, 'its file', r.file + ' as the release builds it, byte for byte') : badge(false, st ? 'differs' : 'answered ' + res.status, 'not ' + r.file + ' as the release builds it'); }
        var o = R.others(html);
        c2 = o.length ? o.map(function (x) { return badge(false, x, 'a script this page does not pin'); }).join(' ') : badge(true, 'none', 'every script on the page is pinned');
        if (o.length) fine = false;
        var pol = conf && R.csp(conf, r.file), got = res.headers.get('content-security-policy');
        if (!pol) { c3 = badge(false, 'not compared', 'the server configuration of the commit could not be had from GitHub'); fine = false; }
        else if (got === pol) c3 = badge(true, 'the commit\'s', got);
        else { c3 = badge(false, 'differs', 'sent: ' + (got || 'none') + '\n' + CONF + ' of the commit: ' + pol); fine = false; }
      } catch (e) { c1 = badge(false, 'not fetched', e.message); c2 = c3 = ''; fine = false; }
      if (!fine) bad.push(r.url);
      step(r.url);
      if (row && !gone) { row.classList.remove('v-now'); cell(row.children[1], c1); cell(row.children[2], c2); cell(row.children[3], c3); }
    }
    return { bad: bad };
  }
  run().catch(function (e) { verdict(true, esc((e && e.message) || String(e)) + '.', 'The check stopped'); });
})();
