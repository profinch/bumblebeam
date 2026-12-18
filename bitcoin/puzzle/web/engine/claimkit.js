/* The claim's rules, one copy for the server (builds and signs every claim) and the pages (share, commitment, .ots,
   receipt): the split, building and checking a claim, the commitment sha256(key ‖ payout UTF-8 ‖ salt), the
   OpenTimestamps file, the pool's receipt. No network. A classic script; needs BBSecp and BBTx. Exposes BBKit. */
(function (root) {
  'use strict';
  var S = root.BBSecp, T = root.BBTx;
  var DUST = 546, MAX_RATE = 2000, MAX_FEE_SHARE = 0.003, MAX_VSIZE = 99000;
  // the smallest coin a claim spends: dust anyone can send would only grow the claim and could push its fee past the cap
  var MIN_COIN = 100000;

  // an Error with a `code` the server tells its kind by (the message stays the text shown)
  function coded(message, code) { var e = new Error(message); e.code = code; return e; }
  function btc(sats) { return (sats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, ''); }
  function hex32(key) { return BigInt(key).toString(16).padStart(64, '0'); }

  // ---------- the split ----------
  // Fixed per puzzle whatever the address holds, so nobody can add coins to it to take back part of the searchers'.
  // The searchers' part is the prize's whole bitcoins but one (6 of 7.1 BTC on #71): 1 BTC of it to the finder
  // (finderSats), the rest (workSats, 5 BTC on #71) to the top TOP searchers of the puzzle by keys checked, in
  // proportion (workSplit). The finder in the top gets both in one output. The pool (BumbleBeam) keeps the rest and
  // pays the fee
  var TOP = 50;
  function searchersSats(n) { return Math.max(0, Math.floor(Number(n) / 10) - 1) * 1e8; }
  function finderSats(n) { return Math.min(1e8, searchersSats(n)); }
  function workSats(n) { return searchersSats(n) - finderSats(n); }
  // rows: [{ addr, keys }] ranked (keys high first, as /api/pool/top); sats: the work part. Each row's part is
  // sats * keys / all keys, rounded down; a part below dust drops its row and the rest is shared again among the
  // others (so the searchers get the whole of it, never the pool); what rounding leaves goes to the first row.
  // Returns [{ addr, keys, sats }] in the same order, only rows paid; [] with no work (the caller pays it to the finder)
  function workSplit(rows, sats) {
    var live = (rows || []).slice(0, TOP).filter(function (r) { return Number(r.keys) > 0; }), total = BigInt(Math.floor(sats || 0));
    if (total <= 0n) return [];
    for (;;) {
      if (!live.length) return [];
      var all = live.reduce(function (a, r) { return a + BigInt(Math.round(Number(r.keys))); }, 0n);
      var parts = live.map(function (r) { return total * BigInt(Math.round(Number(r.keys))) / all; });
      var keep = live.filter(function (r, i) { return parts[i] >= BigInt(DUST); });
      if (keep.length === live.length) {
        var left = total - parts.reduce(function (a, v) { return a + v; }, 0n);
        return live.map(function (r, i) { return { addr: r.addr, keys: Number(r.keys), sats: Number(parts[i] + (i === 0 ? left : 0n)) }; });
      }
      live = keep;
    }
  }
  // The fee comes from the pool's part, so a higher fee never shrinks the finder's or a searcher's output (unless the
  // address holds less than their parts + fee: then they are paid in order, the finder first). share Infinity: all to
  // the finder. others: the searchers' outputs [{ address, value }] after the finder's. A part below dust goes to the
  // pool's output; the pool's own below dust (or no pool address) to the finder (or, with no finder's output, the
  // first one left)
  function split(total, fee, share, payout, poolPayout, others) {
    var left = total - fee, rem = left - Math.min(share, left);
    var parts = [{ address: payout, value: Math.min(share, left), role: 'you' }];
    (others || []).forEach(function (x) { var v = Math.min(x.value, rem); rem -= v; parts.push({ address: x.address, value: v, role: 'searcher' }); });
    if (poolPayout) parts.push({ address: poolPayout, value: rem, role: 'the pool' }); else parts[0].value += rem;
    var sink = parts[poolPayout ? parts.length - 1 : 0], dust = 0;
    var keep = parts.filter(function (p) { if (p === sink || p.value >= DUST) return true; dust += p.value; return false; });
    sink.value += dust;
    if (sink.value < DUST && keep.length > 1) { keep = keep.filter(function (p) { return p !== sink; }); keep[0].value += sink.value; }
    return keep;
  }
  function check(outs, total, fee) {
    var sum = 0;
    outs.forEach(function (o) {
      if (!Number.isSafeInteger(o.value) || o.value < DUST) throw new Error('an output of ' + o.value + ' sat to ' + o.address + ' is not valid');
      sum += o.value;
    });
    if (!Number.isSafeInteger(fee) || fee < 0 || sum + fee !== total) throw new Error('outputs and fee do not add up to the coins spent');
    if (fee > total * MAX_FEE_SHARE) throw coded('the fees (' + btc(fee) + ' BTC) are more than ' + (MAX_FEE_SHARE * 100) + '% of the prize: refused', 'fee-cap');
  }

  // ---------- building ----------
  // confirmed coins >= MIN_COIN, largest first, at most 20 (none such: the largest ones)
  function spendable(utxos) {
    var u = utxos.filter(function (x) { return x.confirmed !== false; });
    u.sort(function (a, b) { return b.value - a.value || (a.txid + a.vout < b.txid + b.vout ? -1 : 1); });
    var big = u.filter(function (x) { return x.value >= MIN_COIN; });
    return (big.length ? big : u).slice(0, 20);
  }
  // sat/vB: max(FLOOR, market next-block, relay minimum), refused above MAX_RATE
  var FLOOR = 10;
  function chooseRate(market, relayMin) {
    var r = Math.max(FLOOR, Math.ceil(Number(market) || 0), Math.ceil(Number(relayMin) || 0));
    if (r > MAX_RATE) throw coded('the relay asks for ' + r + ' sat/vB, more than the most we pay (' + MAX_RATE + ')', 'rate-above-top');
    return r;
  }
  // size first, then outputs with the fee out: the fee can only drop an output, so the size never grows
  function sizeOf(u, total, share, payout, poolPayout, others) { return T.sweepSize(u.length, split(total, 0, share, payout, poolPayout, others)); }
  // The highest rate build() can sign a claim on these coins at: MAX_RATE, or what keeps the fee within the
  // MAX_FEE_SHARE cap at build()'s size (one more sat/vB passes the cap). 0 with no coins
  function maxRate(utxos, share, payout, poolPayout, others) {
    if (!utxos.length) return 0;
    var total = utxos.reduce(function (s, x) { return s + x.value; }, 0);
    share = share == null ? Infinity : share;
    return Math.max(1, Math.min(MAX_RATE, Math.floor(Math.floor(total * MAX_FEE_SHARE) / sizeOf(utxos, total, share, payout, poolPayout, others))));
  }
  // o: { key, utxos, payout, poolPayout, rate, share (satoshis; Infinity: the whole prize to payout), others (the
  // searchers' outputs, split()) }
  // returns the signed claim: { hex, txid, size, outs, fee, rate, total, finder, searchers, pool }
  function build(o) {
    var u = o.utxos, rate = Math.ceil(o.rate), share = o.share == null ? Infinity : o.share;
    if (!u.length) throw new Error('no coins to spend');
    if (!(rate >= 1 && rate <= MAX_RATE)) throw new Error('a fee rate of ' + rate + ' sat/vB is outside 1 to ' + MAX_RATE);
    if (!T.isAddress(o.payout)) throw new Error('the payout address is not a Bitcoin mainnet address');
    var total = u.reduce(function (s, x) { return s + x.value; }, 0);
    var fee = Math.ceil(sizeOf(u, total, share, o.payout, o.poolPayout, o.others) * rate);
    var outs = split(total, fee, share, o.payout, o.poolPayout, o.others);
    check(outs, total, fee);
    var t = T.sweep(o.key, u, outs);
    if (t.size > MAX_VSIZE) throw new Error('the transaction would be too large');
    var sum = function (role) { return outs.filter(function (x) { return x.role === role; }).reduce(function (s, x) { return s + x.value; }, 0); };
    return Object.assign(t, { outs: outs, fee: fee, rate: rate, total: total, finder: sum('you'), searchers: sum('searcher'), pool: sum('the pool') });
  }

  // ---------- checking a signed sweep before it is sent ----------
  // ctx: { key or P, coins: { 'txid:vout': value }, outs: the exact outputs in order }. Throws why it is refused
  function checkTx(hex, ctx) {
    var tx = T.parse(hex), P = ctx.P || S.mulG(BigInt(ctx.key));
    if (tx.size > MAX_VSIZE) throw new Error('it is larger than a standard transaction');
    // version 2, no lock time, sequences 0xfffffffd (RBF for fee bumps): nothing that could hold it back
    if (tx.version !== 2) throw new Error('version ' + tx.version + ': a claim is version 2');
    if (tx.lock !== 0) throw new Error('a lock time of ' + tx.lock + ': a claim is sent to be mined at once');
    var seen = {}, total = 0;
    tx.ins.forEach(function (x) {
      var id = x.txid + ':' + x.vout;
      if (x.seq !== 0xfffffffd) throw new Error('an input with sequence ' + x.seq.toString(16) + ': the inputs of a claim are 0xfffffffd');
      if (seen[id]) throw new Error('it spends ' + id + ' twice');
      seen[id] = 1;
      if (!(id in ctx.coins)) throw new Error('it spends ' + id + ', which is not one of the coins of the puzzle');
      total += ctx.coins[id];
    });
    T.verifySweep(tx, P);
    if (tx.outs.length !== ctx.outs.length) throw new Error('it has ' + tx.outs.length + ' outputs, not ' + ctx.outs.length);
    var sum = 0;
    tx.outs.forEach(function (o, i) {
      var want = ctx.outs[i];
      if (S.toHex(o.script) !== S.toHex(T.addressScript(want.address).script) || o.value !== want.value) throw new Error('output ' + i + ' is not ' + btc(want.value) + ' BTC to ' + want.address);
      sum += o.value;
    });
    var fee = total - sum;
    if (fee < 0) throw new Error('it pays out more than the coins hold');
    if (fee > total * MAX_FEE_SHARE + (ctx.feeSlack || 0)) throw coded('its fees are more than ' + (MAX_FEE_SHARE * 100) + '% of the coins', 'fee-cap');
    return { txid: tx.txid, total: total, fee: fee, size: tx.size, tx: tx };
  }

  // ---------- a coin's amount, proven ----------
  // An output's amount from the raw tx, checked against its txid, so no source is trusted for it: legacy signatures
  // don't cover input amounts, so an understated coin would hand the difference to the miner. Legacy and segwit
  function outValue(hex, txid, vout) {
    var values = outValues(hex, txid);
    if (!(vout >= 0 && vout < values.length)) throw new Error('that transaction has no output ' + vout);
    return values[vout];
  }
  // every output's amount, in order, once the raw tx hashes to txid
  function outValues(hex, txid) {
    if (typeof hex !== 'string' || !/^([0-9a-f]{2})+$/i.test(hex)) throw new Error('not a transaction in hex');
    var b = S.fromHex(hex.toLowerCase()), p = 0;
    function take(n) { if (p + n > b.length) throw new Error('the transaction is cut short'); p += n; return b.subarray(p - n, p); }
    function u(n) { var x = take(n), v = 0; for (var i = n - 1; i >= 0; i--) v = v * 256 + x[i]; return v; }
    function vi() { var f = u(1); return f < 0xfd ? f : f === 0xfd ? u(2) : f === 0xfe ? u(4) : u(8); }
    take(4);
    var seg = b[p] === 0 && b[p + 1] === 1;
    if (seg) p += 2;
    var body = p, nIn = vi(), i, values = [];
    if (!nIn || nIn > 100000) throw new Error('no inputs');
    for (i = 0; i < nIn; i++) { take(36); take(vi()); take(4); }
    var nOut = vi();
    if (!nOut || nOut > 100000) throw new Error('no outputs');
    for (i = 0; i < nOut; i++) { values.push(u(8)); take(vi()); }
    var bodyEnd = p;
    if (seg) for (i = 0; i < nIn; i++) { var k = vi(); for (var j = 0; j < k; j++) take(vi()); }
    var lock = p;
    take(4);
    if (p !== b.length) throw new Error('bytes after the end of the transaction');
    var plain = new Uint8Array(4 + (bodyEnd - body) + 4);
    plain.set(b.subarray(0, 4)); plain.set(b.subarray(body, bodyEnd), 4); plain.set(b.subarray(lock, lock + 4), 4 + bodyEnd - body);
    var id = S.toHex(Uint8Array.from(S.sha256(S.sha256(plain))).reverse());
    if (id !== String(txid).toLowerCase()) throw new Error('the transaction given for ' + String(txid).slice(0, 12) + '… hashes to something else');
    return values;
  }

  // ---------- the commitment ----------
  // key (32 bytes big-endian) ‖ payout as UTF-8 ‖ salt (32 bytes)
  function preimage(key, payout, salt) {
    var a = S.fromHex(hex32(key)), b = new TextEncoder().encode(String(payout)), c = typeof salt === 'string' ? S.fromHex(salt) : salt;
    if (c.length !== 32) throw new Error('the salt must be 32 bytes');
    var o = new Uint8Array(a.length + b.length + c.length);
    o.set(a); o.set(b, a.length); o.set(c, a.length + b.length);
    return o;
  }
  function commitment(key, payout, salt) { return S.toHex(S.sha256(preimage(key, payout, salt))); }
  // the payout a published find's commitment was made over (/api/pool/finds' commit_payout: '' for a /play or lucky
  // key kept without an address that was given later), else its payout
  function commitPayout(f) { return f && typeof f.commit_payout === 'string' ? f.commit_payout : (f && f.payout) || ''; }
  // How many keys past a piece's end `to` the key lies, if within what the GPU engine's search of [from, to] also
  // walks (whole steps of 2K + 1 keys per thread pass `to` by up to ~0.4% of a pool piece; allowed: 1/128); else 0n.
  // A key found there is the lease's find (pool page, /proof, the server's also())
  function pastEnd(from, to, key) {
    from = BigInt(from); to = BigInt(to); key = BigInt(key);
    return key > to && key - to <= (to - from + 1n) / 128n ? key - to : 0n;
  }

  // ---------- OpenTimestamps ----------
  // The standard .ots format: magic, version 1, sha256, the digest, then every calendar's timestamp merged into one
  // tree (0xff before every branch but the last). The stamped "file" is the preimage, so its sha256 is the commitment
  var MAGIC = [0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94];
  var PENDING = '83dfe30d2ef90c8e', BITCOIN = '0588960d73d71901';
  var UNARY = { 0x08: 'sha256', 0x02: 'sha1', 0x03: 'ripemd160', 0x67: 'keccak256', 0xf2: 'reverse', 0xf3: 'hexlify' };
  function reader(b) {
    var p = 0;
    var r = {
      byte: function () { if (p >= b.length) throw new Error('the timestamp is cut short'); return b[p++]; },
      bytes: function (n) { if (p + n > b.length) throw new Error('the timestamp is cut short'); var x = b.slice(p, p + n); p += n; return x; },
      uint: function () { var v = 0, s = 1, c; do { c = r.byte(); v += (c & 0x7f) * s; s *= 128; } while (c & 0x80); return v; },
      varbytes: function () { var n = r.uint(); if (n > 8192) throw new Error('a field too long'); return r.bytes(n); },
      end: function () { return p >= b.length; },
    };
    return r;
  }
  function uint(n) { var o = []; do { var c = n % 128; n = Math.floor(n / 128); o.push(n ? c | 0x80 : c); } while (n); return o; }
  function varbytes(b) { return uint(b.length).concat(Array.prototype.slice.call(b)); }
  // a timestamp as a tree: { atts: [{ tag (hex), payload }], ops: [{ tag, arg, sub }] }
  function readStamp(r, depth) {
    if (depth > 256) throw new Error('the timestamp is nested too deep');
    var t = { atts: [], ops: [] };
    function one(tag) {
      if (tag === 0x00) { var at = S.toHex(r.bytes(8)); t.atts.push({ tag: at, payload: r.varbytes() }); return; }
      var op = { tag: tag };
      if (tag === 0xf0 || tag === 0xf1) op.arg = r.varbytes();
      else if (!UNARY[tag]) throw new Error('an unknown operation 0x' + tag.toString(16));
      op.sub = readStamp(r, depth + 1);
      t.ops.push(op);
    }
    var tag = r.byte();
    while (tag === 0xff) { one(r.byte()); tag = r.byte(); }
    one(tag);
    return t;
  }
  function sameOp(a, b) { return a.tag === b.tag && (a.arg ? b.arg && S.toHex(a.arg) === S.toHex(b.arg) : !b.arg); }
  function merge(a, b) {
    b.atts.forEach(function (x) { if (!a.atts.some(function (y) { return y.tag === x.tag && S.toHex(y.payload) === S.toHex(x.payload); })) a.atts.push(x); });
    b.ops.forEach(function (x) { var y = a.ops.filter(function (z) { return sameOp(z, x); })[0]; if (y) merge(y.sub, x.sub); else a.ops.push(x); });
    return a;
  }
  function writeStamp(t, out) {
    var items = t.atts.map(function (x) { return function () { out.push(0x00); Array.prototype.push.apply(out, Array.prototype.slice.call(S.fromHex(x.tag))); Array.prototype.push.apply(out, varbytes(x.payload)); }; })
      .concat(t.ops.map(function (x) { return function () { out.push(x.tag); if (x.arg) Array.prototype.push.apply(out, varbytes(x.arg)); writeStamp(x.sub, out); }; }));
    if (!items.length) throw new Error('an empty timestamp');
    items.forEach(function (f, i) { if (i < items.length - 1) out.push(0xff); f(); });
  }
  // digest: 32 bytes (or hex); stamps: each calendar's answer (bytes). Returns the .ots file's bytes
  function otsFile(digest, stamps) {
    var d = typeof digest === 'string' ? S.fromHex(digest) : digest, tree = { atts: [], ops: [] };
    stamps.forEach(function (s) { var r = reader(s); merge(tree, readStamp(r, 0)); if (!r.end()) throw new Error('bytes after the timestamp of a calendar'); });
    var out = MAGIC.concat([0x01, 0x08], Array.prototype.slice.call(d));
    writeStamp(tree, out);
    return new Uint8Array(out);
  }
  // a .ots file: { digest (hex), pending: [calendar URLs], bitcoin: [block heights] }; throws when it is not one
  function otsRead(bytes) {
    var r = reader(bytes);
    MAGIC.forEach(function (m) { if (r.byte() !== m) throw new Error('not an OpenTimestamps file'); });
    if (r.uint() !== 1) throw new Error('an OpenTimestamps file of another version');
    if (r.byte() !== 0x08) throw new Error('the file is not stamped by its SHA-256');
    var digest = S.toHex(r.bytes(32)), tree = readStamp(r, 0), pending = [], bitcoin = [];
    if (!r.end()) throw new Error('bytes after the timestamp');
    (function walk(t) {
      t.atts.forEach(function (a) {
        if (a.tag === PENDING) pending.push(new TextDecoder().decode(reader(a.payload).varbytes()));
        else if (a.tag === BITCOIN) bitcoin.push(reader(a.payload).uint());
      });
      t.ops.forEach(function (o) { walk(o.sub); });
    })(tree);
    return { digest: digest, pending: pending, bitcoin: bitcoin };
  }
  // ---------- the pool's receipt for a find ----------
  // Signed when a find is recorded (ECDSA over sha256 of receiptText). RECEIPT_PUB is published (here, /rules, the
  // repo's history), so the receipt is the pool's own word if the prize is spent without paying the finder.
  // Don't change receiptText: old receipts must keep verifying
  var RECEIPT_PUB = '042c604f34ebfc297f0065d69130bbc2207cfb77e6be6d3332a56af7d284e196fe87b7aefc2d6c9dbe02a7fa02e7b9291390074c0dd7cb9dc28bf23e151ee8e1f3';
  var N_ = S.N;
  function receiptText(r) {
    return JSON.stringify(['bumblebeam-puzzle-receipt', 1, r.puzzle, r.lease, r.commitment, r.payout, r.finder_sats, r.txids, r.received]);
  }
  function receiptZ(r) { return BigInt('0x' + S.toHex(S.sha256(new TextEncoder().encode(receiptText(r))))) % N_; }
  function pubHex(d) { var P = S.mulG(BigInt(d)); return '04' + P[0].toString(16).padStart(64, '0') + P[1].toString(16).padStart(64, '0'); }
  var signer = { d: null, pub: null }; // cached public key
  function receiptSign(d, r) {
    d = BigInt(d);
    if (signer.d !== d) signer = { d: d, pub: pubHex(d) };
    var sig = T.sign(d, receiptZ(r));
    return { body: r, sig: sig.r.toString(16).padStart(64, '0') + sig.s.toString(16).padStart(64, '0'), pub: signer.pub };
  }
  // the signature only; the caller compares pub with RECEIPT_PUB
  function receiptVerify(rc) {
    try {
      if (!rc || !rc.body || !/^[0-9a-f]{128}$/.test(rc.sig) || !/^04[0-9a-f]{128}$/.test(rc.pub)) return false;
      var pub = [BigInt('0x' + rc.pub.slice(2, 66)), BigInt('0x' + rc.pub.slice(66))];
      var r = BigInt('0x' + rc.sig.slice(0, 64)), s = BigInt('0x' + rc.sig.slice(64));
      if (!r || !s || r >= N_ || s >= N_) return false;
      return T.verify(pub, receiptZ(rc.body), { r: r, s: s });
    } catch (_) { return false; }
  }
  // the receipt is for exactly this find (f.given: the payout given later for a kept key) and its signature holds.
  // published: under BBKit.RECEIPT_PUB (read at call time: a test may set it); sats: the share it promises
  function receiptFits(rc, f) {
    var b = rc && rc.body || {};
    var fits = b.commitment === f.commitment && ((b.payout || '') === (f.payout || '') || (!f.payout && !!b.payout && b.payout === f.given)) &&
      Number(b.puzzle) === Number(f.puzzle) && (f.lease === undefined || b.lease === f.lease);
    var ok = !!(fits && receiptVerify(rc));
    return { ok: ok, published: ok && rc.pub === root.BBKit.RECEIPT_PUB, sats: ok ? Number(b.finder_sats) : null };
  }

  function b64(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); }
  function unb64(s) { var t = atob(s), o = new Uint8Array(t.length); for (var i = 0; i < t.length; i++) o[i] = t.charCodeAt(i); return o; }

  root.BBKit = {
    DUST: DUST, MIN_COIN: MIN_COIN, MAX_RATE: MAX_RATE, MAX_FEE_SHARE: MAX_FEE_SHARE,
    btc: btc, finderSats: finderSats, searchersSats: searchersSats, workSats: workSats, workSplit: workSplit, TOP: TOP, split: split, check: check, spendable: spendable, chooseRate: chooseRate, build: build, maxRate: maxRate, checkTx: checkTx, outValue: outValue, outValues: outValues,
    preimage: preimage, commitment: commitment, commitPayout: commitPayout, pastEnd: pastEnd, otsFile: otsFile, otsRead: otsRead, b64: b64, unb64: unb64,
    RECEIPT_PUB: RECEIPT_PUB, receiptSign: receiptSign, receiptVerify: receiptVerify, receiptFits: receiptFits, pubHex: pubHex,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.BBKit;
})(typeof self !== 'undefined' ? self : globalThis);
