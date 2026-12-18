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
                                                        opt-in: a window to move and zoom (opts.window)
     BBCharts.donut(items, {total, sub})                shares with a legend (blocks per pool)
   Candles (OHLC + volume + indicators) are the DEX terminal's BeeChart (canvas); BBCharts.theme()
   gives it the same colours. */
(function () {
  'use strict';

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var SERIES_VARS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];
  var CHAR_W = 6.2; // px per character of the 9.5px mono labels, for pill widths
  var AXIS_CHAR_W = 5.8; // and of the 10px axis labels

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

  /** A time's parts, in local time or (utc) UTC. */
  function when(t, utc) {
    var d = new Date(t * 1000);
    return utc ? { mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds() }
      : { mo: d.getMonth(), d: d.getDate(), h: d.getHours(), m: d.getMinutes(), s: d.getSeconds() };
  }
  function hm(w, secs) { return pad2(w.h) + ':' + pad2(w.m) + (secs ? ':' + pad2(w.s) : ''); }
  function md(w) { return MONTHS[w.mo] + ' ' + w.d; }
  /** Time label for a tick, by how long the chart spans (seconds). */
  function timeLabel(t, span, perTick, utc) {
    var w = when(t, utc);
    if (span <= 36 * 3600) return hm(w);
    return md(w) + (perTick < 2 * 86400 ? ' ' + pad2(w.h) + ':00' : '');
  }
  function fullTime(t, utc) { var w = when(t, utc); return md(w) + ' ' + hm(w) + (utc ? ' UTC' : ''); }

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
  /** The box line() and frame() draw in: phone or desktop, opts.width / height. */
  function box(opts) {
    var narrow = opts.narrow != null ? opts.narrow : (window.matchMedia && matchMedia('(max-width: 700px)').matches);
    return { narrow: narrow, W: opts.width || (narrow ? 380 : 1000), H: opts.height || (narrow ? 210 : 260), L: narrow ? 8 : 14, T: 16, B: 30 };
  }
  function empty(opts) { return '<div class="empty">' + esc(opts.empty || 'No data yet') + '</div>'; }

  // an empty line() of the same size before its data comes: the sides, the grid, a word in the middle (labelChars
  // as given to line(), so the plot does not move when the line replaces it)
  function frame(text, opts) {
    opts = opts || {};
    var b = box(opts), W = b.W, H = b.H, L = b.L, T = b.T, B = b.B;
    var R = Math.ceil(4 + (opts.labelChars || 5) * CHAR_W + 8 + 6), xt = b.narrow ? 3 : 6, g = '', i;
    for (i = 0; i < 5; i++) { var y = f1(T + i * (H - T - B) / 4); g += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y + '" y2="' + y + '"/>'; }
    for (i = 0; i <= xt; i++) { var x = f1(L + i * (W - L - R) / xt); g += '<line class="grid" x1="' + x + '" x2="' + x + '" y1="' + T + '" y2="' + (H - B) + '"/>'; }
    return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">' + g + (text ? '<text x="' + f1((W - R + L) / 2) + '" y="' + f1((H - B + T) / 2 + 3) + '" text-anchor="middle">' + esc(text) + '</text>' : '') + '</svg>';
  }

  // ---------------------------------------------------------------- line
  var TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800, 2592000];
  /** Time ticks on round times (every 10 s, 1 min, 15 min, 1 h, a day...), one every ~60 px of plot (55 on a phone),
      each with its grid line; midnight shows the date. Local time unless utc. */
  function roundTicks(t0, t1, x, left, right, top, bottom, narrow, utc) {
    var maxN = Math.max(2, Math.floor((right - left) / (narrow ? 55 : 60))), st = TICK_STEPS[TICK_STEPS.length - 1];
    for (var i = 0; i < TICK_STEPS.length; i++) if ((t1 - t0) / TICK_STEPS[i] <= maxN) { st = TICK_STEPS[i]; break; }
    var off = utc ? 0 : -new Date(t1 * 1000).getTimezoneOffset() * 60, g = '';
    for (var t = Math.ceil((t0 + off) / st) * st - off; t <= t1; t += st) {
      var w = when(t, utc), xx = x(t), lab = st >= 86400 || (w.h === 0 && w.m === 0 && w.s === 0) ? md(w) : hm(w, st < 60);
      var half = lab.length * AXIS_CHAR_W / 2;
      g += '<line class="grid" x1="' + f1(xx) + '" x2="' + f1(xx) + '" y1="' + top + '" y2="' + bottom + '"/>';
      if (xx - half >= left && xx + half <= right) g += '<text x="' + f1(xx) + '" y="' + (bottom + 22) + '" text-anchor="middle">' + esc(lab) + '</text>';
    }
    return g;
  }
  /** A line far denser than the plot (more than 4 points a pixel column) drawn with the first, lowest, highest and
      last point of each column, in time order: the same picture, a fraction of the path. */
  function thin(pts, x) {
    var out = [], n = pts.length, i = 0;
    while (i < n) {
      var col = Math.floor(x(pts[i][0])), a = i, lo = i, hi = i;
      while (i + 1 < n && Math.floor(x(pts[i + 1][0])) === col) { i++; if (pts[i][1] < pts[lo][1]) lo = i; if (pts[i][1] > pts[hi][1]) hi = i; }
      var keep = [a, Math.min(lo, hi), Math.max(lo, hi), i];
      for (var k = 0; k < 4; k++) if (k === 0 || keep[k] !== keep[k - 1]) out.push(pts[keep[k]]);
      i++;
    }
    return out;
  }
  /** The index of the first [t, ...] at or after t (a binary search). */
  function from(arr, t) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (arr[mid][0] < t) lo = mid + 1; else hi = mid; }
    return lo;
  }
  /** [t, ...] rows within [a, b] and the one just outside each edge (the line runs to the edges). */
  function clip(arr, a, b) {
    return arr ? arr.slice(Math.max(0, from(arr, a) - 1), Math.min(arr.length, from(arr, b) + 1)) : arr;
  }
  /** A line's value at t: held from the point before (a step line) or between its two points; null where it has none. */
  function valueAt(s, t) {
    var p = s.points, i = from(p, t);
    if (i < p.length && p[i][0] === t) return p[i][1];
    if (i === 0) return null;
    if (i === p.length) return s.step ? p[i - 1][1] : null;
    return s.step ? p[i - 1][1] : p[i - 1][1] + (p[i][1] - p[i - 1][1]) * (t - p[i - 1][0]) / (p[i][0] - p[i - 1][0]);
  }
  /** The path of a line; a step line holds each value until the next point (an oracle moves only on its updates). */
  function pathOf(s, x, y) {
    return s.step ? s.points.map(function (p, i) { return (i ? f1(x(p[0])) + ',' + f1(y(s.points[i - 1][1])) + ' L' : '') + f1(x(p[0])) + ',' + f1(y(p[1])); }).join(' L')
      : s.points.map(function (p) { return f1(x(p[0])) + ',' + f1(y(p[1])); }).join(' L');
  }
  /** The series as given, checked once: [[t, v]...] or [{name, points, color, area, band, step}...]. */
  function prep(series) {
    if (Array.isArray(series) && series.length && Array.isArray(series[0])) series = [{ points: series }];
    return (series || []).map(function (s, i) {
      return { name: s.name || '', color: s.color || (i === 0 && series.length === 1 ? 'var(--chart-main)' : SERIES_VARS[i % SERIES_VARS.length]),
        area: s.area != null ? s.area : series.length === 1, band: s.band || null, step: !!s.step,
        points: (s.points || []).filter(function (p) { return isFinite(p[0]) && isFinite(p[1]); }) };
    }).filter(function (s) { return s.points.length >= 2; });
  }

  var CHARTS = {};
  var seq = 0;

  /**
   * series: [[t, v], ...] for one line, or [{name, points: [[t, v]...], color, area, band: [[t, lo, hi]...], step}, ...]
   *         (step: the value holds until the next point, drawn as steps)
   * opts:   label(v) -> axis/pill text (default compact), title (aria), now (default true: the first
   *         series' last value as a dotted guide + pill), peak (mark the highest point), zero (y from 0;
   *         default when every value >= 0), narrow (phone layout; default from the viewport),
   *         width / height (px of the viewBox), empty (text when there is nothing to draw), xLabel (t -> the time
   *         axis' and the crosshair's text, for a t that is not a unix time, such as seconds into a run), marks
   *         ([[t, label], ...]: dotted vertical lines with a label at the top), labelChars (the right column at least this
   *         many characters wide, so a chart redrawn live keeps its plot in place), utc (times in UTC), timeTicks
   *         ('round': ticks on round times, one every ~60 px; 'even': the span in 6 parts - the default without a window),
   *         window and its options: a window to move and zoom, see "window" below
   */
  function line(series, opts) { return draw(prep(series), opts || {}); }

  function draw(series, opts) {
    if (!series.length) return empty(opts);
    var pan = viewOf(series, opts), shown = series;
    if (pan) shown = series.map(function (s) {
      var o = {}; for (var k in s) o[k] = s[k];
      o.points = clip(s.points, pan.start, pan.end); o.band = clip(s.band, pan.start, pan.end);
      return o;
    }).filter(function (s) { return s.points.length >= 2; });
    if (!shown.length) return empty(opts);

    var label = opts.label || compact, bx = box(opts), narrow = bx.narrow;
    var W = bx.W, H = bx.H, L = bx.L, T = bx.T, B = bx.B;
    var t0 = Infinity, t1 = -Infinity, lo = Infinity, hi = -Infinity;
    var span1 = function (v) { if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } };
    if (pan) {
      // the view: its time span, the values the lines take inside it (and where they cross its edges)
      t0 = pan.start; t1 = pan.end;
      shown.forEach(function (s) {
        s.points.forEach(function (p) { if (p[0] >= t0 && p[0] <= t1) span1(p[1]); });
        span1(valueAt(s, t0)); span1(valueAt(s, t1));
        (s.band || []).forEach(function (b) { if (b[0] >= t0 && b[0] <= t1) { span1(b[1]); span1(b[2]); } });
      });
    }
    else shown.forEach(function (s) {
      s.points.forEach(function (p) { t0 = Math.min(t0, p[0]); t1 = Math.max(t1, p[0]); lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); });
      (s.band || []).forEach(function (b) { lo = Math.min(lo, b[1]); hi = Math.max(hi, b[2]); });
    });
    var zero = opts.zero != null ? opts.zero : lo >= 0;
    var yMin, yMax;
    if (zero) { yMin = Math.min(0, lo); yMax = (hi > 0 ? hi : 1) * 1.12; }
    else { var padY = (hi - lo || Math.abs(hi) || 1) * 0.08; yMin = lo - padY; yMax = hi + padY; }
    if (pan && (pan.yOff || pan.yScale !== 1)) {
      // the user's price axis: moved by yOff of the automatic height, stretched (yScale < 1) or squeezed around its middle
      var ah = yMax - yMin, mid = (yMin + yMax) / 2 + pan.yOff * ah, half = ah / 2 * pan.yScale;
      yMin = mid - half; yMax = mid + half;
    }

    var main = shown[0], last = main.points[main.points.length - 1][1];
    if (pan) { var lv = valueAt(main, Math.min(t1, main.points[main.points.length - 1][0])); if (lv != null) last = lv; }   // where the line meets the right edge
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
    if ((opts.timeTicks || (pan ? 'round' : 'even')) === 'round') g += roundTicks(t0, t1, x, L, W - R, T, H - B, narrow, opts.utc);
    else {
      var xTicks = narrow ? 3 : 6, span = t1 - t0;
      for (var i = 0; i <= xTicks; i++) {
        var t = t0 + (span / xTicks) * i, xx = f1(x(t));
        if (i > 0 && i < xTicks) g += '<line class="grid" x1="' + xx + '" x2="' + xx + '" y1="' + T + '" y2="' + (H - B) + '"/>';
        g += '<text x="' + xx + '" y="' + (H - 8) + '" text-anchor="' + (i === 0 ? 'start' : i === xTicks ? 'end' : 'middle') + '">' + esc(opts.xLabel ? opts.xLabel(t) : timeLabel(t, span, span / xTicks, opts.utc)) + '</text>';
      }
    }
    g += '<line class="grid" x1="' + L + '" x2="' + L + '" y1="' + T + '" y2="' + (H - B) + '"/><line class="grid" x1="' + (W - R) + '" x2="' + (W - R) + '" y1="' + T + '" y2="' + (H - B) + '"/>';

    var id = 'bbc' + (++seq), defs = '', body = '';
    if (pan) {
      defs += '<clipPath id="' + id + 'c"><rect x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '"/></clipPath>';
      body += '<g clip-path="url(#' + id + 'c)">';
      shown.forEach(function (s) { if (s.points.length > 4 * (W - L - R)) s.points = thin(s.points, x); });
    }
    shown.forEach(function (s, si) {
      var d = pathOf(s, x, y);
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
    if (pan) body += '<rect class="bb-yaxis" x="' + (W - R) + '" y="' + T + '" width="' + R + '" height="' + (H - T - B) + '"><title>drag to stretch or squeeze the price scale</title></rect>' +
      '<rect class="bb-xaxis" x="' + L + '" y="' + (H - B) + '" width="' + (W - L - R) + '" height="' + B + '"><title>drag to stretch or squeeze the time scale</title></rect>' +
      '<g class="bb-auto' + (pan.yOff || pan.yScale !== 1 ? ' on' : '') + '" role="button" aria-label="Price scale back to default"><title>price scale back to default</title>' +
      '<rect x="' + (W - R + 4) + '" y="' + (H - B + 6) + '" width="18" height="18" rx="3"/><text x="' + (W - R + 13) + '" y="' + (H - B + 18.5) + '" text-anchor="middle">D</text></g>';
    if (pan && !pan.live) body += '<g class="bb-live" role="button" aria-label="Back to now"><rect x="' + (W - R - 70) + '" y="' + (T + 4) + '" width="64" height="18" rx="3"/><text x="' + (W - R - 38) + '" y="' + (T + 16.5) + '" text-anchor="middle">now \u25B8</text></g>';
    var dots = shown.map(function (s) { return '<circle class="dot" r="3.5" style="fill:' + s.color + '"/>'; }).join('');
    body += '<g class="hover" visibility="hidden"><line class="cross vx" y1="' + T + '" y2="' + (H - B) + '"/><line class="cross hy" x1="' + L + '" x2="' + (W - R) + '"/>' + dots +
      '<rect class="hv-pill hv-pv" height="18" rx="3"/><text class="hv-text hv-v" text-anchor="middle"></text>' +
      '<rect class="hv-pill hv-pt" height="18" rx="3"/><text class="hv-text hv-t" text-anchor="middle"></text></g>';

    // drop the records of charts no longer in the page, then keep this one's points for the crosshair
    // (only records older than a few seconds: a page that builds several charts before it inserts them would otherwise
    //  lose the ones built a moment ago, not in the document yet)
    var now = Date.now();
    Object.keys(CHARTS).forEach(function (k) { if (now - CHARTS[k].at > 3000 && !document.querySelector('svg[data-bbc="' + k + '"]')) delete CHARTS[k]; });
    CHARTS[id] = { at: now, W: W, H: H, L: L, R: R, T: T, B: B, label: label, xLabel: opts.xLabel, utc: opts.utc, pan: pan, series: shown.map(function (s) {
      return { name: s.name, pts: s.points.map(function (p) { return [x(p[0]), y(p[1]), p[0], p[1]]; }) };
    }) };
    var aria = (opts.title || 'Chart') + (showNow ? ': now ' + pillText : '') + (pan ? ' (drag or arrow keys to move it, the wheel or + / - to zoom)' : '');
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
    var g = svg.querySelector('.hover');
    if (!g) return;
    if ((drag && drag.v) || pinch) { g.setAttribute('visibility', 'hidden'); return; }   // a gesture: no crosshair, no layout read
    var m = svg.getScreenCTM();
    if (!m) return;
    var px = (e.clientX - m.e) / m.a, py = (e.clientY - m.f) / m.d;
    if (e.type === 'pointerleave' || px < c.L || px > c.W - c.R) { g.setAttribute('visibility', 'hidden'); return; }
    var hits = c.series.map(function (s) { return nearest(s.pts, px); });
    var best = 0;
    hits.forEach(function (h, i) { if (Math.abs(h[1] - py) < Math.abs(hits[best][1] - py)) best = i; });
    var h = hits[best], dots = g.querySelectorAll('.dot');
    hits.forEach(function (p, i) { set(dots[i], { cx: p[0], cy: p[1] }); });
    set(g.querySelector('.vx'), { x1: h[0], x2: h[0] });
    set(g.querySelector('.hy'), { y1: h[1], y2: h[1] });
    var name = c.series[best].name, vt = (c.series.length > 1 && name ? name + ' ' : '') + c.label(h[3]), tt = c.xLabel ? c.xLabel(h[2]) : fullTime(h[2], c.utc);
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

  // ---------------------------------------------------------------- window: move, zoom (opt-in: opts.window)
  // opts.window: seconds in view, out of all the points given. opts.end: the view's right edge (default: the newest
  // point + opts.ahead = live, following new points; the edge may run up to half a window past the newest point, empty
  // space on the right as on a trading chart). opts.yOff: the price axis moved by this share of its automatic height;
  // opts.yScale: its height times this (< 1 stretched, > 1 squeezed); the move is held so that the line stays in view
  // (with yScale 1: at most 0.4). The axes are handles: drag the price axis up / down, the time axis sideways; the
  // D button (or a double-click on the price axis) puts the price axis back. opts.home: the window double-click / 'now' returns to (default:
  // keep the zoom). opts.minWindow / maxWindow: the zoom's limits (default ~12 points of the densest line / all of them).
  // opts.onView(start, end, live, min, max, yOff, yScale) on every move and zoom: the page keeps the view for its next
  // redraw (end, or the space ahead when live, end - start, yOff, yScale) and loads points older than `min` as `start` nears it.
  // Move: drag (sideways, and up / down with a mouse), a sideways wheel or shift + wheel, arrow keys, Home / End.
  // Zoom: the wheel at the pointer, two fingers, + / -. Without opts.window nothing here runs: the chart is drawn as
  // before and no listener is added.
  var AHEAD = 0.5, Y_SCALE = [0.05, 20];
  function viewOf(series, opts) {
    if (!(opts.window > 0)) return null;
    arm();
    var mn = Infinity, mx = -Infinity, n = 2;
    series.forEach(function (s) { mn = Math.min(mn, s.points[0][0]); mx = Math.max(mx, s.points[s.points.length - 1][0]); n = Math.max(n, s.points.length); });
    var maxW = opts.maxWindow > 0 ? opts.maxWindow : Math.max(opts.window, mx - mn);
    var minW = Math.min(maxW, opts.minWindow > 0 ? opts.minWindow : Math.max(1e-9, (mx - mn) / (n - 1) * 12));
    var win = Math.min(maxW, Math.max(minW, opts.window));
    var end = opts.end != null && isFinite(opts.end) ? opts.end : mx + Math.max(0, opts.ahead || 0);
    // the price axis: the line (half an automatic height each side of the middle) keeps 60 % of the view, or all of itself
    var ys = Math.max(Y_SCALE[0], Math.min(Y_SCALE[1], +opts.yScale || 1)), yLim = 0.5 + ys / 2 - 0.6 * Math.min(ys, 1);
    end = Math.max(Math.min(end, mx + win * AHEAD), Math.min(mx, mn + win));
    // the record keeps the checked series and the options: a move redraws from them, without checking the points again
    return { series: series, opts: opts, min: mn, max: mx, win: win, minW: minW, maxW: maxW, start: end - win, end: end,
      live: end >= mx - 1e-6, yScale: ys, yOff: Math.max(-yLim, Math.min(yLim, +opts.yOff || 0)) };
  }
  function svgOf(el) { var c = el && el.getAttribute && CHARTS[el.getAttribute('data-bbc')]; return c && c.pan ? c : null; }
  function chartAt(e) { var svg = e.target && e.target.closest && e.target.closest('svg.chart.pan[data-bbc]'); return svgOf(svg) ? svg : null; }
  // the chart again with the view changed ({end, window, yOff}); its old record goes, the keyboard keeps its focus
  function redraw(svg, v) {
    var c = svgOf(svg), o = {}, k;
    if (!c || !svg.parentNode) return svg;
    for (k in c.pan.opts) o[k] = c.pan.opts[k];
    for (k in v) o[k] = v[k];
    var holder = document.createElement('div');
    holder.innerHTML = draw(c.pan.series, o);
    var n = holder.firstChild, had = document.activeElement === svg;
    svg.parentNode.replaceChild(n, svg);
    delete CHARTS[svg.getAttribute('data-bbc')];
    if (had && n.focus) { n.focus({ preventScroll: true }); if (svg.classList.contains('kb')) n.classList.add('kb'); }
    return n;
  }
  function commit(svg, v) {                        // redraw, then tell the page at once (its own redraw must show this view)
    var n = redraw(svg, v), c = svgOf(n);
    if (c && c.pan.opts.onView) c.pan.opts.onView(c.pan.start, c.pan.end, c.pan.live, c.pan.min, c.pan.max, c.pan.yOff, c.pan.yScale);
    return n;
  }
  var Y_AUTO = { yOff: 0, yScale: 1 };
  function homeView(p) { return { end: p.max, window: p.opts.home > 0 ? p.opts.home : p.win, yOff: 0, yScale: 1 }; }
  // zoom by f (> 1: out) keeping the time at `frac` of the plot's width in place; a live view stays live, its space
  // ahead scaled with it
  function zoomView(p, f, frac) {
    var win = Math.min(p.maxW, Math.max(p.minW, p.win * f));
    return { window: win, end: p.live ? p.max + (p.end - p.max) * win / p.win : p.start + frac * p.win + (1 - frac) * win };
  }
  function plot(svg, c) {                          // the screen's px -> the view: seconds per px, axis share per px, x0
    var m = svg.getScreenCTM(), w = c.W - c.L - c.R;
    return m ? { kx: c.pan.win / (w * m.a), ky: 1 / ((c.H - c.T - c.B) * m.d), frac: function (cx) { return Math.min(1, Math.max(0, ((cx - m.e) / m.a - c.L) / w)); } }
      : { kx: 0, ky: 0, frac: function () { return 1; } };
  }
  // a gesture ({svg, v, raf}): its view drawn at most once a frame, the last one told to the page when it ends
  function schedule(o) {
    if (!o.raf) o.raf = requestAnimationFrame(function () {
      o.raf = 0;
      if (o.v) o.svg = redraw(o.svg, o.v);
      if (o.grab) o.svg.classList.add('grabbing');
    });
  }
  function finish(o) {
    if (o.raf) cancelAnimationFrame(o.raf);
    if (o.v) commit(o.svg, o.v);
  }
  var drag = null, pinch = null, wheel = null, touches = {};
  function spread(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1; }
  var armed = false;
  function arm() {
    if (armed) return;
    armed = true;
    document.addEventListener('pointerdown', function (e) {
      var svg = chartAt(e);
      if (!svg || e.button > 0) return;
      var c = svgOf(svg);
      if (e.target.closest('.bb-live')) { commit(svg, homeView(c.pan)); e.preventDefault(); return; }
      if (e.target.closest('.bb-auto')) { commit(svg, Y_AUTO); e.preventDefault(); return; }
      if (e.pointerType !== 'mouse') touches[e.pointerId] = [e.clientX, e.clientY];
      var ids = Object.keys(touches), k = plot(svg, c);
      if (ids.length >= 2) {                       // a second finger: pinch, from the view as it is now
        var a = touches[ids[0]], b = touches[ids[1]];
        drag = null;
        pinch = { svg: svg, base: c.pan, d0: spread(a, b), frac: k.frac((a[0] + b[0]) / 2), v: null, raf: 0 };
        return;
      }
      // up / down with a mouse only: on a touch screen a finger going up or down scrolls the page; on an axis: stretch it
      var on = e.target.closest('.bb-yaxis') ? 'y' : e.target.closest('.bb-xaxis') ? 'x' : '';
      if (on === 'y' && e.pointerType !== 'mouse') return;
      drag = { svg: svg, on: on, x0: e.clientX, y0: e.clientY, kx: k.kx, ky: e.pointerType === 'mouse' ? k.ky : 0, p: c.pan, v: null, raf: 0, grab: !on };
    });
    document.addEventListener('pointermove', function (e) {
      if (touches[e.pointerId]) touches[e.pointerId] = [e.clientX, e.clientY];
      if (pinch) {
        var ids = Object.keys(touches);
        if (ids.length < 2) return;
        e.preventDefault();
        pinch.v = zoomView(pinch.base, pinch.d0 / spread(touches[ids[0]], touches[ids[1]]), pinch.frac);   // apart: a shorter window
        schedule(pinch);
        return;
      }
      if (!drag) return;
      var dx = e.clientX - drag.x0, dy = drag.ky ? e.clientY - drag.y0 : 0;
      if (!drag.v && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      e.preventDefault();
      var p = drag.p;
      drag.v = drag.on === 'y' ? { yScale: p.yScale * Math.exp(dy * 0.006) }                // down: squeezed, up: stretched
        : drag.on === 'x' ? { window: p.win * Math.exp(-dx * 0.006), end: p.end }        // right: stretched, the right edge stays
        : { end: p.end - dx * drag.kx, yOff: p.yOff + dy * drag.ky * p.yScale };
      schedule(drag);
    }, { passive: false });
    function up(e) {
      delete touches[e.pointerId];
      if (pinch && Object.keys(touches).length < 2) { finish(pinch); pinch = null; }
      else if (drag) { finish(drag); drag = null; }
    }
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    document.addEventListener('dblclick', function (e) {
      var svg = chartAt(e);
      if (svg && !e.target.closest('.bb-auto')) commit(svg, e.target.closest('.bb-yaxis') ? Y_AUTO : homeView(svgOf(svg).pan));
    });
    // the wheel zooms at the pointer (a trackpad's pinch comes as ctrl + wheel), a sideways wheel or shift + wheel moves;
    // the events of a frame add up into one redraw
    document.addEventListener('wheel', function (e) {
      var svg = chartAt(e);
      if (!svg) return;
      e.preventDefault();
      var c = svgOf(svg), k = plot(svg, c), px = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      var side = Math.abs(e.deltaX) > Math.abs(e.deltaY), move = side || e.shiftKey;
      if (!wheel || wheel.svg !== svg) wheel = { svg: svg, dt: 0, f: 1, frac: 1, raf: 0 };
      if (move) wheel.dt += (side ? e.deltaX : e.deltaY) * px * k.kx;
      else { wheel.f *= Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * px * (e.ctrlKey ? 0.01 : 0.002)))); wheel.frac = k.frac(e.clientX); }
      var w = wheel;
      if (!w.raf) w.raf = requestAnimationFrame(function () {
        var p = (svgOf(w.svg) || {}).pan;
        if (p) {
          var v = zoomView(p, w.f, w.frac);
          v.end += w.dt;
          w.svg = commit(w.svg, v);
        }
        if (wheel === w) wheel = null;
      });
    }, { passive: false });
    var ZOOM_KEYS = { '+': 0.8, '=': 0.8, '-': 1.25, '_': 1.25 };
    document.addEventListener('keydown', function (e) {
      var svg = chartAt(e);
      if (!svg) return;
      var p = svgOf(svg).pan, step = p.win / 10;
      var v = ZOOM_KEYS[e.key] ? zoomView(p, ZOOM_KEYS[e.key], p.live ? 1 : 0.5) : {
        ArrowLeft: { end: p.end - step }, ArrowRight: { end: p.end + step }, Home: { end: p.min + p.win }, End: { end: p.max },
        ArrowUp: { yOff: p.yOff - 0.1 * p.yScale }, ArrowDown: { yOff: p.yOff + 0.1 * p.yScale } }[e.key];
      if (!v) return;
      e.preventDefault();
      svg.classList.add('kb');                     // the focus ring only for the keyboard
      commit(svg, v);
    });
  }

  // ---------------------------------------------------------------- donut
  /** items: [{name, value, color}], colour by default from the series tokens. Returns the donut
      and its legend rows (.donut-wrap); hovering a row or a slice lights it. */
  function donut(items, opts) {
    opts = opts || {};
    items = (items || []).filter(function (it) { return it.value > 0; });
    var sum = items.reduce(function (a, it) { return a + it.value; }, 0);
    if (!sum) return empty(opts);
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
    busy: function () { return !!((drag && drag.v) || pinch); } };
})();
