/* BBView: the find's card shared by every kind of find (found.js), plus small helpers /send and /proof use
   (h88, hh, line, when, txLink, saveFile). Needs BB.esc. */
(function () {
  'use strict';
  if (window.BBView) return;
  var esc = window.BB.esc;

  function h88(x) { x = String(x || ''); return x.length > 20 ? x.slice(0, 8) + '…' + x.slice(-8) : x; }
  function hh(x) { return '<span class="mono" title="' + esc(x) + '">' + esc(h88(x)) + '</span>'; }
  function o(x) { return '<span class="o">' + esc(x) + '</span>'; }
  // local time from ms (head.js): 20.11.2026, 14:05:09; day(): 20.11.2026
  var two = window.BB.two, when = window.BB.when, day = window.BB.day;
  // when() without the seconds
  function at(t) { return when(t).replace(/:\d\d$/, ''); }
  // support's address, and a mail link to it (with the subject, if one is given)
  var SUPPORT = 'support@bumblebeam.org';
  function mail(subject) {
    var q = subject ? '?subject=' + encodeURIComponent(subject) : '';
    return '<a href="mailto:' + SUPPORT + q + '">' + SUPPORT + '</a>';
  }
  function line(cls, name, text) { return '<li class="' + cls + '"><b>' + esc(name) + '</b><span>' + text + '</span></li>'; }
  function txLink(id) { return '<a class="mono h88" href="/api/go/tx/' + esc(id) + '" target="_blank" rel="noopener" title="' + esc(id) + '">' + esc(h88(id)) + '</a>'; }
  function cpBtn(v, label) { return '<button type="button" class="cp" data-copy="' + esc(v) + '" title="' + esc(v) + '" aria-label="' + esc(label || 'Copy ' + v) + '"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>'; }
  function head(puzzle, t) { return '<div class="panel-head"><h2 class="panel-title"><span class="star">★</span> You found the key to <span class="o">puzzle #' + esc(puzzle) + '</span></h2>' + (t ? '<div class="panel-meta">' + esc(when(t)) + '</div>' : '') + '</div>'; }
  // a step: class ok | bad | wait (going on) | warn (tried again) | '' (not reached), name, html, words under the bar
  function step(cls, name, text, say) { return { cls: cls, name: name, text: text, say: say || '' }; }
  // the bar: one cell per step; the words of the first step waiting or tried again under it, else `end`
  function bar(steps, end) {
    var now = steps.findIndex(function (s) { return s.cls === 'wait' || s.cls === 'warn'; });
    // nothing going on, but a failed step says what to do
    if (now < 0) now = steps.findIndex(function (s) { return s.cls === 'bad' && s.say; });
    return '<div class="found-bar" aria-hidden="true">' + steps.map(function (s, i) { return '<i class="' + (s.cls === 'ok' ? 'd' : s.cls === 'bad' ? 'bad' : i === now ? 'n' : '') + '"></i>'; }).join('') + '</div>' +
      '<div class="found-say">' + esc(now >= 0 ? steps[now].say || end : end) + '</div>';
  }
  function fold(steps, closed) { return '<details class="fold found-fold"' + (closed ? '' : ' open') + '><summary>What happened, step by step</summary><ul class="checks found-steps">' + steps.map(function (s) { return line(s.cls, s.name, s.text); }).join('') + '</ul></details>'; }
  // who: "your address" (a payout address given) or "this browser"
  function proof(p) {
    var c = p.commit ? ' <code class="mark" title="' + esc(p.commit) + '">' + esc(h88(p.commit)) + '</code>' : '', who = p.payout ? 'your address' : 'this browser';
    if (p.stamped) return 'Your commitment' + c + ' is timestamped' + (p.receipt ? ' and our server signed a receipt for your find' : '') + ': proof that ' + who + ' found this key, and when.';
    if (p.receipt) return 'No timestamp calendar answered, but our server signed a receipt for your find' + (c ? ' and its commitment' + c : '') + ': proof that ' + who + ' found this key.';
    return 'Your commitment' + c + ' is made, but no timestamp calendar answered, so it has no time yet.';
  }
  function info(html, cls) { return '<div class="tile key-info' + (cls ? ' ' + cls : '') + '"><span class="key-info-badge" aria-hidden="true">i</span>' + html + '</div>'; }
  function attn(html) { return '<div class="tile key-info attn"><span class="key-info-badge" aria-hidden="true">!</span>' + html + '</div>'; }
  // the key is not shown before publication: the server publishes it once the claim is deep
  function hidden(depth) { return info('The key is not kept in this browser and not shown: our server publishes it once its claim is ' + depth + ' blocks deep, and it shows here then. Until then this browser keeps your sealed find, so a reload carries on where it stopped.', 'found-hidden'); }
  function key(k, wif) {
    var hex = k.toString(16).padStart(64, '0'), known = 64 - k.toString(16).length, cells = '<span class="kx">0x</span>';
    for (var c = 0; c < 64; c++) cells += (c % 8 === 0 ? (c ? '</span>' : '') + '<span class="kg">' : '') + '<i class="' + (c < known ? 'z' : 'o') + '">' + hex[c] + '</i>';
    return '<div class="found-key"><div class="k">Private key (hex)</div><div class="keyline">' + cells + '</span>' + cpBtn('0x' + hex, 'Copy the key') + '</div>' +
      '<div class="k">WIF (compressed)</div><div class="mono wif">' + esc(wif) + cpBtn(wif) + '</div></div>';
  }
  // rows of [name, html], or [name, hash] with hash: true
  function row(a, b) { return '<div class="ln"><span>' + esc(a) + '</span><span></span><span>' + b + '</span></div>'; }
  function hashRow(a, h) { return row(a, cpBtn(h) + '<span title="' + esc(h) + '">' + esc(h88(h)) + '</span>'); }
  function cals(cal) { return cal.length ? '<div class="cals">' + cal.map(function (c) { return '<div class="' + (c.ok ? 'ok' : 'bad') + '"' + (c.ok ? '' : ' title="' + esc(c.said || '') + '"') + '>' + esc(c.url.replace('https://', '')) + '<i>' + (c.ok ? '✓' : '✗') + '</i></div>'; }).join('') + '</div>' : ''; }
  function calsRow(cal) { var ok = cal.filter(function (c) { return c.ok; }).length; return row('Timestamp', cal.length ? ok + ' of ' + cal.length + ' calendars' : 'none') + cals(cal); }
  // p: { puzzle, t, rows (html), toYou (html or null), payout, signed }
  function paper(p) {
    return '<div class="paper"><h3>Puzzle #' + esc(p.puzzle) + ' claim</h3><div class="c">' + esc(when(p.t)) + '</div>' + p.rows +
      '<div class="cut"></div>' +
      (p.toYou ? '<div class="ln tot"><span>To you</span><span></span><span>' + p.toYou + '</span></div>' : '') +
      (p.payout ? '<div class="c">' + esc(p.payout) + '</div>' : '') +
      (p.signed ? '<div class="sealw"><span class="seal">✓ signed by the<br>BumbleBeam puzzle pool</span></div>' : '') + '</div>';
  }
  // the tail: the hidden-key note, or the key and the receipt (grow() animates from the note)
  function tail(growing, depth, keyHtml, paperHtml) {
    return '<div class="found-tail' + (growing ? ' grow' : '') + '">' + (growing ? hidden(depth).replace('found-hidden', 'found-hidden leaving') : '') +
      '<div class="rv-key">' + keyHtml + '</div><div class="rv-paper">' + paperHtml + '</div></div>';
  }
  // the key published while the page is open: note out, key in, receipt in, as one height animation with keyframes
  // (never a jump); none under reduced motion. done() when it ends
  function grow(t, done) {
    var note = t && t.querySelector('.leaving'), k = t && t.querySelector('.rv-key'), pp = t && t.querySelector('.rv-paper');
    var still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches, anims = [];
    function end() { anims.forEach(function (a) { a.cancel(); }); if (note) note.remove(); if (t) t.classList.remove('grow'); if (done) done(); }
    if (!t || !t.animate || still || !note) return end();
    var top = t.getBoundingClientRect().top;
    // the last height is the tail's own: the same box with .grow and without, so nothing moves when it ends
    var hNote = note.getBoundingClientRect().bottom - top, hKey = k.getBoundingClientRect().bottom - top, hAll = t.offsetHeight;
    var D = 2600, opts = { duration: D, fill: 'both' };
    anims.push(note.animate([{ opacity: 1 }, { opacity: 0, offset: 0.16 }, { opacity: 0 }], opts));
    anims.push(t.animate([
      { height: hNote + 'px', offset: 0 }, { height: hNote + 'px', offset: 0.16 },
      { height: hKey + 'px', offset: 0.42, easing: 'ease-in-out' }, { height: hKey + 'px', offset: 0.5 },
      { height: hAll + 'px', offset: 0.82, easing: 'ease-in-out' }, { height: hAll + 'px', offset: 1 }], { duration: D, fill: 'both', easing: 'linear' }));
    anims.push(k.animate([{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1, offset: 0.5 }, { opacity: 1 }], opts));
    anims.push(pp.animate([{ opacity: 0 }, { opacity: 0, offset: 0.68 }, { opacity: 1, offset: 0.9 }, { opacity: 1 }], opts));
    anims[1].onfinish = end;
    return true;
  }
  function cheer(box) {
    var star = box.querySelector('.panel-title .star');
    if (star && window.BB && BB.confetti && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) setTimeout(function () { BB.confetti(star); }, 60);
  }
  function saveFile(file) {
    var a = document.createElement('a'), url = URL.createObjectURL(file);
    a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  // the share picture (sharecard.js, with what /play shares of it), only once the prize is safe. data(): the picture's
  // fields plus { text, url } (BBShare.message()).
  // Returns { button, panel, wire(root) }: button and panel go into the card's html, wire() after each drawing
  function pics(data) {
    var st = { open: false, fmt: 'link', blobs: {}, urls: {}, key: null }, root = null;
    function show() {
      var box = root && root.querySelector('.found-share'); if (!box || !window.BBShare) return;
      box.hidden = !st.open;
      box.querySelector('.fs-fmt').innerHTML = BBShare.options(st.fmt);
      var img = box.querySelector('.share-pic');
      img.className = BBShare.picClass(st.fmt);
      if (st.urls[st.fmt]) img.src = st.urls[st.fmt]; else img.removeAttribute('src');
      if (!st.open) return;
      // all drawn up front: Share must have its file at the tap (no await before navigator.share)
      var d = data();
      if (st.key !== d.key) {
        st.key = d.key; st.blobs = {}; st.urls = {};
        BBShare.drawAll(d, function () { return st.key !== d.key; }, function (id, b) {
          st.blobs[id] = b; st.urls[id] = URL.createObjectURL(b);
          if (id === st.fmt) show();
        });
      }
    }
    function file() { return BBShare.file(st.blobs[st.fmt], data().n, st.fmt); }
    // (no picture without sharecard.js: nothing to share)
    function share() {
      if (!window.BBShare) return;
      var d = data();
      BBShare.send(this, d.n, d, st.blobs[st.fmt] && file(), function (t) { return navigator.clipboard ? navigator.clipboard.writeText(t) : null; });
    }
    return {
      button: '<button class="btn ghost" type="button" data-pic>Share preview</button>',
      panel: function () {
        return '<div class="share found-share"' + (st.open ? '' : ' hidden') + '><div class="k">Share your find</div><div class="share-g"><div class="share-stage"><img class="share-pic" alt="A picture of this find to share"></div>' +
          '<div class="share-side"><div class="fs-fmt" role="radiogroup" aria-label="Picture size"></div><div class="actions-row"><button class="btn solid" type="button" data-img-save>Save image</button><button class="btn ghost" type="button" data-img-share>Share</button></div></div></div></div>';
      },
      wire: function (r) {
        root = r;
        var pb = r.querySelector('[data-pic]'); if (!pb) return;
        pb.addEventListener('click', function () { st.open = !st.open; show(); if (st.open) r.querySelector('.found-share').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
        r.querySelector('.fs-fmt').addEventListener('click', function (e) { var b = e.target.closest('button[data-f]'); if (b) { st.fmt = b.getAttribute('data-f'); show(); } });
        r.querySelector('[data-img-save]').addEventListener('click', function () { var u = st.urls[st.fmt]; if (!u) return; BBShare.save(u, file().name); });
        r.querySelector('[data-img-share]').addEventListener('click', share);
        show();
      },
    };
  }

  window.BBView = { h88: h88, hh: hh, o: o, two: two, when: when, line: line, step: step, txLink: txLink, head: head, bar: bar, fold: fold, proof: proof, info: info, attn: attn, hidden: hidden,
    key: key, hashRow: hashRow, calsRow: calsRow, paper: paper, tail: tail, grow: grow, cheer: cheer, saveFile: saveFile, pics: pics, day: day,
    at: at, SUPPORT: SUPPORT, mail: mail };
})();
