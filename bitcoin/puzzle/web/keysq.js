/* The key square (home page, /play): a key's 64 hex digits as 8 x 8 cells of 4 x 4 dots; puzzle n opens the last
   ceil(n/4) digits, the first of them limited to values with the top bit set. Drawn on a canvas in whole device
   pixels: CSS boxes of fractional size round unevenly at 125% or 150% scaling.
     var ks = BBKeySquare(box, head)   head (optional): kept as wide as the square
     ks.setN(n) -> the open digits [{ live: [16 booleans], vals: [values], cur, prev }]
     ks.show(vals, fade)   one value per open digit (or -1); fade: from the values shown before
     ks.setFound(bool), ks.destroy() */
(function () {
  'use strict';
  function rrect(x, X, Y, W, H, r) { if (!r) { x.beginPath(); x.rect(X, Y, W, H); return; } x.beginPath(); x.moveTo(X + r, Y); x.arcTo(X + W, Y, X + W, Y + H, r); x.arcTo(X + W, Y + H, X, Y + H, r); x.arcTo(X, Y + H, X, Y, r); x.arcTo(X, Y, X + W, Y, r); x.closePath(); }
  function KeySquare(box, head) {
    var keyCanvas = document.createElement('canvas'), keyGeo = null, keyDigits = [], keyFound = false, keyFx = null, keyRO = null;
    box.innerHTML = ''; box.appendChild(keyCanvas);
    function keyColors() {
      var cs = getComputedStyle(document.documentElement), rgb = keyFound ? '0, 246, 210' : (cs.getPropertyValue('--accent-rgb') || '247, 147, 26').trim();
      return { cell: 'rgba(255,255,255,0.05)', off: 'rgba(255,255,255,0.07)', zero: 'rgba(255,255,255,0.5)', live: 'rgba(' + rgb + ',0.28)', on: 'rgb(' + rgb + ')', glow: 'rgba(' + rgb + ',0.8)', rgb: rgb };
    }
    function keyLayout() {
      var dpr = window.devicePixelRatio || 1, w = Math.floor(Math.min(box.clientWidth || 300, 420) * dpr);
      var g = Math.max(1, Math.round(2 * dpr)), p = Math.max(1, Math.round(3 * dpr)), G = Math.max(2, Math.round(5 * dpr));
      var d = Math.max(2, Math.floor((w - 7 * G - 8 * (3 * g + 2 * p)) / 32)), cell = 4 * d + 3 * g + 2 * p, total = 8 * cell + 7 * G;
      keyGeo = { dpr: dpr, w: w, d: d, g: g, p: p, G: G, cell: cell, r: Math.max(1, Math.round(3 * dpr)), dr: Math.round(0.75 * dpr) };
      // and a CSS size the layout can hold exactly (it counts in 1/64 px), else the canvas is scaled by a hair
      var T = total;
      while (T < total + 64 && Math.abs(T * 64 / dpr - Math.round(T * 64 / dpr)) > 1e-6) T++;
      keyCanvas.width = T; keyCanvas.height = T;
      keyCanvas.style.width = (T / dpr) + 'px'; keyCanvas.style.height = (T / dpr) + 'px';
      // the speedometer's column lines up with the drawn size, not the box (puzzle.css, --key-sq); set on the whole
      // document only when it changes (every page's style is computed again)
      var css = (T / dpr) + 'px', root = document.documentElement.style;
      if (root.getPropertyValue('--key-sq') !== css) root.setProperty('--key-sq', css);
      if (head && head.style.maxWidth !== css) head.style.maxWidth = css;
      keyDraw();
      keySnap();
    }
    // a change of size (the box's or the page's): drawn again only when the square's own size or the pixel ratio
    // changed; else (the page grew below it, a line wrapped above it) only kept on whole device pixels
    function keyResized() {
      if (!keyGeo || keyGeo.dpr !== (window.devicePixelRatio || 1) || keyGeo.w !== Math.floor(Math.min(box.clientWidth || 300, 420) * keyGeo.dpr)) keyLayout();
      else keySnap();
    }
    // the canvas must start on a whole device pixel too, or the browser resamples it and the dots go uneven
    function keySnap() {
      if (!keyCanvas || !keyGeo) return;
      var dpr = keyGeo.dpr;
      keyCanvas.style.transform = '';
      var r = keyCanvas.getBoundingClientRect(), x = (r.left + window.scrollX) * dpr, y = (r.top + window.scrollY) * dpr;
      var fx = x - Math.round(x), fy = y - Math.round(y);
      if (fx || fy) keyCanvas.style.transform = 'translate(' + (-fx / dpr) + 'px,' + (-fy / dpr) + 'px)';
    }
    // t: 0..1 of the fade from the last value shown
    function keyDraw(t) {
      if (!keyCanvas || !keyGeo) return;
      var x = keyCanvas.getContext('2d'), k = keyGeo, c = keyColors(), known = 64 - keyDigits.length;
      if (t == null) t = 1;
      x.clearRect(0, 0, keyCanvas.width, keyCanvas.height);
      for (var i = 0; i < 64; i++) {
        var cx = (i % 8) * (k.cell + k.G), cy = Math.floor(i / 8) * (k.cell + k.G), dg = i >= known ? keyDigits[i - known] : null;
        x.fillStyle = c.cell; rrect(x, cx, cy, k.cell, k.cell, k.r); x.fill();
        for (var m = 0; m < 16; m++) {
          var dx = cx + k.p + (m % 4) * (k.d + k.g), dy = cy + k.p + Math.floor(m / 4) * (k.d + k.g), a = 0;
          if (dg && dg.live[m]) { a = m === dg.cur ? t : m === dg.prev ? 1 - t : 0; }
          x.shadowBlur = 0;
          x.fillStyle = dg ? (dg.live[m] ? c.live : c.off) : m === 0 ? c.zero : c.off; rrect(x, dx, dy, k.d, k.d, k.dr); x.fill();
          if (a > 0) {
            x.shadowColor = 'rgba(' + c.rgb + ',' + (0.8 * a).toFixed(3) + ')'; x.shadowBlur = 6 * k.dpr;
            x.fillStyle = 'rgba(' + c.rgb + ',' + a.toFixed(3) + ')'; rrect(x, dx, dy, k.d, k.d, k.dr); x.fill();
          }
        }
      }
      x.shadowBlur = 0;
    }
    if (window.ResizeObserver) { keyRO = new ResizeObserver(keyResized); keyRO.observe(box); keyRO.observe(document.body); }
    else window.addEventListener('resize', keyResized);
    return {
      setN: function (n) {
        var open = Math.ceil(n / 4), known = 64 - open, g = n % 4 || 4, lo = 1 << (g - 1), hi = (1 << g) - 1;
        keyFound = false; keyDigits = [];
        for (var i = known; i < 64; i++) {
          var live = [], vals = [];
          for (var m = 0; m < 16; m++) { live[m] = i > known || (m >= lo && m <= hi); if (live[m]) vals.push(m); }
          keyDigits.push({ live: live, vals: vals, cur: -1, prev: -1 });
        }
        keyLayout();
        return keyDigits;
      },
      show: function (vals, fade) {
        keyDigits.forEach(function (d, i) { d.prev = d.cur; d.cur = vals ? vals[i] : -1; });
        if (keyFx) cancelAnimationFrame(keyFx);
        if (!fade) return keyDraw(1);
        var t0 = performance.now();
        (function f() { var t = Math.min(1, (performance.now() - t0) / 450); keyDraw(t); if (t < 1) keyFx = requestAnimationFrame(f); })();
      },
      setFound: function (f) { keyFound = f; keyDraw(1); },
      destroy: function () { if (keyRO) keyRO.disconnect(); window.removeEventListener('resize', keyResized); if (keyFx) cancelAnimationFrame(keyFx); }
    };
  }
  window.BBKeySquare = KeySquare;
})();
