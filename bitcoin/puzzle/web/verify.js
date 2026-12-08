/* /verify: the release served (/version.json, /api/version), and every file it lists compared with GitHub's at its
   commit: the site's bytes (pages as their files, as plain text: /_raw/, which the CDN does not rewrite) against the sha256 the release lists, and against GitHub's
   file made the way the build makes it (release.js: a page gets the release in its ?v= and its pins). The pages our
   server fills with live numbers: their pinned tags must be their file's. tools/verify.js does the same from a
   copy of the repository, trusting nothing of this site. */
(function () {
  'use strict';
  var R = window.BBRelease, esc = window.BB.esc;
  var REPO = 'https://github.com/profinch/bumblebeam', RAW = 'https://raw.githubusercontent.com/profinch/bumblebeam/';
  // the pages filled by our server, and their files
  var LIVE = [['/', '/index.html'], ['/pool', '/pool.html'], ['/proof', '/proof.html'], ['/bench', '/bench.html'], ['/puzzle/71', '/puzzle.html']];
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

  // GitHub's files of the commit, each fetched once
  var gh = {};
  function ghFile(commit, served) {
    if (!gh[served]) gh[served] = bytes(RAW + commit + '/' + R.source(served), { cache: 'force-cache' });
    return gh[served];
  }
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
  // the scripts of a page that are not pinned tags (what the CDN adds)
  function others(html) {
    var out = [], re = /<script\b([^>]*)>/g, m;
    while ((m = re.exec(html))) { var s = /\bsrc="([^"]+)"/.exec(m[1]); if (s && !/^ src="\/[^"]+"( integrity="[^"]+")?$/.test(m[1])) out.push(s[1]); }
    return out;
  }
  // the pinned tags of a page, in order
  function pinned(html) {
    var out = [], re = /<script src="(\/[^"]+)"(?: integrity="([^"]+)")?><\/script>|<link rel="stylesheet" href="(\/[^"]+)"(?: integrity="([^"]+)")?>/g, m;
    while ((m = re.exec(html))) out.push((m[1] || m[3]) + ' ' + (m[2] || m[4] || '-'));
    return out;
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
    var names = Object.keys(v.files || {}).sort(), rows = $('v-rows'), sum = $('v-sum');
    $('v-meta').textContent = names.length + ' files';
    rows.innerHTML = names.map(function (n, i) { return '<tr id="vr-' + i + '"><td class="mono"><a href="' + esc('/' + String(n).replace(/^\/+/, '')) + '" target="_blank" rel="noopener">' + esc(n) + '</a></td><td class="num dim">…</td><td>…</td><td>…</td></tr>'; }).join('');
    if (!v.commit || !/^[0-9a-f]{40}$/.test(v.commit)) return;
    var good = 0, bad = 0, i = 0, failed = [];
    async function one(k) {
      var n = names[k], row = document.getElementById('vr-' + k);
      var ours = null, mine = '', theirs = '';
      try {
        ours = await bytes(/\.html$/.test(n) ? '/_raw' + n : n, { cache: 'no-store' });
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
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    if (gone) return;
    if (!bad) { sum.className = 'note ok'; sum.textContent = 'All ' + names.length + ' files are those of commit ' + v.commit.slice(0, 7) + ' on GitHub, built as the release builds them.'; }
    else { sum.className = 'note bad'; sum.textContent = bad + ' of ' + names.length + ' files do not match GitHub\'s (' + failed.slice(0, 5).join(', ') + (failed.length > 5 ? ', …' : '') + '). A network that changes pages on the way (a proxy, an extension) can cause this; if it stays, please tell support@bumblebeam.org.'; }
    live(v);
  }
  // the pages filled by our server: their pinned tags must be their file's
  async function live() {
    var body = $('v-live');
    body.innerHTML = LIVE.map(function (p, k) { return '<tr id="vl-' + k + '"><td class="mono"><a href="' + p[0] + '">' + p[0] + '</a></td><td>…</td></tr>'; }).join('');
    await Promise.all(LIVE.map(async function (p, k) {
      var cell = '';
      try {
        var html = await fetch(p[0], { cache: 'no-store' }).then(function (r) { return r.text(); });
        var a = pinned(html), b = pinned(await fetch('/_raw' + p[1], { cache: 'no-store' }).then(function (r) { return r.text(); }));
        cell = a.length && a.join('\n') === b.join('\n') ? badge(true, 'the release\'s', a.length + ' pinned tags, as in ' + p[1]) : badge(false, 'differ', 'this page: ' + a.length + ' tags; ' + p[1] + ': ' + b.length);
        // a script the page did not pin: Cloudflare's own (its e-mail protection), named as such; any other is a fault
        others(html).forEach(function (src) { cell += ' ' + (/^\/cdn-cgi\//.test(src) ? '<span class="badge info" title="' + esc(src) + '">+ Cloudflare\'s e-mail script</span>' : badge(false, '+ ' + src, 'a script this page does not pin')); });
      } catch (e) { cell = badge(false, 'not fetched', e.message); }
      var row = document.getElementById('vl-' + k);
      if (row && !gone) row.children[1].innerHTML = cell;
    }));
  }
  run().catch(function (e) { var s = $('v-sum'); s.className = 'note bad'; s.textContent = 'The check stopped: ' + (e && e.message || e); });
})();
