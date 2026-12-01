// Helpers for the browser find tests (found-e2e.js): a stand-in engine that "finds" #20's key, the tests' receipt and
// transport keys passed off as the published ones, a page on a fresh stack with the outside caught (outside.js).
'use strict';
const { stack, VAULT_KEY, TRANSPORT_PUB } = require('./stack.js');
const { outside } = require('./outside.js');
const { sleep } = require('./browser.js');
const { T, K, KEY, FINDER, wif } = require('./engine.js');

const KEY_HEX = KEY.toString(16);
const KEY_STRINGS = ['0x' + KEY_HEX, KEY_HEX.padStart(64, '0')];
// installed before the page's scripts by a setter on window.BBP; finds 0xd2c55 in the piece that holds it
const ENGINE = `(function(){
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: function () { return { requestAdapter: async function () { return null; } }; } });
  // the device offline, as the page sees it (window.__off), and (window.__offAtFind) from the moment of the find
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: function () { return !window.__off; } });
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    v.gpuQuiet = async function () { return { K: 24, threads: 1, info: {}, shape: function () { return '24/1/1'; }, search: function (from, to, targets, onP) {
      var stopped = false, h = { stop: function () { stopped = true; } };
      h.done = (async function () { await new Promise(function (r) { setTimeout(r, 300); }); if (stopped) return null;
        onP({ checked: to - from + 1n, total: to - from + 1n, rate: 2e8, seconds: 1, pos: { chunk: '0', done: 0 } });
        var k = 0x${KEY_HEX}n; if (k >= from && k <= to && window.__offAtFind) window.__off = true; return k >= from && k <= to ? k : null; })();
      return h; } }; };
  } });
})();`;

// the test receipt and transport keys, set as the published ones by setters on window.BBKit and window.BBSeal
const TEST_PUB = K.pubHex(BigInt('0x' + '33'.repeat(32)));
const TRANSPORT = `(function(){ var k; Object.defineProperty(window, 'BBSeal', { configurable: true, get: function () { return k; }, set: function (v) { v.TRANSPORT_PUB = '${TRANSPORT_PUB}'; k = v; } }); })();`;
const RECEIPT_KEY = `(function(){ var k; Object.defineProperty(window, 'BBKit', { configurable: true, get: function () { return k; }, set: function (v) { v.RECEIPT_PUB = '${TEST_PUB}'; k = v; } }); })();`;

// keep.js's LATE (2 minutes in production), short here
const LATE = (ms) => `(function(){ var k; Object.defineProperty(window, 'BBKeep', { configurable: true, get: function () { return k; }, set: function (v) { v.LATE = ${ms}; k = v; } }); })();`;
async function setup(browser, opts) {
  const st = await stack(opts && opts.env);
  const page = await browser.page(opts && opts.width);
  const out = outside(page, KEY_STRINGS);
  if (opts && opts.cfg) Object.assign(out.cfg, opts.cfg);
  await out.start();
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: ENGINE });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: TRANSPORT });
  if (!(opts && opts.realReceiptKey)) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: RECEIPT_KEY });
  if (opts && opts.late) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: LATE(opts.late) });
  const errors = [];
  page.on((m, p) => { if (m === 'Runtime.exceptionThrown') errors.push(p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text); });
  // a CSP violation (serve.js sends nginx's policy) counts as an error
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "document.addEventListener('securitypolicyviolation', function (e) { console.error('CSP blocked: ' + e.violatedDirective + ' ' + e.blockedURI); });" });
  page.on((m, p) => { if (m === 'Runtime.consoleAPICalled' && p.type === 'error' && p.args[0] && /^CSP blocked/.test(p.args[0].value)) errors.push(p.args[0].value); });
  return { st, page, out, errors };
}
// /pool: the address typed, Start; the searcher's page opens and the search finds the key
async function join(s, addr) {
  await s.page.go(s.st.base + '/pool');
  await waitFor(s.page, "!!document.getElementById('g-addr')");
  await sleep(300);
  await s.page.eval(`var i = document.getElementById('g-addr'); i.value = '${addr || FINDER}'; i.dispatchEvent(new Event('input')); document.getElementById('g-start').click(); 1`);
}
async function waitFor(page, expr, ms) {
  const end = Date.now() + (ms || 15000);
  while (Date.now() < end) { try { if (await page.eval(expr)) return true; } catch (_) { /* navigating */ } await sleep(100); }
  return false;
}
const rec = (page) => page.eval("JSON.parse(localStorage.getItem('bb-win') || 'null')");
// waits out a navigation under way (no body yet) instead of failing on it
const screen = (page) => page.eval("(async () => { for (let i = 0; i < 50 && !document.body; i++) await new Promise((r) => setTimeout(r, 100)); return JSON.stringify({ text: document.body ? document.body.innerText : '', html: document.documentElement.outerHTML }); })()");
const keyOnScreen = async (page) => { const s = JSON.parse(await screen(page)); return KEY_STRINGS.concat([wif(KEY)]).some((k) => s.text.includes(k) || s.html.includes(k)); };
// a find kept in this browser that our server has taken
const told = (page, store, ms) => waitFor(page, `(function(){var r=JSON.parse(localStorage.getItem('${store || 'bb-win'}')||'null');return !!(r&&r.told)})()`, ms || 20000);
const findsOf = (st) => fetch(st.base + '/api/pool/finds').then((r) => r.json());
// POST /api/pool/found/check as the pages ask it: x a kept find (its sealed `chk`, else its salt sealed here), a
// .bbfind (its `check`), or a commitment alone (in the clear: { hidden: true } until the claim is in a block)
const SEAL = require('../web/engine/seal.js');
async function checkOf(st, x) {
  const body = typeof x === 'string' ? { commitment: x } : x.check ? x.check.sealed : x.chk || (await SEAL.seal('/api/pool/found/check', { commitment: x.commit, salt: x.salt }, TRANSPORT_PUB)).body;
  return fetch(st.base + '/api/pool/found/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
}
// what a stored find must never hold: the key in any form
const storedKey = async (page) => { const all = await page.eval('JSON.stringify(Object.assign({}, localStorage))'); return KEY_STRINGS.concat([wif(KEY)]).some((k) => all.includes(k)); };

// /play with #20 made an open prize (the radar's answer changed in the page) and an engine that finds its key at once
const PLAY = `(function(){
  var f = window.fetch; window.fetch = function (u) { return f.apply(this, arguments).then(function (r) {
    if (!/\\/api\\/puzzles$/.test(String(u))) return r;
    return r.json().then(function (d) { d.target = 20; var p = d.puzzles[19]; p.status = 'open'; p.balance = 7.1; p.solved = null; return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } }); });
  }); };
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    v.gpuQuiet = async function () { return { K: 24, threads: 1, info: {}, shape: function () { return '24/1/1'; }, search: function (from, to, targets, onP) {
      var h = { stop: function () {} };
      h.done = new Promise(function (r) { setTimeout(function () { onP({ checked: 1000n, total: to - from + 1n, rate: 2e8, seconds: 1 }); r(0x${KEY_HEX}n); }, 300); });
      return h; } }; };
  } });
})();`;
async function playFind(b, opts) {
  const s = await setup(b, opts);
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PLAY });
  if (opts.addr) await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', '${opts.addr}'); } catch (_) {}` });
  for (const x of opts.scripts || []) await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: x });
  await s.page.go(s.st.base + '/play?n=lottery');
  await waitFor(s.page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled", 15000); await sleep(500);
  await s.page.eval("document.getElementById('p-start').click(); 1");
  return s;
}
// the vault's rows, each with its key opened from its sealed file
const vaultOf = (st) => new Promise((ok2) => {
  const { DatabaseSync } = require('node:sqlite'), V = require('../api/vault.js').createVault(st.dir + '/vault', Buffer.from(VAULT_KEY, 'hex'));
  const db = new DatabaseSync(st.dir + '/pool.db');
  try { ok2(db.prepare('SELECT * FROM vault').all().map((r) => Object.assign(r, { inDb: r.key, key: (V.get(r.address) || {}).key }))); } finally { db.close(); }
});

module.exports = { KEY_HEX, KEY_STRINGS, ENGINE, TRANSPORT, RECEIPT_KEY, PLAY, LATE, setup, join, waitFor, rec, screen, keyOnScreen, storedKey, told, findsOf, checkOf, playFind, vaultOf };
