/* BumbleBeam charts: SVG time-series, sparklines and donuts for every site, no dependencies.
   A classic script (works from file://, in the ESP32 firmware page, the MV3 extension and Chromium 83):
   it sets window.BBCharts. Each chart function returns an SVG/HTML string, so a page can put it in
   with innerHTML the way the pool, thermo and 3BMiner already build their views.

   Colours are CSS tokens (ui/tokens.css: --chart-1..6, --chart-main = the chain's accent), set as
   style="stroke:var(...)", so switching <html data-chain> recolours charts without a redraw.
   A series may also bring its own colour (any CSS colour, or a var(...)).

   Kinds (README.md has the map of which site uses which):
     BBCharts.spark(values, {color})                    inline trend, 90x22, no axes
     BBCharts.line(series, opts)                        time series: one or many lines, area fill,
                                                        right axis, now-pill, peak, band, crosshair;
                                                        opt-in: a window over more history, dragged back
     BBCharts.donut(items, {total, sub})                shares with a legend (blocks per pool)
   Candles (OHLC + volume + indicators) are the DEX terminal's BeeChart (canvas); BBCharts.theme()
   gives it the same colours. */
(function () {
  'use strict';

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var SERIES_VARS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];
  var CHAR_W = 6.2; // px per character of the 9.5px mono labels, for pill widths

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function f1(n) { return (Math.round(n * 10) / 10).toString(); }

  /** Short numbers for axes: 1.23k, 4.5M. */
  function compact(v) {
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'G';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(a >= 1e4 ? 1 : 2) + 'k';
    if (a === 0) return '0';
    return v.toFixed(a < 10 ? 1 : 0);
  }

  /** A tick step of 1, 2 or 5 times a power of ten, about `count` ticks over `span`. */
  function niceStep(span, count) {
    var raw = span / Math.max(1, count), p = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }

  /** Time label for a tick, by how long the chart spans (seconds). */
  function timeLabel(t, span, perTick) {
    var d = new Date(t * 1000), hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (span <= 36 * 3600) return hm;
    return MONTHS[d.getMonth()] + ' ' + d.getDate() + (perTick < 2 * 86400 ? ' ' + pad2(d.getHours()) + ':00' : '');
  }
  function secLabel(t) { var d = new Date(t * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); }   // a zoomed-in window
  function fullTime(t) {
    var d = new Date(t * 1000);
    return MONTHS[d.getMonth()] + ' ' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** The chart colours resolved from the tokens, for canvas charts (BeeChart's ChartTheme). */
  function theme(el) {
    var cs = getComputedStyle(el || document.documentElement), v = function (n) { return cs.getPropertyValue(n).trim(); };
    return {
      text: v('--chart-text'), textDim: v('--muted2'), grid: v('--chart-grid'), border: v('--border'),
      up: v('--chart-up'), down: v('--chart-down'), crosshair: v('--chart-cross'),
      labelBg: v('--chart-label-bg'), labelText: v('--chart-label-text'), accent: v('--accent'),
      series: [1, 2, 3, 4, 5, 6].map(function (i) { return v('--chart-' + i); }),
      font: '11px ' + v('--font-mono'),
    };
  }

  // ---------------------------------------------------------------- spark
  function spark(values, opts) {
    opts = opts || {};
    var vs = (values || []).map(function (p) { return Array.isArray(p) ? p[1] : p; }).filter(function (v) { return isFinite(v); });
    if (vs.length < 2) return '';
    var min = Math.min.apply(null, vs), max = Math.max.apply(null, vs), span = max - min || 1;
    var pts = vs.map(function (v, i) { return f1((i / (vs.length - 1)) * 90) + ',' + f1(20 - ((v - min) / span) * 18); }).join(' ');
    return '<svg class="spark" viewBox="0 0 90 22" preserveAspectRatio="none" aria-hidden="true"><polyline points="' + pts +
      '" fill="none" style="stroke:' + (opts.color || 'var(--chart-main)') + '" stroke-width="1.2" vector-effect="non-scaling-stroke"/></svg>';
  }

  // ---------------------------------------------------------------- frame
  // an empty line() of the same size before its data comes: the sides, the grid, a word in the middle (labelChars
  // as given to line(), so the plot does not move when the line replaces it)
  function frame(text, opts) {
    opts = opts || {};
    var narrow = opts.narrow != null ? opts.narrow : (window.matchMedia && matchMedia('(max-width: 700px)').matches);
    var W = narrow ? 380 : 1000, H = opts.height || (narrow ? 210 : 260), L = narrow ? 8 : 14, T = 16, B = 30;
    var R = Math.ceil(4 + (opts.labelChars || 5) * CHAR_W + 8 + 6), xt = narrow ? 3 : 6, g = '', i;
    for (i = 0; i < 5; i++) { var y = f1(T + i * (H - T - B) / 4); g += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '"/>'; }
    for (i = 0; i <= xt; i++) { var x = f1(L + i * (W - L - R) / xt); g += '<line class="grid" x1="' + x + '" x2="' + x + '" y1="' + T + '" y2="' + (H - B) + '"/>'; }
    return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">' + g + (text ? '<text x="' + f1((W - R + L) / 2) + '" y="' + f1((H - B + T) / 2 + 3) + '" text-anchor="middle">' + esc(text) + '</text>' : '') + '</svg>';
  }

  // ---------------------------------------------------------------- line
  var CHARTS = {};
  var seq = 0;

  /**
   * series: [[t, v], ...] for one line, or [{name, points: [[t, v]...], color, area, band: [[t, lo, hi]...]}, ...]
   * opts:   label(v) -> axis/pill text (default compact), title (aria), now (default true: the first
   *         series' last value as a dotted guide + pill), peak (mark the highest point), zero (y from 0;
   *         default when every value >= 0), narrow (phone layout; default from the viewport),
   *         height (px of the viewBox), empty (text when there is nothing to draw), xLabel (t -> the time
   *         axis' and the crosshair's text, for a t that is not a unix time, such as seconds into a run), marks
   *         ([[t, label], ...]: dotted vertical lines with a label at the top), labelChars (the right column at least this
   *         many characters wide, so a chart redrawn live keeps its plot in place)
   */
  function line(series, opts) {
    opts = opts || {};
    var raw = series;
    if (Array.isArray(series) && series.length && Array.isArray(series[0])) series = [{ points: series }];
    series = (series || []).map(function (s, i) {
      return { name: s.name || '', color: s.color || (i === 0 && series.length === 1 ? 'var(--chart-main)' : SERIES_VARS[i % SERIES_VARS.length]),
        area: s.area != null ? s.area : series.length === 1, band: s.band || null,
        points: (s.points || []).filter(function (p) { return isFinite(p[0]) && isFinite(p[1]); }) };
    }).filter(function (s) { return s.points.length >= 2; });
    if (!series.length) return '<div class="empty">' + esc(opts.empty || 'No data yet') + '</div>';
    var pan = viewOf(series, opts, raw);       // opts.window (opt-in): a window over the points, see pan below
    if (pan) series = series.map(function (s) { return clipTo(s, pan.start, pan.end); }).filter(function (s) { return s.points.length >= 2; });
    if (!series.length) return '<div class="empty">' + esc(opts.empty || 'No data yet') + '</div>';

    var label = opts.label || compact;
    var narrow = opts.narrow != null ? opts.narrow : (window.matchMedia && matchMedia('(max-width: 700px)').matches);
    var W = narrow ? 380 : 1000, H = opts.height || (narrow ? 210 : 260), L = narrow ? 8 : 14, T = 16, B = 30;
    var t0 = Infinity, t1 = -Infinity, lo = Infinity, hi = -Infinity;
    series.forEach(function (s) {
      s.points.forEach(function (p) {
        t0 = Math.min(t0, p[0]); t1 = Math.max(t1, p[0]);
        if (pan && (p[0] < pan.start || p[0] > pan.end)) return;   // the point just outside an edge draws to it, does not set the scale
        lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]);
      });
      (s.band || []).forEach(function (b) { lo = Math.min(lo, b[1]); hi = Math.max(hi, b[2]); });
    });
    if (pan) { t0 = pan.start; t1 = pan.end; }
    if (!isFinite(lo)) { lo = hi = series[0].points[0][1]; }
    var zero = opts.zero != null ? opts.zero : lo >= 0;
    var yMin, yMax;
    if (zero) { yMin = Math.min(0, lo); yMax = (hi > 0 ? hi : 1) * 1.12; }
    else { var padY = (hi - lo || Math.abs(hi) || 1) * 0.08; yMin = lo - padY; yMax = hi + padY; }

    var main = series[0], lastP = main.points[main.points.length - 1];
    if (pan) for (var li = main.points.length - 1; li >= 0; li--) { if (main.points[li][0] <= pan.end) { lastP = main.points[li]; break; } }
    var last = lastP[1];
    var showNow = opts.now !== false;
    var pillText = label(last), pw = pillText.length * CHAR_W + 8;
    var widest = [yMin, yMax, last].map(function (v) { return label(v).length; }).reduce(function (a, b) { return Math.max(a, b); }, opts.labelChars || 5);  // labelChars: a fixed right column, so a live chart does not shift as its labels change
    var R = Math.ceil(4 + Math.max(pw, widest * CHAR_W + 8) + 6);
    var x = function (t) { return L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R); };
    var y = function (v) { return T + (1 - (v - yMin) / (yMax - yMin || 1)) * (H - T - B); };

    var g = '';
    var step = niceStep(yMax - yMin, narrow ? 4 : 5);
    for (var v = Math.ceil(yMin / step) * step; v <= yMax + 1e-9; v += step) {
      var yy = f1(y(v));
      g += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '"/><text x="' + (W - R + 10) + '" y="' + f1(+yy + 4) + '">' + esc(label(v)) + '</text>';
    }
    var xTicks = narrow ? 3 : 6, span = t1 - t0;
    for (var i = 0; i <= xTicks; i++) {
      var t = t0 + (span / xTicks) * i, xx = f1(x(t));
      if (i > 0 && i < xTicks) g += '<line class="grid" x1="' + xx + '" x2="' + xx + '" y1="' + T + '" y2="' + (H - B) + '"/>';
      g += '<text x="' + xx + '" y="' + (H - 8) + '" text-anchor="' + (i === 0 ? 'start' : i === xTicks ? 'end' : 'middle') + '">' + esc(opts.xLabel ? opts.xLabel(t) : pan && span <= 900 ? secLabel(t) : timeLabel(t, span, span / xTicks)) + '</text>';
    }
    g += '<line class="grid" x1="' + L + '" x2="' + L + '" y1="' + T + '" y2="' + (H - B) + '"/><line class="grid" x1="' + (W - R) + '" x2="' + (W - R) + '" y1="' + T + '" y2="' + (H - B) + '"/>';

    var id = 'bbc' + (++seq), defs = '', body = '';
    if (pan) { defs += '<clipPath id="' + id + 'c"><rect x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '"/></clipPath>'; body += '<g clip-path="url(#' + id + 'c)">'; }
    series.forEach(function (s, si) {
      var d = s.points.map(function (p) { return f1(x(p[0])) + ',' + f1(y(p[1])); }).join(' L');
      if (s.band && s.band.length > 1) {
        var up = s.band.map(function (b) { return f1(x(b[0])) + ',' + f1(y(b[2])); }).join(' L');
        var dn = s.band.slice().reverse().map(function (b) { return f1(x(b[0])) + ',' + f1(y(b[1])); }).join(' L');
        body += '<path class="band" d="M' + up + ' L' + dn + ' Z" style="fill:' + s.color + '"/>';
      }
      if (s.area) {
        defs += '<linearGradient id="' + id + 'a' + si + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:' + s.color + '" stop-opacity="0.55"/><stop offset="1" style="stop-color:' + s.color + '" stop-opacity="0"/></linearGradient>';
        var base = f1(y(Math.max(yMin, 0)));
        body += '<path d="M' + d + ' L' + f1(x(s.points[s.points.length - 1][0])) + ',' + base + ' L' + f1(x(s.points[0][0])) + ',' + base + ' Z" fill="url(#' + id + 'a' + si + ')"/>';
      }
      body += '<path d="M' + d + '" fill="none" style="stroke:' + s.color + '" stroke-width="1.5" vector-effect="non-scaling-stroke"/>';
    });
    if (pan) body += '</g>';
    // marks: [[t, label], ...] a dotted vertical line at each t, its label at the top (a run's parts, an event)
    // labels never overlap: from the newest (rightmost) back, a label is drawn only where it clears the one after it
    // (and the peak's text, when the peak is near the top). markVertical: a label stands up, bottom to top above the
    // time axis, in the middle of its span (its mark to the next: a run's part, such as a piece), only where it fits. Lines closer than 4 units are thinned
    // too, so a fast run (a piece every few seconds) does not turn into a solid hatch.
    var marks = (opts.marks || []).filter(function (m) { return m[0] >= t0 && m[0] < t1; }).sort(function (a, b) { return a[0] - b[0]; });
    var vert = !!opts.markVertical, nextLeft = W - R, lastLine = Infinity, peakTop = null, every = 1, minLine = 4;
    // spans too narrow for a label each (a fast card, a phone): only round numbers get one (every 5th, 10th, 20th...)
    // and the lines thin out more, so the run's rhythm stays readable
    if (vert && marks.length > 1) {
      var avg = (+f1(x(marks[marks.length - 1][0])) - +f1(x(marks[0][0]))) / (marks.length - 1);
      if (avg < 14) { [5, 10, 20, 25, 50, 100, 200, 500, 1000, 2000, 5000].some(function (k) { every = k; return avg * k >= 18; }); minLine = 8; }
    }
    if (!vert && opts.peak && main.points.length) {
      var pk = -Infinity; main.points.forEach(function (p) { pk = Math.max(pk, p[1]); });
      if (y(pk) - 6 < T + 22) peakTop = W - R - 4 - (('max ' + label(pk)).length * CHAR_W) - 8;
    }
    for (var mi = marks.length - 1; mi >= 0; mi--) {
      var m = marks[mi], mx = +f1(x(m[0])), show = false, lx = 0;
      if (m[1]) {
        if (vert) {
          // in the middle of its piece: from this mark to the next (the last: to the right edge), if the piece is wide
          // enough to hold it and it clears the label after it
          var nx = mi + 1 < marks.length ? +f1(x(marks[mi + 1][0])) : W - R, mid = (mx + nx) / 2, num = /\d+/.exec(m[1]);
          var fits = nx - mx >= 14 || (every > 1 && !!num && +num[0] % every === 0);
          if (fits && mid + 6 <= nextLeft) { show = true; nextLeft = mid - 6; lx = mid; }
        }
        else {
          // right of its line; where that does not fit (the newest mark, near the right edge), left of it
          var lw = String(m[1]).length * CHAR_W + 5;
          if (mx + 5 + lw + 6 <= nextLeft && !(peakTop !== null && mx + 5 + lw > peakTop)) { show = true; nextLeft = mx; }
          else if (mx - 5 - lw >= L && mx - 5 + 6 <= nextLeft && !(peakTop !== null && mx - 5 > peakTop)) { show = true; lx = -1; nextLeft = mx - 5 - lw; }
        }
      }
      if (!show && lastLine - mx < minLine) continue;
      lastLine = mx;
      body += '<line class="now" x1="' + mx + '" x2="' + mx + '" y1="' + T + '" y2="' + (H - B) + '" vector-effect="non-scaling-stroke"/>';
      if (show) body += vert
        ? '<text class="peak-text" x="' + f1(lx + 3.5) + '" y="' + (H - B - 6) + '" transform="rotate(-90 ' + f1(lx + 3.5) + ' ' + (H - B - 6) + ')">' + esc(m[1]) + '</text>'
        : lx < 0 ? '<text class="peak-text" x="' + f1(mx - 5) + '" y="' + (T + 10) + '" text-anchor="end">' + esc(m[1]) + '</text>'
        : '<text class="peak-text" x="' + f1(mx + 5) + '" y="' + (T + 10) + '">' + esc(m[1]) + '</text>';
    }
    if (opts.peak) {
      var top = -Infinity; main.points.forEach(function (p) { top = Math.max(top, p[1]); });
      var py = y(top), ty = py - 6 < T + 8 ? py + 13 : py - 6;
      body += '<line class="now" x1="' + L + '" x2="' + (W - R) + '" y1="' + f1(py) + '" y2="' + f1(py) + '" vector-effect="non-scaling-stroke"/>' +
        '<text class="peak-text" x="' + (W - R - 4) + '" y="' + f1(ty) + '" text-anchor="end">max ' + esc(label(top)) + '</text>';
    }
    if (showNow) {
      var ly = Math.max(T + 9, Math.min(H - B - 9, y(last)));
      body += '<line class="now" x1="' + L + '" x2="' + (W - R) + '" y1="' + f1(y(last)) + '" y2="' + f1(y(last)) + '" style="stroke:' + main.color + '" vector-effect="non-scaling-stroke"/>' +
        '<rect x="' + (W - R + 4) + '" y="' + f1(ly - 9) + '" width="' + Math.round(pw) + '" height="18" rx="3" style="fill:' + main.color + '"/>' +
        '<text class="pill-text" x="' + f1(W - R + 4 + pw / 2) + '" y="' + f1(ly + 4) + '" text-anchor="middle">' + esc(pillText) + '</text>';
    }
    if (pan && !pan.live) body += '<g class="bb-live" role="button" aria-label="Back to now"><rect x="' + (W - R - 70) + '" y="' + (T + 4) + '" width="64" height="18" rx="3"/><text x="' + (W - R - 38) + '" y="' + (T + 16.5) + '" text-anchor="middle">now \u25B8</text></g>';
    var dots = series.map(function (s) { return '<circle class="dot" r="3.5" style="fill:' + s.color + '"/>'; }).join('');
    body += '<g class="hover" visibility="hidden"><line class="cross vx" y1="' + T + '" y2="' + (H - B) + '"/><line class="cross hy" x1="' + L + '" x2="' + (W - R) + '"/>' + dots +
      '<rect class="hv-pill hv-pv" height="18" rx="3"/><text class="hv-text hv-v" text-anchor="middle"></text>' +
      '<rect class="hv-pill hv-pt" height="18" rx="3"/><text class="hv-text hv-t" text-anchor="middle"></text></g>';

    // drop the records of charts no longer in the page, then keep this one's points for the crosshair
    Object.keys(CHARTS).forEach(function (k) { if (!document.querySelector('svg[data-bbc="' + k + '"]')) delete CHARTS[k]; });
    CHARTS[id] = { W: W, H: H, L: L, R: R, T: T, B: B, label: label, xLabel: opts.xLabel, pan: pan, series: series.map(function (s) {
      return { name: s.name, pts: s.points.map(function (p) { return [x(p[0]), y(p[1]), p[0], p[1]]; }) };
    }) };
    var aria = (opts.title || 'Chart') + (showNow ? ': now ' + pillText : '') + (pan ? ' (drag, or arrow keys, to move back in time)' : '');
    return '<svg class="chart' + (pan ? ' pan' + (pan.live ? '' : ' back') : '') + '" data-bbc="' + id + '"' + (pan ? ' tabindex="0"' : '') + ' viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(aria) + '"><defs>' + defs + '</defs>' + g + body + '</svg>';
  }

  function nearest(pts, px) {
    var lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (pts[mid][0] < px) lo = mid; else hi = mid; }
    return px - pts[lo][0] < pts[hi][0] - px ? pts[lo] : pts[hi];
  }
  function set(el, a) { for (var k in a) el.setAttribute(k, typeof a[k] === 'number' ? a[k].toFixed(1) : a[k]); }

  /** The crosshair: every series' point at the pointer's time, the value of the line nearest the
      pointer on the axis, the time under the chart. One listener for every chart on the page. */
  function hover(e) {
    var svg = e.target.closest && e.target.closest('svg.chart[data-bbc]');
    var c = svg && CHARTS[svg.getAttribute('data-bbc')];
    if (!c || (e.type === 'pointerleave' && e.target !== svg)) return;
    var g = svg.querySelector('.hover'), m = svg.getScreenCTM();
    if (!g || !m) return;
    var px = (e.clientX - m.e) / m.a, py = (e.clientY - m.f) / m.d;
    if (e.type === 'pointerleave' || px < c.L || px > c.W - c.R || (drag && drag.moved) || pinch) { g.setAttribute('visibility', 'hidden'); return; }
    var hits = c.series.map(function (s) { return nearest(s.pts, px); });
    var best = 0;
    hits.forEach(function (h, i) { if (Math.abs(h[1] - py) < Math.abs(hits[best][1] - py)) best = i; });
    var h = hits[best], dots = g.querySelectorAll('.dot');
    hits.forEach(function (p, i) { set(dots[i], { cx: p[0], cy: p[1] }); });
    set(g.querySelector('.vx'), { x1: h[0], x2: h[0] });
    set(g.querySelector('.hy'), { y1: h[1], y2: h[1] });
    var name = c.series[best].name, vt = (c.series.length > 1 && name ? name + ' ' : '') + c.label(h[3]), tt = c.xLabel ? c.xLabel(h[2]) : fullTime(h[2]);
    var vw = vt.length * CHAR_W + 8, tw = tt.length * CHAR_W + 10, vy = Math.max(c.T + 9, Math.min(c.H - c.B - 9, h[1]));
    var vx = Math.min(c.W - c.R + 4, c.W - vw - 2);
    set(g.querySelector('.hv-pv'), { x: vx, y: vy - 9, width: vw });
    set(g.querySelector('.hv-v'), { x: vx + vw / 2, y: vy + 4 });
    g.querySelector('.hv-v').textContent = vt;
    var tx = Math.max(c.L + tw / 2, Math.min(c.W - c.R - tw / 2, h[0]));
    set(g.querySelector('.hv-pt'), { x: tx - tw / 2, y: c.H - 20.5, width: tw });
    set(g.querySelector('.hv-t'), { x: tx, y: c.H - 8 });
    g.querySelector('.hv-t').textContent = tt;
    g.setAttribute('visibility', 'visible');
  }
  ['pointermove', 'pointerdown'].forEach(function (ev) { document.addEventListener(ev, hover); });
  document.addEventListener('pointerleave', hover, true);

  // ---------------------------------------------------------------- window + pan + zoom (opt-in: opts.window)
  // opts.window: seconds in view, out of all the points given; opts.end: the view's right edge (default: the newest
  // point = live, following new points); opts.home: the window double-click / 'now' returns to (default: keep the
  // zoom); opts.minWindow / opts.maxWindow: the zoom's limits (default: about 12 points of the densest line / all
  // the points); opts.onView(start, end, live, min, max): called when the user moved or zoomed it, so the page can
  // keep the view across redraws (pass end and end - start back) and load older points before `min`.
  // Moves: drag, a sideways wheel or shift + wheel, arrow keys, Home / End. Zoom: the wheel (at the pointer), two
  // fingers (pinch), + / - keys. Without opts.window nothing here runs and the chart is drawn as before.
  function viewOf(series, opts, raw) {
    if (!(opts.window > 0)) return null;
    arm();
    var mn = Infinity, mx = -Infinity, n = 2;
    series.forEach(function (s) { mn = Math.min(mn, s.points[0][0]); mx = Math.max(mx, s.points[s.points.length - 1][0]); n = Math.max(n, s.points.length); });
    var maxW = opts.maxWindow > 0 ? opts.maxWindow : Math.max(opts.window, mx - mn);
    var minW = Math.min(maxW, opts.minWindow > 0 ? opts.minWindow : Math.max(1e-9, (mx - mn) / (n - 1) * 12));
    var win = Math.min(maxW, Math.max(minW, opts.window));
    var end = opts.end != null && isFinite(opts.end) ? Math.min(opts.end, mx) : mx;
    end = Math.max(end, Math.min(mx, mn + win));
    return { raw: raw, opts: opts, min: mn, max: mx, win: win, minW: minW, maxW: maxW, start: end - win, end: end, live: end >= mx - 1e-6 };
  }
  function clipTo(s, a, b) {
    var p = s.points, i = 0, j = p.length - 1;
    while (i < j && p[i + 1][0] <= a) i++;
    while (j > i && p[j - 1][0] >= b) j--;
    var out = {}; for (var k in s) out[k] = s[k];
    out.points = p.slice(i, j + 1);
    if (s.band) out.band = s.band.filter(function (q) { return q[0] >= a && q[0] <= b; });
    return out;
  }
  function withView(o, end, win) { var r = {}; for (var k in o) r[k] = o[k]; r.end = end; if (win) r.window = win; return r; }
  var drag = null, pinch = null, touches = {};
  function redraw(svg, c, end, win) {
    var box = document.createElement('div');
    box.innerHTML = line(c.pan.raw, withView(c.pan.opts, end, win));
    var n = box.firstChild, had = document.activeElement === svg, kb = svg.classList.contains('kb');
    if (!n || !svg.parentNode) return svg;
    svg.parentNode.replaceChild(n, svg);
    if (had && n.focus) { n.focus({ preventScroll: true }); if (kb) n.classList.add('kb'); }   // the keys keep working on the redrawn chart
    return n;
  }
  function home(svg, c) { return redraw(svg, c, c.pan.max, c.pan.opts.home > 0 ? c.pan.opts.home : c.pan.win); }
  // zoom by f (> 1: out) keeping the time at `frac` of the plot's width where it is; a live view stays live
  function zoom(svg, c, f, frac, base) {
    var p = base || c.pan, win = Math.min(p.maxW, Math.max(p.minW, p.win * f));
    if (Math.abs(win - c.pan.win) < 1e-9) return svg;
    var at = p.start + frac * p.win, end = p.live ? p.max : at + (1 - frac) * win;
    return redraw(svg, c, end, win);
  }
  function tell(svg) {                             // onView at once: a page redraw right after must already draw this view
    var c = svg && svg.getAttribute && CHARTS[svg.getAttribute('data-bbc')];
    if (!c || !c.pan || !c.pan.opts.onView) return;
    var v = c.pan;
    c.pan.opts.onView(v.start, v.end, v.live, v.min, v.max);
  }
  function chartAt(e) {
    var svg = e.target && e.target.closest && e.target.closest('svg.chart.pan[data-bbc]');
    var c = svg && CHARTS[svg.getAttribute('data-bbc')];
    return c && c.pan ? [svg, c] : null;
  }
  function perPx(svg, c) { var m = svg.getScreenCTM(); return m ? c.pan.win / ((c.W - c.L - c.R) * m.a) : 0; }
  function fracAt(svg, c, clientX) {
    var m = svg.getScreenCTM();
    return m ? Math.min(1, Math.max(0, ((clientX - m.e) / m.a - c.L) / (c.W - c.L - c.R))) : 1;
  }
  function svgOf(el) { var c = el && el.getAttribute && CHARTS[el.getAttribute('data-bbc')]; return c && c.pan ? c : null; }
  // the listeners come with the first windowed chart: a page without one gets none, in particular no non-passive
  // wheel listener that could slow its scrolling
  var armed = false;
  function arm() {
    if (armed) return;
    armed = true;
    document.addEventListener('pointerdown', function (e) {
      var h = chartAt(e);
      if (!h || e.button > 0) return;
      if (e.target.closest('.bb-live')) { tell(home(h[0], h[1])); e.preventDefault(); return; }
      if (e.pointerType !== 'mouse') touches[e.pointerId] = e.clientX + ',' + e.clientY;
      var ids = Object.keys(touches);
      if (ids.length >= 2) {                     // a second finger: pinch, from the view as it is now
        drag = null;
        var a = touches[ids[0]].split(','), b = touches[ids[1]].split(',');
        pinch = { svg: h[0], d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, base: h[1].pan, frac: fracAt(h[0], h[1], (+a[0] + +b[0]) / 2), raf: 0, f: 1 };
        return;
      }
      drag = { svg: h[0], x0: e.clientX, end0: h[1].pan.end, k: perPx(h[0], h[1]), end: h[1].pan.end, moved: false, raf: 0 };
    });
    document.addEventListener('pointermove', function (e) {
      if (touches[e.pointerId] != null) touches[e.pointerId] = e.clientX + ',' + e.clientY;
      if (pinch) {
        var ids = Object.keys(touches);
        if (ids.length < 2) return;
        var a = touches[ids[0]].split(','), b = touches[ids[1]].split(',');
        pinch.f = pinch.d0 / (Math.hypot(a[0] - b[0], a[1] - b[1]) || 1);       // fingers apart: a shorter window
        e.preventDefault();
        if (!pinch.raf) pinch.raf = requestAnimationFrame(function () {
          if (!pinch) return;
          pinch.raf = 0;
          var c = svgOf(pinch.svg);
          if (c) pinch.svg = zoom(pinch.svg, c, pinch.f, pinch.frac, pinch.base);
        });
        return;
      }
      if (!drag) return;
      var dx = e.clientX - drag.x0;
      if (!drag.moved && Math.abs(dx) < 4) return;
      if (!drag.moved) { drag.moved = true; drag.svg.classList.add('grabbing'); }
      e.preventDefault();
      drag.end = drag.end0 - dx * drag.k;
      if (!drag.raf) drag.raf = requestAnimationFrame(function () {
        if (!drag) return;
        drag.raf = 0;
        var c = svgOf(drag.svg);
        if (c) { drag.svg = redraw(drag.svg, c, drag.end); drag.svg.classList.add('grabbing'); }
      });
    }, { passive: false });
    function up(e) {
      delete touches[e.pointerId];
      if (pinch) {
        if (Object.keys(touches).length >= 2) return;
        var p = pinch; pinch = null;
        if (p.raf) cancelAnimationFrame(p.raf);
        var pc = svgOf(p.svg);
        if (pc) tell(zoom(p.svg, pc, p.f, p.frac, p.base));
        return;
      }
      if (!drag) return;
      var d = drag; drag = null;
      if (d.raf) cancelAnimationFrame(d.raf);
      if (!d.moved) return;
      var c = svgOf(d.svg);
      if (c) tell(redraw(d.svg, c, d.end));
    }
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    document.addEventListener('dblclick', function (e) { var h = chartAt(e); if (h) tell(home(h[0], h[1])); });
    // the wheel zooms at the pointer (a trackpad's pinch comes as ctrl + wheel); a sideways wheel or shift + wheel moves
    document.addEventListener('wheel', function (e) {
      var h = chartAt(e);
      if (!h) return;
      var px = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      e.preventDefault();
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
        var d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * px;
        tell(redraw(h[0], h[1], h[1].pan.end + d * perPx(h[0], h[1])));
        return;
      }
      var f = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * px * (e.ctrlKey ? 0.01 : 0.002))));
      tell(zoom(h[0], h[1], f, fracAt(h[0], h[1], e.clientX)));
    }, { passive: false });
    document.addEventListener('keydown', function (e) {
      var h = chartAt(e);
      if (!h) return;
      var c = h[1], p = c.pan, step = p.win / 10, n = null;
      h[0].classList.add('kb');                    // the focus ring only for the keyboard
      if (e.key === '+' || e.key === '=') n = zoom(h[0], c, 1 / 1.25, p.live ? 1 : 0.5);
      else if (e.key === '-' || e.key === '_') n = zoom(h[0], c, 1.25, p.live ? 1 : 0.5);
      else {
        var end = { ArrowLeft: p.end - step, ArrowRight: p.end + step, End: p.max, Home: p.min + p.win }[e.key];
        if (end == null) return;
        n = redraw(h[0], c, end);
      }
      e.preventDefault();
      tell(n);
    });
  }

  // ---------------------------------------------------------------- donut
  /** items: [{name, value, color}], colour by default from the series tokens. Returns the donut
      and its legend rows (.donut-wrap); hovering a row or a slice lights it. */
  function donut(items, opts) {
    opts = opts || {};
    items = (items || []).filter(function (it) { return it.value > 0; });
    var sum = items.reduce(function (a, it) { return a + it.value; }, 0);
    if (!sum) return '<div class="empty">' + esc(opts.empty || 'No data yet') + '</div>';
    var R = 80, r = 56, cx = 90, cy = 90, a = -Math.PI / 2, paths = '', rows = '';
    items.forEach(function (it, i) {
      var color = it.color || SERIES_VARS[i % SERIES_VARS.length], share = it.value / sum;
      var a2 = a + share * Math.PI * 2 - (items.length > 1 ? 0.012 : 0.0001), big = a2 - a > Math.PI ? 1 : 0;
      var p = function (rad, ang) { return f1(cx + rad * Math.cos(ang)) + ',' + f1(cy + rad * Math.sin(ang)); };
      paths += '<path data-i="' + i + '" d="M' + p(R, a) + ' A' + R + ',' + R + ' 0 ' + big + ' 1 ' + p(R, a2) + ' L' + p(r, a2) + ' A' + r + ',' + r + ' 0 ' + big + ' 0 ' + p(r, a) + ' Z" style="fill:' + color + '"><title>' + esc(it.name) + '</title></path>';
      rows += '<div class="legend-row" data-i="' + i + '"><i style="background:' + color + '"></i><b>' + esc(it.name) + '</b><span class="n">' + esc(opts.label ? opts.label(it.value) : it.value) + '</span><span class="p">' + (share * 100).toFixed(1) + '%</span></div>';
      a += share * Math.PI * 2;
    });
    var total = opts.total != null ? opts.total : (opts.label ? opts.label(sum) : sum);
    return '<div class="donut-wrap"><svg class="donut" viewBox="0 0 180 180" role="img" aria-label="' + esc(opts.title || 'Shares') + '">' + paths +
      '<text class="total" x="90" y="94" text-anchor="middle">' + esc(total) + '</text>' +
      (opts.sub ? '<text class="sub" x="90" y="114" text-anchor="middle">' + esc(String(opts.sub).toUpperCase()) + '</text>' : '') +
      '</svg><div class="legend-rows">' + rows + '</div></div>';
  }
  function donutHover(e) {
    var wrap = e.target.closest && e.target.closest('.donut-wrap');
    if (!wrap) return;
    var hit = e.type === 'pointerover' && e.target.closest('[data-i]'), i = hit ? hit.getAttribute('data-i') : null;
    wrap.classList.toggle('hovering', i != null);
    wrap.querySelectorAll('.donut path').forEach(function (p) { p.classList.toggle('on', p.getAttribute('data-i') === i); });
  }
  document.addEventListener('pointerover', donutHover);
  document.addEventListener('pointerout', donutHover);

  window.BBCharts = { spark: spark, line: line, donut: donut, theme: theme, compact: compact, niceStep: niceStep, frame: frame,
    busy: function () { return !!((drag && drag.moved) || pinch); } };
})();
