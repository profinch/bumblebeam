# BumbleBeam · UI · charts

Charts are their own part of the library: every site draws some, and they differ in kind more
than in look. One look (colours from `../tokens.css`, styles in `../components.css`), several kinds.

## Kinds

| Kind | Where today | In the library |
|---|---|---|
| Sparkline: a trend in a table cell, no axes | pool (miners), desktop miner, 3BMiner | `BBCharts.spark(values, {color})` |
| Time series, one line with area: right axis, current value pill, peak, crosshair | pool (hashrate), 3BMiner (hashrate) | `BBCharts.line(points, {label, peak})` |
| Time series, many lines: legend, an optional min–max band | thermo (temperatures, fans) | `BBCharts.line([{name, points, band}], {now: false, zero: false})` |
| Time series as a window over more history: drag back in time, "now" returns | showcase | `BBCharts.line(series, {window, end, onView})` |
| Shares: donut with legend rows | pool and explorer (blocks per pool) | `BBCharts.donut(items, {total, sub})` |
| Bars over time (block times) | pool | not yet: next |
| Candles + volume + MA/EMA/RSI, pan and zoom on canvas | DEX terminal: BeeChart, TypeScript, private repo `beam/dex/web/src/chart` | stays BeeChart; it takes its colours from `BBCharts.theme()`. It moves here when the DEX goes public |

`charts.js` is a classic script setting `window.BBCharts`; each function returns an SVG/HTML
string for `innerHTML`, which is how the sites build their views already. One document listener
drives the crosshair of every chart on the page, so redrawing a view needs no re-binding.

## Colours

| Token | Use |
|---|---|
| `--chart-main` (= the chain's accent) | the single series of a one-line chart |
| `--chart-1` … `--chart-6` | series in order (thermo's hues, checked on the dark surfaces) |
| `--chart-up`, `--chart-down` | candles and deltas; turquoise and red on every chain |
| `--chart-grid`, `--chart-text`, `--chart-cross`, `--chart-label-bg`, `--chart-label-text` | grid, labels, crosshair, its pills |

Colours are written as `style="stroke:var(...)"`, so switching `data-chain` recolours a drawn
chart. Known: on the Bitcoin accent `--chart-3` (`#cc7a24`) is close to the orange accent; a
Bitcoin page that draws the accent next to series should start its series at `--chart-1` and skip
`--chart-3`, or pass its own colours.

## API

```js
BBCharts.spark([[t, v], ...] or [v, ...], { color })
BBCharts.line(points or series, {
  label: (v) => '1.23k',   // axis and pill text (default BBCharts.compact)
  title: 'Hashrate',       // for screen readers
  now: true,               // the first series' last value: dotted guide + pill
  peak: false,             // mark the highest point
  zero: undefined,         // y from 0 (default: when all values >= 0)
  narrow: undefined,       // phone layout (default: viewport <= 700px)
  xLabel: undefined,       // t -> text for the time axis and the crosshair (default: clock time)
  marks: [],               // [[t, label], ...]: dotted vertical lines, the label at the top
  labelChars: undefined,   // the right column at least this wide (a live chart that must not shift)
  width: undefined, height: undefined, empty: 'No data yet',
  utc: false,              // times in UTC (axis, crosshair) instead of local
  timeTicks: undefined,    // 'round': ticks on round times (10 s, 1 min, 15 min, 1 h, a day...), one every ~60 px;
                           // 'even': the span in 6 parts (the default without a window, 'round' with one)
  // a series may be {step: true}: its value holds until the next point (an oracle's price), drawn as steps
  // opt-in, a window over more history (a price chart's 15 min): without `window` nothing below changes the chart
  window: undefined,       // seconds in view out of all the points given. Move: drag, a sideways wheel or shift +
                           // wheel, arrow keys, Home / End. Zoom: the wheel (at the pointer), two fingers, + / -.
                           // Double-click or its "now" pill: back to the newest point (and to `home`)
  end: undefined,          // the view's right edge (default: the newest point + ahead = live, follows new points;
                           // it may run up to half a window past the newest point, empty space on the right)
  ahead: 0,                // a live view's space past the newest point (seconds)
  yOff: 0,                 // the price axis moved up / down by this share of its automatic height
  yScale: 1,               // its height times this: < 1 stretched, > 1 squeezed (dragging the price axis);
                           // the move is held so the line stays in view. The D button under the price axis (or a
                           // double-click on it) sets both back. Dragging the time axis stretches / squeezes the window
  home: undefined,         // the window double-click / "now" returns to (default: keep the zoom)
  minWindow: undefined, maxWindow: undefined,   // the zoom's limits (default: ~12 points of the densest line / all the points)
  onView: undefined,       // (start, end, live, min, max, yOff, yScale) on every move or zoom: keep end (or end - max
                           // when live), end - start, yOff and yScale for the next redraw, load points older than `min` as `start` nears it
})
BBCharts.busy()            // true while a windowed chart is dragged or pinched (skip a live redraw then)
BBCharts.donut([{ name, value, color }], { total, sub, label, title })
BBCharts.frame(text, { labelChars, narrow, height }) // an empty line() of the same box, before its data comes
BBCharts.theme()           // resolved colours for canvas charts (BeeChart's ChartTheme)
```
