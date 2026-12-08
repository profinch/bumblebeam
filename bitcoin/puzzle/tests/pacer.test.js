// gpu.js's Pacer without a GPU. With one dispatch queued ahead, a late answer is followed by one 0.1 ms later: that
// must not read as a far faster card (a pace of 256 steps freezes every Chrome window for seconds). Headless runs
// draw no frames and never show it. Run: node bitcoin/puzzle/tests/pacer.test.js
'use strict';
globalThis.BBSecp = require('../web/engine/secp.js');
require('../web/engine/gpu.js');
const Pacer = globalThis.BBGpu.Pacer;
let failed = 0, passed = 0;
function ok(c, what) { if (c) { passed++; console.log('  ok   ' + what); } else { failed++; console.log('  FAIL ' + what); } }

// a card where one step takes `stepMs`; `times(i, steps)` gives the interval the page measured for dispatch i
// (the true time by default). Returns the steps the pace chose for each dispatch.
function run(p, n, stepMs, times) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const st = p.next(1 << 20);
    out.push(st);
    p.took(st, times ? times(i, st, st * stepMs) : st * stepMs);
  }
  return out;
}
const max = (a) => Math.max(...a);

console.log('honest answers');
let s = run(new Pacer(60, 0), 20, 10);
ok(s.slice(-5).every((x) => x === 6), 'a 10 ms step at a 60 ms target settles at 6 steps (' + s.join(' ') + ')');
s = run(new Pacer(16, 0), 20, 10);
ok(s.slice(-5).every((x) => x >= 1 && x <= 2), 'the same card at 16 ms: 1–2 steps (' + s.slice(-5).join(' ') + ')');
s = run(new Pacer(60, 0), 8, 0.5);
ok(s[1] >= 60 && s[7] >= 115, 'a fast card (0.5 ms a step) climbs at once from 1 step: ' + s.join(' '));
s = run(new Pacer(60, 10), 5, 10);
ok(s[0] === 6 && s.every((x) => x === 6), 'a step the engine measured before starts the pace there: ' + s.join(' '));

console.log('an answer late, the next one at once');
// every 7th answer 150 ms late, and the one after it 0.1 ms after that
s = run(new Pacer(60, 0), 60, 10, (i, st, real) => (i % 7 === 6 ? real + 150 : i % 7 === 0 && i ? 0.1 : real));
ok(max(s) <= 8, 'about the steps the card does in 60 ms, not hundreds (most ' + max(s) + ')');
ok(s.slice(-10).every((x) => x >= 3), 'and the pace comes back: ' + s.slice(-10).join(' '));
// one very late answer (a stall of 1.2 s), then several at once
s = run(new Pacer(60, 0), 30, 10, (i, st, real) => (i === 10 ? 1200 : i >= 11 && i <= 13 ? 0.1 : real));
ok(max(s) <= 8, 'a 1.2 s stall and three answers at once: at most ' + max(s) + ' steps');
// two answers in the same millisecond
s = run(new Pacer(60, 0), 20, 10, (i, st, real) => (i === 8 ? 0 : real));
ok(max(s) <= 8, 'an interval of 0: at most ' + max(s) + ' steps');

console.log('a really slower card is still followed');
const p = new Pacer(60, 0); run(p, 10, 10); const slow = run(p, 15, 40);
ok(slow.slice(-3).every((x) => x <= 2), 'the card slows to 40 ms a step: the pace goes down to ' + slow.slice(-3).join(' '));

// gpu.js's Governor (a lighter load): the working share it settles at, on model cards whose speed (a share of full)
// for a working share d is speed(d), as the page measures it over each window
console.log('the governor of a lighter load');
const Governor = globalThis.BBGpu.Governor;
function govern(want, speed, n) {
  const g = new Governor(want), got = [];
  for (let i = 0; i < (n || 25); i++) { const s = speed(g.duty); got.push(s); g.adjust(s); }
  return { g, got, last: got.slice(-5) };
}
const near = (a, x, tol) => a.every((v) => Math.abs(v - x) <= tol);
// the RTX 3090 measured (Chrome, Vulkan): any gap drops the clock, full speed only with no rest
const nvidia = (d) => (d >= 0.999 ? 1 : 0.53 * d);
let g = govern(0.5, nvidia);
ok(near(g.last, 0.5, 0.03), 'Eco on a card that drops its clock in any gap (an NVIDIA card as measured): about half the speed (' + g.last.map((v) => v.toFixed(2)).join(' ') + '), working ' + Math.round(100 * g.g.duty) + '% of the time');
ok(g.got[0] > 0.45 && g.got[0] < 0.55, 'and there from the first window: Eco starts at 95% work (' + g.got[0].toFixed(2) + ')');
g = govern(0.25, nvidia);
ok(near(g.last, 0.25, 0.02), 'Quiet on it: about a quarter (' + g.last.map((v) => v.toFixed(2)).join(' ') + ')');
g = govern(0.5, (d) => d);
ok(near(g.last, 0.5, 0.03), 'Eco on a card that keeps its clock: about half, working about half the time (' + g.last.map((v) => v.toFixed(2)).join(' ') + ', ' + Math.round(100 * g.g.duty) + '%)');
g = govern(0.25, (d) => d);
ok(near(g.last, 0.25, 0.02), 'Quiet on it: about a quarter (' + g.last.map((v) => v.toFixed(2)).join(' ') + ')');
g = govern(0.5, (d) => Math.min(1, d * (0.9 + 0.2 * Math.random())));
ok(near(g.last, 0.5, 0.12), 'a noisy card (each window ±10%): it stays near half (' + g.last.map((v) => v.toFixed(2)).join(' ') + ')');
g = govern(0.5, () => 0.05);
ok(g.g.duty <= 0.97 && g.g.duty >= 0.03, 'a card far slower than its full speed whatever it does (another program on it): the working share stays within 3%..97% (' + g.g.duty.toFixed(2) + ')');
g = new Governor(0.5); const d0 = g.duty; g.adjust(0); g.adjust(NaN); g.adjust(Infinity);
ok(g.duty === d0, 'a window with no speed (0, NaN, Infinity) changes nothing');
ok(new Governor(0.5, 0.71).duty === 0.71, 'a working share learnt in the last piece is the next one\'s start');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
