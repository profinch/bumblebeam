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
        'signed with the published key at ' + esc(at) + ', ' + (window.BBRender.swept(f) ? ((f.shares || []).length ? 'no finder: its bonus goes to the pool (' + esc(f.payout) + '), the work shares to the top searchers' : 'no finder’s share: the prize goes to the pool (' + esc(f.payout) + ')') : esc(K.btc(b.finder_sats)) + ' BTC to ' + esc(f.payout)) +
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
  // What the claim must pay, by the rules (BBKit, as the server's split): { finder: the finder's output at least, mine:
  // the finder's own work share is in it, others: [{ address, value }] the other searchers' }. f.shares: the work part
  // fixed at the find (null: a find from before it, the searchers' part all to the finder). A swept find has no finder:
  // its bonus is the pool's, every share still paid. The outputs come in this order out of what the coins hold less
  // the fee (BBKit.split): a prize too small pays the finder first, then the others; a part below dust is not an output
  function owed(f, outs) {
    var n = Number(f.puzzle), sh = f.shares || [], pooled = window.BBRender.swept(f);
    var mine = pooled ? null : sh.filter(function (x) { return x.addr === f.payout; })[0];
    var finder = pooled ? 0 : sh.length ? K.finderSats(n) + (mine ? Number(mine.sats) : 0) : K.searchersSats(n);
    var left = outs == null ? Infinity : outs, fin = Math.min(finder, left); left -= fin;
    var others = sh.filter(function (x) { return x !== mine; }).map(function (x) { var v = Math.min(Number(x.sats), left); left -= v; return { address: x.addr, value: v }; })
      .filter(function (x) { return x.value >= K.DUST; });
    return { finder: fin, mine: !!mine, others: others };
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
      // what each address got (an address may hold more than one output)
      var got = {}, outs = 0;
      tx.outs.forEach(function (o) { var k = S.toHex(o.script); got[k] = (got[k] || 0) + o.value; outs += o.value; });
      var spk = S.toHex(T.addressScript(f.payout).script), paid = got[spk] || 0, pooled = window.BBRender.swept(f);
      var want = owed(f, outs), shares = f.shares || [];
      // the finder's output: the bonus (and its own work share), never less than the receipt promised
      if (!pooled && paid < want.finder) throw new Error('it pays ' + f.payout + ' ' + K.btc(paid) + ' BTC, less than the finder’s ' + K.btc(want.finder) + ' BTC');
      if (!pooled && rb && Number(rb.finder_sats) > paid) throw new Error('it pays ' + f.payout + ' ' + K.btc(paid) + ' BTC, less than the ' + K.btc(rb.finder_sats) + ' BTC the receipt promised');
      // each share of the work part to its address, at least its sats (summed per address, the finder's apart)
      // the shares themselves: each in proportion to the keys listed, the whole work part among them (BBKit.workSplit
      // on the same rows; which addresses are the top is the server's count, not checkable here)
      if (shares.length) {
        var again = K.workSplit(shares.map(function (x) { return { addr: x.addr, keys: x.keys }; }), K.workSats(Number(f.puzzle)));
        if (again.length !== shares.length || again.some(function (x, i) { return x.addr !== shares[i].addr || x.sats !== Number(shares[i].sats); })) throw new Error('the work shares listed are not the work part split by the keys listed');
      }
      // per address (an address may be named twice: what it needs is summed, the finder's with it)
      var short = [], need = {}, who = {};
      want.others.forEach(function (x) {
        var k; try { k = S.toHex(T.addressScript(x.address).script); } catch (_) { short.push(x.address + ' (not an address)'); return; }
        need[k] = (need[k] || (k === spk && !pooled ? want.finder : 0)) + x.value; who[k] = x.address;
      });
      Object.keys(need).forEach(function (k) { if ((got[k] || 0) < need[k]) short.push(who[k] + ' ' + K.btc(got[k] || 0) + ' of ' + K.btc(need[k]) + ' BTC'); });
      if (short.length) throw new Error('it pays less than their work share to ' + short.length + (short.length === 1 ? ' searcher: ' : ' searchers: ') + short.slice(0, 3).join(', ') + (short.length > 3 ? ', …' : ''));
      var n = want.others.length, sharesSaid = shares.length ? ' and ' + K.btc(want.others.reduce(function (a, x) { return a + x.value; }, 0)) + ' BTC to ' + n + (want.mine ? ' other' : '') + (n === 1 ? ' searcher' : ' searchers') + ' of the top, each at least its work share' : '';
      // the pool's own sweep: no finder, so no bonus to name
      if (pooled) return line('ok', 'Transaction', 'signed with the key, spends ' + K.btc(total) + ' BTC and pays ' + K.btc(paid) + ' BTC to the pool’s address ' + esc(f.payout) + ' (no finder: ' + (shares.length ? 'the bonus went to the pool' : 'the prize went to the pool') + ')' + esc(sharesSaid) + ', ' + esc(note));
      return line('ok', 'Transaction', 'signed with the key, spends ' + K.btc(total) + ' BTC and pays ' + K.btc(paid) + ' BTC to the finder ' + esc(f.payout) + ' (' + (want.mine ? 'the bonus and its own work share, ' : '') + 'at least ' + K.btc(want.finder) + ' BTC)' + esc(sharesSaid) + ', ' + esc(note));
    } catch (e) { return line('bad', 'Transaction', esc(e.message)); }
  }

  // ---------- load ----------
  // the server draws the finds into the page, so its buttons are there before this list: a press before it waits for it,
  // and one after it could not be read asks again
  var list = [], loaded = null, loading = false, ready = false, gone = false;
  window.addEventListener('bb:leave', function () { gone = true; }, { once: true });
  function load() {
    loading = true;
    loaded = getJson('/api/pool/finds').then(function (r) { if (gone) return; draw(r.finds || []); ready = true; }).catch(function () {
      if (!gone && $('finds-none')) $('finds-none').textContent = 'Our server cannot be reached right now: the finds could not be read. Try again in a minute.';
    }).then(function () { loading = false; });
  }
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
    var id = sec.dataset.id, wantV = !!e.target.closest('[data-verify]'), wantB = !!e.target.closest('[data-bytes]');
    if (!wantV && !wantB) return;
    if (ready) { act(id, wantV); return; }
    var box = sec.querySelector('.proof-checks');
    if (wantV) { box.hidden = false; box.innerHTML = line('wait', 'Checking', 'in this browser…'); }
    if (!loading) load();
    loaded.then(function () {
      if (gone) return;
      if (ready) act(id, wantV);
      else { box.hidden = false; box.innerHTML = line('bad', 'Finds', 'our server cannot be reached right now, try again in a minute'); }
    });
  });
  function act(id, check) {
    var f = list.filter(function (x) { return x.commitment === id; })[0];
    var sec = [].filter.call(document.querySelectorAll('.proof-find'), function (x) { return x.dataset.id === id; })[0]; if (!f || !f.key || !sec) return;
    if (check) verify(f, sec.querySelector('.proof-checks'));
    else V.saveFile(new File([K.preimage(BigInt(f.key), K.commitPayout(f), f.salt)], 'puzzle-find-' + f.commitment.slice(0, 12) + '.bin', { type: 'application/octet-stream' }));
  }
  // ---------- a receipt file, checked here ----------
  // the card's saved file ({ …, signed_receipt: { body, sig, pub } }), or a bare signed receipt
  var rcs = 0;
  async function checkReceipt(file) {
    var out = $('rc-out'), rows = [], n = ++rcs; // a newer file's result is never written over
    delete out.dataset.result; out.hidden = false; out.innerHTML = line('wait', 'Checking', 'in this browser…');
    $('rc-name').textContent = file.name;
    var j = null, txt = null;
    try { txt = await file.text(); } catch (e) { /* not read: said below */ }
    if (n !== rcs) return;
    try { j = JSON.parse(txt); } catch (e) { out.innerHTML = line('bad', 'File', 'not a receipt: it does not read as JSON'); return; }
    var rc = j && j.signed_receipt ? j.signed_receipt : j && j.body && j.sig ? j : null, b = rc && rc.body;
    if (!b) { out.innerHTML = line('bad', 'File', 'not a receipt: it holds no signed receipt'); return; }
    var sigOk = K.receiptVerify(rc), pubOk = rc.pub === K.RECEIPT_PUB;
    rows.push(line(sigOk ? 'ok' : 'bad', 'Signature', sigOk ? 'it holds: signed by the holder of its key, and not changed since' : 'it does not hold: changed after signing, or not signed at all'));
    rows.push(line(pubOk ? 'ok' : 'bad', 'Pool key', pubOk ? 'the published key of the pool (<a href="/rules">rules</a>)' : 'NOT the key the pool publishes: the receipt proves nothing'));
    var at = ''; try { at = when(b.received); } catch (_) { at = '?'; }
    rows.push(line('info', 'Puzzle', '#' + esc(b.puzzle) + ', signed at ' + esc(at)));
    // 0, not "0 BTC to" an address: the pool's own sweep (no finder), or a receipt with no share (a second find of
    // the key, or a sweep not listed here)
    if (!ready) { out.innerHTML = rows.join('') + line('wait', 'Checking', 'the finds on this page…'); if (!loading) load(); await loaded; if (n !== rcs || gone) return; }
    var f = list.filter(function (x) { return x.commitment === b.commitment; })[0], none = Number(b.finder_sats) === 0;
    rows.push(line('info', 'To the finder', !none ? '<span class="accent-text">' + esc(K.btc(Number(b.finder_sats))) + ' BTC</span> to ' + esc(b.payout)
      : f && window.BBRender.swept(f) ? 'none: no finder, ' + ((f.shares || []).length ? 'its bonus' : 'the prize') + ' went to the pool (' + esc(b.payout) + ')'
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
    rows.push(line(f ? 'ok' : 'warn', 'On this page', !ready ? 'the finds could not be read: our server cannot be reached right now' : f ? 'the find of puzzle #' + esc(f.puzzle) + ', ' + esc(f.status === 'pending' ? 'waiting for the prize to be spent' : f.status === 'claimed' ? 'claimed by the pool transaction' : 'spent by a transaction not from the pool') : 'no find with this commitment here'));
    out.innerHTML = rows.join('');
    out.dataset.result = sigOk && pubOk && !differ.length ? 'ok' : 'bad';
  }
  $('rc-file').addEventListener('change', function () { if (this.files[0]) checkReceipt(this.files[0]); this.value = ''; });
  var rcBox = $('rc-box');
  rcBox.addEventListener('dragover', function (e) { e.preventDefault(); rcBox.classList.add('drop'); });
  rcBox.addEventListener('dragleave', function () { rcBox.classList.remove('drop'); });
  rcBox.addEventListener('drop', function (e) { e.preventDefault(); rcBox.classList.remove('drop'); var f = e.dataTransfer && e.dataTransfer.files[0]; if (f) checkReceipt(f); });

  load();
})();
