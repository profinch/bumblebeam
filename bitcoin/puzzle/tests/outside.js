// Every https:// request of the page is caught over DevTools (Fetch) and answered here. A find may reach only the
// OpenTimestamps calendars and our server: requests to a relay or an explorer fail and are counted (must be none).
//   cfg.cal[host] / cfg.calAll   'ok' | 'fail' (HTTP 500) | 'down' (no connection) | 'slow' (answered after 4 s)
//   cfg.found (/found, /solo)    'ok' (real server) | 'down' | 'hold' (until released) | 'refuse' (422) | 'error' (503)
//                                | 'busy' (429) | 'already' (taken, then found/check says 'already_found')
//                                | 'waf' (403, a Cloudflare page) | 'big' (413, a proxy's page) | 'html200' (200, HTML)
//                                | 'json200' (200, JSON that is not our server's sealed answer: a portal's API)
//   cfg.blockCard                true: the page's claim.js and found.js do not load (keep.js's card never comes)
//   cfg.check                    'ok' | 'down' | 'forget' (unknown commitment once, then 'ok') | 'otsDropped' (the
//                                server's own answer without its `ots`: as from a server that dropped the .ots sent)
//                                | 'otsTooBig' (a proxy's 413 page for a check carrying a .ots; one without: the server)
//                                | 'otsProxy' (a proxy's 408 page for one carrying a .ots: a slow upload, not a refusal)
//   cfg.addr (/found/address)    'ok' | 'down' | 'refuse' (422) | 'error' (503) | 'busy' (429)
//   cfg.mempool[host]            for mempool.bumblebeam.org / mempool.space (only /proof's Verify may ask them): unset:
//                                no connection (as for any explorer) | 'error' (503) | 'html' (200, not JSON)
//                                | a function (path) -> the JSON answer (200)
// ev.keyIn: requests carrying the key in the clear; ev.sealedKey: sealed bodies carrying it (opened with the test
// transport key); ev.bodies: raw find bodies (a retry sends the same bytes); ev.addr / ev.addrBodies: /found/address
'use strict';
const { unseal } = require('./stack.js');

const PENDING = [0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e];
function stampFor(host) {
  const uri = Array.from(new TextEncoder().encode('https://' + host)), nonce = Array.from({ length: 8 }, () => Math.floor(Math.random() * 256));
  return Uint8Array.from([0xf0, 8].concat(nonce, [0x08, 0x00], PENDING, [uri.length + 1, uri.length], uri));
}

function outside(page, keyStrings) {
  const cfg = { cal: {}, calAll: 'ok', found: 'ok', check: 'ok', addr: 'ok', blockCard: false, mempool: {} };
  const ev = { log: [], keyIn: [], sealedKey: [], held: [], bodies: [], urls: [], opened: [], addr: [], addrBodies: [], checkOts: [] };
  const cors = [{ name: 'access-control-allow-origin', value: '*' }, { name: 'access-control-allow-headers', value: 'content-type' }, { name: 'access-control-allow-methods', value: 'GET, POST, OPTIONS' }];
  function reply(id, code, body, type) {
    const b = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body || []);
    return page.send('Fetch.fulfillRequest', { requestId: id, responseCode: code, responseHeaders: cors.concat([{ name: 'content-type', value: type || 'application/json' }]), body: b.toString('base64') }).catch(() => {});
  }
  const json = (id, code, v) => reply(id, code, JSON.stringify(v));
  const fail = (id) => page.send('Fetch.failRequest', { requestId: id, errorReason: 'ConnectionRefused' }).catch(() => {});
  const pass = (id) => page.send('Fetch.continueRequest', { requestId: id }).catch(() => {});
  function bodyOf(r) {
    if (r.postDataEntries) return Buffer.concat(r.postDataEntries.map((e) => Buffer.from(e.bytes || '', 'base64')));
    return Buffer.from(r.postData || '');
  }
  page.on(async (method, p) => {
    if (method === 'Network.requestWillBeSent') {
      const r = p.request, text = r.url + ' ' + (r.postData || '');
      if (keyStrings.some((k) => text.includes(k))) ev.keyIn.push({ t: Date.now(), url: r.url });
      ev.urls.push(r.url);
      return;
    }
    if (method !== 'Fetch.requestPaused') return;
    const r = p.request, u = new URL(r.url), id = p.requestId, body = bodyOf(r), t = Date.now();
    const host = u.host, m = r.method;
    let kind = 'other';
    if (/opentimestamps\.org|eternitywall\.com|catallaxy\.com/.test(host)) kind = 'calendar';
    else if (host === 'slipstream.mara.com') kind = 'slipstream';
    else if (host === 'shield.rebarlabs.io') kind = 'rebar';
    else if (host === 'mempool.bumblebeam.org' || host === 'mempool.space' || host === 'blockstream.info') kind = 'mempool';
    else if (/\/(found|claim)\.js$/.test(u.pathname)) kind = 'card';
    else if (u.pathname === '/api/pool/found/check') kind = 'check';
    else if (u.pathname === '/api/pool/found/address') kind = 'address';
    else if (u.pathname === '/api/pool/found' || u.pathname === '/api/pool/found/status' || u.pathname === '/api/pool/solo') kind = 'found';
    const entry = { t, kind, method: m, path: u.pathname, host };
    ev.log.push(entry);
    if (m === 'OPTIONS') return reply(id, 204, '');
    if (kind === 'card') return cfg.blockCard ? fail(id) : pass(id);
    if (kind === 'calendar') {
      const mode = cfg.cal[host] || cfg.calAll;
      if (mode === 'down') return fail(id);
      if (mode === 'fail') return reply(id, 500, 'calendar error', 'text/plain');
      if (mode === 'slow') { entry.digest = body.toString('hex'); await new Promise((r) => setTimeout(r, 4000)); entry.answered = Date.now(); return reply(id, 200, stampFor(host), 'application/vnd.opentimestamps.v1'); }
      entry.digest = body.toString('hex');
      return reply(id, 200, stampFor(host), 'application/vnd.opentimestamps.v1');
    }
    if (kind === 'mempool' && cfg.mempool[host]) {
      const mode = cfg.mempool[host];
      if (mode === 'error') return json(id, 503, { error: 'the test explorer is down' });
      if (mode === 'html') return reply(id, 200, '<html>a captive portal</html>', 'text/html');
      return json(id, 200, mode(u.pathname));
    }
    if (kind === 'slipstream' || kind === 'rebar' || kind === 'mempool') return fail(id);
    if (kind === 'check') {
      // a salt in the clear (one sealed is not readable here)
      entry.salt = /"salt"/.test(body.toString());
      // sealed: opened with the tests' transport key; one carrying a .ots is kept in ev.checkOts
      let opened = null;
      try { opened = await unseal(u.pathname, JSON.parse(body.toString())); } catch (_) { /* in the clear, or not JSON */ }
      if (opened && opened.ots) { entry.ots = true; ev.checkOts.push(Object.assign({ t }, opened)); }
      if (cfg.check === 'down') return fail(id);
      if (cfg.found === 'already') { entry.already = true; return json(id, 200, { recorded: true, status: 'already_found', receipt: null, txids: [] }); }
      if (cfg.check === 'forget') { cfg.check = 'ok'; entry.forgot = true; return json(id, 200, { recorded: false }); }
      if (cfg.check === 'otsTooBig' && entry.ots) return reply(id, 413, '<html><body><h1>413 Request Entity Too Large</h1></body></html>', 'text/html');
      if (cfg.check === 'otsProxy' && entry.ots) return reply(id, 408, '<html><body><h1>408 Request Time-out</h1></body></html>', 'text/html');
      if (cfg.check === 'otsDropped') {
        const a = await fetch(r.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then((x) => x.json()).catch(() => null);
        if (!a) return fail(id);
        delete a.ots;
        return json(id, 200, a);
      }
      return pass(id);
    }
    if (kind === 'address') {
      let opened = null;
      try { opened = await unseal(u.pathname, JSON.parse(body.toString())); } catch (_) { /* not sealed */ }
      entry.sealed = !!opened;
      ev.addrBodies.push(body.toString());
      if (opened) ev.addr.push(opened);
      const mode = cfg.addr;
      if (mode === 'down') return fail(id);
      if (mode === 'refuse') return json(id, 422, { error: 'refused by the test' });
      if (mode === 'error') return json(id, 503, { error: 'the test server is down' });
      if (mode === 'busy') return json(id, 429, { error: 'too many requests, please slow down' });
      return pass(id);
    }
    if (kind === 'found') {
      let opened = null;
      try { opened = await unseal(u.pathname, JSON.parse(body.toString())); } catch (_) { /* not sealed */ }
      entry.sealed = !!opened;
      entry.body = body.toString();
      ev.bodies.push(entry.body);
      if (opened) ev.opened.push(Object.assign({ path: u.pathname }, opened));
      entry.hasKey = keyStrings.some((k) => JSON.stringify(opened || '').includes(k));
      if (entry.hasKey) ev.sealedKey.push({ t, url: r.url });
      const mode = cfg.found;
      if (mode === 'down') return fail(id);
      if (mode === 'refuse') return json(id, 422, { error: 'refused by the test' });
      if (mode === 'error') return json(id, 503, { error: 'the test server is down' });
      if (mode === 'busy') return json(id, 429, { error: 'too many requests, please slow down' });
      if (mode === 'waf') return reply(id, 403, '<html><title>Attention Required! | Cloudflare</title></html>', 'text/html');
      if (mode === 'big') return reply(id, 413, '<html><center>413 Request Entity Too Large</center></html>', 'text/html');
      if (mode === 'html200') return reply(id, 200, '<html>a captive portal</html>', 'text/html');
      if (mode === 'json200') return json(id, 200, { ok: true });
      if (mode === 'hold') { ev.held.push({ kind, id, answer: () => pass(id) }); return; }
      return pass(id);
    }
    // anything else on the internet: as if offline
    return page.send('Fetch.failRequest', { requestId: id, errorReason: 'InternetDisconnected' }).catch(() => {});
  });
  async function start() {
    await page.send('Network.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*', requestStage: 'Request' }, { urlPattern: '*/api/pool/found*', requestStage: 'Request' }, { urlPattern: '*/api/pool/solo', requestStage: 'Request' }, { urlPattern: '*/found.js*', requestStage: 'Request' }, { urlPattern: '*/claim.js*', requestStage: 'Request' }] });
  }
  const forbidden = () => ev.log.filter((x) => x.kind === 'slipstream' || x.kind === 'rebar' || x.kind === 'mempool');
  return { cfg, ev, start, forbidden, release: (kind) => { const h = ev.held.filter((x) => !kind || x.kind === kind); ev.held = ev.held.filter((x) => h.indexOf(x) < 0); h.forEach((x) => x.answer()); } };
}

module.exports = { outside, stampFor };
