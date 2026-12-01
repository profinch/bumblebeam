// web/nav.js's routes in Node, its page stood in for: which links move in the page while a search runs (the search
// goes on) and which load a new page (it stops). The move itself in a real browser: found-e2e.js. Run:
// node bitcoin/puzzle/tests/nav.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ok, done } = require('./engine.js');

const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'nav.js'), 'utf8');
// a page with a search running: BBNav.go(url) either fetches the page (in-page move) or sets location.href
function page() {
  const fetched = [], loc = new URL('https://puzzle.bumblebeam.org/pool');
  const location = { get href() { return loc.href; }, set href(v) { location.loaded = v; }, get origin() { return loc.origin; }, get pathname() { return loc.pathname; }, get search() { return loc.search; }, loaded: null };
  const noop = () => {};
  const win = {
    BBPool: { running: () => true },
    addEventListener: noop, dispatchEvent: noop,
  };
  const ctx = {
    window: win, location, history: { pushState: noop }, URL, Event: function () {}, console,
    document: { addEventListener: noop, querySelectorAll: () => [], getElementById: () => null, querySelector: () => null },
    // the move stops here: the page's answer is not needed to know it was asked for in the page
    fetch: (u) => { fetched.push(u); return new Promise(() => {}); },
  };
  vm.runInNewContext(src, ctx);
  return { go: (u) => { location.loaded = null; const n = fetched.length; win.BBNav.go(u); return { inPage: fetched.length > n, loaded: location.loaded }; } };
}

const p = page();
for (const [u, want, why] of [
  ['/puzzle/71', true, 'a puzzle\'s page (was a full load: the search stopped)'],
  ['/puzzle/1', true, 'puzzle #1'],
  ['/puzzle/160', true, 'puzzle #160'],
  ['/', true, 'the home page'],
  ['/pool', true, '/pool'],
  ['/pool/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', true, 'a searcher\'s page'],
  ['/proof', true, '/proof'],
  ['/pool/search', false, '/pool/search (no such page any more: the dead route is gone)'],
  ['/puzzle/abc', false, '/puzzle/abc'],
  ['/puzzle/1000', false, '/puzzle/1000 (four digits)'],
  ['https://example.com/puzzle/71', false, 'another site'],
]) {
  const r = p.go(u);
  ok(r.inPage === want && (want ? r.loaded === null : !!r.loaded), (want ? 'in the page: ' : 'a full load: ') + why, r);
}

// a move whose page cannot be had (offline, the server down: fetch fails or answers 502) while a search runs, or a
// find waits for our server: the page stays, with a note, and the search goes on; with nothing running, a full load
async function unreachable() {
  for (const [why, answer, running, pending, stays] of [
    ['offline, a search running', () => Promise.reject(new TypeError('Failed to fetch')), true, false, true],
    ['a 502 from the proxy, a search running', () => Promise.resolve({ ok: false, status: 502 }), true, false, true],
    ['offline, a find not yet with our server', () => Promise.reject(new TypeError('Failed to fetch')), false, true, true],
    ['offline, nothing running (the move forced, as pool.js after a find)', () => Promise.reject(new TypeError('Failed to fetch')), false, false, false],
  ]) {
    const loc = new URL('https://puzzle.bumblebeam.org/pool');
    const location = { get href() { return loc.href; }, set href(v) { location.loaded = v; }, get origin() { return loc.origin; }, get pathname() { return loc.pathname; }, get search() { return loc.search; }, loaded: null };
    const noop = () => {};
    const el = () => ({ id: '', className: '', innerHTML: '', setAttribute: noop, addEventListener: noop, scrollIntoView: noop, querySelector() { return this._span || (this._span = { textContent: '', addEventListener: noop }); } });
    const notes = [], main = { firstChild: null, insertBefore: (n) => notes.push(n) };
    const win = { BBPool: { running: () => running }, BBKeep: { pending: () => pending }, addEventListener: noop, dispatchEvent: noop };
    const ctx = {
      window: win, location, history: { pushState: noop, replaceState: noop }, URL, Event: function () {}, console, Error, TypeError,
      document: { addEventListener: noop, querySelectorAll: () => [], getElementById: (id) => notes.filter((n) => n.id === id)[0] || null, querySelector: (q) => (q === 'main' ? main : null), createElement: el },
      fetch: answer,
    };
    vm.runInNewContext(src, ctx);
    win.BBNav.go('/puzzle/71', true, true);
    await new Promise((r) => setTimeout(r, 20));
    if (stays) ok(location.loaded === null && notes.length === 1 && /cannot be opened right now/.test(notes[0].querySelector('span').textContent), why + ': the page stays (no load that would end the search), a note says why', { loaded: location.loaded, notes: notes.length });
    else ok(location.loaded === 'https://puzzle.bumblebeam.org/puzzle/71' && !notes.length, why + ': a full load, as before', { loaded: location.loaded });
  }
}
unreachable().then(() => done());
