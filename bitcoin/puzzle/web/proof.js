/* /proof: the pool's finds (GET /api/pool/finds), each re-verified in the browser trusting the server for nothing.
   An unspent find shows only its commitment and .ots: the piece or the key would let anyone take the prize.
   Runs again on every visit (nav.js). */
(function () {
  'use strict';
  var S = window.BBSecp, T = window.BBTx, PZ = window.BBPuzzles, K = window.BBKit, V = window.BBView;
  var line = V.line, h88 = V.h88, hh = V.hh;
  // the esplora APIs Verify asks, per request: mempool.bumblebeam.org first, mempool.space if it does not answer
  var NODES = [['mempool.bumblebeam.org', 'https://mempool.bumblebeam.org/api'], ['mempool.space', 'https://mempool.space/api']];
  var NONE = 'neither mempool.bumblebeam.org nor mempool.space answered';
  function $(id) { return document.getElementById(id); }
  if (!$('finds')) return;
  var esc = window.BB.esc;
  function getJson(url) {
    var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, 8000);
    return fetch(url, { cache: 'no-store', signal: ctl.signal }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).finally(function () { clearTimeout(t); });
  }
  // { j: the answer, by: the host that gave it }; no answer (no connection, 8 s, not 2xx, not JSON): the next one
  async function esplora(path) {
    for (var i = 0; i < NODES.length; i++) {
      try { return { j: await getJson(NODES[i][1] + path), by: NODES[i][0] }; } catch (_) { /* the next one */ }
    }
    throw new Error(NONE);
  }

  var card = window.BBRender.proofCard;

  // ---------- Verify ----------
  // the check names match the receipt's row names
  function when(t) { return V.when(t * 1000); }
  async function verify(f, box) {
    var out = [], key = null;
    box.hidden = false; box.innerHTML = line('wait', 'Checking', 'in this browser…');
    try { key = BigInt(f.key); } catch (_) { key = null; }
    // 1. the key opens the puzzle's address (built into the page, not the server's)
    var addr = PZ.address(f.puzzle), got = key ? S.hash160ToAddress(S.hash160OfKey(key)) : null;
    out.push(line(got && got === addr ? 'ok' : 'bad', 'Key', got === addr ? esc(f.key) + ' opens ' + esc(addr) + ', the address of puzzle #' + esc(f.puzzle) : 'the key gives ' + esc(got || 'nothing') + ', not ' + esc(addr)));
    var inPiece = false, past = 0n;
    try { inPiece = key != null && key >= BigInt(f.piece.from) && key <= BigInt(f.piece.to); past = key != null && !inPiece ? K.pastEnd(f.piece.from, f.piece.to, key) : 0n; } catch (_) { /* malformed */ }
    // a /play or lucky key was found outside the pool's pieces: nothing to check
    var none = !f.piece && window.BBRender.noPiece(f);
    if (none) out.push(line('ok', 'Piece', none));
    // just past the piece's end: the GPU engine's search of a piece walks a little past it (whole steps), and the
    // puzzle's key met there is the find of that piece's lease (README)
    else if (past) out.push(line('ok', 'Piece', 'the key lies ' + esc(past.toString()) + ' keys past the end of the piece searched, ' + esc(f.piece.from) + ' to ' + esc(f.piece.to) + ': a search of a piece walks a little past its end (whole steps of the graphics card), and the puzzle’s key met there is its find'));
    else out.push(line(inPiece ? 'ok' : 'bad', 'Piece', inPiece ? 'the key lies between ' + esc(f.piece.from) + ' and ' + esc(f.piece.to) : 'the key is not between ' + esc(f.piece && f.piece.from) + ' and ' + esc(f.piece && f.piece.to)));
    // over the payout as committed: none for a /play or lucky key kept without one, its address given after the find
    var c = null, cp = K.commitPayout(f), later = cp === '' && !!f.payout && f.source !== 'pool', over = later ? 'key ‖ no address ‖ salt' : 'key ‖ payout address ‖ salt';
    try { c = K.commitment(key, cp, f.salt); } catch (e) { c = null; }
    var other = !later && cp !== f.payout;
    out.push(line(c === f.commitment && !other ? 'ok' : 'bad', 'Commitment', other ? 'made over ' + esc(cp || 'no address') + ', not over the payout address ' + esc(f.payout) : c === f.commitment ? 'sha256(' + over + ') is ' + esc(h88(f.commitment)) + ', as published' + (later ? ' (made at the find with no payout address; the address was given after it)' : '') : 'sha256(' + over + ') is ' + esc(h88(c || 'not computable')) + ', not the published ' + esc(h88(f.commitment))));
    if (f.ots) {
      try {
        var o = K.otsRead(K.unb64(f.ots));
        out.push(line(o.digest === f.commitment ? 'ok' : 'bad', 'Timestamp', o.digest === f.commitment ? 'the timestamp proof is for this commitment, ' + (o.bitcoin.length ? 'written to Bitcoin in block ' + o.bitcoin.join(', ') : o.pending.length + ' calendars will write it to Bitcoin (' + o.pending.map(function (u) { return '<span class="mono">' + esc(u.replace(/^https:\/\//, '')) + '</span>'; }).join(', ') + ')') + '. Its time: drop the timestamp proof and the committed data on <a href="https://opentimestamps.org" target="_blank" rel="noopener">opentimestamps.org</a>' : 'the timestamp proof is for ' + esc(h88(o.digest)) + ', not for this commitment'));
      } catch (e) { out.push(line('bad', 'Timestamp', 'the timestamp proof cannot be read: ' + esc(e.message))); }
    } else out.push(line('warn', 'Timestamp', 'no calendar stamped this find'));
    var rc = f.receipt, b = rc && rc.body;
    if (!rc) out.push(line('warn', 'Pool receipt', 'none published for this find'));
    else {
      var fits = b.commitment === f.commitment && b.payout === f.payout && b.puzzle === f.puzzle;
      var good = fits && K.receiptVerify(rc), pubOk = rc.pub === K.RECEIPT_PUB;
      var at = ''; try { at = when(b.received); } catch (_) { at = 'an unreadable date'; }
      out.push(line(good && pubOk ? 'ok' : 'bad', 'Pool receipt', !fits ? 'it is about another find' : !good ? 'its signature does not hold' : !pubOk ? 'signed, but not with the published key of the pool' :
        'signed with the published key at ' + esc(at) + ', ' + (window.BBRender.swept(f) ? 'no finder’s share: the prize goes to the pool (' + esc(f.payout) + ')' : esc(K.btc(b.finder_sats)) + ' BTC to ' + esc(f.payout)) +
        (f.spend && f.spend.txid && b.txids.indexOf(f.spend.txid) < 0 ? ' (the transaction mined is a later fee bump of the same split)' : '')));
    }
    out.push(await claim(f, key, b));
    out.push(await left(f));
    box.innerHTML = out.join('');
    box.dataset.result = out.every(function (l) { return !/class="bad"/.test(l); }) ? 'ok' : 'bad';
  }
  async function left(f) {
    try {
      var a = await esplora('/address/' + PZ.address(f.puzzle) + '/utxo'), big = a.j.filter(function (u) { return u.value >= K.MIN_COIN; });
      return line(big.length ? 'bad' : 'ok', 'Prize spent', (big.length ? big.length + ' coins of the prize are still on the address' : 'no coin of the prize is left on the address') + ' (' + a.by + ')');
    } catch (e) { return line('warn', 'Prize spent', NONE); }
  }
  async function claim(f, key, rb) {
    if (f.status === 'taken') return line('bad', 'Transaction', 'the coins were spent by ' + esc(h88(f.spend.txid)) + ', not by the claim of the pool');
    if (!f.claim_hex) return line('warn', 'Transaction', 'not published');
    try {
      var tx = T.parse(f.claim_hex);
      if (tx.txid !== f.spend.txid) throw new Error('the published transaction is ' + h88(tx.txid) + ', not ' + h88(f.spend.txid));
      T.verifySweep(tx, S.mulG(key));
      // the coin values are the server's list, checked with mempool.bumblebeam.org (or mempool.space) when one answers
      var values = {}; (f.coins || []).forEach(function (u) { values[u.txid + ':' + u.vout] = u.value; });
      var note = 'the coins as our server lists them (' + NONE + ')', by = null;
      try {
        var a = await esplora('/tx/' + tx.txid), m = a.j; by = a.by;
        if (!m.status || !m.status.confirmed) throw new Error('not confirmed');
        values = {}; m.vin.forEach(function (v) { values[v.txid + ':' + v.vout] = v.prevout.value; });
        note = 'in block ' + m.status.block_height + ', checked with ' + by;
      } catch (e) { if (/confirmed/.test(e.message)) note = by + ' does not show it confirmed'; else if (by) note = 'the coins as our server lists them (' + by + '’s answer cannot be read)'; }
      var total = 0;
      tx.ins.forEach(function (x) { var v = values[x.txid + ':' + x.vout]; if (v == null) throw new Error('it spends ' + h88(x.txid) + ':' + x.vout + ', not a coin of the puzzle'); total += v; });
      var spk = S.toHex(T.addressScript(f.payout).script), paid = 0;
      tx.outs.forEach(function (o) { if (S.toHex(o.script) === spk) paid += o.value; });
      // the share is fixed per puzzle (BBKit.finderSats); a smaller prize goes to the finder whole, less the fee
      var outs = 0; tx.outs.forEach(function (o) { outs += o.value; });
      var fixed = K.finderSats(Number(f.puzzle)), share = Math.min(fixed, outs);
      if (paid < share) throw new Error('it pays ' + f.payout + ' ' + K.btc(paid) + ' BTC, less than the share of ' + K.btc(share) + ' BTC');
      if (rb && Number(rb.finder_sats) > paid) throw new Error('it pays ' + f.payout + ' ' + K.btc(paid) + ' BTC, less than the ' + K.btc(rb.finder_sats) + ' BTC the receipt promised');
      // the pool's own sweep: no finder, so no share to name
      if (window.BBRender.swept(f)) return line('ok', 'Transaction', 'signed with the key, spends ' + K.btc(total) + ' BTC and pays ' + K.btc(paid) + ' BTC to the pool’s address ' + esc(f.payout) + ' (no finder: the prize went to the pool), ' + esc(note));
      return line('ok', 'Transaction', 'signed with the key, spends ' + K.btc(total) + ' BTC and pays ' + K.btc(paid) + ' BTC to ' + esc(f.payout) + ' (the share is ' + K.btc(share) + ' BTC), ' + esc(note));
    } catch (e) { return line('bad', 'Transaction', esc(e.message)); }
  }

  // ---------- load ----------
  var list = [];
  function draw(finds) {
    list = finds;
    var h = window.BBRender.proof(finds).html.finds;
    if ($('finds').innerHTML === h) return;
    var first = !!$('finds').querySelector('.bb-wait');
    $('finds').innerHTML = h;
    if (first && finds.length) $('finds').classList.add('bb-fade');
  }
  $('finds').addEventListener('click', function (e) {
    if (e.target.closest('button.cp[data-copy]')) return; // ui's copy buttons handle themselves (bb.js)
    var sec = e.target.closest('.proof-find'); if (!sec) return;
    var f = list.filter(function (x) { return x.commitment === sec.dataset.id; })[0]; if (!f) return;
    if (e.target.closest('[data-verify]')) verify(f, sec.querySelector('.proof-checks'));
    if (e.target.closest('[data-bytes]')) V.saveFile(new File([K.preimage(BigInt(f.key), K.commitPayout(f), f.salt)], 'puzzle-find-' + f.commitment.slice(0, 12) + '.bin', { type: 'application/octet-stream' }));
  });
  // ---------- a receipt file, checked here ----------
  // the card's saved file ({ …, signed_receipt: { body, sig, pub } }), or a bare signed receipt
  async function checkReceipt(file) {
    var out = $('rc-out'), rows = [];
    out.hidden = false; out.innerHTML = line('wait', 'Checking', 'in this browser…');
    $('rc-name').textContent = file.name;
    var j = null;
    try { j = JSON.parse(await file.text()); } catch (e) { out.innerHTML = line('bad', 'File', 'not a receipt: it does not read as JSON'); return; }
    var rc = j && j.signed_receipt ? j.signed_receipt : j && j.body && j.sig ? j : null, b = rc && rc.body;
    if (!b) { out.innerHTML = line('bad', 'File', 'not a receipt: it holds no signed receipt'); return; }
    var sigOk = K.receiptVerify(rc), pubOk = rc.pub === K.RECEIPT_PUB;
    rows.push(line(sigOk ? 'ok' : 'bad', 'Signature', sigOk ? 'it holds: signed by the holder of its key, and not changed since' : 'it does not hold: changed after signing, or not signed at all'));
    rows.push(line(pubOk ? 'ok' : 'bad', 'Pool key', pubOk ? 'the published key of the pool (<a href="/rules">rules</a>)' : 'NOT the key the pool publishes: the receipt proves nothing'));
    var at = ''; try { at = when(b.received); } catch (_) { at = '?'; }
    rows.push(line('info', 'Puzzle', '#' + esc(b.puzzle) + ', signed at ' + esc(at)));
    // 0, not "0 BTC to" an address: the pool's own sweep (no finder), or a receipt with no share (a second find of
    // the key, or a sweep not listed here)
    var f = list.filter(function (x) { return x.commitment === b.commitment; })[0], none = Number(b.finder_sats) === 0;
    rows.push(line('info', 'To the finder', !none ? '<span class="accent-text">' + esc(K.btc(Number(b.finder_sats))) + ' BTC</span> to ' + esc(b.payout)
      : f && window.BBRender.swept(f) ? 'none: no finder, the prize went to the pool (' + esc(b.payout) + ')'
      : 'none: a receipt with no share (another find of the key came first, or the prize went to the pool)'));
    rows.push(line('info', 'Commitment', hh(b.commitment)));
    rows.push(line('info', 'Transaction', (b.txids || []).map(hh).join(', ') || 'none'));
    // only the signed part counts: the file's plain rows are checked against it
    var differ = [];
    if (j.signed_receipt) {
      if (j.commitment && j.commitment !== b.commitment) differ.push('the commitment');
      if (j.payout && j.payout !== b.payout) differ.push('the payout address');
      if (j.puzzle && Number(j.puzzle) !== Number(b.puzzle)) differ.push('the puzzle');
      if (j.to_you && j.to_you !== K.btc(Number(b.finder_sats)) + ' BTC') differ.push('the share');
      rows.push(line(differ.length ? 'bad' : 'ok', 'Other rows', differ.length ? esc(differ.join(', ')) + ' in the file differ from the signed part: only the signed part counts' : 'they match the signed part'));
    }
    rows.push(line(f ? 'ok' : 'warn', 'On this page', f ? 'the find of puzzle #' + esc(f.puzzle) + ', ' + esc(f.status === 'pending' ? 'waiting for the prize to be spent' : f.status === 'claimed' ? 'claimed by the pool transaction' : 'spent by a transaction not from the pool') : 'no find with this commitment here'));
    out.innerHTML = rows.join('');
    out.dataset.result = sigOk && pubOk && !differ.length ? 'ok' : 'bad';
  }
  $('rc-file').addEventListener('change', function () { if (this.files[0]) checkReceipt(this.files[0]); this.value = ''; });
  var rcBox = $('rc-box');
  rcBox.addEventListener('dragover', function (e) { e.preventDefault(); rcBox.classList.add('drop'); });
  rcBox.addEventListener('dragleave', function () { rcBox.classList.remove('drop'); });
  rcBox.addEventListener('drop', function (e) { e.preventDefault(); rcBox.classList.remove('drop'); var f = e.dataTransfer && e.dataTransfer.files[0]; if (f) checkReceipt(f); });

  getJson('/api/pool/finds').then(function (r) { draw(r.finds || []); }).catch(function () { $('finds-none').textContent = 'Our server cannot be reached right now: the finds could not be read. Try again in a minute.'; });
})();
