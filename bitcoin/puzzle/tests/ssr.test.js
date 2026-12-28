// The pages' numbers that hang on the puzzle the pool searches (render.js, written in by api/pages.js): what they are
// for other puzzles, and each page's own words in its marks and description (what nginx serves with the API down)
// are what render.js writes for #71, so a stub never drifts from the live text. Run: node bitcoin/puzzle/tests/ssr.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { eq, ok, done } = require('./engine.js');
const R = require('../web/render.js');
const K = require('../web/engine/claimkit.js');

const WEB = path.join(__dirname, '..', 'web');
const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');
// a page's marks: id -> [the stubs, one for each place]
function marks(html) {
  const out = {};
  for (const m of html.matchAll(/<!--ssr:([a-z0-9-]+)-->([\s\S]*?)<!--\/ssr-->/g)) (out[m[1]] = out[m[1]] || []).push(m[2]);
  return out;
}
const desc = (html) => (html.match(/<meta name="description" content="([^"]*)">/) || [])[1];
const ogDesc = (html) => (html.match(/<meta property="og:description" content="([^"]*)">/) || [])[1];
// /api/pool's split for puzzle n, as api/pool.js gives it
const pool = (n) => ({ puzzle: n, prize_btc: n / 10, finder_btc: K.finderSats(n) / 1e8, work_btc: K.workSats(n) / 1e8, work_top: K.TOP });

console.log('/rules: the split, the range and the years for the puzzle searched now and the next one');
{
  const v = R.rules(pool(71)), html = read('rules.html'), m = marks(html);
  eq(Object.keys(m).sort().join(' '), Object.keys(v.text).concat(Object.keys(v.html)).sort().join(' '), 'every mark of the page has its number, and every number a mark');
  for (const id of Object.keys(m)) ok(m[id].every((s) => s === (id in v.html ? v.html[id] : R.esc(v.text[id]))), 'rules.html: ' + id + ': the page\'s own words are #71\'s (' + m[id].join(' | ') + ')', v.text[id]);
  eq(desc(html), R.esc(v.head.description), 'rules.html: its description is #71\'s');
  eq(ogDesc(html), desc(html), '... its preview\'s too');
  ok(!/#\d/.test((html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/) || [])[1]), 'rules.html: its structured data names no puzzle');
  const t72 = R.rules(pool(72)).text;
  eq(t72['r-split'], '6 of 7.2 BTC on #72', '#72: the searchers\' part of its prize (not the next one\'s)');
  eq(t72['r-work'], '5 BTC on #72', '#72: the work part');
  eq(t72['r-n'] + ' ' + t72['r-keys'], '#72 2⁷¹', '#72: its number and keyspace');
  eq(t72['r-alone'] + ' / ' + t72['r-many'], 'around 20,000 years / 20 years', '#72: one RTX 3090 on the page and a thousand of them, for half the keyspace');
  const rg = R.rules(Object.assign(pool(71), { chunk_keys: 2 ** 33, ranges: { keys: 2 ** 45, total: 2 ** 25, opened: 64, done: 0 } })).html['r-ranges'];
  ok(v.html['r-ranges'] === '' && /^<p>.*a range is 4,096 pieces in a row, 2⁴⁵ keys.*<\/p>$/.test(rg), 'ranges: a paragraph only while the pool works by them', rg);
  const t80 = R.rules(pool(80)).text;
  eq(t80['r-split'] + ' / ' + t80['r-work'], '7 of 8 BTC on #80 / 6 BTC on #80', '#80: 7 of 8 BTC, 6 of them the work part');
  const t20 = R.rules(pool(20));
  eq(t20.text['r-split'] + ' / ' + t20.text['r-work'] + ' / ' + t20.text['r-alone'], '1 of 2 BTC on #20 / none on #20 / under a second', '#20 (the test stack\'s): no work part, no years');
  ok(/\(on #20, 1 BTC to the finder\)/.test(t20.head.description), '#20: its description names the finder\'s bonus only', t20.head.description);
  eq(JSON.stringify(R.rules({ puzzle: null })), '{"text":{},"html":{}}', 'no puzzle to search: the page\'s own words');
}

console.log('/pool: the numbers in several places, the haystack\'s scale and the description');
{
  const html = read('pool.html'), m = marks(html), s = pool(71), g = R.poolMarks(s).html;
  // (the hidden "key found" block names the one after it: the pool's puzzle once it has moved on)
  for (const id of Object.keys(g)) ok(m[id] && m[id].length && m[id].every((x) => x === g[id] || (id === 'g-n' && x === '72')), 'pool.html: ' + id + ': #71\'s (' + (m[id] || []).join(' | ') + ')', g[id]);
  eq((m['g-n'] || []).length, 4, 'pool.html: the puzzle\'s number in its four places');
  eq(desc(html), R.esc(R.poolTiles(s).head.description), 'pool.html: its description is #71\'s');
  ok(!/\(#\d+\)/.test((html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/) || [])[1]), 'pool.html: its structured data names no puzzle');
  ok(!/\d BTC on #\d/.test(html) && !/\d BTC on #\d/.test(read('searcher.html')), 'pool.html, searcher.html: no tip names a work part of a puzzle');
  eq(R.poolMarks(pool(72)).html['g-work'] + ' ' + R.poolMarks(pool(72)).html['g-hay-hi'], '5&nbsp;BTC 2⁷²', '#72: its work part and range');
}

console.log('/bench and /: the target\'s name');
{
  const html = read('bench.html'), m = marks(html), h = R.benchHeads(71);
  for (const id of Object.keys(h)) eq((m[id] || []).join(), h[id], 'bench.html: ' + id + ' is #71\'s');
  eq(R.benchHeads(72)['b-71-h'], '#72, 50% alone', '#72: its column');
  const ps = Array.from({ length: 160 }, (_, i) => ({ n: i + 1, address: 'a' + (i + 1), status: i < 70 ? 'solved' : 'open', balance: (i + 1) / 10 }));
  const home = R.home({ puzzles: ps, target: 71, open: 90, solved: 70, open_btc: 1 }, [], [], null, {});
  eq(desc(read('index.html')), R.esc(home.head.description), 'index.html: its description is #71\'s');
  ok(/#72 and/.test(R.home({ puzzles: ps, target: 72, open: 89, solved: 71, open_btc: 1 }, [], [], null, {}).head.description), '#72: the home page\'s description names it');
}

done();
