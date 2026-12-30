// The found-key flow end to end in headless Chromium against the real API (stack.js, mock.js) on #20 with a made-up
// coin, and the failure scenarios. Only the calendars (outside.js) may be reached outside.
// SKIP_S=1 leaves out the "[needs S]" scenarios (the server's /play and lucky split).
// Run: node bitcoin/puzzle/tests/found-e2e.js [scenario name filter]
'use strict';
const fs = require('fs');
const path = require('path');
const { launch, sleep } = require('./browser.js');
const { K, KEY, FINDER, POOL, PZ, ok, eq, done } = require('./engine.js');
const { RECEIPT_KEY, setup, join, waitFor, rec, keyOnScreen, storedKey, told, findsOf, checkOf, playFind, vaultOf } = require('./finder.js');

const only = process.argv[2] || '';
const scenarios = [];
function scenario(name, fn) { scenarios.push({ name, fn }); }
const NEEDS_S = '[needs S] ';
const TEST_PUB = K.pubHex(BigInt('0x' + '33'.repeat(32)));

const cardText = (page, id) => page.eval(`(function(){var c=document.getElementById('${id || 'claim'}');if(!c)return '';c.querySelectorAll('details').forEach(function(d){d.open=true});return c.innerText})()`);
const reload = async (s, p) => { await s.page.go(s.st.base + (p || '/pool/' + FINDER)); await waitFor(s.page, "!!document.getElementById('claim') && !document.getElementById('claim').hidden"); };
const finds = (s, p) => s.out.ev.log.filter((x) => x.kind === 'found' && x.method === 'POST' && x.path === (p || '/api/pool/found'));
const sealedKept = (page, store) => waitFor(page, `(function(){var r=JSON.parse(localStorage.getItem('${store || 'bb-win'}')||'null');return !!(r&&r.sealed&&r.commit)})()`, 15000);
async function savedFile(page, box) {
  await page.eval(`window.__files = []; URL.createObjectURL = function (b) { window.__files.push(b); return 'blob:x'; }; HTMLAnchorElement.prototype.click = function () {}; document.querySelector('#${box || 'claim'} [data-sealed]').click(); 1`);
  if (!(await waitFor(page, 'window.__files.length >= 1', 5000))) return null;
  return JSON.parse(await page.eval('window.__files[0].text()'));
}
const giveAddr = (page, a, box) => page.eval(`(function(){ var c = document.getElementById('${box || 'p-claim'}'), i = c.querySelector('[data-addr-in]'); if (!i) return false; i.value = ${JSON.stringify(a)}; c.querySelector('[data-addr] button[type=submit]').click(); return true; })()`);
const playRec = (page) => page.eval("JSON.parse(localStorage.getItem('bb-play-win') || 'null')");
const playText = (page) => cardText(page, 'p-claim');
const SHARE20 = K.finderSats(20);
// nothing outside but the calendars, the key in no request in the clear and in no storage
async function clean(s, name) {
  eq(s.out.forbidden().length, 0, name + ': no request to MARA Slipstream, Rebar or an explorer from the page');
  eq(s.out.ev.keyIn.length, 0, name + ': no request of the whole page carries the key in the clear');
  ok(!(await storedKey(s.page)), name + ': the key is nowhere in the browser\'s storage');
  ok(!(await keyOnScreen(s.page)), name + ': the key is nowhere on the page (text or HTML)');
}

// ---------------------------------------------------------------------------------------------------------------
scenario('happy path: sealed and kept, stamped, sent; the receipt; the key shown once the server publishes it', async (b) => {
  const s = await setup(b);
  const t0 = Date.now();
  await join(s);
  ok(await told(s.page), 'the find runs through to the server by itself');
  console.log(`  (from Start to the server's answer: ${((Date.now() - t0) / 1000).toFixed(1)} s, incl. the page load and the stand-in search)`);
  const r = await rec(s.page), L = s.out.ev.log;
  const cal = L.filter((x) => x.kind === 'calendar' && x.method === 'POST'), sent = finds(s);
  ok(r.v === 3 && r.sealed && r.sealed.seal === 1 && r.commit && r.salt && r.lease && r.payout === FINDER && !('key' in r), 'kept in the browser: the sealed find, the commitment, the salt, the lease, the payout address; no key');
  eq(r.commit, K.commitment(KEY, FINDER, r.salt), 'the commitment is claimkit\'s sha256(key ‖ payout ‖ salt)');
  eq(cal.length, 4, 'all four calendars were asked');
  ok(cal.every((x) => x.digest === r.commit), 'each got exactly the commitment\'s 32 bytes, nothing else');
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (finds(s).length >= 2) return true; await sleep(100); } return false; })(), 'the server told twice: the find at once, then again with its .ots');
  const sent2 = finds(s);
  ok(sent2[0].t <= Math.min(...cal.map((x) => x.t)) + 50 && sent2[1].t >= Math.max(...cal.map((x) => x.t)), 'the find before the calendars, its .ots after them');
  ok(!s.out.ev.opened[0].ots, '... the first without a .ots');
  const body = s.out.ev.opened[1];
  ok(body && body.lease === r.lease && body.key === '0x' + KEY.toString(16) && body.salt === r.salt && body.payout === FINDER && body.commitment === r.commit && !body.txs && !body.receipts, 'what the server got, sealed: { lease, key, salt, payout, commitment, ots }, no transactions', body && Object.keys(body));
  ok(body && body.ots && K.otsRead(K.unb64(body.ots)).digest === r.commit && K.otsRead(K.unb64(body.ots)).pending.length === 4, 'with the .ots of the four calendars');
  ok(sent2.every((x) => x.sealed) && s.out.ev.sealedKey.length === 2, 'the key went out only sealed for our server (the find, then the find with its .ots)');
  await clean(s, 'happy path');
  ok(r.receipt && K.receiptVerify(r.receipt) && r.receipt.pub === TEST_PUB && r.receipt.body.commitment === r.commit && r.receipt.body.payout === FINDER, 'the pool\'s receipt, read from the sealed answer: about this find, its signature holds');
  const text = await cardText(s.page), share = K.btc(r.receipt.body.finder_sats) + ' BTC';
  ok(Number(r.receipt.body.finder_sats) > 0 && text.includes(share + ' goes to your address') && /Our server has your find/.test(text), 'the finder reads "' + share + ' goes to your address … Our server has your find" (the receipt\'s share)', text.slice(0, 300));
  ok(/signed with the published key/.test(text) && /4 of 4 calendars stamped/.test(text), 'the steps: the receipt signed with the published key, 4 of 4 calendars', text);
  ok(!/support@|Save the sealed find/.test(text), 'nothing about support or files: all went well');
  // lazy: the card's code came with Start, not with the page
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'searcher.html'), 'utf8');
  ok(!/found\.js|claim\.js|findview\.js|claimkit\.js/.test(html) && /keep\.js/.test(html), 'searcher.html carries keep.js only; the card\'s code is loaded on Start');
  ok(r.chk && r.chk.seal === 1 && !JSON.stringify(r.chk).includes(r.salt), 'kept with the find: its salt sealed for found/check (`chk`), never in the clear');
  const c = await checkOf(s.st, r);
  ok(c.recorded && c.status === 'pending' && Array.isArray(c.txids) && c.txids.length >= 1, 'found/check with `chk`: recorded, pending, the server\'s claim', c);
  const plain = await checkOf(s.st, r.commit);
  ok(plain.hidden === true && !plain.recorded && !plain.status, 'found/check with the commitment alone (as a calendar has it): hidden until the claim is mined', plain);
  ok(!s.out.ev.log.some((x) => x.kind === 'check' && x.salt), '(the page never sent its salt in the clear)');
  ok(!(await findsOf(s.st)).finds.length, '/api/pool/finds: nothing listed before the claim is mined');
  // the spend: the server's claim mined, the server publishes, the page shows the key
  const txid = c.txids[c.txids.length - 1];
  for (let i = 0; i < 50 && !s.st.mock.txs[txid]; i++) await sleep(100);
  s.st.mock.mine(txid);
  let pub = null;
  for (let i = 0; i < 50 && !(pub && pub.key); i++) { pub = (await findsOf(s.st)).finds[0]; await sleep(200); }
  ok(pub && pub.key, 'once mined and 6 deep, the server publishes the key');
  await reload(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.done&&r.key)})()", 15000), 'the page takes the published key (checked against the address and the commitment)');
  await sleep(300);
  ok(await keyOnScreen(s.page), 'and shows it now');
  ok((await cardText(s.page)).includes('The prize is spent: ' + share + ' went to your address'), '"The prize is spent: ' + share + ' went to your address"');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('reload while the server is being told: the same sealed bytes again, no new seal', async (b) => {
  const s = await setup(b, { cfg: { found: 'hold' } });
  await join(s);
  ok(await waitFor(s.page, 'true', 1) && await (async () => { for (let i = 0; i < 150; i++) { if (s.out.ev.held.length) return true; await sleep(100); } return false; })(), 'the request to the server is on its way (held)');
  const before = await rec(s.page);
  s.out.cfg.found = 'ok';
  await reload(s);
  ok(await told(s.page), 'after the reload the server is told');
  const after = await rec(s.page), bodies = s.out.ev.bodies;
  ok(after.commit === before.commit && bodies.length >= 2 && bodies[bodies.length - 1] === JSON.stringify(before.sealed), 'the same commitment, the same sealed bytes sent again');
  ok(after.receipt == null || K.receiptVerify(after.receipt), 'the reloaded page cannot read the sealed answer (its one-time key is gone), found/check gives the receipt');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.receipt)})()", 10000), '... the receipt, from found/check');
  await clean(s, 'reload');
  return s;
});

scenario('offline at the find: sealed and kept at once, the file and /send offered at once; sent when back online', async (b) => {
  const s = await setup(b, { cfg: { found: 'down', check: 'down', calAll: 'down' } });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__offAtFind = true;' });
  await join(s);
  ok(await sealedKept(s.page), 'kept at once: the sealed find');
  ok(await waitFor(s.page, "/This device is offline/.test(document.getElementById('claim').innerText)", 10000), 'the card says the device is offline, at once (no two-minute wait)');
  const t = await cardText(s.page);
  ok(/save the sealed find/i.test(t) && /puzzle\.bumblebeam\.org\/send/.test(t) && /support@bumblebeam\.org/.test(t), '... save the sealed find, send it from another device on /send, or mail support', t.slice(0, 500));
  ok(await s.page.eval("!!document.querySelector('#claim [data-sealed]') && !!document.querySelector('#claim a[href=\"/send\"]')"), '... with the button and the link');
  const f = await savedFile(s.page);
  ok(f && f.v === 2 && f.path === '/api/pool/found' && f.sealed && f.sealed.seal === 1 && f.puzzle === 20 && f.payout === FINDER && f.commitment === (await rec(s.page)).commit && f.lease && f.source === 'pool' && f.created && f.what, 'the file: { v: 2, what, path, sealed, puzzle, address, payout, commitment, lease, source, created }', f && Object.keys(f));
  ok(f && !JSON.stringify(f).includes(KEY.toString(16)), '... the key nowhere in it in the clear');
  eq(s.out.ev.log.filter((x) => x.kind === 'calendar').length, 0, 'offline: the calendars are not asked yet');
  Object.assign(s.out.cfg, { found: 'ok', check: 'ok', calAll: 'ok' });
  await s.page.eval("window.__off = false; window.dispatchEvent(new Event('online')); 1");
  ok(await told(s.page, 'bb-win', 20000), 'back online: stamped and sent by itself');
  // the find goes first, its .ots after it (stamped once the server has the find): the second sending a moment later
  for (let i = 0; i < 100 && !s.out.ev.opened.some((x) => x.ots); i++) await sleep(100);
  const last = s.out.ev.opened[s.out.ev.opened.length - 1];
  ok(last && last.ots && K.otsRead(K.unb64(last.ots)).digest === last.commitment, '... with the .ots (the key still in this page\'s memory, sealed again with it)');
  await clean(s, 'F1');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('a WAF (403 page), a proxy (413 page), a 200 that is no JSON or JSON not sealed: none is our server\'s answer: tried again, then taken', async (b) => {
  const s = await setup(b, { cfg: { found: 'waf' } });
  await join(s);
  ok(await sealedKept(s.page), 'kept');
  // the next try: at once on 'online', or after the growing pause when a run was under way (at most 40 s)
  const tries = async (n) => { for (let i = 0; i < 450; i++) { if (finds(s).length >= n) return true; await sleep(100); } return false; };
  ok(await tries(1), 'sent: Cloudflare answers 403 with its page');
  await sleep(500);
  let r = await rec(s.page);
  ok(!r.refused && !r.told, '... not a refusal (it was "our server said no" for good)', r.refused);
  for (const mode of ['big', 'html200', 'json200']) {
    s.out.cfg.found = mode;
    const n = finds(s).length;
    await s.page.eval("window.dispatchEvent(new Event('online')); 1");
    ok(await tries(n + 1), mode + ': sent again');
    await sleep(500);
    r = await rec(s.page);
    // (r.sent: a "delivered" undone at once by found/check's "not recorded" would leave told empty, its sent ok)
    ok(!r.refused && !r.told && !(r.sent && r.sent.ok), '... ' + (mode === 'big' ? 'a 413 page: not a refusal' : mode === 'html200' ? 'a 200 with HTML: not taken as delivered' : 'a 200 with JSON that is not sealed: not taken as delivered'), { refused: r.refused, told: r.told, sent: r.sent });
  }
  s.out.cfg.found = 'ok';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await told(s.page), 'our server reached: taken');
  await clean(s, '#6');
  return s;
});

scenario('the find goes out before its stamp: the calendars slow (4 s), the find sent at once, sent again with its .ots', async (b) => {
  const s = await setup(b, { cfg: { calAll: 'slow' } });
  await join(s);
  ok(await told(s.page, 'bb-win', 20000), 'taken');
  const cal = s.out.ev.log.filter((x) => x.kind === 'calendar' && x.method === 'POST'), f = finds(s);
  ok(f.length >= 1 && cal.length >= 1 && f[0].t < cal[0].t + 3000, 'the first send went out before any calendar answered (it waited for them: 4 s)', { find: f[0] && f[0].t, cal: cal[0] && cal[0].t });
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.stamped)})()", 20000), 'stamped after');
  const withOts = async () => s.out.ev.opened.some((x) => x.ots);
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (await withOts()) return true; await sleep(100); } return false; })(), '... and sent once more with its .ots');
  await clean(s, '#35');
  return s;
});

scenario('a kept find on a page whose card never loads (claim.js and found.js blocked): still sent', async (b) => {
  // offline at the find: kept and not stamped yet, so the next page stamps it, and opens with the card's scripts
  // written in early (keep.js early(): it waits for 'bb:card')
  const s = await setup(b, { cfg: { found: 'down', check: 'down', calAll: 'down' } });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__offAtFind = true;' });
  await join(s);
  ok(await sealedKept(s.page), 'kept, offline');
  ok(!(await rec(s.page)).stamped, '... not stamped');
  Object.assign(s.out.cfg, { found: 'ok', check: 'ok', calAll: 'ok', blockCard: true });
  await s.page.go(s.st.base + '/pool/' + FINDER);
  ok(await told(s.page, 'bb-win', 25000), 'the page again with the card\'s scripts failing to load: the find sent and taken all the same (it waited for the card for good)');
  return s;
});

scenario('the server down (503), then busy (429): tried again with the same bytes; after LATE the file and /send', async (b) => {
  const s = await setup(b, { cfg: { found: 'error' }, late: 4000 });
  await join(s);
  ok(await sealedKept(s.page), 'kept');
  ok(await waitFor(s.page, "/Our server has not answered for/.test(document.getElementById('claim').innerText)", 15000), 'after LATE without an answer: "our server has not answered", the file and /send offered');
  ok(await s.page.eval("!!document.querySelector('#claim [data-sealed]')"), '... the Save button');
  const bodies = s.out.ev.bodies;
  ok(finds(s).length >= 2 && new Set(bodies).size <= 2 && new Set(bodies.slice(1)).size === 1, 'tried again, the same sealed bytes each time (after the first, sealed again once with its .ots)', finds(s).length);
  const r = await rec(s.page);
  ok(!r.refused && !r.told, 'not taken as a refusal');
  s.out.cfg.found = 'busy';
  const n = finds(s).length;
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 50; i++) { if (finds(s).length > n) return true; await sleep(100); } return false; })(), 'a 429: tried again too');
  await sleep(300);
  ok(!(await rec(s.page)).refused, '... not a refusal');
  s.out.cfg.found = 'ok';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await told(s.page), 'the server back: taken');
  ok(!/Save the sealed find/.test(await cardText(s.page)), 'the file is not offered any more');
  await clean(s, 'F3');
  return s;
});

scenario('the server refuses (422): the reason shown, the find kept, the file offered, not sent again by itself', async (b) => {
  const s = await setup(b, { cfg: { found: 'refuse' } });
  await join(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.refused)})()", 20000), 'refused');
  await sleep(500);
  const t = await cardText(s.page), n = finds(s).length;
  ok(/Our server refused your find: refused by the test/.test(t) && /Write to support@bumblebeam\.org now/.test(t), 'the page gives the reason and says to write to support', t.slice(0, 300));
  ok(await s.page.eval("!!document.querySelector('#claim [data-sealed]') && !!document.querySelector('#claim [data-retry]')"), 'Save the sealed find, Try again');
  ok((await rec(s.page)).sealed, 'the sealed find is kept');
  await sleep(6000);
  eq(finds(s).length, n, 'not sent again by itself');
  s.out.cfg.found = 'ok';
  await s.page.eval("document.querySelector('#claim [data-retry]').click(); 1");
  ok(await told(s.page), 'Try again: taken');
  await clean(s, 'F4');
  return s;
});

scenario('the tab closed before the server had it: any page of the site sends it on the next visit', async (b) => {
  const s = await setup(b, { cfg: { found: 'down' } });
  await join(s);
  ok(await sealedKept(s.page), 'kept before any request');
  await sleep(1500);
  const r = await rec(s.page);
  ok(!r.told, 'not taken yet (the server down)');
  // the tab goes; the next visit is to /rules
  await s.page.go('about:blank');
  s.out.cfg.found = 'ok';
  await s.page.go(s.st.base + '/rules');
  ok(await told(s.page), '/rules sends it by itself');
  ok((await checkOf(s.st, r)).recorded, 'the server has it');
  eq(s.out.ev.bodies[s.out.ev.bodies.length - 1], JSON.stringify(r.sealed), '... the very sealed bytes kept');
  // a find kept before finds carried `chk`: a page without seal.js loads it and makes the proof
  ok(!(await s.page.eval("!!document.querySelector('script[src^=\"/engine/seal.js\"]')")), '(/rules carries no seal.js)');
  await s.page.eval("(function(){ var r = JSON.parse(localStorage.getItem('bb-win')); delete r.chk; delete r.receipt; localStorage.setItem('bb-win', JSON.stringify(r)); })(); 1");
  await s.page.go(s.st.base + '/rules');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.chk&&r.receipt)})()", 15000), 'a record without `chk`: seal.js loaded, the proof made and kept, found/check answers (the receipt)');
  await clean(s, 'F5');
  return s;
});

scenario('no storage: the file offered at once, and what is lost if the tab closes said', async (b) => {
  const s = await setup(b, { cfg: { found: 'down' } });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: "(function(){ var set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (/^bb-(win|play-win|lucky-win)$/.test(k)) throw new Error('QuotaExceededError'); return set.call(this, k, v); }; })();" });
  await join(s);
  ok(await waitFor(s.page, "/cannot keep your find/.test((document.getElementById('claim')||{}).innerText||'')", 15000), 'at once: "this browser cannot keep your find"');
  const t = await cardText(s.page);
  ok(/lost unless you save it as a file/.test(t) && /save the sealed find/i.test(t), '... the find is lost if the tab closes unless the file is saved', t.slice(0, 400));
  const f = await savedFile(s.page);
  ok(f && f.sealed && f.path === '/api/pool/found', 'the file can be saved (from the page\'s memory)');
  s.out.cfg.found = 'ok';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await waitFor(s.page, "/Our server has your find/.test(document.getElementById('claim').innerText)", 20000), 'sent from the page\'s memory once the server answers');
  await clean(s, 'F6');
  return s;
});

scenario('the server forgot the find: sent again', async (b) => {
  const s = await setup(b);
  await join(s);
  ok(await told(s.page), 'taken');
  const n = finds(s).length;
  s.out.cfg.check = 'forget';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 80; i++) { if (finds(s).length > n) return true; await sleep(100); } return false; })(), 'found/check said "not recorded": the sealed find went again');
  ok(s.out.ev.log.some((x) => x.forgot) && s.out.ev.bodies[s.out.ev.bodies.length - 1] === s.out.ev.bodies[1], '... the same sealed bytes as before (the find with its .ots)');
  ok(await told(s.page), '... and is taken');
  await clean(s, 'F9');
  return s;
});

scenario('a second finder of the same key: told calmly the key was found and the piece is credited', async (b) => {
  const s = await setup(b, { cfg: { found: 'already' } });
  await join(s);
  ok(await waitFor(s.page, "/already found by another searcher/.test((document.getElementById('claim')||{}).innerText||'')", 20000), '"The key … was already found by another searcher of the pool"');
  const t = await cardText(s.page);
  ok(/Your piece is credited/.test(t) && await s.page.eval("!document.querySelector('#claim .key-info.attn')"), '"your piece is credited", no red block');
  ok(!(await rec(s.page)).refused, 'not counted as a refusal');
  await clean(s, 'F14');
  return s;
});

scenario('the file sent from another device on /send: delivered, its state and receipt shown', async (b) => {
  const s = await setup(b, { cfg: { found: 'down' }, late: 1000 });
  await join(s);
  ok(await waitFor(s.page, "!!document.querySelector('#claim [data-sealed]')", 15000), 'the server not reached: the file offered');
  const f = await savedFile(s.page);
  // another device: a fresh browser context, nothing of the finder's in it, the pool's test receipt key published
  const p2 = await b.page(390);
  await p2.send('Page.addScriptToEvaluateOnNewDocument', { source: RECEIPT_KEY });
  await p2.go(s.st.base + '/send');
  ok(await waitFor(p2, "document.readyState === 'complete' && !!document.getElementById('sf-file')", 10000), '/send opens (on a phone\'s width)');
  await p2.eval(`(function(){ var dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(f))}], 'find.bbfind', { type: 'application/json' })); var i = document.getElementById('sf-file'); i.files = dt.files; i.dispatchEvent(new Event('change')); return 1; })()`);
  ok(await waitFor(p2, "!document.getElementById('sf-acts').hidden", 5000), 'the file read: what it is shown before anything is sent');
  ok(/#20/.test(await p2.eval("document.getElementById('sf-what').innerText")), '... puzzle #20');
  await p2.eval("document.getElementById('sf-send').click(); 1");
  ok(await waitFor(p2, "/has your find/.test(document.getElementById('sf-out').innerText) && /recorded/.test(document.getElementById('sf-out').innerText)", 15000), 'sent: "Our server has your find", recorded');
  const t2 = await p2.eval("document.getElementById('sf-out').innerText");
  ok(/signed with the published key, [\d.]+ BTC to your address/.test(t2), 'the receipt checked against the file: signed with the published key, the share', t2);
  ok(f.check && f.check.path === '/api/pool/found/check' && f.check.sealed && f.check.sealed.seal === 1 && !JSON.stringify(f).includes((await rec(s.page)).salt), 'the .bbfind carries `check` (the salt sealed for found/check), not the salt');
  ok((await checkOf(s.st, f)).recorded, 'the server has it');
  ok(/support@bumblebeam\.org/.test(await p2.eval('document.body.innerText')), '/send also says it can be mailed to support');
  // a file saved before files carried `check`: sent all the same, its state told only once the claim is in a block
  const old = Object.assign({}, f); delete old.check;
  await p2.eval(`(function(){ var dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(old))}], 'old.bbfind', { type: 'application/json' })); var i = document.getElementById('sf-file'); i.files = dt.files; i.dispatchEvent(new Event('change')); return 1; })()`);
  ok(await waitFor(p2, "!document.getElementById('sf-acts').hidden && !document.getElementById('sf-send').disabled", 5000), 'an older file (no `check`) read');
  await p2.eval("document.getElementById('sf-send').click(); 1");
  ok(await waitFor(p2, "/has your find/.test(document.getElementById('sf-out').innerText) && /told here once the claim is in a block/.test(document.getElementById('sf-out').innerText)", 15000), '... sent: "Our server has your find"; its state told once the claim is in a block', await p2.eval("document.getElementById('sf-out').innerText"));
  // every "send it again" gives the Send button back: the server busy (a 503 in front of it), and found/check
  // answering "not recorded"; a refusal of the API's own does not
  const sendOnce = async (stub) => {
    await p2.eval(`(function(){ var dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(f))}], 'find.bbfind', { type: 'application/json' })); var i = document.getElementById('sf-file'); i.files = dt.files; i.dispatchEvent(new Event('change')); return 1; })()`);
    await waitFor(p2, "!document.getElementById('sf-acts').hidden && !document.getElementById('sf-send').disabled", 5000);
    await p2.eval(`(function(){ window.__f0 = window.__f0 || window.fetch; var stub = ${stub}; window.fetch = function (u, o) { var r = stub(String(u)); return r ? Promise.resolve(new Response(JSON.stringify(r[1]), { status: r[0], headers: { 'content-type': 'application/json' } })) : window.__f0(u, o); }; document.getElementById('sf-send').click(); return 1; })()`);
    await waitFor(p2, "!/sending your sealed find/.test(document.getElementById('sf-out').innerText)", 15000);
    await sleep(500);
    return { text: await p2.eval("document.getElementById('sf-out').innerText"), on: await p2.eval("!document.getElementById('sf-send').disabled") };
  };
  let a40 = await sendOnce("function (u) { return /\\/found$/.test(u) ? [503, { error: 'busy' }] : null; }");
  ok(/send it again in a minute/.test(a40.text) && a40.on, '"send it again in a minute" (503): the Send button on again', a40);
  a40 = await sendOnce("function (u) { return /\\/found\\/check$/.test(u) ? [200, { recorded: false }] : null; }");
  ok(/has your find/.test(a40.text) && /not recorded: send it again/.test(a40.text) && a40.on, '"not recorded: send it again" (found/check): the Send button on again (it stayed off)', a40);
  // a 200 that is not our server's sealed answer (a portal's JSON) is no delivery
  a40 = await sendOnce("function (u) { return /\\/found$/.test(u) ? [200, { ok: true }] : null; }");
  ok(!/has your find/.test(a40.text) && /send it again in a minute/.test(a40.text) && a40.on, 'a 200 with JSON that is not sealed: "send it again", not "has your find"', a40);
  a40 = await sendOnce("function (u) { return /\\/found$/.test(u) ? [409, { error: 'this lease is released' }] : null; }");
  ok(/said no: this lease is released/.test(a40.text) && !a40.on, 'the API\'s own refusal (409): "said no", the button stays off (it read "send it again in a minute")', a40);
  await p2.close();
  // the finder's own page, the server back: its own try is taken as the same find
  s.out.cfg.found = 'ok';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await told(s.page), 'the finder\'s page: taken (the same find, already there)');
  await clean(s, 'F2');
  return s;
});

scenario('a bech32 payout address in capitals: kept and sent in small letters, taken', async (b) => {
  const s = await setup(b);
  await join(s, FINDER.toUpperCase());
  ok(await told(s.page), 'taken');
  const r = await rec(s.page);
  ok(r.payout === FINDER && r.receipt && r.receipt.body.payout === FINDER, 'the payout address in small letters, in the find and in the receipt');
  return s;
});

scenario('no calendar answers: the find goes on without the timestamp', async (b) => {
  const s = await setup(b, { cfg: { calAll: 'down' } });
  await join(s);
  ok(await told(s.page), 'taken');
  ok(!s.out.ev.opened[0].ots, 'sent without an .ots');
  ok(/no calendar answered/.test(await cardText(s.page)), 'the page says so');
  return s;
});

scenario('a payout address is required to search', async (b) => {
  const s = await setup(b);
  await s.page.go(s.st.base + '/pool');
  await waitFor(s.page, "!!document.getElementById('g-start')"); await sleep(300);
  await s.page.eval("document.getElementById('g-start').click(); 1"); await sleep(500);
  eq(await s.page.eval('location.pathname'), '/pool', 'Start with no address stays on /pool');
  ok(/enter your Bitcoin address first/.test(await s.page.eval("document.getElementById('g-addr-note').textContent")), 'and says an address is needed');
  const r = await fetch(s.st.base + '/api/pool/lease', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  eq(r.status, 400, 'the API: a lease without an address is refused');
  return s;
});

// /play on a solved puzzle (#20 as the stack's radar has it: no balance): a game won here, nothing for the server
scenario('/play on a solved puzzle: the key shown with the share card, nothing sealed, kept or sent, no prize card', async (b) => {
  const s = await setup(b, {});
  const { PLAY } = require('./finder.js');
  // the engine stand-in only: /api/puzzles as the server says (#20 solved)
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PLAY.replace(/var f = window\.fetch;[\s\S]*?\}\); \};\n/, '') });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}` });
  await s.page.go(s.st.base + '/play?n=20');
  await waitFor(s.page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled", 15000); await sleep(500);
  ok((await s.page.eval("document.querySelector('#p-puzzle') ? document.querySelector('#p-puzzle').textContent : ''")).includes('#20, solved'), 'the puzzle picked: #20, solved');
  await s.page.eval("document.getElementById('p-start').click(); 1");
  ok(await waitFor(s.page, "!document.getElementById('p-found').hidden && /0*d2c55/i.test(document.getElementById('f-hex').textContent)", 15000), 'found: the key shown (it is public)');
  await sleep(1500);
  ok(await s.page.eval("!document.getElementById('f-note').hidden && /someone took the prize/.test(document.getElementById('f-note').textContent)"), '... with the note that the prize was taken long ago');
  ok(await waitFor(s.page, "!document.getElementById('f-share').hidden", 5000), '... and the share card');
  ok(await s.page.eval("document.getElementById('p-claim').hidden && !localStorage.getItem('bb-play-win')"), 'no prize card, nothing kept for the server');
  eq(s.out.ev.log.filter((x) => x.method === 'POST' && /\/api\/pool\//.test(x.path)).length, 0, 'nothing posted to the server');
  eq((await vaultOf(s.st)).length, 0, 'the server\'s vault is empty');
  return s;
});

scenario('/play: a key for an open prize, with and without a payout address: sealed to /api/pool/solo, kept by the server', async (b) => {
  let s = await playFind(b, { addr: FINDER });
  ok(await told(s.page, 'bb-play-win', 25000), 'with a payout address: sealed, sent to the server, taken');
  const o = s.out.ev.opened.filter((x) => x.path === '/api/pool/solo')[0], r = await rec(s.page).then(() => s.page.eval("JSON.parse(localStorage.getItem('bb-play-win'))"));
  ok(o && o.puzzle === 20 && o.source === 'play' && o.key === '0x' + KEY.toString(16) && o.payout === FINDER && o.commitment === r.commit && o.salt === r.salt, 'what the server got: { puzzle, source: play, key, salt, payout, commitment }', o && Object.keys(o));
  ok(await waitFor(s.page, "/Our server has your key and sends the claim itself/.test(document.getElementById('p-claim').innerText) && /the rest of the prize goes to the pool/.test(document.getElementById('p-claim').innerText)", 10000), 'the card: our server sends the claim, the rest to the pool');
  ok(!(await s.page.eval("document.documentElement.outerHTML")).includes('f-hex">' + KEY.toString(16)), 'the key box says the key is hidden');
  await clean(s, '/play');
  await s.page.close().catch(() => {}); await s.st.stop();
  s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'without one: taken too');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), '... and the card asks for the payout address (a field and a button)');
  const t = await playText(s.page);
  ok(/the prize waits for your address; after that the pool claims it, and your share is paid by hand once you write to support@bumblebeam\.org/.test(t), '... with how long the prize waits for it', t.slice(0, 600));
  ok(await s.page.eval("!!document.querySelector('#p-claim .found-bar i.n')") && /Give your payout address/.test(t), '... the bar: the step going on (orange) is the address');
  const v = await vaultOf(s.st);
  ok(v.length === 1 && v[0].source === 'play' && v[0].key === '0x' + KEY.toString(16), 'the server\'s vault has the key');
  await clean(s, '/play without an address');
  return s;
});

scenario('/play without a payout address: a wrong address refused on the spot; the right one sealed, kept and sent again, in the .bbfind; a refusal shown', async (b) => {
  const s = await playFind(b, { cfg: { addr: 'down' }, late: 3000 });
  ok(await told(s.page, 'bb-play-win', 25000), 'the find: taken (kept without an address)');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), 'the card asks for the payout address');
  await giveAddr(s.page, 'bc1qthisisnotanaddress');
  await sleep(300);
  ok(/not a Bitcoin mainnet address/.test(await s.page.eval("document.querySelector('#p-claim [data-addr-note]').textContent")) && !(await playRec(s.page)).addr && s.out.ev.addr.length === 0, 'a wrong address: refused on the spot, nothing sealed or sent');
  ok(await giveAddr(s.page, FINDER.toUpperCase()), 'the right one given (in capitals: written small)');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.sealed)})()", 10000), 'sealed and kept next to the find');
  ok(await (async () => { for (let i = 0; i < 80; i++) { if (s.out.ev.addr.length) return true; await sleep(100); } return false; })(), 'sent to /api/pool/found/address');
  const r = await playRec(s.page), a = s.out.ev.addr[0];
  ok(a && a.commitment === r.commit && a.salt === r.salt && a.payout === FINDER && Object.keys(a).length === 3, 'what the server gets, sealed: { commitment, salt, payout }', a);
  ok(r.payout === null && r.addr.payout === FINDER && !r.addr.told, 'the find keeps its own commitment (no address in it); the address not taken yet');
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 80; i++) { if (s.out.ev.addr.length >= 2) return true; await sleep(100); } return false; })() && new Set(s.out.ev.addrBodies).size === 1, 'tried again, the same sealed bytes');
  ok(await waitFor(s.page, "/Your payout address has not reached our server yet/.test(document.getElementById('p-claim').innerText)", 15000), 'after LATE: the address not delivered said, the file offered');
  const f = await savedFile(s.page, 'p-claim');
  ok(f && f.path === '/api/pool/solo' && f.sealed && f.address_request && f.address_request.path === '/api/pool/found/address' && f.address_request.sealed && f.address_request.sealed.seal === 1 && f.address_request.payout === FINDER, 'the .bbfind carries the find and the sealed address request', f && Object.keys(f));
  s.out.cfg.addr = 'refuse';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await waitFor(s.page, "/Our server refused your payout address: refused by the test/.test(document.getElementById('p-claim').innerText)", 15000), 'refused (422): the reason shown');
  ok(await s.page.eval("!!document.querySelector('#p-claim .found-bar i.bad')"), '... a red cell on the bar');
  const n = s.out.ev.addr.length;
  await sleep(2500);
  eq(s.out.ev.addr.length, n, 'not sent again by itself');
  await s.page.eval("document.querySelector('#p-claim [data-unaddr]').click(); 1");
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 5000), '"Give another address": the field again');
  await clean(s, '/play address');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// another tab of the same browser gives the payout address (sealed there, written to storage); this tab's copy
// in memory knows nothing of it. Each test page has its own storage, so the other tab is played in this one
const otherTabAddr = (page, event, payout) => page.eval(`(async function(){
  var r = JSON.parse(localStorage.getItem('bb-play-win')), x = await BBSeal.seal('/api/pool/found/address', { commitment: r.commit, salt: r.salt, payout: '${payout || FINDER}' });
  r.addr = { payout: '${payout || FINDER}', path: '/api/pool/found/address', sealed: x.body, t: Date.now() };
  localStorage.setItem('bb-play-win', JSON.stringify(r));
  ${event ? "window.dispatchEvent(new StorageEvent('storage', { key: 'bb-play-win' }));" : ''}
  return true; })()`);
const storedAddr = (page) => page.eval("(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return r&&r.addr?{payout:r.addr.payout,told:!!r.addr.told}:null})()");
scenario('a payout address given in another tab: not written away by this tab\'s older copy, and sent', async (b) => {
  const s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'the find taken, no address');
  await sleep(2500); // this tab's run settled
  await otherTabAddr(s.page, false);
  await s.page.eval("window.dispatchEvent(new Event('online')); 1"); // this tab's next run: it saves its copy
  await sleep(3000);
  const a = await storedAddr(s.page);
  ok(a && a.payout === FINDER, 'after this tab\'s run, the address the other tab gave is still kept (it was written away)', a);
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (s.out.ev.addr.length) return true; await sleep(100); } return false; })(), '... and this tab sends it');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told)})()", 10000), '... taken');
  await clean(s, 'payout in another tab');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('a payout address given in another tab: this tab hears of it at once (storage event)', async (b) => {
  const s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'the find taken, no address');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), 'the card asks for the payout address');
  await sleep(2500);
  await otherTabAddr(s.page, true);
  ok(await waitFor(s.page, "!document.querySelector('#p-claim [data-addr-in]')", 5000), 'the other tab\'s address: this card no longer asks for one');
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told)})()", 15000), 'sent and taken');
  await clean(s, 'payout in another tab, its event');
  return s;
});

// an older copy in another tab, whose card still asked, gives another address after this tab's was taken: the
// address the server took stays (the server answers another one 409), in storage and in this tab
scenario('another address given in another tab after this one was taken: the address taken stays', async (b) => {
  const s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'the find taken, no address');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), 'the card asks for the payout address');
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told)})()", 15000), 'the address taken');
  await sleep(1500);
  const na = s.out.ev.addr.length;
  for (const event of [false, true]) {
    await otherTabAddr(s.page, event, POOL);
    await s.page.eval("window.dispatchEvent(new Event('online')); 1"); // this tab's next run: it saves its copy
    await sleep(3000);
    const a = await storedAddr(s.page);
    ok(a && a.payout === FINDER && a.told, (event ? 'the other tab heard of (storage event)' : 'not heard of') + ': the address taken is kept, not the other tab\'s', a);
  }
  ok(s.out.ev.addr.length === na, 'the other address never sent', s.out.ev.addr.slice(na).map((x) => x.payout));
  ok(!/refused your payout address/.test(await cardText(s.page, 'p-claim')), 'the card shows no refusal');
  await clean(s, 'payout in another tab, taken');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('found/check says "not recorded": the find and the payout address given after it both sent again', async (b) => {
  const s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'the find taken, no address');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), 'the card asks for the payout address');
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told)})()", 15000), 'the address taken');
  await sleep(1500);
  const nf = finds(s, '/api/pool/solo').length, na = s.out.ev.addr.length;
  s.out.cfg.check = 'forget';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (finds(s, '/api/pool/solo').length > nf) return true; await sleep(100); } return false; })(), '"not recorded": the find sent again');
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (s.out.ev.addr.length > na) return true; await sleep(100); } return false; })(), '... and the address after it (it stayed "told")');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.told&&r.addr&&r.addr.told)})()", 10000), '... both taken');
  await clean(s, 'not recorded');
  return s;
});

// the find sent before its stamp, the page then reloaded (the key gone: the find can't be sealed again with the
// .ots in it); the .ots goes with found/check's proof, the server's own answer says it has it, and the find has it in
// the server's database
scenario('a .ots made after a reload (the key gone) reaches the server with found/check, until it says it has it', async (b) => {
  const s = await setup(b, { cfg: { blockCard: true } });
  await join(s);
  ok(await told(s.page), 'the find taken, before any stamp (the card\'s scripts, and claim.js\'s stamp, not loaded)');
  await sleep(1500);
  let r = await rec(s.page);
  ok(!r.ots && !r.stamped && !s.out.ev.opened.some((x) => x.ots), '... no .ots made or sent yet', { ots: !!r.ots, stamped: r.stamped });
  const nFinds = finds(s).length;
  s.out.cfg.blockCard = false;
  await reload(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.ots&&r.stamped)})()", 20000), 'reloaded: stamped now, the .ots kept');
  r = await rec(s.page);
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (s.out.ev.checkOts.length) return true; await sleep(100); } return false; })(), 'the .ots went to found/check (it never reached the server: no key to seal the find with it again)');
  const c = s.out.ev.checkOts[0];
  ok(c && c.commitment === r.commit && c.salt === r.salt && c.ots === r.ots && K.otsRead(K.unb64(c.ots)).digest === r.commit && Object.keys(c).filter((k) => k !== 't').length === 3, 'sealed: { commitment, salt, ots }, the .ots of this commitment', c && Object.keys(c));
  eq(finds(s).length, nFinds, '... the find itself not sent again (it can\'t be sealed anew)');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.otsTold)})()", 10000), 'the server has it ({ ots: true }): kept as told');
  const n = s.out.ev.checkOts.length, nChecks = s.out.ev.log.filter((x) => x.kind === 'check').length;
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await (async () => { for (let i = 0; i < 100; i++) { if (s.out.ev.log.filter((x) => x.kind === 'check').length > nChecks) return true; await sleep(100); } return false; })(), 'found/check asked again');
  await sleep(500);
  eq(s.out.ev.checkOts.length, n, '... without the .ots now');
  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(s.st.dir + '/pool.db');
  let row; try { row = db.prepare('SELECT ots FROM finds WHERE commitment = ?').get(r.commit); } finally { db.close(); }
  ok(row && row.ots === r.ots, 'the find has this .ots in the server\'s database', row);
  await clean(s, 'ots after a reload');
  return s;
});

// a server that takes found/check's proof but not the .ots with it (it does not stamp the commitment, it is too
// big): the .ots goes three times, then no more (each is up to ~30 KB, every minute)
scenario('a .ots the server does not take goes with found/check three times, then no more', async (b) => {
  const s = await setup(b, { cfg: { blockCard: true } });
  await join(s);
  ok(await told(s.page), 'the find taken, before any stamp');
  s.out.cfg.blockCard = false; s.out.cfg.check = 'otsDropped';
  await reload(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.ots&&r.stamped)})()", 20000), 'reloaded: stamped now, the .ots kept');
  const checks = () => s.out.ev.log.filter((x) => x.kind === 'check').length;
  for (let i = 0; i < 6; i++) {
    const n = checks();
    await s.page.eval("window.dispatchEvent(new Event('online')); 1");
    for (let j = 0; j < 50 && checks() === n; j++) await sleep(100);
    await sleep(300);
  }
  eq(s.out.ev.checkOts.length, 3, 'the .ots sent with found/check three times, not with every check (' + checks() + ' checks)');
  const r = await rec(s.page);
  ok(r.otsGaveUp && !r.otsTold, '... then given up (kept in the record), not taken as told', { otsTries: r.otsTries, otsGaveUp: r.otsGaveUp });
  await clean(s, 'ots not taken');
  return s;
});

// a found/check carrying the .ots that the server (or a proxy in front of it) refuses with a 4xx (413: a body
// over its limit): asked again without it each time, and the .ots goes three times, then no more
scenario('a .ots refused with found/check (413) goes three times, then no more', async (b) => {
  const s = await setup(b, { cfg: { blockCard: true } });
  await join(s);
  ok(await told(s.page), 'the find taken, before any stamp');
  s.out.cfg.blockCard = false; s.out.cfg.check = 'otsTooBig';
  await reload(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.ots&&r.stamped)})()", 20000), 'reloaded: stamped now, the .ots kept');
  const checks = () => s.out.ev.log.filter((x) => x.kind === 'check').length;
  for (let i = 0; i < 6; i++) {
    const n = checks();
    await s.page.eval("window.dispatchEvent(new Event('online')); 1");
    for (let j = 0; j < 50 && checks() === n; j++) await sleep(100);
    await sleep(300);
  }
  eq(s.out.ev.checkOts.length, 3, 'the .ots sent with found/check three times, not with every check (' + checks() + ' checks)');
  const r = await rec(s.page);
  ok(r.otsGaveUp && !r.otsTold, '... then given up (kept in the record), not taken as told', { otsTries: r.otsTries, otsGaveUp: r.otsGaveUp });
  await clean(s, 'ots too big');
  return s;
});

// a proxy's 4xx that is not the server's refusal nor a body over a limit (408: a slow upload timed out; a 403 or
// 404 page in front of the API) says nothing of the .ots: it goes again, not counted in the three tries
scenario('a .ots answered by a proxy\'s 408 page with found/check is sent again, not given up after three', async (b) => {
  const s = await setup(b, { cfg: { blockCard: true } });
  await join(s);
  ok(await told(s.page), 'the find taken, before any stamp');
  s.out.cfg.blockCard = false; s.out.cfg.check = 'otsProxy';
  await reload(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&r.ots&&r.stamped)})()", 20000), 'reloaded: stamped now, the .ots kept');
  const checks = () => s.out.ev.log.filter((x) => x.kind === 'check').length;
  for (let i = 0; i < 5; i++) {
    const n = checks();
    await s.page.eval("window.dispatchEvent(new Event('online')); 1");
    for (let j = 0; j < 50 && checks() === n; j++) await sleep(100);
    await sleep(300);
  }
  const r = await rec(s.page);
  ok(s.out.ev.checkOts.length >= 4 && !r.otsGaveUp && !r.otsTries, 'the .ots sent with every check (' + s.out.ev.checkOts.length + '), not counted, not given up', { otsTries: r.otsTries, otsGaveUp: r.otsGaveUp });
  await clean(s, 'ots proxy');
  return s;
});

scenario(NEEDS_S + '/play with a payout address: split as in the pool, the finder\'s share in the receipt', async (b) => {
  const s = await playFind(b, { addr: FINDER });
  ok(await told(s.page, 'bb-play-win', 25000), 'taken');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.receipt)})()", 10000), 'the receipt');
  const r = await playRec(s.page);
  eq(Number(r.receipt.body.finder_sats), SHARE20, 'the receipt: the finder\'s share (floor(n/10) - 1 BTC), not the whole prize');
  ok((await playText(s.page)).includes(K.btc(SHARE20) + ' BTC goes to your address'), 'the card names it');
  return s;
});

scenario(NEEDS_S + '/play without a payout address, given in time: the claim to it, the receipt for it, the key published', async (b) => {
  const s = await playFind(b, {});
  ok(await told(s.page, 'bb-play-win', 25000), 'kept');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.deadline)})()", 10000), 'the server names the deadline');
  let r = await playRec(s.page);
  ok(r.deadline > Date.now() + 23 * 3600e3 && r.deadline < Date.now() + 25 * 3600e3, '... 24 hours from now');
  ok(/left\)/.test(await playText(s.page)), '... counted down on the card');
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told)})()", 15000), 'the address taken');
  ok(await waitFor(s.page, "/goes to your address: the finder’s bonus, as in the pool/.test(document.getElementById('p-claim').innerText) && /sends the claim itself/.test(document.getElementById('p-claim').innerText)", 10000), 'the card: the share, sent to the address');
  r = await playRec(s.page);
  ok(r.receipt && K.receiptVerify(r.receipt) && r.receipt.body.payout === FINDER && Number(r.receipt.body.finder_sats) === SHARE20 && r.receipt.body.commitment === r.commit, 'a receipt for this payout address and the share');
  ok(/signed with the published key/.test(await playText(s.page)), '... checked by the card');
  const c = await checkOf(s.st, r);
  ok(c.recorded && c.status === 'pending' && c.payout === FINDER && Array.isArray(c.txids) && c.txids.length >= 1, 'found/check: pending, the claim sent to the address', c);
  const txid = c.txids[c.txids.length - 1];
  for (let i = 0; i < 50 && !s.st.mock.txs[txid]; i++) await sleep(100);
  s.st.mock.mine(txid);
  for (let i = 0; i < 50 && !((await findsOf(s.st)).finds[0] || {}).key; i++) await sleep(200);
  await s.page.go(s.st.base + '/play');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.done&&r.key)})()", 20000), 'the key published, taken by the page (its commitment with no address)');
  ok(await waitFor(s.page, "/The prize is spent: " + K.btc(SHARE20).replace('.', '\\.') + " BTC went to your address/.test(document.getElementById('p-claim').innerText)", 10000), '"The prize is spent: ' + K.btc(SHARE20) + ' BTC went to your address"');
  // /proof verifies it, and its committed data is what the commitment was made over (no address)
  await s.page.go(s.st.base + '/proof');
  await waitFor(s.page, "document.readyState === 'complete' && !!document.querySelector('[data-verify]') && !document.querySelector('[data-verify]').disabled");
  await s.page.eval("document.querySelector('[data-verify]').click(); 1");
  await waitFor(s.page, "document.querySelector('.proof-checks').dataset.result");
  const v = await s.page.eval("({ result: document.querySelector('.proof-checks').dataset.result, text: document.querySelector('.proof-checks').innerText })");
  ok(v.result === 'ok' && /no address/.test(v.text), '/proof: Verify passes (the commitment over no address)', v.text);
  await s.page.eval(`window.__files = []; URL.createObjectURL = function (b) { window.__files.push(b); return 'blob:x'; }; HTMLAnchorElement.prototype.click = function () {}; document.querySelector('[data-bytes]').click(); 1`);
  ok(await waitFor(s.page, 'window.__files.length >= 1', 5000), 'the committed data saved');
  const digest = await s.page.eval("window.__files[0].arrayBuffer().then(function (a) { return crypto.subtle.digest('SHA-256', a); }).then(function (d) { return Array.from(new Uint8Array(d)).map(function (x) { return x.toString(16).padStart(2, '0'); }).join(''); })");
  eq(digest, r.commit, '... its SHA-256 is the commitment');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario(NEEDS_S + '/send: a .bbfind with the address given after the find delivers both, the find first', async (b) => {
  const s = await playFind(b, { cfg: { addr: 'down' }, late: 1000 });
  ok(await told(s.page, 'bb-play-win', 25000), 'kept');
  await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000);
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-sealed]')", 15000), 'the address not delivered: the file offered');
  const f = await savedFile(s.page, 'p-claim');
  const p2 = await b.page(390);
  await p2.send('Page.addScriptToEvaluateOnNewDocument', { source: RECEIPT_KEY });
  await p2.go(s.st.base + '/send');
  await waitFor(p2, "!!document.getElementById('sf-file')", 10000);
  await p2.eval(`(function(){ var dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(f))}], 'find.bbfind', { type: 'application/json' })); var i = document.getElementById('sf-file'); i.files = dt.files; i.dispatchEvent(new Event('change')); return 1; })()`);
  ok(await waitFor(p2, "!document.getElementById('sf-acts').hidden && /given after the find/.test(document.getElementById('sf-what').innerText)", 5000), 'shown: the payout address given after the find');
  await p2.eval("document.getElementById('sf-send').click(); 1");
  ok(await waitFor(p2, "/Payout address\\s*our server has it/.test(document.getElementById('sf-out').innerText) && /Its state/.test(document.getElementById('sf-out').innerText)", 15000), 'sent: the find, then the address', await p2.eval("document.getElementById('sf-out').innerText"));
  const t2 = await p2.eval("document.getElementById('sf-out').innerText");
  ok(/sends the claim/.test(t2) && /signed with the published key/.test(t2), 'its state: pending, the receipt for the address checked against the file', t2);
  const c = await checkOf(s.st, f);
  ok(c.status === 'pending' && c.payout === FINDER, 'found/check: pending, to the address', c);
  await p2.close();
  return s;
});

scenario(NEEDS_S + '/play without a payout address in time (LUCKY_HOURS short): the pool claims it; the address given late: owed', async (b) => {
  const s = await playFind(b, { env: { LUCKY_HOURS: String(8 / 3600) } });
  ok(await told(s.page, 'bb-play-win', 25000), 'kept');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.deadline)})()", 10000), 'the deadline named');
  const r = await playRec(s.page);
  ok(r.deadline - Date.now() < 10000, '... in 8 s here', r.deadline - Date.now());
  ok(await waitFor(s.page, "/The time for the address .* is over: the pool claims the prize/.test(document.getElementById('p-claim').innerText)", 20000), 'the deadline passed: said on the card, the field still there');
  for (let i = 0; i < 60; i++) { const c = await checkOf(s.st, r); if (c.status !== 'kept') break; await sleep(500); }
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.status==='owed')})()", 15000), 'the address given late: owed');
  const t = await playText(s.page);
  ok(/The pool claimed the prize/.test(t) && t.includes(K.btc(SHARE20) + ' BTC, goes to ' + FINDER + ' by hand') && /nothing for you to do/.test(t), 'the card: the pool claimed it, the share goes to the address by hand', t.slice(0, 500));
  const c = await checkOf(s.st, r);
  ok(c.status === 'owed' && c.payout === FINDER && Number(c.finder_sats) === SHARE20, 'found/check: owed, the address and the share', c);
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// the lucky key on #20 made to hit: Math.random returns 0xd2c55's five digits once (the first digit runs from 8)
const HIT = `(function(){ var g = crypto.getRandomValues.bind(crypto); crypto.getRandomValues = function (a) { if (a instanceof Uint32Array && a.length === 5 && !localStorage.getItem('bb-lucky-win')) { a.set([5, 2, 12, 5, 5]); return a; } return g(a); }; })();`;
scenario('home: the lucky key hits an open prize: the key hidden at once, sealed to the server', async (b) => {
  const s = await setup(b);
  const { PLAY } = require('./finder.js');
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PLAY });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: HIT });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}` });
  await s.page.go(s.st.base + '/');
  ok(await waitFor(s.page, "!!document.querySelector('#target-try.found')", 20000), 'a draw opens #20');
  ok(await told(s.page, 'bb-lucky-win', 25000), 'sealed, sent, taken');
  ok(await s.page.eval("Array.prototype.every.call(document.querySelectorAll('#target-try i.o'), function (i) { return i.textContent === '•'; })"), 'the key\'s digits are dots');
  ok(await waitFor(s.page, "/Our server has your key/.test((document.getElementById('lucky-claim')||{}).innerText||'')", 10000), 'the card under the tile says the server has it');
  ok(s.out.ev.opened.some((x) => x.source === 'lucky'), 'sent as the lucky key\'s');
  await s.page.go(s.st.base + '/');
  ok(await waitFor(s.page, "!!document.querySelector('#target-try.found') && !document.getElementById('lucky-claim').hidden", 20000), 'a reload: the tile found, the card there');
  await clean(s, 'lucky');
  return s;
});

// keep.js's take() fails the first n times (a seal that could not be made), then works
const FAIL_TAKE = (n) => `(function(){ var k; Object.defineProperty(window, 'BBKeep', { configurable: true, get: function () { return k; }, set: function (v) {
  var t = v.take, left = ${n}; window.__takeTries = 0;
  v.take = function () { window.__takeTries++; if (left > 0) { left--; return Promise.reject(new Error('the seal failed (test)')); } return t.apply(this, arguments); }; k = v; } }); })();`;
// /play's stand-in engine hits the key (onHit), then its last readback fails: the search's handle rejects
const PLAY_LOST = (() => {
  const { PLAY } = require('./finder.js');
  const a = PLAY.replace('search: function (from, to, targets, onP) {', 'search: function (from, to, targets, onP, opts) {')
    .replace('h.done = new Promise(function (r) {', 'h.done = new Promise(function (r, j) {')
    .replace(/r\(0x([0-9a-f]+)n\);/, "if (opts && opts.onHit) opts.onHit(0x$1n, 0); j(new Error('the device was lost (test)'));");
  if (a === PLAY || !a.includes('opts.onHit') || !a.includes('j(new Error')) throw new Error('PLAY_LOST: the stand-in changed');
  return a;
})();
scenario('/play: the key hit, then the last readback fails: the key sealed, kept and sent all the same', async (b) => {
  const s = await setup(b);
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PLAY_LOST });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}` });
  await s.page.go(s.st.base + '/play?n=lottery');
  await waitFor(s.page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled", 15000); await sleep(500);
  await s.page.eval("document.getElementById('p-start').click(); 1");
  ok(await told(s.page, 'bb-play-win', 25000), 'the find kept and taken by the server (it was lost: the key lived only in the rejected handle)');
  ok(/the device was lost/.test(await s.page.eval("document.getElementById('r-log').innerText")), '... the readback\'s error in the log');
  ok(await waitFor(s.page, "/found/.test(document.getElementById('p-state-t').textContent) && !document.getElementById('p-claim').hidden", 10000), '... and still the find: "found", its card');
  await clean(s, '/play readback');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('/play: the first seal fails: tried again (every 10 s), the key not lost', async (b) => {
  const s = await playFind(b, { addr: FINDER, scripts: [FAIL_TAKE(1)] });
  ok(await waitFor(s.page, "/could not be sealed in this browser yet/.test(document.getElementById('r-log').innerText)", 15000), 'the failed seal said: tried again every 10 s');
  ok(await told(s.page, 'bb-play-win', 30000), 'sealed at the next try, kept and taken (it was given up: the key hidden and held nowhere)');
  ok(await s.page.eval('window.__takeTries') >= 2, '... take() asked again', await s.page.eval('window.__takeTries'));
  await clean(s, '/play seal');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('home: the lucky key hits and its first seal fails: tried again, the key not lost', async (b) => {
  const s = await setup(b);
  const { PLAY } = require('./finder.js');
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PLAY });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: HIT });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: FAIL_TAKE(1) });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}` });
  await s.page.go(s.st.base + '/');
  ok(await waitFor(s.page, "!!document.querySelector('#target-try.found')", 20000), 'a draw opens #20');
  ok(await waitFor(s.page, "/could not be sealed in this browser yet/.test((document.getElementById('lucky-claim')||{}).innerText||'')", 10000), 'the failed seal said under the tile');
  ok(await told(s.page, 'bb-lucky-win', 30000), 'sealed at the next try, kept and taken (it was swallowed: the key gone)');
  ok(await waitFor(s.page, "/Our server has your key/.test((document.getElementById('lucky-claim')||{}).innerText||'')", 10000), 'then the card');
  await clean(s, 'lucky seal');
  return s;
});

// the pool's stand-in engine also tells the page of its hit at once (onHit), as the real one does
const POOL_ONHIT = (() => {
  const { ENGINE } = require('./finder.js');
  const a = ENGINE.replace('search: function (from, to, targets, onP) {', 'search: function (from, to, targets, onP, opts) {')
    .replace('return k >= from && k <= to ? k : null;', 'if (k >= from && k <= to && opts && opts.onHit) opts.onHit(k, 0); return k >= from && k <= to ? k : null;');
  if (a === ENGINE || !a.includes('opts.onHit(k, 0)')) throw new Error('POOL_ONHIT: the stand-in changed');
  return a;
})();
// win(): the seal asked for by the search's onHit (keptP), or by win() itself
for (const [how, engine] of [['win() seals', null], ['onHit seals', POOL_ONHIT]]) {
  scenario('pool (' + how + '): the first seal fails: tried again (every 10 s), the key not lost', async (b) => {
    const s = await setup(b);
    if (engine) await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: engine });
    await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: FAIL_TAKE(1) });
    await join(s);
    ok(await waitFor(s.page, "/could not be sealed in this browser yet/.test((document.getElementById('r-log')||{}).innerText||'')", 15000), 'the failed seal said in the log: tried again every 10 s');
    ok(await told(s.page, 'bb-win', 30000), 'sealed at the next try, kept and taken (the key not lost)');
    ok(await s.page.eval('window.__takeTries') >= 2, '... take() asked again', await s.page.eval('window.__takeTries'));
    ok(await waitFor(s.page, "!!document.getElementById('claim') && !document.getElementById('claim').hidden && /Our server has your find/.test(document.getElementById('claim').innerText)", 10000), 'then the card');
    await clean(s, 'pool seal (' + how + ')');
    eq(s.errors.length, 0, 'no script errors', s.errors);
    return s;
  });
}

scenario('a receipt signed with a key that is not the published one: shown as worthless', async (b) => {
  const s = await setup(b, { realReceiptKey: true });
  await join(s);
  ok(await told(s.page), 'taken');
  ok(await waitFor(s.page, "/NOT with the key the pool publishes/.test(document.getElementById('claim').innerText)", 10000), 'the page says the receipt proves nothing');
  return s;
});

scenario('/proof: a published find verifies in the browser; tampered ones are flagged', async (b) => {
  const s = await setup(b);
  await join(s);
  ok(await told(s.page), 'a find, taken');
  const r = await rec(s.page);
  await s.page.go(s.st.base + '/proof');
  await sleep(1500);
  ok(!(await s.page.eval("!!document.querySelector('.proof-find')")), '/proof lists nothing while the claim waits for its block');
  const c = await checkOf(s.st, r), txid = c.txids[c.txids.length - 1];
  for (let i = 0; i < 50 && !s.st.mock.txs[txid]; i++) await sleep(100);
  s.st.mock.mine(txid, null, 1);
  for (let i = 0; i < 50 && !(await findsOf(s.st)).finds[0]; i++) await sleep(200);
  await s.page.go(s.st.base + '/proof');
  ok(await waitFor(s.page, "!!document.querySelector('.proof-find')"), '/proof lists the find once its claim is in a block');
  const t = await s.page.eval("document.querySelector('.proof-find').innerText");
  ok(/waiting for the prize to be spent/.test(t) && !(await keyOnScreen(s.page)), 'pending: commitment and .ots only, no key');
  s.st.mock.tip += 5;
  for (let i = 0; i < 50 && !((await findsOf(s.st)).finds[0] || {}).key; i++) await sleep(200);
  // work: the work part BBKit.workSats gives on the page (#20 has none: made-up shares need one to check against)
  async function verifyWith(tamper, work) {
    await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__tamper = ${JSON.stringify(tamper || null)}; (function(){ var f = window.fetch; window.fetch = function (u, o) { return f.apply(this, arguments).then(function (r) { if (!window.__tamper || String(u).indexOf('/api/pool/finds') < 0 || /\\.ots$/.test(String(u))) return r; return r.json().then(function (j) { var x = j.finds[0], t = window.__tamper; Object.keys(t).forEach(function (k) { x[k] = t[k]; }); return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } }); }); }); }; })();` });
    await s.page.go(s.st.base + '/proof');
    await waitFor(s.page, "document.readyState === 'complete' && !!document.querySelector('[data-verify]') && !document.querySelector('[data-verify]').disabled");
    if (work != null) await s.page.eval(`window.BBKit.workSats = function () { return ${Number(work)}; }; 1`);
    await s.page.eval("document.querySelector('[data-verify]').click(); 1");
    await waitFor(s.page, "document.querySelector('.proof-checks').dataset.result");
    return s.page.eval("({ result: document.querySelector('.proof-checks').dataset.result, bad: [...document.querySelectorAll('.proof-checks li.bad b')].map(function (b) { return b.textContent; }), text: document.querySelector('.proof-checks').innerText })");
  }
  // the receipt the finder's card keeps, checked on /proof, then with its share changed
  async function checkFile(tamper, given) {
    if (given === undefined) await s.page.go(s.st.base + '/proof'); // given: on the page as it is (a swept find listed)
    await waitFor(s.page, "!!document.getElementById('rc-file') && !!document.querySelector('.proof-find')");
    await s.page.eval(`(function(){ var r = ${given ? JSON.stringify(given) : "JSON.parse(localStorage.getItem('bb-win')).receipt"}; ${tamper ? 'r = JSON.parse(JSON.stringify(r)); r.body.finder_sats += 100000000;' : ''}
      var dt = new DataTransfer(); dt.items.add(new File([JSON.stringify({ puzzle: r.body.puzzle, signed_receipt: r })], 'receipt.json', { type: 'application/json' }));
      var i = document.getElementById('rc-file'); i.files = dt.files; i.dispatchEvent(new Event('change')); return 1; })()`);
    await waitFor(s.page, "!!document.getElementById('rc-out').dataset.result");
    return s.page.eval("({ result: document.getElementById('rc-out').dataset.result, text: document.getElementById('rc-out').innerText })");
  }
  let rf = await checkFile(false);
  ok(rf.result === 'ok' && /Signature\s+it holds/.test(rf.text), 'a saved receipt checked on /proof: the signature holds', rf.text);
  rf = await checkFile(true);
  ok(rf.result === 'bad' && /does not hold/.test(rf.text), 'a receipt with its share changed: the signature does not hold', rf.text);
  let v;
  // Verify pressed while the page's list is still on its way (the server draws the finds, buttons and all): done once it is there
  const early = async (how) => {
    await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: "(function(){ var how = sessionStorage.getItem('t-finds'), f = window.fetch; if (!how) return; window.fetch = function (u) { var a = arguments, t = this; if (!/\\/api\\/pool\\/finds$/.test(String(u))) return f.apply(t, a); return new Promise(function (r) { setTimeout(r, 2500); }).then(function () { return sessionStorage.getItem('t-finds') === 'down' ? Promise.reject(new TypeError('down')) : f.apply(t, a); }); }; })()" });
    // the server keeps a filled page some seconds: until it is the one with the find
    for (let i = 0; i < 100 && !/data-verify>/.test(await fetch(s.st.base + '/proof').then((r) => r.text())); i++) await sleep(300);
    await s.page.eval(`sessionStorage.setItem('t-finds', '${how}'); 1`);
    await s.page.go(s.st.base + '/proof');
    ok(await waitFor(s.page, "document.readyState === 'complete' && !!document.querySelector('[data-verify]:not([disabled])')"), 'the finds are drawn before the list (' + how + ')');
    const drawn = await s.page.eval("performance.now() < 2400 && !!document.querySelector('[data-verify]:not([disabled])')");
    await s.page.eval("document.querySelector('[data-verify]').click(); 1");
    const now = await s.page.eval("document.querySelector('.proof-checks').innerText");
    ok(drawn, '... by the server, the list not there yet');
    ok(/Checking/.test(now), '... Verify pressed at once: "Checking"', now);
    await waitFor(s.page, how === 'down' ? "/cannot be reached/.test(document.querySelector('.proof-checks').innerText)" : "document.querySelector('.proof-checks').dataset.result");
    const r = await s.page.eval("({ result: document.querySelector('.proof-checks').dataset.result || '', text: document.querySelector('.proof-checks').innerText })");
    await s.page.eval("sessionStorage.removeItem('t-finds'); 1");
    return r;
  };
  v = await early('slow');
  ok(v.result === 'ok', '... every check passes once the list is there', v.text);
  v = await early('down');
  ok(!v.result && /our server cannot be reached/.test(v.text), '... our server not answering: said so', v.text);
  await s.page.eval("document.querySelector('[data-verify]').click(); 1");
  ok(await waitFor(s.page, "document.querySelector('.proof-checks').dataset.result === 'ok'"), '... and once it answers again, the next press checks it, with no reload');
  v = await verifyWith(null);
  eq(v.result, 'ok', 'Verify: every check passes', v.text);
  ok(/Transaction\s+signed with the key, .*the coins as our server lists them \(neither mempool\.bumblebeam\.org nor mempool\.space answered\)/.test(v.text) && /Prize spent\s+neither mempool\.bumblebeam\.org nor mempool\.space answered/.test(v.text) && /<li class="warn"><b>Prize spent/.test(await s.page.eval("document.querySelector('.proof-checks').innerHTML")),
    '... neither mempool.bumblebeam.org nor mempool.space answering: the coins as our server lists them, "Prize spent" a warning, both named', v.text);
  // a swept find (the pool's own sweep: finder_sats 0 in its receipt): no "0 BTC to" the pool's address. This find
  // made one: its receipt signed again with no share, marked swept as the server marks one
  const f0 = (await findsOf(s.st)).finds[0], rc0 = K.receiptSign(BigInt('0x' + '33'.repeat(32)), Object.assign({}, f0.receipt.body, { finder_sats: 0, lease: 'play' }));
  rf = await checkFile(false, rc0);
  ok(/To the finder\s+none: a receipt with no share/.test(rf.text) && !/0 BTC to/.test(rf.text), 'a receipt file with no share, its find not listed as swept: "none", not "0 BTC to <address>"', rf.text);
  v = await verifyWith({ swept: true, source: 'play', finder_sats: 0, receipt: rc0 });
  ok(/Pool receipt\s+signed with the published key at .*no finder’s share: the prize goes to the pool/.test(v.text) && /Transaction\s+signed with the key, .* to the pool’s address .*no finder: the prize went to the pool/.test(v.text) && !/0 BTC to/.test(v.text), 'Verify of a swept find: the receipt and the claim say the prize went to the pool, no finder (it said "0 BTC to" the pool\'s address)', v.text);
  ok(await s.page.eval("/To the finder\\s*none: no finder, the prize went to the pool/i.test(document.querySelector('.proof-find').innerText) && /Payout address \\(the pool’s\\)/i.test(document.querySelector('.proof-find').innerText)"), '... its card: "To the finder: none", the payout address the pool\'s', await s.page.eval("document.querySelector('.proof-find').innerText"));
  rf = await checkFile(false, rc0);
  ok(/To the finder\s+none: no finder, the prize went to the pool/.test(rf.text), '... its receipt file: "none: no finder, the prize went to the pool"', rf.text);
  // the work shares (#20 has no work part: these are made up): each paid at least its sats to its address, or flagged;
  // the card lists them
  v = await verifyWith({ shares: [{ addr: POOL, keys: 5e9, sats: 1000 }] }, 1000);
  ok(v.result === 'ok' && /Transaction\s+signed with the key, .*BTC to the finder .* and 0\.00001 BTC to 1 searcher of the top, each at least its work share/.test(v.text), 'a work share the claim pays (to the pool\'s address here): Verify passes, naming it', v.text);
  ok(await s.page.eval("/Work shares: 0\\.00001 BTC to 1 searcher of #20/.test(document.querySelector('.proof-find').innerText)"), '... the card lists the shares', await s.page.eval("document.querySelector('.proof-find').innerText"));
  v = await verifyWith({ shares: [{ addr: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', keys: 5e9, sats: 1e6 }] }, 1e6);
  ok(v.result === 'bad' && v.bad.includes('Transaction') && /less than their work share to 1 searcher: bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq 0 of 0\.01 BTC/.test(v.text), 'a work share the claim does not pay: the transaction is flagged', v.text);
  v = await verifyWith({ shares: [{ addr: POOL, keys: 1, sats: 700 }, { addr: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', keys: 1, sats: 600 }] }, 1300);
  ok(v.result === 'bad' && v.bad.includes('Transaction') && /not the work part split by the keys listed/.test(v.text), 'work shares that are not the work part split by the keys listed: flagged', v.text);
  v = await verifyWith({ salt: 'ab'.repeat(32) });
  ok(v.result === 'bad' && v.bad.includes('Commitment'), 'a changed salt: the commitment is flagged', v.bad);
  v = await verifyWith({ key: '0xd2c56' });
  ok(v.result === 'bad' && v.bad.includes('Key'), 'a changed key: the key is flagged', v.bad);
  v = await verifyWith({ payout: POOL });
  ok(v.result === 'bad' && v.bad.includes('Commitment'), 'another payout address: the commitment is flagged', v.bad);
  // a find whose key lies just past its piece's end (the GPU engine walks past it): the piece check says so and
  // passes; farther past it, it is flagged
  const size = 1n << 16n, end = KEY - 100n;
  v = await verifyWith({ piece: { from: '0x' + (end - size + 1n).toString(16), to: '0x' + end.toString(16) } });
  ok(v.result === 'ok' && /the key lies 100 keys past the end of the piece searched/.test(v.text), 'the key 100 keys past the piece\'s end: Verify passes, saying so (it was flagged: "not between")', v.text);
  v = await verifyWith({ piece: { from: '0x' + (KEY - 2n * size).toString(16), to: '0x' + (KEY - size - 1n).toString(16) } });
  ok(v.result === 'bad' && v.bad.includes('Piece') && /not between/.test(v.text), 'a whole piece past its end: the piece is flagged', v.bad);
  // Verify's explorers, per request: mempool.bumblebeam.org first, mempool.space when it does not answer; the text
  // names the one that answered
  const f1 = (await findsOf(s.st)).finds[0], H = f1.spend.height || 100;
  const esplora = (o) => (p) => /\/utxo$/.test(p) ? (o.left || []) : { txid: f1.spend.txid, status: o.unconfirmed ? { confirmed: false } : { confirmed: true, block_height: H }, vin: (f1.coins || []).map((c) => ({ txid: c.txid, vout: c.vout, prevout: { value: c.value } })) };
  const asked = (from) => s.out.ev.log.slice(from).filter((x) => x.kind === 'mempool' && x.method === 'GET').map((x) => x.host + x.path.replace(/^\/api\/(tx|address)\/.*?(\/utxo)?$/, ' $1$2'));
  for (const how of ['error', 'html', 'down']) {
    s.out.cfg.mempool = { 'mempool.bumblebeam.org': how === 'down' ? undefined : how, 'mempool.space': esplora({}) };
    const from = s.out.ev.log.length;
    v = await verifyWith(null);
    const q = asked(from);
    ok(v.result === 'ok' && new RegExp('Transaction\\s+signed with the key, .*in block ' + H + ', checked with mempool\\.space').test(v.text) && /Prize spent\s+no coin of the prize is left on the address \(mempool\.space\)/.test(v.text) && !/mempool\.bumblebeam\.org/.test(v.text),
      'mempool.bumblebeam.org ' + { error: 'answering 503', html: 'answering a page that is not JSON', down: 'not reachable' }[how] + ': each lookup asked mempool.space after it, and the text names mempool.space', v.text);
    eq(JSON.stringify(q), JSON.stringify(['mempool.bumblebeam.org tx', 'mempool.space tx', 'mempool.bumblebeam.org address/utxo', 'mempool.space address/utxo']), '... mempool.bumblebeam.org asked first for each lookup, then mempool.space');
  }
  s.out.cfg.mempool = { 'mempool.bumblebeam.org': esplora({}), 'mempool.space': esplora({}) };
  let from = s.out.ev.log.length;
  v = await verifyWith(null);
  ok(v.result === 'ok' && new RegExp('Transaction\\s+signed with the key, .*in block ' + H + ', checked with mempool\\.bumblebeam\\.org').test(v.text) && /Prize spent\s+no coin of the prize is left on the address \(mempool\.bumblebeam\.org\)/.test(v.text) && !/mempool\.space/.test(v.text),
    'mempool.bumblebeam.org answering: the text names it', v.text);
  eq(JSON.stringify(asked(from)), JSON.stringify(['mempool.bumblebeam.org tx', 'mempool.bumblebeam.org address/utxo']), '... and mempool.space is not asked');
  // the same levels as before, whoever answered: a coin of the prize left is flagged, a claim not confirmed is no proof
  s.out.cfg.mempool = { 'mempool.bumblebeam.org': esplora({ unconfirmed: true, left: [{ txid: 'ab'.repeat(32), vout: 0, value: 1e8 }] }), 'mempool.space': esplora({}) };
  from = s.out.ev.log.length;
  v = await verifyWith(null);
  ok(v.result === 'bad' && v.bad.includes('Prize spent') && /Prize spent\s+1 coins of the prize are still on the address \(mempool\.bumblebeam\.org\)/.test(v.text) && /Transaction\s+signed with the key, .*mempool\.bumblebeam\.org does not show it confirmed/.test(v.text) && !v.bad.includes('Transaction'),
    'mempool.bumblebeam.org answering a coin left and the claim unconfirmed: "Prize spent" flagged, the claim checked against our server\'s coins, both named', v.text);
  eq(JSON.stringify(asked(from)), JSON.stringify(['mempool.bumblebeam.org tx', 'mempool.bumblebeam.org address/utxo']), '... an answer that disagrees is still an answer: mempool.space is not asked');
  s.out.cfg.mempool = {};
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// a stand-in engine whose readback already on its way when Stop is pressed still brings the key (as gpu.js handles its
// last readback after a stop); window.__noHit: it brings nothing
const STOPHIT = `(function(){
  var b; Object.defineProperty(window, 'BBP', { configurable: true, get: function () { return b; }, set: function (v) { b = v;
    v.hasGpu = function () { return true; };
    v.gpuQuiet = async function () { return { K: 24, threads: 1, info: {}, shape: function () { return '24/1/1'; }, search: function (from, to, targets, onP, opts) {
      var h = { stop: function () { window.__stopped = true; } };
      window.__searching = true;
      h.done = (async function () { await new Promise(function (r) { setTimeout(r, 1500); });
        var k = 0x${KEY.toString(16)}n; if (window.__noHit || k < from || k > to) return null; opts.onHit(k, 0); return k; })();
      return h; } }; };
  } });
})();`;
scenario('Stop in the first second of a piece: the lease is not given back while a readback can still bring the key', async (b) => {
  const s = await setup(b);
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: STOPHIT });
  await join(s);
  ok(await waitFor(s.page, 'window.__searching === true', 15000), 'the search started');
  await s.page.eval("document.getElementById('j-stop').click(); 1");
  ok(await waitFor(s.page, 'window.__stopped === true', 2000), 'Stop pressed before any progress');
  const { DatabaseSync } = require('node:sqlite');
  const leases = () => { const db = new DatabaseSync(s.st.dir + '/pool.db', { readOnly: true }); try { return db.prepare('SELECT id, status FROM leases').all(); } finally { db.close(); } };
  await sleep(500);
  ok(leases().every((l) => l.status === 'open'), 'while the search can still bring the key, its lease is not given back', leases());
  ok(await told(s.page), 'the key of the readback in flight: sealed, sent and taken');
  const r = await rec(s.page), c = await checkOf(s.st, r);
  ok(!r.refused && c.recorded && c.status === 'pending', 'a find with its prize (not 409, not a piece given back)', c);
  ok(leases().some((l) => l.status === 'found'), '... its lease closed as the find\'s', leases());
  return s;
});
scenario('Stop in the first second, no key in flight: the lease goes back once the search has ended', async (b) => {
  const s = await setup(b);
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: STOPHIT + 'window.__noHit = true;' });
  await join(s);
  ok(await waitFor(s.page, 'window.__searching === true', 15000), 'the search started');
  await s.page.eval("document.getElementById('j-stop').click(); 1");
  const { DatabaseSync } = require('node:sqlite');
  const leases = () => { const db = new DatabaseSync(s.st.dir + '/pool.db', { readOnly: true }); try { return db.prepare('SELECT id, status FROM leases').all(); } finally { db.close(); } };
  let ls = leases();
  for (let i = 0; i < 50 && !ls.some((l) => l.status === 'released'); i++) { await sleep(100); ls = leases(); }
  ok(ls.length === 1 && ls[0].status === 'released', 'given back after the search ended (a piece not started is not kept)', ls);
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// the engine walks whole steps, so a piece's search also walks keys past its end, and the key of the
// puzzle found there is the find (gpu.js: the main target's hit is not dropped outside [from, to]). The pool page
// delivers it as any find of its lease: sealed and kept, then sent to /found with that lease. Pieces of 2^17 keys
// (#20: four); the test holds the piece with the key and the one after it, so the page's piece ends below the key;
// its stand-in engine finds the key past the piece's end, as the engine does (onHit, then the search resolves with it)
const PAST_END = (() => {
  const { ENGINE } = require('./finder.js');
  const a = ENGINE.replace('search: function (from, to, targets, onP) {', 'search: function (from, to, targets, onP, opts) {')
    .replace('return k >= from && k <= to ? k : null;', 'window.__piece = { from: String(from), to: String(to) }; if (k <= to) return null; if (opts && opts.onHit) opts.onHit(k, 0); return k;');
  if (a === ENGINE || !a.includes('window.__piece')) throw new Error('PAST_END: the stand-in changed');
  return a;
})();
scenario('pool: the key of the puzzle found past the piece\'s end: sealed, kept and sent to /found as the find of that lease', async (b) => {
  const s = await setup(b, { env: { POOL_CHUNK_BITS: '17' } });
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: PAST_END });
  // another searcher holds the key's piece and the next one (four pieces at most to draw)
  // (the others drawn meanwhile go back once both are held: a piece given back is the next one handed out)
  const other = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', held = [], back = [], size = 1n << 17n;
  const post = (p, body) => fetch(s.st.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  for (let i = 0; i < 4 && held.length < 2; i++) {
    const L = await post('/api/pool/lease', { addr: other, slots: 256 });
    if (typeof L.to !== 'string') { ok(false, 'a piece for the other searcher', L); break; }
    (BigInt(L.to) >= KEY ? held : back).push(L.lease);
  }
  for (const id of back) await post('/api/pool/release', { lease: id });
  eq(held.length, 2, '(the test holds the key\'s piece and the one after it)');
  await join(s);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-win')||'null');return !!(r&&(r.told||r.refused))})()", 25000), 'found, sealed, kept and sent: the server answered');
  const piece = await s.page.eval('window.__piece'), r = await rec(s.page);
  ok(piece && BigInt(piece.to) < KEY && BigInt(piece.to) - BigInt(piece.from) + 1n === size, 'the page\'s piece ends below the key (' + (piece && piece.to) + ' < 0x' + KEY.toString(16) + ')');
  const sent = finds(s), body = s.out.ev.opened.filter((x) => x && x.lease)[0];
  ok(sent.length >= 1 && sent.every((x) => x.sealed), 'sent to /api/pool/found, sealed (' + sent.length + ')');
  ok(body && body.lease === r.lease && body.key === '0x' + KEY.toString(16) && body.payout === FINDER && body.commitment === r.commit, 'the sealed find: this piece\'s lease, the key, the payout address, the commitment', body && Object.keys(body));
  ok(r && r.lease === body.lease && r.puzzle === 20 && !('key' in r), 'kept as the find of that lease (#20), no key stored');
  // the server takes a genuine key of the lease's puzzle just past its piece as that lease's find
  ok(r.told && !r.refused, 'the server took it: recorded as this lease\'s find (' + (r.told ? 'told' : r.refused ? r.refused.status + ' ' + r.refused.said : 'nothing yet') + ')');
  await clean(s, '#1 past the end');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// while hold() tries again a seal that failed, the key is in the page's memory alone: it counts as
// pending (BBKeep.pending(), beforeunload asks, nav.js keeps the page on an in-site link) until the seal is done.
// window.__sealFail: take() fails while it is set
const SEAL_FAILS = `(function(){ window.__sealFail = true; var k; Object.defineProperty(window, 'BBKeep', { configurable: true, get: function () { return k; }, set: function (v) {
  var t = v.take; window.__takeTries = 0;
  v.take = function () { window.__takeTries++; if (window.__sealFail) return Promise.reject(new Error('the seal failed (test)')); return t.apply(this, arguments); }; k = v; } }); })();`;
const HELD = [
  ['pool', 'bb-win', async (b) => { const s = await setup(b); await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: SEAL_FAILS }); await join(s); return s; }, "(document.getElementById('r-log')||{}).innerText||''"],
  ['/play', 'bb-play-win', (b) => playFind(b, { addr: FINDER, scripts: [SEAL_FAILS] }), "(document.getElementById('r-log')||{}).innerText||''"],
  ['the lucky key', 'bb-lucky-win', async (b) => {
    const s = await setup(b);
    for (const x of [require('./finder.js').PLAY, HIT, SEAL_FAILS, `try { localStorage.setItem('bb-addr', '${FINDER}'); } catch (_) {}`]) await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: x });
    await s.page.go(s.st.base + '/');
    return s;
  }, "(document.getElementById('lucky-claim')||{}).innerText||''"],
];
for (const [how, store, start, said] of HELD) {
  scenario(how + ': a key whose seal is being tried again counts as pending: leaving asks, an in-site link keeps the page', async (b) => {
    const s = await start(b);
    ok(await waitFor(s.page, '/could not be sealed in this browser yet/.test(' + said + ')', 20000), 'found; the seal failed and is tried again every 10 s');
    ok(!(await s.page.eval(`localStorage.getItem('${store}')`)), '(nothing kept yet: the key is in the page alone)');
    ok(await s.page.eval('window.BBKeep.pending()'), 'BBKeep.pending(): the find held counts (it did not)');
    ok(await leaveAsks(s.page), 'leaving: the browser asks first (beforeunload; it did not)');
    // an in-site link: nav.js swaps the page in, this document (and the key in it) stays
    await s.page.eval("window.__same = 1; document.querySelector('a[href=\"/learn\"]').click(); 1");
    ok(await waitFor(s.page, "location.pathname === '/learn' && !!document.querySelector('main')", 15000) && await s.page.eval('window.__same === 1'), 'a link to /learn: the page moved in place, not loaded anew (the key was lost)');
    await s.page.eval('window.__sealFail = false; 1');
    ok(await told(s.page, store, 30000), 'the next try seals it; kept and taken by our server');
    ok(await waitFor(s.page, '!window.BBKeep.pending()', 10000) && !(await leaveAsks(s.page)), 'then nothing pending: leaving asks nothing');
    await clean(s, '#3 ' + how);
    eq(s.errors.length, 0, 'no script errors', s.errors);
    return s;
  });
}


// /play's search brings the key after the page was left (nav.js swapped in another page): the CPU engine has no
// onHit, so the key comes from run.done alone. It is kept and sent all the same, and nothing is drawn into the page
// now shown (its elements are not /play's)
scenario('/play: the key comes after an in-site link left the page (no onHit): kept and sent, no script error', async (b) => {
  const s = await setup(b);
  const late = require('./finder.js').PLAY.replace('}, 300);', '}, 2500);');
  if (!late.includes('2500')) throw new Error('the /play stand-in changed');
  await s.page.send('Page.addScriptToEvaluateOnNewDocument', { source: late });
  await s.page.go(s.st.base + '/play?n=lottery');
  await waitFor(s.page, "!!document.getElementById('p-start') && !document.getElementById('p-start').disabled", 15000); await sleep(500);
  await s.page.eval("document.getElementById('p-start').click(); 1");
  await sleep(500);
  // nav.js swaps a page in only while something must not unload: a pool search running on (stood in here)
  ok(await s.page.eval('!window.BBPool'), '(no pool search on /play to stand in for)');
  await s.page.eval("window.BBPool = { running: function () { return true; }, runAddr: function () { return null; } }; window.__same = 1; document.querySelector('a[href=\"/learn\"]').click(); 1");
  ok(await waitFor(s.page, "location.pathname === '/learn' && !!document.querySelector('main') && !document.getElementById('p-start')", 15000) && await s.page.eval('window.__same === 1'), 'a link to /learn: the page moved in place while the search ran');
  ok(await told(s.page, 'bb-play-win', 25000), 'the key that came after it: sealed, kept and taken by our server (it was lost to a TypeError)');
  await clean(s, '/play left');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

// the tab closed (or another site opened) before our server has the find: the browser asks first, and the same
// sealed bytes go out as a beacon as the page goes; the server takes them as any find (the same answer again)
const leaveAsks = (page) => page.eval("(function(){ var e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()");
for (const how of ['navigating away', 'closing the tab']) {
  scenario('a find not yet taken when the page goes (' + how + '): the browser asks first; a beacon delivers it', async (b) => {
    const s = await setup(b, { cfg: { found: 'hold' } });
    ok(!(await (async () => { await s.page.go(s.st.base + '/pool'); await waitFor(s.page, "!!document.getElementById('g-addr')"); return leaveAsks(s.page); })()), 'no find: leaving asks nothing');
    await join(s);
    ok(await sealedKept(s.page) && await (async () => { for (let i = 0; i < 150; i++) { if (s.out.ev.held.length) return true; await sleep(100); } return false; })(), 'found, sealed and kept; its request to our server on its way (held)');
    ok(await leaveAsks(s.page), 'leaving now: the browser asks first (beforeunload)');
    const r = await rec(s.page), n0 = s.out.ev.bodies.length;
    eq((await checkOf(s.st, r)).recorded, false, '(our server does not have it yet)');
    s.out.cfg.found = 'ok';
    if (how === 'closing the tab') await s.page.send('Page.close').catch(() => {}); else await s.page.go('about:blank');
    let c = null;
    for (let i = 0; i < 100 && !(c && c.recorded); i++) { c = await checkOf(s.st, r); if (!c.recorded) await sleep(100); }
    ok(c && c.recorded && c.status === 'pending', how + ': our server has the find (the beacon)', c);
    const after = s.out.ev.bodies.slice(n0);
    ok(!after.length || after.every((x) => x === JSON.stringify(r.sealed)), '... sent as the same sealed bytes the page keeps' + (after.length ? '' : ' (past the test\'s catcher)'), after.length);
    if (how === 'navigating away') {
      // back: the page sends it again by itself, the server answers it as the same find; nothing left to ask about
      await reload(s);
      ok(await told(s.page), 'back on the page: the same find again, taken (its answer as before)');
      ok(!(await leaveAsks(s.page)), '... and leaving asks nothing any more');
      eq(s.errors.length, 0, 'no script errors', s.errors);
      await clean(s, 'beacon');
    } else eq(s.errors.length, 0, 'no script errors', s.errors);
    return s;
  });
}
scenario(NEEDS_S + 'a /play find not yet taken when the page goes: the beacon goes to /solo', async (b) => {
  const s = await playFind(b, { cfg: { found: 'hold' }, addr: FINDER });
  ok(await sealedKept(s.page, 'bb-play-win') && await (async () => { for (let i = 0; i < 150; i++) { if (s.out.ev.held.length) return true; await sleep(100); } return false; })(), 'found on /play, sealed and kept; held');
  ok(await leaveAsks(s.page), 'leaving: the browser asks first');
  const r = await playRec(s.page);
  s.out.cfg.found = 'ok';
  await s.page.go('about:blank');
  let c = null;
  for (let i = 0; i < 100 && !(c && c.recorded); i++) { c = await checkOf(s.st, r); if (!c.recorded) await sleep(100); }
  ok(c && c.recorded, 'our server has the /play find (the beacon to ' + r.path + ')', c);
  return s;
});

scenario('/play: a second find while the first is not with our server yet: the first is kept aside (bb-find-…), not written away, and sent from there; a refused find holds nothing (pending)', async (b) => {
  const s = await playFind(b, { addr: FINDER, cfg: { found: 'down' } });
  ok(await sealedKept(s.page, 'bb-play-win'), 'the find of #20: sealed and kept, our server not reached');
  const r1 = await playRec(s.page), asideKey = 'bb-find-' + r1.commit.slice(0, 32);
  ok(!r1.told, '... not taken yet');
  // another find of the same source, of another puzzle (not its key: our server refuses it for good)
  await s.page.eval(`window.BBKeep.take({ source: 'play', key: '0x1234', puzzle: 21, address: window.BBPuzzles.address(21), payout: '${FINDER}' }).then(function () { window.__took = true; }); 1`);
  ok(await waitFor(s.page, 'window.__took === true', 10000), 'a second find kept');
  const r2 = await playRec(s.page), aside = await s.page.eval(`JSON.parse(localStorage.getItem('${asideKey}') || 'null')`);
  ok(r2 && r2.puzzle === 21 && r2.commit !== r1.commit, 'the source\'s slot holds the new find');
  ok(aside && aside.commit === r1.commit && aside.puzzle === 20 && aside.sealed && aside.salt === r1.salt, 'the first kept aside under its own key, as it was (sealed, its salt): not written away (it was)', aside && Object.keys(aside));
  ok(await s.page.eval('window.BBKeep.pending()'), 'both not with our server: pending');
  s.out.cfg.found = 'ok';
  await s.page.eval("window.dispatchEvent(new Event('online')); 1");
  ok(await waitFor(s.page, `(function(){var r=JSON.parse(localStorage.getItem('${asideKey}')||'null');return !!(r&&r.told)})()`, 30000), 'back online: the first sent from where it is kept, taken');
  const c = await checkOf(s.st, r1);
  ok(c.recorded, '... our server has it', c);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.refused)})()", 30000), 'the second: refused by our server for good (not the key of #21)');
  ok(await waitFor(s.page, '!window.BBKeep.pending()', 10000), 'then nothing pending: a refused find holds no page (nav.js) and no draw (it did, for good)');
  await s.page.go(s.st.base + '/play');
  ok(await waitFor(s.page, "!!document.getElementById('p-claim') && !document.getElementById('p-claim').hidden && /said no|refused/i.test(document.getElementById('p-claim').innerText)", 15000), 'reloaded: the card shows the source\'s find (the refused one), with its reason');
  ok(!(await s.page.eval('window.BBKeep.pending()')) && !!(await s.page.eval(`localStorage.getItem('${asideKey}')`)), '... nothing pending, the first still kept aside (taken, until a week after its key is published)');
  return s;
});

scenario('/play: a find with no payout address moved aside while it waits for its next try is sent from its new place by itself (not only on a reload or \'online\'), and its card is shown there and asks for the address (it went to the pool once the time for one was over)', async (b) => {
  const s = await playFind(b, { cfg: { found: 'down' } });
  ok(await sealedKept(s.page, 'bb-play-win'), 'the find of #20, no payout address saved: sealed and kept, our server not reached');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.sent&&!r.sent.ok&&r.stamped)})()", 15000), '... its first try failed, its stamp made: it waits for its next try (no run under way)');
  // (past the page's own first sending of every kept find, 1.5 s after its load: that one sends what it finds)
  await sleep(2500);
  const r1 = await playRec(s.page), asideKey = 'bb-find-' + r1.commit.slice(0, 32);
  ok(r1.payout === null && !r1.told, '... no payout address, not taken');
  s.out.cfg.found = 'ok';
  // another find of the same source (not a key: refused for good), which moves the first aside
  await s.page.eval(`window.BBKeep.take({ source: 'play', key: '0x1234', puzzle: 21, address: window.BBPuzzles.address(21), payout: '${FINDER}' }).then(function () { window.__took = true; }); 1`);
  ok(await waitFor(s.page, 'window.__took === true', 10000), 'a second find kept, the first moved aside');
  ok(await waitFor(s.page, `(function(){var r=JSON.parse(localStorage.getItem('${asideKey}')||'null');return !!(r&&r.told)})()`, 10000), 'the first sent from its new place by itself, taken (no reload, no \'online\': it waited for one)');
  await s.page.go(s.st.base + '/play');
  const AS = "document.querySelector('[data-aside=\"x:" + r1.commit.slice(0, 32) + "\"]')";
  ok(await waitFor(s.page, AS + ' && !' + AS + '.hidden && !!' + AS + ".querySelector('[data-addr-in]')", 15000), 'reloaded: the find kept aside has its own card, which asks for the payout address (it was shown nowhere)', await s.page.eval('document.body.innerText.slice(0, 400)'));
  ok(/#20/.test(await s.page.eval(AS + '.innerText')) && !(await s.page.eval("!!document.querySelector('#p-claim [data-addr-in]')")), '... the card of #20; the source\'s card (the refused #21, its address given) asks nothing');
  await s.page.eval(`(function(){ var c = ${AS}, i = c.querySelector('[data-addr-in]'); i.value = '${FINDER}'; c.querySelector('[data-addr] button[type=submit]').click(); return 1; })()`);
  ok(await waitFor(s.page, `(function(){var r=JSON.parse(localStorage.getItem('${asideKey}')||'null');return !!(r&&r.addr&&r.addr.told&&r.addr.payout==='${FINDER}')})()`, 15000), 'the address given in that card: sealed and taken by our server for the find kept aside');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('/play and the find card: a stored payout address that is no payout address (a puzzle\'s own, a broken one) goes into no commitment: kept without one, the card asks; a puzzle address refused there', async (b) => {
  for (const bad of [PZ.address(21), 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv4']) {
    const s = await playFind(b, { addr: bad });
    ok(await told(s.page, 'bb-play-win', 25000), bad + ': the find taken by our server');
    const r = await playRec(s.page);
    ok(r.payout === null && !r.refused, '... kept with no payout address in its commitment (not the stored one: ' + r.payout + ')');
    ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), '... the card asks for one');
    if (bad === PZ.address(21)) {
      await giveAddr(s.page, bad);
      await sleep(300);
      ok(/puzzle address/.test(await s.page.eval("document.querySelector('#p-claim [data-addr-note]').textContent")) && !(await playRec(s.page)).addr && !s.out.ev.addr.length, 'a puzzle\'s address given in the card: refused on the spot, nothing sealed or sent');
      ok(await s.page.eval(`window.BBKeep.give('play', '${bad}').then(function () { return false; }, function () { return true; })`), '... and by keep.js itself');
    }
    await s.page.close().catch(() => {}); await s.st.stop();
  }
  return null;
});

// The page's own check of a puzzle's address left out (puzzles.js's which() blinded, as a page without it): what our
// server answers then. keep.js and the card take a puzzle's address for a payout address
const BLIND = `(function(){ var p; Object.defineProperty(window, 'BBPuzzles', { configurable: true, get: function () { return p; }, set: function (v) { var w = v.which; v.which = function () { return window.__blind ? 0 : w.apply(this, arguments); }; p = v; } }); window.__blind = true; })();`;
scenario('/play: our server refuses a puzzle\'s address as the payout (422 "that is a puzzle address"): the page that holds the key seals the find again without it, the card asks, a puzzle\'s address given there is refused and another taken; a later page keeps the refusal, says why, and sends it no more; a 503 is sent again', async (b) => {
  const PA = PZ.address(21), solo = (s) => s.out.ev.opened.filter((x) => x.path === '/api/pool/solo');
  let s = await playFind(b, { addr: PA, scripts: [BLIND] });
  ok(await told(s.page, 'bb-play-win', 30000), 'the find taken by our server in the end');
  let r = await playRec(s.page), sent = solo(s);
  ok(sent.length >= 2 && sent[0].payout === PA && sent[sent.length - 1].payout === null && sent[sent.length - 1].commitment === r.commit, 'sent with the puzzle\'s address (422), then sealed again without one, with a new commitment', sent.map((x) => [x.payout, x.commitment && x.commitment.slice(0, 8)]));
  ok(r.payout === null && r.refusedPayout === PA && !r.refused && r.commit === K.commitment(KEY, '', r.salt), '... kept as a find with no payout address (it stayed refused for good, no address could be given)', r);
  const v = (await vaultOf(s.st)).filter((x) => x.puzzle === 20);
  ok(v.length === 1 && v[0].source === 'play' && v[0].commitment === r.commit && v[0].key === '0x' + KEY.toString(16), 'our server\'s held key (badpayout) is this find\'s now', v.map((x) => [x.source, x.status, x.commitment && x.commitment.slice(0, 8)]));
  ok(!(await s.page.eval("localStorage.getItem('bb-find-' + '" + sent[0].commitment + "'.slice(0, 32))")) && !(await s.page.eval("Object.keys(localStorage).some(function (k) { return k.indexOf('bb-find-') === 0; })")), '... the first commitment kept nowhere aside');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 10000), 'the card asks for the payout address');
  // the card's check blinded too: our server refuses it (422), the card says why and lets another be given
  await giveAddr(s.page, PA);
  ok(await waitFor(s.page, "/Our server refused your payout address: that is a puzzle address, not yours/.test(document.getElementById('p-claim').innerText)", 15000), '/found/address with a puzzle\'s address: the 422 shown with its reason', await playText(s.page));
  const n = s.out.ev.addr.length;
  await sleep(2500);
  eq(s.out.ev.addr.length, n, '... not sent again by itself');
  await s.page.eval("document.querySelector('#p-claim [data-unaddr]').click(); 1");
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 5000), '"Give another address": the field again');
  await giveAddr(s.page, FINDER);
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.addr&&r.addr.told&&r.addr.payout==='" + FINDER + "')})()", 15000), 'another address: taken');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  await s.page.close().catch(() => {}); await s.st.stop();
  // the find goes out first while our server is down (503): sent again, no refusal; then the page is left (the key with
  // it); the next page sends the same sealed find, refused (422): kept, its reason, not sent again by itself
  s = await playFind(b, { addr: PA, scripts: [BLIND], cfg: { found: 'error' } });
  ok(await sealedKept(s.page, 'bb-play-win'), 'kept');
  ok(await (async () => { for (let i = 0; i < 120; i++) { if (finds(s, '/api/pool/solo').length >= 2) return true; await sleep(100); } return false; })(), '/solo answers 503: sent again');
  r = await playRec(s.page);
  ok(!r.refused && !r.told && r.payout === PA, '... not a refusal (keep.js: a 503 is sent again)', r.sent);
  s.out.cfg.found = 'ok';
  await s.page.go(s.st.base + '/play');
  ok(await waitFor(s.page, "(function(){var r=JSON.parse(localStorage.getItem('bb-play-win')||'null');return !!(r&&r.refused)})()", 20000), 'the next page: refused (422), the key no longer here to seal it again');
  r = await playRec(s.page);
  ok(r.refused.status === 422 && /puzzle address/.test(r.refused.said) && r.payout === PA && r.sealed, '... kept, with its reason and its sealed find', r.refused);
  ok(await waitFor(s.page, "/refused the payout address of your find: it is the address of a puzzle/.test(document.getElementById('p-claim').innerText) && /Our server keeps the key/.test(document.getElementById('p-claim').innerText) && !document.querySelector('#p-claim [data-retry]') && !!document.querySelector('#p-claim [data-sealed]')", 15000), 'the card: why, the key kept by our server, write to support with the sealed find (no "Try again": the same bytes, the same answer)', await playText(s.page));
  const m = finds(s, '/api/pool/solo').length;
  await sleep(6000);
  ok(finds(s, '/api/pool/solo').length === m && !(await s.page.eval('window.BBKeep.pending()')), '... not sent again by itself, nothing pending');
  const hv = (await vaultOf(s.st)).filter((x) => x.puzzle === 20);
  ok(hv.length === 1 && hv[0].source === 'badpayout' && hv[0].key === '0x' + KEY.toString(16), 'our server keeps the key (held: badpayout)', hv.map((x) => [x.source, x.status]));
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('/play, two tabs: the tab without the key gets the same 422 for its older copy while the other has sealed the find again (unpay): the slot keeps the new find (its card asks for the address), the refused copy aside, shown nowhere, and dropped once our server has the new one', async (b) => {
  const PA = PZ.address(21);
  const s = await playFind(b, { addr: PA, scripts: [BLIND], cfg: { found: 'error' } });
  ok(await sealedKept(s.page, 'bb-play-win'), 'a find with a puzzle\'s address as its payout: kept, our server down (503)');
  // tab B: a page without the key, its copy of the find sent and held; meanwhile tab A seals it again (as unpay())
  s.out.cfg.found = 'hold';
  await s.page.go(s.st.base + '/play');
  ok(await waitFor(s.page, '!!window.BBKeep', 10000) && await (async () => { for (let i = 0; i < 100; i++) { if (s.out.ev.held.length) return true; await sleep(100); } return false; })(), 'tab B sends its copy (held)');
  const old = await playRec(s.page);
  const nc = await s.page.eval(`(async function () { await window.BBKeep.card(); var r = JSON.parse(localStorage.getItem('bb-play-win')), S = window.BBSecp, b = new Uint8Array(32); crypto.getRandomValues(b);
    var salt = S.toHex(b), key = '0x${KEY.toString(16)}', commit = BBKit.commitment(BigInt(key), '', salt);
    var sealed = (await BBSeal.seal('/api/pool/solo', { puzzle: r.puzzle, source: 'play', key: key, salt: salt, payout: null, commitment: commit })).body;
    var chk = (await BBSeal.seal('/api/pool/found/check', { commitment: commit, salt: salt })).body;
    var n = Object.assign({}, r, { refusedPayout: r.payout, refusedCommit: r.commit, payout: null, commit: commit, salt: salt, sealed: sealed, chk: chk, refused: null, sent: null, tries: 0, first: null, told: null, stamped: null, cal: null, ots: null, otsInFind: false });
    localStorage.setItem('bb-play-win', JSON.stringify(n)); return commit; })()`);
  ok(/^[0-9a-f]{64}$/.test(nc) && nc !== old.commit, 'tab A\'s find sealed again (no payout address, a new commitment, the same time) in the slot');
  s.out.cfg.found = 'ok';
  s.out.release('found');
  const asideKey = 'bb-find-' + old.commit.slice(0, 32);
  ok(await waitFor(s.page, `(function(){var r=JSON.parse(localStorage.getItem('${asideKey}')||'null');return !!(r&&r.refused&&r.refused.status===422)})()`, 15000), 'tab B: its copy refused (422, a puzzle\'s address), kept aside');
  const r = await playRec(s.page);
  ok(r.commit === nc && !r.refused && r.refusedPayout === PA, '... the slot keeps the find sealed again (the same time: it kept the refused one there and put the new one aside)', [r.commit.slice(0, 8), nc.slice(0, 8), r.refused]);
  // tab A closed: tab B's next page shows the card, sends the new find
  await s.page.go(s.st.base + '/play');
  ok(await waitFor(s.page, "!!document.querySelector('#p-claim [data-addr-in]')", 15000), 'the next page: the card asks for the payout address (not "refused: write to support")', await playText(s.page));
  ok(!(await s.page.eval("!!document.querySelector('[data-aside]')")), '... and no card for the refused copy');
  ok(await told(s.page, 'bb-play-win', 20000), 'the find sealed again: taken by our server');
  ok(await waitFor(s.page, `window.BBKeep.get('x:${old.commit.slice(0, 32)}') === null && !localStorage.getItem('${asideKey}')`, 5000), 'then the refused copy is dropped (our server holds its key under the new commitment; it lived on for good)');
  eq(s.errors.length, 0, 'no script errors', s.errors);
  return s;
});

scenario('the card\'s code on a page without secp.js (/rules): every script loads and runs; one that failed to load is asked for again', async (b) => {
  const s = await setup(b);
  s.out.cfg.blockCard = true;
  await s.page.go(s.st.base + '/rules');
  await waitFor(s.page, "document.readyState === 'complete' && !!window.BBKeep");
  eq(await s.page.eval("window.BBKeep.card().then(function () { return 'loaded'; }, function () { return 'failed'; })"), 'failed', 'claim.js and found.js not loading: card() fails');
  s.out.cfg.blockCard = false;
  eq(await s.page.eval("window.BBKeep.card().then(function () { return !!(window.BBSecp && window.BBTx && window.BBPuzzles && window.BBKit && window.BBClaim && window.BBFound); }, function (e) { return String(e); })"), true, 'card() again: they load now, and every script of the card runs (secp.js first: tx.js, puzzles.js and claimkit.js need it)');
  ok(!s.errors.length, 'no script errors', s.errors);
  return s;
});

scenario('every page of the site carries keep.js (a kept find goes on from any of them)', async () => {
  const web = path.join(__dirname, '..', 'web');
  const pages = fs.readdirSync(web).filter((f) => /\.html$/.test(f));
  const without = pages.filter((f) => !/<script src="\/keep\.js\?v=dev"><\/script>/.test(fs.readFileSync(path.join(web, f), 'utf8')));
  eq(without.length, 0, pages.length + ' pages, keep.js in each', without);
  const dead = ['MEMPOOL', 'slipstream.mara.com', 'blockstream.info', 'sendTx', 'BBClaim.prepare'].filter((w) => ['keep.js', 'claim.js', 'found.js', 'findview.js'].some((f) => fs.readFileSync(path.join(web, f), 'utf8').includes(w)));
  eq(dead.length, 0, 'no relay or explorer in the find\'s code', dead);
  return null;
});

module.exports = { scenario, scenarios };

if (require.main === module) {
  (async () => {
    const b = await launch();
    // a scenario that failed shows its API's log (the last 60 lines; KEEP_LOG: every scenario's, in full)
    let failedHere = false;
    const log0 = console.log;
    console.log = function (x) { if (typeof x === 'string' && x.startsWith('  FAIL ')) failedHere = true; return log0.apply(console, arguments); };
    for (const sc of scenarios) {
      if (only && !sc.name.includes(only)) continue;
      if (process.env.SKIP_S && sc.name.startsWith(NEEDS_S)) { console.log('\n(left out: ' + sc.name + ')'); continue; }
      console.log('\n' + sc.name);
      let s;
      failedHere = false;
      const t0 = Date.now();
      try { s = await sc.fn(b); } catch (e) { ok(false, 'ran without throwing', e.stack); }
      if (failedHere) console.log('  (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)');
      if (s && s.st) {
        if (process.env.KEEP_LOG) console.log(s.st.log.join(''));
        else if (failedHere) console.log('  the API\'s log:\n' + s.st.log.join('').split('\n').slice(-60).map((l) => '    | ' + l).join('\n'));
        await s.page.close().catch(() => {}); await s.st.stop();
      }
    }
    b.close();
    done();
    process.exit(process.exitCode);
  })();
}
