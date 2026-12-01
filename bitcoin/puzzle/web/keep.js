/* A found key, kept and delivered: the small part of a find's code every page carries, so a find goes on from any
   page. The card and the rest load later (card()), never at the moment of a find. take() needs BBSecp and BBSeal.
   Invariants:
   - the key is never written to storage nor shown: only the find sealed for our server alone (seal.js), the
     commitment sha256(key ‖ payout ‖ salt) and the salt are kept; the key comes back once the server publishes it;
   - the same sealed bytes are sent every time (no resealing without the key); only our API's own refusal (400, 404,
     409 or 422 with an { error } in JSON) is kept and not retried; anything else (no answer, 5xx incl. 503, 429, 408,
     a WAF's 403, a proxy's 413 or page, a 200 that is not our sealed answer) is retried with a growing pause, on
     'online' and on every visit. Exception: a /play or lucky payout address refused as a puzzle's own (422) is
     sealed again without one while the page holds the key (unpay());
   - the find goes out first; its OpenTimestamps stamp is made after, and the find sent again with the .ots in it
     (a page that no longer holds the key: the .ots goes with found/check's proof, until the server has one);
   - a sealed answer is readable only by the page that sent the request (its one-time key is in memory only); later
     pages ask /api/pool/found/check with `chk`, { commitment, salt } sealed once and kept with the find (the .bbfind
     carries it too): until the claim is in a block the server tells a find only to whoever proves the salt, since the
     calendars see the commitment. Never the salt in the clear: it gives a kept key's payout address;
   - a /play or lucky find with no payout address: give() seals { commitment, salt, payout } (the salt proves it is
     the finder's), sent only after the server has the find. */
(function () {
  'use strict';
  if (window.BBKeep) return;
  // A source's find in its own slot; an earlier one a new find would replace there while our server has not taken it
  // for good (not delivered, refused: not done, not second) is kept aside, under its own key (ASIDE + its commitment),
  // and goes on being sent from there: a slot is 'pool', 'play', 'lucky' or 'x:<commitment>'
  var STORE = { pool: 'bb-win', play: 'bb-play-win', lucky: 'bb-lucky-win' }, ASIDE = 'bb-find-';
  var PATH = { pool: '/api/pool/found', play: '/api/pool/solo', lucky: '/api/pool/solo' };
  var ADDR_PATH = '/api/pool/found/address', CHECK_PATH = '/api/pool/found/check';
  var MINUTE = 60000, WEEK = 7 * 864e5;
  // in load order
  var CARD_JS = ['/engine/secp.js', '/engine/tx.js', '/engine/puzzles.js', '/engine/claimkit.js', '/sharecard.js', '/findview.js', '/claim.js', '/found.js'];

  var mem = {};      // source -> the find (also when storage keeps nothing)
  // commitment -> { body (holds the key), open, addr }: in memory only, NEVER stored
  var secret = {};
  var busy = {}, timers = {}, listeners = [];
  // slot -> the record run() is sending (moved aside meanwhile: its run goes on under its new slot)
  var sending = {};
  // finds held by hold() until take() has sealed and kept them: their key is in this page's memory alone
  var holding = 0;

  // bech32 lowercased, or the server's commitment would not match this one
  function norm(a) { a = String(a == null ? '' : a).trim(); return /^bc1/i.test(a) ? a.toLowerCase() : a; }
  // a payout address fit for a /play or lucky find's commitment: a mainnet address (tx.js) that is not a puzzle's own
  // (puzzles.js); the pages that find carry both (else the shape alone). Anything else is no address: the card asks
  function payoutOk(a) {
    a = norm(a);
    if (!a) return false;
    if (window.BBTx ? !BBTx.isAddress(a) : !/^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)) return false;
    try { if (window.BBPuzzles && BBPuzzles.of(a)) return false; } catch (_) { return false; }
    return true;
  }
  function salt() { var b = new Uint8Array(32); crypto.getRandomValues(b); return window.BBSecp.toHex(b); }
  // claimkit's when loaded, else the same bytes here: key (32 B) ‖ payout (UTF-8) ‖ salt (32 B)
  function commitment(key, payout, s) {
    if (window.BBKit && BBKit.commitment) return BBKit.commitment(BigInt(key), payout, s);
    var S = window.BBSecp, a = S.fromHex(BigInt(key).toString(16).padStart(64, '0')), b = new TextEncoder().encode(String(payout)), c = S.fromHex(s);
    var o = new Uint8Array(a.length + b.length + c.length); o.set(a); o.set(b, a.length); o.set(c, a.length + b.length);
    return S.toHex(S.sha256(o));
  }

  function slotOf(r) { return r.slot || r.source; }
  function keyOf(slot) { return STORE[slot] || ASIDE + slot.slice(2); }
  // every slot with a find: the sources', and those kept aside (in storage, or in memory only)
  function slots() {
    var out = Object.keys(STORE);
    try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(ASIDE) === 0) out.push('x:' + k.slice(ASIDE.length)); } } catch (_) { /* no storage */ }
    Object.keys(mem).forEach(function (k) { if (out.indexOf(k) < 0) out.push(k); });
    return out;
  }
  function read(slot) { try { return JSON.parse(localStorage.getItem(keyOf(slot)) || 'null'); } catch (_) { return null; } }
  function write(r) {
    // written and read back: a private window may take the write and keep nothing, or throw
    var k = keyOf(slotOf(r));
    try { var s = JSON.stringify(r); localStorage.setItem(k, s); return localStorage.getItem(k) === s; } catch (_) { return false; }
  }
  function drop(slot) { try { localStorage.removeItem(keyOf(slot)); } catch (_) { /* no storage */ } delete mem[slot]; }
  // a find our server has not taken for good: one another find must not write away
  function live(r) { return !!(r && r.v === 3 && r.commit && !r.done && !r.second); }
  // What another tab wrote to the same find (s) and r lacks, into r, so a tab with an older copy (run() saves every
  // minute) doesn't write the other's given address away: the address given after the find (the newer stays; one
  // dropped by unaddr counts by when it was dropped), and the key once published. For the same address, whether it was
  // taken is not merged (this tab may have just cleared it); the server answers a resend the same. An address the
  // server took is never replaced by another, whatever its time; one taken replaces one not taken
  function merge(r, s) {
    if (!s || s === r || s.v !== 3 || s.commit !== r.commit) return;
    var st = s.addr ? s.addr.t : s.addrOff || 0, rt = r.addr ? r.addr.t : r.addrOff || 0;
    var sTook = !!(s.addr && s.addr.told), rTook = !!(r.addr && r.addr.told), same = (s.addr && s.addr.payout) === (r.addr && r.addr.payout);
    if (same || !(sTook || rTook) ? st > rt : !rTook) { r.addr = s.addr || null; r.addrOff = s.addrOff || null; if (s.paidTo) r.paidTo = s.paidTo; }
    if (s.done && !r.done) { r.done = s.done; r.key = s.key; if (s.spend) r.spend = s.spend; if (s.status) r.status = s.status; delete r.sealed; }
  }
  // o, another find than the one about to take its slot, kept aside under its own key (with what was stored of it)
  function aside(o) {
    var k0 = slotOf(o), k = 'x:' + o.commit.slice(0, 32), s = read(k0);
    if (s && s !== o && s.commit === o.commit) merge(o, s);
    o.slot = k;
    merge(o, read(k));
    o.noStorage = !write(o); mem[k] = o;
    if (mem[k0] === o) delete mem[k0];
    // its run goes on under the new slot; the source's slot is free for the new find's. One waiting for its next try
    // (the source's timer now runs the new find) is sent from its new slot shortly: it waited for a reload or 'online'
    if (busy[k0] && sending[k0] === o) { busy[k] = true; sending[k] = o; busy[k0] = false; delete sending[k0]; }
    else if (!busy[k] && !o.done) { clearTimeout(timers[k]); timers[k] = setTimeout(function () { run(k); }, 1000); }
    emit(o);
  }
  // the slots of a source's finds kept aside (the card shows each: one with no payout address asks for it there)
  function asides(src) {
    // (not one refused whose find was sealed again: that one's card asks for the address)
    return slots().filter(function (k) { if (k.indexOf('x:') !== 0) return false; var r = get(k); return !!(r && r.source === src && !successor(r)); });
  }
  // Of two finds of the same time in one slot, the one that stays: the find sealed again from the other (unpay(), maybe
  // in another tab), or one not refused over one refused; else the slot could end up holding the refused one
  function before(a, b) { return a.refusedCommit === b.commit || (!a.refused && !!b.refused); }
  // the find sealed again from r (unpay(), maybe in another tab), if this browser keeps it
  function successor(r) {
    if (!r || !r.refused) return null;
    var all = slots();
    for (var i = 0; i < all.length; i++) { var x = mem[all[i]] || read(all[i]); if (x && x.v === 3 && x.refusedCommit === r.commit) return x; }
    return null;
  }
  function save(r) {
    var k = slotOf(r);
    if (!r.slot) {
      // another find in the source's slot that our server has not taken for good: the older of the two is kept aside
      var s = read(k), others = [mem[k], s].filter(function (x, i, a) { return live(x) && x !== r && x.commit !== r.commit && (i === 0 || !a[0] || a[0].commit !== x.commit); });
      for (var i = 0; i < others.length; i++) {
        if ((others[i].t || 0) > (r.t || 0) || ((others[i].t || 0) === (r.t || 0) && before(others[i], r))) { aside(r); return; }
        aside(others[i]);
      }
    }
    merge(r, read(k)); r.noStorage = !write(r); mem[k] = r; emit(r);
  }
  function get(src) {
    var r = mem[src] || read(src);
    if (!r || r.v !== 3 || !r.commit) {
      // an old record with the key in the clear: resealed and the key dropped, where the page can seal
      if (r && STORE[src] && r.key && !r.done && /^0x[0-9a-f]{1,64}$/.test(r.key) && window.BBSecp && window.BBSeal && !busy['m' + src]) {
        busy['m' + src] = true;
        take({ source: src, key: r.key, puzzle: r.puzzle, address: r.address, payout: r.payout, lease: r.lease, secs: r.secs, t: r.t }, true);
      }
      return null;
    }
    // Forgotten a week after publication (or after another find came first), and a refused find kept aside once the
    // server has taken its successor (unpay(): the server holds the key). Any other refused find stays: the server
    // may not hold its key, and the card asks to send the sealed find to support
    var suc = !STORE[src] && successor(r);
    if (suc && suc.told) { drop(src); emit({ source: r.source, slot: src, gone: true }); return null; }
    if ((r.done && Date.now() - r.done > WEEK) || (r.second && Date.now() - r.second.t > WEEK)) { drop(src); emit(STORE[src] ? { source: src, gone: true } : { source: r.source, slot: src, gone: true }); return null; }
    mem[src] = r;
    return r;
  }
  // told under its slot: a find kept aside under 'x:…' (its own card listens to that; the pages to their source's)
  function emit(r) { guard(); var k = slotOf(r); listeners.forEach(function (f) { try { f(k, r.gone ? null : r); } catch (_) { /* a listener's own error */ } }); }

  // ---------- the tab closed before our server has the find ----------
  // What our server has not taken yet and has not refused for good: the find, or the address given after it. Read
  // as kept, nothing done to it (pagehide may come in the middle of anything)
  function unsent() {
    var out = [];
    slots().forEach(function (src) {
      var r = mem[src] || read(src);
      if (!r || r.v !== 3 || !r.commit || r.done || r.second) return;
      if (!r.told && !r.refused && r.sealed) out.push({ path: r.path, sealed: r.sealed });
      if (r.addr && !r.addr.told && !r.addr.refused && r.addr.sealed) out.push({ path: r.addr.path, sealed: r.addr.sealed, after: !r.told });
    });
    return out;
  }
  // the browser asks before the page goes while such a find is here, or one hold() still tries to seal (its key is in
  // this page alone). The listener is added only then: it keeps some browsers from back-forward caching the page
  var guarded = false;
  function leaving() { return holding > 0 || unsent().length > 0; }
  function onLeave(e) { if (!leaving()) return undefined; e.preventDefault(); e.returnValue = ''; return ''; }
  function guard() {
    var on = leaving();
    if (on === guarded) return;
    guarded = on;
    if (on) window.addEventListener('beforeunload', onLeave); else window.removeEventListener('beforeunload', onLeave);
  }
  // as the page goes anyway: the same sealed bytes once more as a beacon (its answer is unread: the next visit sends
  // again). The address given after the find only once the server has the find, as run() does
  window.addEventListener('pagehide', function () {
    if (!navigator.sendBeacon) return;
    unsent().forEach(function (q) {
      if (q.after) return;
      try { navigator.sendBeacon(q.path, new Blob([JSON.stringify(q.sealed)], { type: 'application/json' })); } catch (_) { /* too big, or not allowed */ }
    });
  });

  // sealed and kept before any request, no network needed.
  // o: { source: 'pool' | 'play' | 'lucky', key: '0x…' or BigInt, puzzle, address, payout, lease (pool), secs }
  async function take(o, again) {
    var src = o.source, payout = norm(o.payout), key = '0x' + BigInt(o.key).toString(16);
    // a stored address that is no payout address (bad, or a puzzle's own) goes into no commitment: none, the card asks
    if (src !== 'pool' && !payoutOk(payout)) payout = '';
    var old = !again && get(src);
    // the same find again: keep the first (a new salt would make a second commitment)
    if (old && !old.done && old.puzzle === o.puzzle && (src !== 'pool' || old.lease === o.lease)) return old;
    var s0 = salt(), commit = commitment(key, payout, s0);
    var body = src === 'pool' ? { lease: o.lease, key: key, salt: s0, payout: payout, commitment: commit }
      : { puzzle: o.puzzle, source: src, key: key, salt: s0, payout: payout || null, commitment: commit };
    var s = await window.BBSeal.seal(PATH[src], body), chk = await window.BBSeal.seal(CHECK_PATH, { commitment: commit, salt: s0 });
    var r = { v: 3, source: src, path: PATH[src], puzzle: o.puzzle, address: o.address, payout: payout || null, lease: o.lease || null,
      secs: o.secs == null ? null : o.secs, commit: commit, salt: s0, sealed: s.body, chk: chk.body, t: o.t || Date.now(), fresh: !again };
    secret[commit] = { body: body, open: s.open };
    save(r);
    delete busy['m' + src];
    run(src);
    return r;
  }
  // The page that found the key holds it until take() has sealed and kept the find: a failed seal is retried every
  // 10 s while the tab is open, never given up (the key is nowhere else); until then the find is pending (pending(),
  // beforeunload, nav.js). h.first: a take(o) already asked for, else asked here; h.failed(e): once, at the first
  // failure; h.kept(r): once kept, after o.key is dropped. take() is read from window.BBKeep each try (tests swap it)
  function hold(o, h) {
    function ask() { return Promise.resolve().then(function () { return window.BBKeep.take(o); }); }
    holding++; guard();
    (function seal(p, n) {
      p.then(function (r) { o.key = null; holding--; guard(); h.kept(r); }, function (e) {
        if (!n && h.failed) h.failed(e);
        setTimeout(function () { seal(ask(), n + 1); }, 10000);
      });
    })(h.first || ask(), 0);
  }

  function postJson(path, body, ms) {
    var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, ms || 20000);
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store', signal: ctl.signal })
      .then(function (res) {
        return res.text().then(function (text) {
          var j = null; try { j = JSON.parse(text); } catch (_) { /* not JSON: a proxy's page */ }
          return { status: res.status, json: j, said: String((j && j.error && (j.error.message || j.error)) || (res.ok ? '' : 'answered ' + res.status)).slice(0, 200) };
        });
      }, function (e) { return { status: 0, said: navigator.onLine === false ? 'this device is offline' : e && e.name === 'AbortError' ? 'no answer in ' + Math.round((ms || 20000) / 1000) + ' s' : 'cannot be reached' }; })
      .finally(function () { clearTimeout(t); });
  }
  // our API's own refusal: one of its 4xx with { error } in JSON. Anything else in front of it (Cloudflare, a proxy)
  // says nothing about the find
  function isRefusal(status, json) { return [400, 404, 409, 422].indexOf(status) >= 0 && !!(json && json.error); }
  // a find endpoint's 200 is always sealed (seal.js): any other 200 (a portal's or a proxy's page, JSON or not) is
  // not our server's
  function isTaken(a) { var j = a.json; return a.status === 200 && !!j && j.seal === 1 && typeof j.iv === 'string' && typeof j.data === 'string'; }
  // 5 s, 10, 20, 40, then every minute
  function pause(r) { return Math.min(MINUTE, 5000 * Math.pow(2, Math.min(5, (r.tries || 1) - 1))); }

  // only the commitment's hash goes to the calendars. While this page still holds the key, the find is resealed with
  // the .ots in it (and sent once more if the server already has it: it takes the same find again)
  async function stamp(r) {
    if (r.stamped || navigator.onLine === false) return;
    if (!window.BBClaim) await card();
    if (!window.BBClaim || !BBClaim.stamp) return;
    var st = await BBClaim.stamp(r.commit);
    r.cal = st.cal; r.ots = st.ots;
    if (!st.ots && navigator.onLine === false) return;
    r.stamped = Date.now();
    var sec = secret[r.commit];
    if (sec && sec.body && st.ots) {
      sec.body.ots = st.ots;
      var s = await window.BBSeal.seal(r.path, sec.body);
      r.sealed = s.body; sec.open = s.open; r.otsInFind = true;
      if (r.told) r.resendOts = true;
    }
    save(r);
  }
  // q: the find r or its r.addr; true once the server has it
  async function deliver(q, open, r) {
    q.tries = (q.tries || 0) + 1;
    q.first = q.first || Date.now();
    var a = await postJson(q.path, q.sealed, 20000), now = Date.now();
    // our server's sealed 200: delivered
    if (isTaken(a)) {
      q.told = q.told || now; q.sent = { ok: true, t: now }; q.refused = null; q.tries = 0;
      if (open) { try { takeAnswer(r, await open(a.json)); } catch (_) { /* not readable here: found/check says it */ } }
      return true;
    }
    q.sent = { ok: false, status: a.status, said: a.status === 200 ? 'the answer was not our server\'s' : a.said, t: now };
    // a key found first by another searcher is no refusal: it comes back 200 with status 'already_found'
    if (isRefusal(a.status, a.json)) q.refused = { status: a.status, said: a.said, t: now };
    return false;
  }
  function takeAnswer(r, x) {
    if (!x) return;
    var f = x.find || x;
    if (x.already) r.already = true;
    if (f.status) r.status = f.status;
    if (f.status === 'already_found') r.second = r.second || { t: Date.now() };
    if (f.receipt) r.receipt = f.receipt;
    if (f.finder_sats != null) r.finderSats = Number(f.finder_sats);
    // unix seconds
    if (f.deadline) r.deadline = Number(f.deadline) * 1000;
    // the address given after the find, as the server has it
    if (f.payout && !r.payout) r.paidTo = f.payout;
    // the deadline passed with no address: the prize went to the pool
    if (f.swept != null) r.swept = !!f.swept;
    if (Array.isArray(f.txids) && f.txids.length) r.txids = f.txids;
  }
  // seal.js, loaded here on a page that doesn't carry it (a find kept from before `chk`); null if it can't load
  var sealP = null;
  // a script appended to the page: resolves on its load, rejects on its error
  function loadScript(src) {
    return new Promise(function (ok, no) {
      var s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = no;
      document.body.appendChild(s);
    });
  }
  function sealer() {
    if (window.BBSeal) return Promise.resolve(window.BBSeal);
    sealP = sealP || loadScript('/engine/seal.js' + ver())
      .then(function () { return window.BBSeal || null; }, function () { sealP = null; return null; });
    return sealP;
  }
  // { commitment, salt } and r's `extra` fields sealed for found/check, made once into r[field]
  async function sealedCheck(r, field, extra) {
    if (r[field]) return r[field];
    var B = await sealer();
    if (!B || !r.salt) return null;
    var body = { commitment: r.commit, salt: r.salt };
    (extra || []).forEach(function (k) { body[k] = r[k]; });
    r[field] = (await B.seal(CHECK_PATH, body)).body;
    return r[field];
  }
  // the find's sealed proof for found/check, made once (a record kept before it had one gets it here)
  async function proof(r) { return sealedCheck(r, 'chk'); }
  // a .ots made after the page lost the key (not sealed into the find: otsInFind) goes to found/check with the proof,
  // { commitment, salt, ots } sealed once, until the server says it has the find's .ots
  async function otsProof(r) { return sealedCheck(r, 'chkOts', ['ots']); }
  // By commitment and the sealed salt, no key needed. Not recorded after it was taken (a server restored from a
  // backup): sent again. { hidden }: nothing learnt. A .ots the server does not take (recorded without `ots: true`,
  // 413, or our API's refusal) goes 3 times, then no more; a proxy's other 4xx says nothing of it: sent again
  async function check(r) {
    var body = null, withOts = false;
    try {
      if (r.ots && !r.otsInFind && !r.otsTold && !r.otsGaveUp) { body = await otsProof(r); withOts = !!body; }
      if (!body) body = await proof(r);
    } catch (_) { /* no WebCrypto: asked in the clear */ }
    var a = await postJson(CHECK_PATH, body || { commitment: r.commit }, 10000);
    var otsLeft = withOts && ((a.status === 200 && !!a.json && a.json.recorded === true && a.json.ots !== true) || (a.status === 413 || isRefusal(a.status, a.json)));
    if (otsLeft && (r.otsTries = (r.otsTries || 0) + 1) >= 3) r.otsGaveUp = Date.now();
    // a server that does not take the .ots there (an older one, a body over its limit): asked again without it
    if (withOts && (a.status !== 200 || !a.json)) {
      try { body = await proof(r); } catch (_) { body = null; }
      a = await postJson(CHECK_PATH, body || { commitment: r.commit }, 10000);
    }
    if (a.status !== 200 || !a.json || a.json.hidden) return;
    var j = a.json;
    if (j.ots === true && r.ots) r.otsTold = Date.now();
    if (!j.recorded) {
      // at most once in ten minutes, not every minute
      // with the address given after it, which goes once the server has the find again
      if (r.told && Date.now() - (r.forgotAt || 0) > 10 * MINUTE) {
        r.told = null; r.forgotAt = Date.now(); r.tries = 0;
        if (r.addr && !r.addr.refused) { r.addr.told = null; r.addr.tries = 0; }
      }
      return;
    }
    takeAnswer(r, j);
    if (j.published) await reveal(r, j.published);
  }
  // a published key is taken only if it opens the puzzle's address and matches this commitment
  async function reveal(r, published) {
    var S = window.BBSecp;
    if (!S) return;
    // { key, salt } from found/check, else /api/pool/finds
    var p = published && typeof published === 'object' ? published.key : published;
    var key = typeof p === 'string' && /^0x[0-9a-f]{1,64}$/i.test(p) ? p.toLowerCase() : null, f = null;
    if (!key) {
      try { var res = await fetch('/api/pool/finds', { cache: 'no-cache' }); f = (await res.json()).finds.filter(function (x) { return x.commitment === r.commit; })[0] || null; } catch (_) { return; }
      key = f && f.key;
    }
    if (!key) return;
    try {
      if (S.hash160ToAddress(S.hash160OfKey(BigInt(key))) !== r.address || commitment(key, r.payout || '', r.salt) !== r.commit) return;
    } catch (_) { return; }
    r.key = '0x' + BigInt(key).toString(16);
    r.done = Date.now();
    if (f && f.spend && f.spend.txid) r.spend = f.spend.txid;
    if (f && f.status) r.status = f.status;
    delete r.sealed;
  }

  // our API's refusal of a payout address that is one of the puzzles' own (/solo, found/address: 422)
  function puzzlePayout(x) { return !!x && x.status === 422 && /puzzle address/.test(x.said || ''); }
  // A /play or lucky find whose payout address our server refused as a puzzle's own (it holds the key, and takes it as
  // this find's once it comes again): while this page holds the key, sealed again with no payout address (new salt
  // and commitment), so the card asks for the address. The record keeps its slot; the old commitment's stored copy is
  // removed, or save() would keep it aside as another find. False where the key is not here: the refusal stays
  async function unpay(r) {
    var sec = secret[r.commit], body = sec && sec.body;
    if (!body || !body.key || r.source === 'pool' || !r.payout) return false;
    var s0 = salt(), commit = commitment(body.key, '', s0);
    var nb = { puzzle: body.puzzle, source: body.source, key: body.key, salt: s0, payout: null, commitment: commit };
    var s = await window.BBSeal.seal(r.path, nb), chk = await window.BBSeal.seal(CHECK_PATH, { commitment: commit, salt: s0 });
    delete secret[r.commit]; secret[commit] = { body: nb, open: s.open };
    r.refusedPayout = r.payout; r.refusedCommit = r.commit; r.payout = null; r.commit = commit; r.salt = s0; r.sealed = s.body; r.chk = chk.body;
    r.refused = null; r.sent = null; r.tries = 0; r.first = null; r.told = null;
    r.stamped = null; r.cal = null; r.ots = null; r.otsInFind = false; r.resendOts = false; r.otsTold = r.otsTries = r.otsGaveUp = null; delete r.chkOts;
    try { localStorage.removeItem(keyOf(slotOf(r))); } catch (_) { /* no storage */ }
    save(r);
    return true;
  }

  async function give(src, payout) {
    var r = get(src);
    payout = norm(payout);
    if (!r || r.payout || !payout || r.source === 'pool') return null;
    if (!payoutOk(payout)) throw new Error('not a payout address');
    var s = await window.BBSeal.seal(ADDR_PATH, { commitment: r.commit, salt: r.salt, payout: payout });
    r = get(src) || r;
    if (r.addr && r.addr.told) return r; // taken meanwhile in another tab: final
    r.addr = { payout: payout, path: ADDR_PATH, sealed: s.body, t: Date.now() };
    (secret[r.commit] = secret[r.commit] || {}).addr = s.open;
    save(r);
    clearTimeout(timers[src]);
    if (!busy[src]) run(src);
    else { timers[src] = setTimeout(function () { run(src); }, 300); }
    return r;
  }

  async function run(src) {
    var r = get(src);
    if (!r || busy[src] || r.done) return;
    busy[src] = true; sending[src] = r; emit(r);
    clearTimeout(timers[src]);
    var next = MINUTE;
    try {
      // the find, then the address given after it (only once the server has the find)
      var send = async function () {
        for (var i = 0; i < 2; i++) {
          var q = i ? r.addr : r, sec = secret[r.commit] || {};
          if (!q || q.refused || !q.sealed || (i ? !r.told || q.told : (r.told && !r.resendOts) || r.second)) continue;
          // keep the lease alive until the server has the find: a piece silent for 5 min goes back to the pool, and
          // its next searcher would find this very key
          if (!i && r.source === 'pool' && !r.told && r.lease) postJson('/api/pool/ping', { lease: r.lease, rate: 0 }, 8000);
          if (await deliver(q, i ? sec.addr : sec.open, r)) { if (i) r.paidTo = r.paidTo || q.payout; else r.resendOts = false; }
          // its payout address refused as a puzzle's own: sealed again without one while this page holds the key, and
          // sent at once (the card then asks for the address)
          else if (!i && q.refused && puzzlePayout(q.refused) && await unpay(r)) { i = -1; continue; }
          else if (!q.refused && !r.second) next = Math.min(next, pause(q));
          save(r);
        }
      };
      // sent first: the stamp (the card's scripts, then the calendars, seconds) never holds the find back
      await send();
      var stamped = r.stamped;
      await stamp(r).catch(function () { /* the next run */ });
      if (!stamped && r.resendOts) await send(); // the server has it: sent once more, with its .ots
      if (r.told) { await check(r); if (!r.told) next = 1000; save(r); }
    } catch (_) {
      save(r); // the next run
    } finally {
      // (its slot now, if it was kept aside meanwhile)
      var k = slotOf(r);
      busy[k] = false; delete sending[k];
      emit(r);
      if (!r.done && !r.refused && !r.second) { clearTimeout(timers[k]); timers[k] = setTimeout(function () { run(k); }, next); }
    }
  }
  function runAll() { slots().forEach(function (src) { if (get(src)) run(src); }); }
  // another tab wrote a find: this tab's copy takes it in (the same find: merged into the copy a run may be holding)
  window.addEventListener('storage', function (e) {
    var src = Object.keys(STORE).filter(function (k) { return STORE[k] === e.key; })[0] || (e.key && e.key.indexOf(ASIDE) === 0 ? 'x:' + e.key.slice(ASIDE.length) : null), m = src && mem[src];
    if (!m) return;
    var s = read(src);
    if (s && s.v === 3 && s.commit === m.commit) { merge(m, s); emit(m); }
    else if (s && s.v === 3 && s.commit) { mem[src] = s; emit(s); }
  });
  window.addEventListener('online', runAll);
  // every page carries a kept find on, once the page has settled
  setTimeout(runAll, 1500);

  // the .bbfind for /send: posting `sealed` to `path` delivers it, as the page would have
  function file(r) {
    var f = { v: 2, what: 'A find sealed for the BumbleBeam puzzle pool: only its server can open it. Send it from any device at https://puzzle.bumblebeam.org/send, or mail it to support@bumblebeam.org.',
      path: r.path, sealed: r.sealed, puzzle: r.puzzle, address: r.address, payout: r.payout || null, commitment: r.commit, source: r.source, created: new Date(r.t).toISOString() };
    if (r.lease) f.lease = r.lease;
    if (r.addr && r.addr.sealed) f.address_request = { path: r.addr.path, sealed: r.addr.sealed, payout: r.addr.payout };
    // what /send asks found/check with: the salt sealed for found/check alone (it can't give an address)
    if (r.chk) f.check = { path: CHECK_PATH, sealed: r.chk };
    return new File([JSON.stringify(f, null, 2)], 'bumblebeam-puzzle-' + r.puzzle + '-find-' + r.commit.slice(0, 8) + '.bbfind', { type: 'application/json' });
  }

  // ---------- the card's code ----------
  var cardP = null;
  // a card script that failed to load leaves no tag behind (card() and early()): else it counts as loaded, here and in
  // nav.js, and is never asked for again until a reload
  document.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t.tagName === 'SCRIPT' && t.src && CARD_JS.some(function (x) { return new URL(t.src, location.href).pathname === x; })) t.remove();
  }, true);
  // this page's ?v=, for cache busting the scripts loaded after it
  function ver() { var mine = document.querySelector('script[src*="/keep.js"]'); return mine ? (mine.getAttribute('src').match(/\?v=[^&]*/) || [''])[0] : ''; }
  function card() {
    if (cardP) return cardP;
    if (window.BBFound) return (cardP = Promise.resolve());
    var v = ver();
    cardP = CARD_JS.reduce(function (chain, src) {
      return chain.then(function () {
        if (document.querySelector('script[src^="' + src + '"]')) return;
        return loadScript(src + v);
      });
    }, Promise.resolve()).catch(function (e) { cardP = null; throw e; });
    return cardP;
  }
  // A page that opens on a kept find gets the card's scripts by document.write while parsing (deferred), so the card
  // draws before load and the page does not shift. Leaves out what the page carries itself (the searcher page:
  // tx.js, puzzles.js, sharecard.js; /play: sharecard.js)
  var OPEN = { pool: [/^\/pool\/[A-Za-z0-9]{25,90}$/, 3], play: [/^\/play$/, 1], lucky: [/^\/$/, 0] };
  function early() {
    if (document.readyState !== 'loading' || cardP) return;
    var src = Object.keys(OPEN).filter(function (k) { return OPEN[k][0].test(location.pathname) && get(k); })[0];
    if (!src) return;
    var v = ver();
    // (these pages carry secp.js, tx.js and puzzles.js themselves; the searcher page and /play sharecard.js too)
    var list = CARD_JS.filter(function (x) { return !/secp|tx|puzzles/.test(x) && (src === 'lucky' || !/sharecard/.test(x)); });
    // found.js says it is there ('bb:card'); a script that never loads must not leave a find waiting for good
    var p = new Promise(function (ok, no) {
      window.addEventListener('bb:card', ok, { once: true });
      setTimeout(function () { if (!window.BBFound) no(new Error('the card\'s scripts did not load')); }, 15000);
    });
    p.catch(function () { if (cardP === p) cardP = null; }); // card() loads them again
    cardP = p;
    document.write(list.map(function (x) { return '<script defer src="' + x + v + '"></' + 'script>'; }).join(''));
  }
  // never in the way of what the page itself loads first
  function idle() { var go = function () { card().catch(function () { /* on the first Start, or the find, again */ }); }; if (window.requestIdleCallback) requestIdleCallback(go, { timeout: 10000 }); else setTimeout(go, 3000); }

  window.BBKeep = {
    take: take, hold: hold, give: give, get: get, run: run, asides: asides, file: file, card: card, idle: idle, norm: norm, postJson: postJson, isRefusal: isRefusal, isTaken: isTaken,
    puzzlePayout: puzzlePayout,
    // a find (or its address) our server has not taken yet, or one hold() has not sealed yet
    // (refused for good, or found first by another searcher: nothing more goes out, as unsent())
    pending: function () { return holding > 0 || slots().some(function (src) { var r = get(src); return !!(live(r) && (r.told ? r.addr && !r.addr.told && !r.addr.refused : !r.refused)); }); },
    // Try again after a refusal
    retry: function (src) { var r = get(src); if (!r) return; r.refused = null; r.second = null; r.tries = 0; if (r.addr) { r.addr.refused = null; r.addr.tries = 0; } save(r); run(src); },
    // drop a refused address so another can be given
    unaddr: function (src) { var r = get(src); if (!r || !r.addr || r.addr.told) return; if (secret[r.commit]) delete secret[r.commit].addr; r.addr = null; r.addrOff = Date.now(); save(r); },
    on: function (f) { listeners.push(f); },
    off: function (f) { listeners = listeners.filter(function (x) { return x !== f; }); },
    // no answer this long: the card offers the file and /send (tests shorten it)
    LATE: 2 * MINUTE,
  };
  early();
  guard();
})();
