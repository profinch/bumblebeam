// Layout shift: every block of <main> and the footer at DOMContentLoaded vs 4 s later, at 390, 820 and 1100 px, on
// the pages the find flow touches. Run: node bitcoin/puzzle/tests/layout.js
'use strict';
const { launch, sleep } = require('./browser.js');
const { stack, sealedPost, TRANSPORT_PUB } = require('./stack.js');
const SEAL = require('../web/engine/seal.js');
const { RECEIPT_KEY, TRANSPORT } = require('./finder.js');
const { outside } = require('./outside.js');
const { K, KEY, FINDER, ADDRESS, PUZZLE, ok, done } = require('./engine.js');

const SNAP = "function(){ return [...document.querySelectorAll('main > *, main section, main .panel, main .tiles, footer')].map(function(e,i){ var b=e.getBoundingClientRect(); return (e.id||((e.querySelector('.panel-title')||{}).textContent)||e.className||e.tagName).toString().slice(0,26)+'@'+i+':'+Math.round(b.top+scrollY)+'/'+Math.round(b.height); }); }";

// a find kept in the browser, as keep.js leaves it: sealed, taken by the server (its receipt in), waiting for the
// claim's block; or (spent) published, its key taken from the server
async function kept(st) {
  const post = (path, body) => fetch(st.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const L = await post('/api/pool/lease', { addr: FINDER, slots: 256 });
  const salt = '5a'.repeat(32), commit = K.commitment(KEY, FINDER, salt);
  const body = { lease: L.lease, key: '0x' + KEY.toString(16), salt, payout: FINDER, commitment: commit };
  const sealed = (await SEAL.seal('/api/pool/found', body, TRANSPORT_PUB)).body;
  const [, a] = await sealedPost(st.base, '/api/pool/found', body);
  if (!a.ok) throw new Error('the find was refused: ' + JSON.stringify(a));
  const t = Date.now() - 60000;
  const waiting = { v: 3, source: 'pool', path: '/api/pool/found', puzzle: PUZZLE, address: ADDRESS, payout: FINDER, lease: L.lease, from: null, to: null, secs: null,
    commit, salt, sealed, t, stamped: t + 1000, cal: [1, 2, 3, 4].map((i) => ({ url: 'https://cal' + i + '.example', ok: true, stamp: '' })), ots: null,
    first: t + 1000, tries: 0, told: t + 2000, sent: { ok: true, t: t + 2000 }, receipt: a.find.receipt, status: 'pending', finderSats: a.find.finder_sats, txids: a.find.txids };
  const spent = Object.assign({}, waiting, { done: Date.now(), key: '0x' + KEY.toString(16), spend: a.find.txids[0], status: 'claimed' });
  delete spent.sealed;
  return { waiting, spent };
}

// a find published on the server: leased, sent with its commitment (the server builds and sends the claim), mined
async function publishedFind(st) {
  const post = (path, body) => fetch(st.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const L = await post('/api/pool/lease', { addr: FINDER, slots: 256 });
  const salt = '6b'.repeat(32), commitment = K.commitment(KEY, FINDER, salt);
  const stamp = Uint8Array.from([0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 21, 20].concat(Array.from(new TextEncoder().encode('https://cal.example/'))));
  const [, r] = await sealedPost(st.base, '/api/pool/found', { lease: L.lease, key: '0x' + KEY.toString(16), salt, payout: FINDER, commitment, ots: K.b64(K.otsFile(commitment, [stamp])) });
  if (!r.ok) throw new Error('the find was refused: ' + JSON.stringify(r));
  // (found/check tells a find before its claim is mined only to whoever proves the salt, sealed; it answers plain)
  const c = await post('/api/pool/found/check', (await SEAL.seal('/api/pool/found/check', { commitment, salt }, TRANSPORT_PUB)).body), txid = c.txids[c.txids.length - 1];
  for (let i = 0; i < 50 && !st.mock.txs[txid]; i++) await sleep(100);
  st.mock.mine(txid);
  for (let i = 0; i < 50; i++) { if (((await (await fetch(st.base + '/api/pool/finds')).json()).finds[0] || {}).key) return; await sleep(200); }
  throw new Error('not published');
}

(async () => {
  const st = await stack();
  const st2 = await stack();
  const f = await kept(st);
  await publishedFind(st2);
  const b = await launch();
  const cases = [
    ['/', null], ['/play', null], ['/learn', null], ['/bench', null], ['/rules', null], ['/proof', null], ['/proof', null, 'a find published', st2], ['/pool', null], ['/puzzle/20', null], ['/puzzle/71', null, 'a find published', st2],
    ['/pool/' + FINDER, f.waiting, 'a find sent, waiting'], ['/pool/' + FINDER, f.spent, 'a find published'],
    ['/send', null], ['/donate', null], ['/bprx', null],
  ];
  let moved = 0;
  for (const w of [390, 820, 1100]) {
    for (const [p, rec, label, on] of cases) {
      const page = await b.page(w);
      const out = outside(page, []);
      await out.start();
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: RECEIPT_KEY });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: TRANSPORT });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', ${JSON.stringify(FINDER)}); ${rec ? `localStorage.setItem('bb-win', ${JSON.stringify(JSON.stringify(rec))});` : ''} } catch (_) {} document.addEventListener('DOMContentLoaded', function () { window.__p0 = (${SNAP})(); });` });
      await page.go((on || st).base + p); await sleep(4000);
      const [a, z] = JSON.parse(await page.eval(`JSON.stringify([window.__p0, (${SNAP})()])`));
      const diff = [];
      for (let i = 0; i < Math.min(a.length, z.length); i++) if (a[i] !== z[i]) diff.push(a[i] + ' -> ' + z[i].split(':')[1]);
      if (a.length !== z.length) diff.push(a.length + ' blocks -> ' + z.length);
      if (on) {
        // a published find: the list (the page's last block) grows when it comes; nothing above it may move
        const above = diff.filter((d) => !/^(finds|Finds|Puzzle #|foot)@/.test(d));
        ok(!above.length, `${p} (${label}) @${w}: nothing above the list moves (the list grows, the footer goes down: ${diff.filter((d) => /^foot@/.test(d)).join('') || 'no'})`, above.slice(0, 6));
      } else ok(!diff.length, `${p}${label ? ' (' + label + ')' : ''} @${w}: nothing moves`, diff.slice(0, 6));
      moved += diff.length ? 1 : 0;
      await page.close();
    }
  }
  b.close(); await st.stop(); await st2.stop();
  done();
  process.exit(process.exitCode);
})();
