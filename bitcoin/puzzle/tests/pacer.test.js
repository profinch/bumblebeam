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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
