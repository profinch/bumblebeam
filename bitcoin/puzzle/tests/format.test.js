// The speed format of the pages (common.js P.rate) and the server's pages (render.js rate), and words(): the unit
// chosen after rounding, always two decimals (none for 0); both the same. Run: node bitcoin/puzzle/tests/format.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, done } = require('./engine.js');
const R = require('../web/render.js');

// common.js in a page-like sandbox (it only needs a document to listen on and window.BB.esc)
const doc = { addEventListener() {}, querySelectorAll: () => [], documentElement: { classList: { toggle() {}, contains: () => false } }, visibilityState: 'visible' };
const win = { BBSecp: {}, BB: { esc: (s) => String(s) }, document: doc };
win.window = win;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'common.js'), 'utf8'), Object.assign(win, { localStorage: { getItem: () => null, setItem() {} }, navigator: {} }));
const P = win.BBP;

console.log('the speed');
const cases = [[0, '0 keys/s'], [999.6e6, '999.60 Mkeys/s'], [999.996e6, '1.00 Gkeys/s'], [1e9, '1.00 Gkeys/s'], [1.649e9, '1.65 Gkeys/s'], [9.996e9, '10.00 Gkeys/s'],
  [12.34e9, '12.34 Gkeys/s'], [99.996e9, '100.00 Gkeys/s'], [123.4e9, '123.40 Gkeys/s'], [999.4e6, '999.40 Mkeys/s'], [16.5e6, '16.50 Mkeys/s'], [165e6, '165.00 Mkeys/s'],
  [2e8, '200.00 Mkeys/s'], [5e9, '5.00 Gkeys/s'], [999.999, '1.00 kkeys/s'], [1500, '1.50 kkeys/s'], [0.5, '0.50 keys/s'], [3.2e15, '3.20 Pkeys/s'], [3.2e18, '3200.00 Pkeys/s']];
for (const [x, want] of cases) {
  eq(R.rate(x), want, 'render.js: ' + x);
  eq(P.rate(x), want, 'common.js: ' + x);
}
eq(P.rate(1.649e9, ' ').trim(), '1.65 G', 'a chart label (unit given): 1.65 G');
eq(P.rate(165e6, ' ').trim(), '165.00 M', '... 165.00 M');
let same = true;
for (let e = -1; e < 17; e += 0.01) { const x = Math.pow(10, e); if (R.rate(x) !== P.rate(x) || R.C.rate(x) !== R.rate(x) || /\b1000\.00 /.test(R.rate(x)) || !/^\d{1,3}\.\d\d /.test(R.rate(x))) same = false; }
ok(same, 'from 0.1 to 10^17 keys/s: the two copies agree, and each has 1 to 3 digits and two decimals, none reads "1000.00 <unit>"');
console.log('words: the next word once rounded up to a thousand (never "1000 thousand")');
for (const [x, want] of [[999600, '1 million'], [999.96e6, '1 billion'], [999.4, '999'], [1234, '1.2 thousand'], [99.96e3, '100 thousand'], [5e18, '5 quintillion'], [0, '0']]) {
  eq(R.words(x), want, 'render.js: ' + x);
  eq(P.words(x), want, 'common.js: ' + x);
}
done();
