/* The home page's video (index.html .hero-video[data-yt]): nothing of YouTube loads until it is pressed. Until then a
   cover of ours: the range as a line, a few pieces lit, a lens going over it with the line magnified in it; above,
   🔑 2^71, 2^72, 2^73 in turn, then two seconds of everything running, then 2^XX; below, the key being tried (both
   settle as the lucky key on this page does, BB.decode). Pressed: the cover fades, cells fly in and lock into a
   hexagon, the player loads under them and shows once it has its picture (its middle cell breathes meanwhile), then
   plays. Without scripts the figure's link goes to YouTube. A page script (nav.js runs it again on an in-site move). The CSP needs frame-src https://www.youtube-nocookie.com. */
(function () {
  'use strict';
  var box = document.querySelector('.hero-video[data-yt]');
  if (!box) return;
  var VID = box.getAttribute('data-yt'), TITLE = box.getAttribute('data-title') || 'Video';
  if (!/^[\w-]{11}$/.test(VID)) return;
  var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function hx(cx, cy, r) { var p = []; for (var a = 0; a < 360; a += 60) p.push((cx + r * Math.cos(a * Math.PI / 180)).toFixed(1) + ',' + (cy + r * Math.sin(a * Math.PI / 180)).toFixed(1)); return p.join(' '); }
  function hexs(n) { var s = ''; for (var q = 0; q < n; q++) s += '0123456789abcdef'[Math.floor(Math.random() * 16)]; return s; }

  // ---------- the cover ----------
  function coverHtml() {
    var range = '<line x1="30" y1="130" x2="450" y2="130" stroke="rgba(255,255,255,.14)" stroke-width="10" stroke-linecap="round"/>', i;
    for (i = 0; i < 64; i++) range += '<line x1="' + (34 + i * 6.6).toFixed(1) + '" y1="125" x2="' + (34 + i * 6.6).toFixed(1) + '" y2="135" stroke="rgba(255,255,255,.1)"/>';
    [82, 118, 205, 236, 300, 330, 392, 428].forEach(function (x) { range += '<rect x="' + (x - 1) + '" y="124" width="2.4" height="12" rx="1" style="fill:var(--accent)"/>'; });
    var lr = 30, vx = lr / 2, vy = lr * 0.866;
    var art = '<svg class="art" viewBox="0 0 480 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">' +
      '<defs><clipPath id="vc-lens"><polygon points="' + hx(0, 0, lr - 3) + '"/></clipPath>' +
      '<radialGradient id="vc-glass" cx=".32" cy=".28" r=".85"><stop offset="0" stop-color="#cfe8ff" stop-opacity=".22"/><stop offset=".45" stop-color="#9cc8ff" stop-opacity=".07"/><stop offset=".8" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".28"/></radialGradient>' +
      '<linearGradient id="vc-shine" x1="0" y1="0" x2="1" y2=".3"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".25" stop-color="#fff" stop-opacity=".85"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>' +
      '<radialGradient id="vc-shadow"><stop offset=".55" stop-color="#000" stop-opacity=".35"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>' +
      '<filter id="vc-soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation=".7"/></filter></defs>' +
      '<g class="vc-key"><text x="0" y="0" text-anchor="middle" dominant-baseline="central" font-size="19">🔑</text></g>' +
      '<text x="232" y="84" font-family="monospace" font-weight="700" font-size="28" fill="#fff">2<tspan class="vc-e" dy="-12" font-size="16" style="fill:var(--accent)">71</tspan></text>' +
      range +
      '<text class="vc-try" x="240" y="176" text-anchor="middle" font-family="monospace" font-size="13" fill="rgba(255,255,255,.55)" letter-spacing="1">0x<tspan class="vc-k">' + hexs(18) + '</tspan></text>' +
      '<g class="vc-lens" transform="translate(240 130)">' +
        '<ellipse cx="6" cy="10" rx="34" ry="30" fill="url(#vc-shadow)"/>' +
        '<g clip-path="url(#vc-lens)"><rect x="-40" y="-40" width="80" height="80" fill="#062244"/><g class="vc-mag" transform="scale(1.8) translate(-240 -130)">' + range + '</g><rect x="-40" y="-40" width="80" height="80" fill="url(#vc-glass)"/></g>' +
        '<polygon points="' + hx(0, 0, lr) + '" fill="none" style="stroke:var(--accent)" stroke-width="3.2"/>' +
        '<polygon points="' + hx(0, 0, lr - 5) + '" fill="none" stroke="rgba(255,255,255,.22)" stroke-width="1"/>' +
        // the glass: a crescent along the upper left edges, a speck, a faint return light low right
        '<path d="M -20.5 -4 L -11.5 -19.2 L 7 -19.2" fill="none" stroke="url(#vc-shine)" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" filter="url(#vc-soft)"/>' +
        '<path d="M -17 -3 L -10 -15" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="1.2" stroke-linecap="round"/>' +
        '<circle cx="-14.5" cy="-12.5" r="1.9" fill="#fff" fill-opacity=".95"/><circle cx="-9" cy="-15" r=".9" fill="#fff" fill-opacity=".7"/>' +
        '<path d="M 18 6 L 11 17.5" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="2" stroke-linecap="round" filter="url(#vc-soft)"/>' +
        // the handle leaves from the lower right corner, along it
        '<g transform="translate(' + vx + ' ' + vy + ') rotate(60)"><rect x="-1" y="-4" width="12" height="8" rx="2" fill="#b8650a"/><rect x="10" y="-6.5" width="34" height="13" rx="6.5" style="fill:var(--accent)"/><rect x="14" y="-6.5" width="3" height="13" fill="rgba(0,0,0,.18)"/><rect x="20" y="-6.5" width="3" height="13" fill="rgba(0,0,0,.18)"/><rect x="26" y="-6.5" width="3" height="13" fill="rgba(0,0,0,.18)"/></g>' +
      '</g></svg>';
    var pill = '<span class="vc-pill-wrap"><span class="vc-pill"><span class="o"><svg viewBox="0 0 13 15" aria-hidden="true"><path d="M0 0v15l13-7.5z"/></svg></span><span class="l">How it works</span><span class="d">2:18</span></span></span>';
    return art + pill;
  }

  // the cover's motion: the lens along the range, the powers in turn, the key being tried
  function animate(btn) {
    var lens = btn.querySelector('.vc-lens'), mag = btn.querySelector('.vc-mag'), e = btn.querySelector('.vc-e'), k = btn.querySelector('.vc-k'), key = btn.querySelector('.vc-key');
    var t0 = performance.now(), lastK = 0, ph = -1, phAt = 0, runAt = 0;
    // a key with 2^n keys before it: 2^n to 2^(n+1) - 1, floor(n / 4) + 1 hex digits
    function keyFor(n) { var lo = 1 << (n % 4); return (lo + Math.floor(Math.random() * lo)).toString(16) + hexs(Math.floor(n / 4)); }
    function dec(el, text, ms) { if (window.BB && BB.decode) BB.decode(el, text, ms); else el.textContent = text; }
    // stop a settling still under way on el (BB.decode's and digits' run counters) before writing it directly
    function halt(el) { el._bbDecode = (el._bbDecode || 0) + 1; el._dg = (el._dg || 0) + 1; }
    // the power settles as BB.decode does, digits only (a hex letter in 2^7c would read as nonsense)
    function digits(el, text, ms) {
      var t1 = performance.now(), run = (el._dg = (el._dg || 0) + 1);
      (function f(now) {
        if (el._dg !== run) return;
        var p = Math.min(1, (now - t1) / ms), fixed = Math.floor(p * text.length);
        el.textContent = text.split('').map(function (ch, q) { return q < fixed ? ch : String(Math.floor(Math.random() * 10)); }).join('');
        if (p < 1) requestAnimationFrame(f);
      })(t1);
    }
    var PH = [{ e: 71, ms: 2400 }, { e: 72, ms: 2400 }, { e: 73, ms: 2400 }, { run: true, ms: 2000 }, { xx: true, ms: 2800 }];
    // only while it can be seen: not scrolled away, not in a hidden tab (it costs nothing then)
    // and not while a GPU search runs on this page (common.js quiet(): a page that keeps drawing holds WebGPU back)
    var seen = true, on = false, io = null, root = document.documentElement, mo = null;
    function busy() { return root.classList.contains('bb-gpu-busy'); }
    function go() { if (!on && seen && !document.hidden && !btn.disabled && !reduce && !busy()) { on = true; requestAnimationFrame(frame); } }
    if (window.IntersectionObserver) (io = new IntersectionObserver(function (es) { seen = es[es.length - 1].isIntersecting; go(); })).observe(btn);
    document.addEventListener('visibilitychange', go);
    if (window.MutationObserver) (mo = new MutationObserver(go)).observe(root, { attributes: true, attributeFilter: ['class'] });
    // pressed, or the page left by an in-site move (nav.js 'bb:leave'): no more frames, no more watching
    function stop() { btn.disabled = true; if (io) io.disconnect(); if (mo) mo.disconnect(); document.removeEventListener('visibilitychange', go); }
    btn.addEventListener('click', stop);
    window.addEventListener('bb:leave', stop, { once: true });
    function frame(now) {
      if (btn.disabled || !seen || document.hidden || busy()) { on = false; return; }
      var t = (now - t0) / 1000, x = 240 + 158 * Math.sin(t * 0.55) * (0.85 + 0.15 * Math.sin(t * 1.3));
      lens.setAttribute('transform', 'translate(' + x.toFixed(1) + ' 130)');
      mag.setAttribute('transform', 'scale(1.8) translate(' + (-x).toFixed(1) + ' -130)');
      var cur = PH[ph];
      if (ph < 0 || now - phAt > cur.ms) {
        ph = (ph + 1) % PH.length; phAt = lastK = now; cur = PH[ph];
        btn.classList.toggle('vc-run', !!cur.run); btn.classList.toggle('vc-xx', !!cur.xx);
        if (cur.e) {
          // the key turns in its lock at each new power
          key.classList.remove('turn'); void key.getBoundingClientRect(); key.classList.add('turn');
          digits(e, String(cur.e), 420); dec(k, keyFor(cur.e), 520);
        } else { halt(e); halt(k); }
        if (cur.xx) { e.textContent = 'XX'; k.textContent = '??????????????????'; }
      }
      if (cur.run && now - runAt > 45) { runAt = now; e.textContent = String(10 + Math.floor(Math.random() * 90)); k.textContent = hexs(18); }
      else if (cur.e && now - lastK > 1600) { lastK = now; dec(k, keyFor(cur.e), 520); }
      requestAnimationFrame(frame);
    }
    go();
  }

  // ---------- pressed: the effect, the player ----------
  // cells fly in from everywhere and lock into a hexagon of 19 (the middle, a ring of 6, a ring of 12; flat-top cells
  // in axial coordinates), flash, and open on the player
  function cells(el) {
    var list = [], R = 2, cw = 30 * 0.75 + 2, ch = 26 + 2;
    for (var q = -R; q <= R; q++) for (var s = Math.max(-R, -q - R); s <= Math.min(R, -q + R); s++) list.push([q * cw, (s + q / 2) * ch, Math.max(Math.abs(q), Math.abs(s), Math.abs(-q - s))]);
    el.innerHTML = '<div class="cl">' + list.map(function (p, i) {
      var a = Math.random() * Math.PI * 2, far = 220 + Math.random() * 160;
      return '<i class="hx' + (p[2] === 0 ? ' c0' : '') + '" style="--x:' + p[0].toFixed(1) + 'px;--y:' + p[1].toFixed(1) + 'px;--fx:' + (Math.cos(a) * far).toFixed(0) + 'px;--fy:' + (Math.sin(a) * far).toFixed(0) + 'px;--fr:' + Math.round(Math.random() * 360 - 180) + 'deg;--d:' + (i * 0.025).toFixed(3) + 's;--o:' + (p[2] === 0 ? 1 : p[2] === 1 ? 0.8 : 0.55) + '"></i>';
    }).join('') + '</div>';
    setTimeout(function () { var cl = el.querySelector('.cl'); if (cl) cl.classList.add('flash'); }, 950);
  }
  var EFFECT_MS = 1150;

  var YT = 'https://www.youtube-nocookie.com';
  // YouTube shows its auto-generated captions by default to some viewers (it decides; logged out, a private window):
  // the captions module is unloaded through the player's API, a few times over the first seconds as it comes with
  // the video. The viewer can still turn them on with the player's CC button
  function captionsOff(f) {
    var send = function (msg) { try { f.contentWindow.postMessage(JSON.stringify(msg), YT); } catch (_) {} };
    send({ event: 'listening', id: 'bb-video', channel: 'widget' });
    var n = 0, t = setInterval(function () {
      send({ event: 'command', func: 'unloadModule', args: ['captions'] });
      if (++n >= 15 || !f.isConnected) clearInterval(t);
    }, 400);
  }
  function frameEl() {
    var f = document.createElement('iframe');
    // enablejsapi: only to turn YouTube's own captions off (captionsOff below); origin as the API asks
    f.src = YT + '/embed/' + VID + '?autoplay=1&rel=0&enablejsapi=1&origin=' + encodeURIComponent(location.origin);
    f.setAttribute('aria-label', TITLE); // not a title: tips.js turns every title into the site's tooltip
    f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen; web-share';
    f.referrerPolicy = 'strict-origin-when-cross-origin';
    return f;
  }

  function play(ev) {
    var cv = box.querySelector('.vid-cover');
    if (!cv || cv.disabled) return;
    // a press from the keyboard (no pointer: detail 0) moves the focus to the player once it shows
    var keys = ev && ev.detail === 0, f = null;
    cv.disabled = true;
    // with reduced motion the cover stays until the player shows (no effect to fill the wait); else it fades now
    if (!reduce) { cv.classList.add('leaving'); setTimeout(function () { cv.remove(); }, 450); }
    // hidden before the player exists: one put in first would show as an empty frame, then fade
    box.classList.add('play');
    var ready = false, ended = false, shown = false, late;
    function show() {
      if (!ready || !ended || shown) return;
      shown = true; clearTimeout(late);
      if (reduce) cv.remove();
      box.classList.remove('wait');
      box.classList.add('done');
      if (keys && f) f.focus();
      setTimeout(function () { var el = box.querySelector('.vid-intro'); if (el) el.remove(); box.classList.remove('play', 'done'); }, 1400);
    }
    // the player once the effect runs (two frames, then 300 ms): made at the same moment, its loading could hold the
    // page so long that the effect's start is missed; shown once loaded and given a moment to draw its picture
    function make() {
      f = frameEl();
      f.addEventListener('load', function () { captionsOff(f); setTimeout(function () { ready = true; show(); }, 400); });
      box.insertBefore(f, box.firstChild);
    }
    late = setTimeout(function () { ready = true; show(); }, 9000);
    if (reduce) make();
    else {
      var el = document.createElement('div');
      el.className = 'vid-intro';
      el.setAttribute('aria-hidden', 'true');
      box.appendChild(el);
      cells(el);
      requestAnimationFrame(function () { requestAnimationFrame(function () { setTimeout(make, 300); }); });
    }
    // the effect over: the player if it is ready, else a quiet wait (the middle cell breathes)
    setTimeout(function () { ended = true; if (!ready) box.classList.add('wait'); show(); }, reduce ? 0 : EFFECT_MS);
  }

  // the cover in place of the link to YouTube
  box.textContent = '';
  box.insertAdjacentHTML('beforeend', '<button class="vid-cover" type="button" aria-label="How it works (2:18): play the video, ' + TITLE.replace(/[&"<>]/g, '') + '">' + coverHtml() + '</button>');
  var btn = box.querySelector('.vid-cover');
  btn.addEventListener('click', play);
  animate(btn);
})();
