/* A find's card, from found to published, drawn from keep.js's record (sealed; the key itself is not kept) and
   redrawn on every change: BBFound for a pool find, BBPrize for /play and the lucky key. It only displays; keep.js
   does the sending. Loaded by keep.js's card(). Needs BBKeep, BBView, BBKit, BBClaim, BBSecp, BB.esc. */
(function () {
  'use strict';
  if (window.BBFound) return;
  var KP = window.BBKeep, K = window.BBKit, C = window.BBClaim, V = window.BBView, esc = window.BB.esc;
  var step = V.step, o = V.o, txLink = V.txLink;
  var DEPTH = 6, SUPPORT = V.SUPPORT;
  // /api/pool's lucky_hours: how long a prize waits for an address, worded before the server names a deadline
  var luckyHours = null, askedHours = false;
  function luckyWait() {
    if (askedHours) return;
    askedHours = true;
    fetch('/api/pool', { cache: 'no-cache' }).then(function (r) { return r.json(); }).then(function (s) { luckyHours = Number(s.lucky_hours) > 0 ? Number(s.lucky_hours) : null; cards.forEach(function (c) { c.render(); }); }).catch(function () { askedHours = false; });
  }
  function left(ms) {
    var s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return h ? h + ' h ' + m + ' min' : m ? m + ' min ' + V.two(s % 60) + ' s' : s + ' s';
  }
  var at = V.at;
  // memoized: the signature check is ECDSA in plain JS, too slow to run on every redraw
  var checked = {};
  function fits(rc, f) { var k = JSON.stringify([rc.sig || rc, f]); if (!(k in checked)) checked[k] = K.receiptFits(rc, f).ok; return checked[k]; }

  var cards = [];
  // box: the element; src: 'pool' | 'play' | 'lucky', or the slot of a find kept aside ('x:…', keep.js: its source
  // is kind); opt: { onReveal(key) }
  function Card(box, src, opt) {
    var kind = src.indexOf('x:') === 0 ? (KP.get(src) || {}).source || 'play' : src;
    var self = { box: box, src: src }, revealed = false, shownWaiting = false, animating = false, later = false, lateTimer = null, tick = null;
    function rec() { return KP.get(src); }
    // a /play or lucky find with no payout address: the address comes after the find (keep.js's give())
    function asks(r) { return kind !== 'pool' && !r.payout; }
    function pay(r) { return r.payout || r.paidTo || (r.addr && r.addr.told && r.addr.payout) || null; }
    function asking(r) { return asks(r) && !pay(r) && (!r.addr || r.addr.refused) && !r.second && r.status !== 'taken'; }
    // ok: about exactly this find and the signature holds; good: ok and signed with the published pool key
    function receipt(r) {
      var rc = r.receipt; if (!rc) return { has: false };
      var ok = fits(rc, { commitment: r.commit, payout: r.payout, given: r.paidTo || (r.addr && r.addr.payout), puzzle: r.puzzle, lease: kind === 'pool' ? r.lease : undefined });
      return { has: true, ok: ok, good: ok && rc.pub === K.RECEIPT_PUB, sats: ok ? Number(rc.body.finder_sats) : null };
    }
    // sats: the receipt's, else the server's answer, else the rules'
    function share(r, rc) { return rc.good && rc.sats > 0 ? rc.sats : r.finderSats > 0 ? r.finderSats : K.finderSats(r.puzzle) > 0 ? K.finderSats(r.puzzle) : null; }
    function amount(r, rc) { var sats = share(r, rc); return sats ? o(K.btc(sats) + ' BTC') : null; }
    // offline, no storage, or no answer for KP.LATE: offer the file and /send
    function late(r) { return !!(r.noStorage || navigator.onLine === false || (r.first && Date.now() - r.first >= KP.LATE)); }
    function mail(r) { return V.mail('Puzzle #' + r.puzzle + ' key found'); }
    function offer(r, carries, safe, proof) {
      return '<b>To be safe, save the sealed find</b>' + carries + ' and send it from any device that is online on <a href="/send" target="_blank" rel="noopener">puzzle.bumblebeam.org/send</a>, or mail it to ' + mail(r) + '. ' +
        (safe ? 'Only our server can open it, so it is safe to send from anywhere. ' : '') + proof +
        '<div class="actions-row"><button class="btn solid" type="button" data-sealed>Save the sealed find</button><a class="btn ghost" href="/send" target="_blank" rel="noopener">Send it from another device</a></div>';
    }
    function writeNow(r, why, proof) { return V.attn('<b>Write to ' + mail(r) + ' now.</b> ' + why + proof); }
    function byHand(r, amt) { return (amt || 'set by the rules') + ', goes to <span class="mono">' + esc(pay(r)) + '</span> by hand: we were told, nothing for you to do.'; }
    function wait(r) {
      var d = r.deadline;
      if (d && d <= Date.now()) return 'The time for the address (until ' + esc(at(d)) + ') is over: the pool claims the prize. Your share is still yours: give your address here and it is paid to it by hand, or write to ' + mail(r) + '.';
      return (d ? 'Until <b>' + esc(at(d)) + '</b> (<b data-left="' + d + '">' + esc(left(d - Date.now())) + '</b> left)' : 'For ' + (luckyHours ? luckyHours : 24) + ' hours after our server has your find') +
        ' the prize waits for your address; after that the pool claims it, and your share is paid by hand once you write to ' + mail(r) + '.';
    }
    function addrForm(r) {
      return '<form class="found-addr" data-addr novalidate><label class="field"><span>Your Bitcoin payout address</span><input data-addr-in spellcheck="false" autocomplete="off" placeholder="bc1q…" aria-label="Your Bitcoin payout address, for your share of the prize"></label>' +
        '<button class="btn solid" type="submit">Send my share there</button><div class="dim mono sub" data-addr-note>From your own wallet: your share, ' + esc(K.btc(r.finderSats || K.finderSats(r.puzzle))) + ' BTC, goes to it.</div></form>';
    }
    function wireAddr(r) {
      var f = box.querySelector('[data-addr]'), i = box.querySelector('[data-addr-in]'), note = box.querySelector('[data-addr-note]'), T = window.BBTx;
      f.addEventListener('submit', function (e) {
        e.preventDefault();
        var a = KP.norm(i.value);
        if (!a) { note.textContent = '✗ enter your Bitcoin address first'; i.focus(); return; }
        if (!T || !T.isAddress(a)) { note.textContent = '✗ not a Bitcoin mainnet address: check it, letter by letter'; i.focus(); return; }
        if (window.BBPuzzles && BBPuzzles.of(a)) { note.textContent = '✗ that is a puzzle address, not yours'; i.focus(); return; }
        f.querySelector('button').disabled = true;
        KP.give(src, a).catch(function (err) { f.querySelector('button').disabled = false; note.textContent = '✗ it could not be sealed in this browser (' + (err && err.message || err) + '): write to ' + SUPPORT; });
      });
    }
    function steps(r, rc) {
      var cal = r.cal || [], calOk = cal.filter(function (c) { return c.ok; }).length, list = [];
      list.push(r.noStorage && !r.told ? step('bad', 'Sealed', 'sealed for our server alone, but this browser cannot keep it: save it as a file', 'Save your sealed find') :
        step('ok', 'Sealed', 'sealed for our server alone and kept in this browser; the key itself is not kept'));
      list.push(r.stamped ? step(calOk ? 'ok' : 'bad', 'Commitment', calOk ? calOk + ' of ' + cal.length + ' calendars stamped ' + V.hh(r.commit) +
          (calOk < cal.length ? ' (' + cal.filter(function (c) { return !c.ok; }).map(function (c) { return esc(c.url.replace('https://', '')) + ': ' + esc(c.said); }).join(', ') + ')' : '') : 'no calendar answered: the find goes on without the timestamp') :
        navigator.onLine === false ? step('', 'Commitment', 'stamped once this device is online') : step('wait', 'Commitment', 'on its way to the timestamp calendars', 'Timestamping your find'));
      var srv = 'Our server';
      if (r.second) list.push(step('ok', srv, 'the key was found already' + (kind === 'pool' ? ': your piece is credited' : ' by another searcher')));
      else if (r.told) list.push(step('ok', srv, 'has your find' + (kind === 'pool' ? ', checked it and closed your piece' : '') + (r.already ? ' (it had it already)' : '')));
      else if (r.refused) list.push(step('bad', srv, 'said no: ' + esc(r.refused.said)));
      else if (r.sent && !r.sent.ok) list.push(step(late(r) ? 'bad' : 'warn', srv, esc(r.sent.said) + ': tried again by itself', navigator.onLine === false ? 'Offline: sending once this device is online' :
        r.sent.status === 429 || r.sent.status === 503 ? 'Our server busy: trying again' : 'Our server not reached: trying again'));
      else if (navigator.onLine === false) list.push(step('bad', srv, 'not sent: this device is offline', 'Offline: sending once this device is online'));
      else list.push(step('wait', srv, 'sending your sealed find', 'Sending your find to our server'));
      if (asks(r) && !r.second) {
        var q = r.addr, pa = pay(r), na = 'Payout address';
        if (pa) list.push(step('ok', na, '<span class="mono">' + esc(pa) + '</span>, given after the find'));
        else if (q && q.refused) list.push(step('bad', na, 'our server said no: ' + esc(q.refused.said), 'Our server refused your address'));
        else if (q && !r.told) list.push(step('', na, '<span class="mono">' + esc(q.payout) + '</span>: sent once our server has your find'));
        else if (q && q.sent && !q.sent.ok) list.push(step(late(q) ? 'bad' : 'warn', na, esc(q.sent.said) + ': tried again by itself', navigator.onLine === false ? 'Offline: sending your address once this device is online' : 'Our server not reached: sending your address again'));
        else if (q) list.push(step('wait', na, 'sending <span class="mono">' + esc(q.payout) + '</span> to our server', 'Sending your address to our server'));
        else if (r.told) list.push(step('warn', na, 'none yet: give it above' + (r.deadline > Date.now() ? ', until ' + esc(at(r.deadline)) : ''), 'Give your payout address'));
        else list.push(step('', na, 'none saved in this browser: give it above'));
      }
      if (!r.second) {
        var name = 'Pool receipt';
        list.push(!rc.has ? step(r.told ? 'warn' : '', name, r.told ? 'none read yet: asked again with the next check' : 'signed by our server when it takes the find', r.told ? 'Asking our server for the receipt' : '') :
          !rc.ok ? step('bad', name, 'it does not match this find or its signature does not hold: kept as it is, as evidence') :
          step(rc.good ? 'ok' : 'bad', name, rc.good ? 'signed with the published key' : 'signed, but NOT with the key the pool publishes: it proves nothing'));
        list.push(claimStep(r, (r.txids || []).slice(-1)[0]));
        if (r.status === 'owed') list.push(step('wait', 'Your share', esc(K.btc(r.finderSats || K.finderSats(r.puzzle))) + ' BTC to <span class="mono">' + esc(pay(r) || '') + '</span>, paid by hand: we were told', 'Your share is paid by hand: nothing for you to do'));
        list.push(r.done ? step('ok', 'The key', 'published by our server: shown below') : step('', 'The key', 'published by our server once the claim is ' + DEPTH + ' blocks deep'));
      }
      return list;
    }
    // id: the claim's latest transaction
    function claimStep(r, id) {
      var name = 'The claim', pool = 'made by our server to the pool, as no payout address came in time';
      if (r.status === 'owed') return step(r.done ? 'ok' : 'wait', name, pool + (r.done ? ': in the chain' + (r.spend ? ', ' + txLink(r.spend) : '') : id ? ', transaction ' + txLink(id) : ''), 'The pool claims the prize: waiting for its block');
      if (asks(r) && !pay(r)) return step(r.swept ? 'ok' : '', name, r.swept ? pool + (id ? ': transaction ' + txLink(id) : '') : r.deadline && r.deadline <= Date.now() ? 'the deadline passed: the pool claims the prize, your share paid by hand' : 'built and sent by our server once it has your payout address');
      if (r.status === 'taken') return step('bad', name, 'the coins were spent by a transaction that is not the pool’s' + (r.spend ? ': ' + txLink(r.spend) : ''));
      if (r.done) return step('ok', name, 'in the chain' + (r.spend ? ': ' + txLink(r.spend) : ''));
      if (r.told) return step('wait', name, 'built and sent by our server through a private relay' + (id ? ', transaction ' + txLink(id) : ''), 'Our server sends the claim: waiting for its block');
      return step('', name, 'built and sent by our server once it has your find');
    }
    // the first that holds, in this order
    function state(r) {
      if (r.done) return r.status === 'owed' ? 'done-owed' : asks(r) && !pay(r) ? 'done-swept' : 'done';
      if (r.status === 'taken') return 'taken';
      if (r.second) return 'second';
      if (r.refused) return 'refused';
      if (r.told) return kind === 'pool' ? 'pool' : r.status === 'owed' ? 'owed' : pay(r) ? 'paid' : r.addr && !r.addr.refused ? 'addr' : r.deadline && r.deadline <= Date.now() ? 'over' : 'ask';
      return late(r) ? 'late' : 'sending';
    }
    var END = { 'done-owed': 'Published: the key is yours to see', 'done-swept': 'Published: the key is yours to see', done: 'Published: the key is yours to see',
      owed: 'Your share is paid by hand', second: 'The key was found already', refused: 'Our server refused your find', taken: 'Spent by a transaction that is not ours' };
    // lead: the card's sentence; warn: what to do
    function words(st, r, rc, amt, proof) {
      var PUBLISHED = 'Our server has published the key: it is yours to see.';
      switch (st) {
        case 'done-owed': return { lead: 'The pool claimed the prize: your share, ' + byHand(r, amt) + ' ' + PUBLISHED, warn: '' };
        case 'done-swept': return { lead: 'The pool claimed the prize, as no payout address came in time. ' + PUBLISHED + ' Your share' + (amt ? ', ' + amt + ',' : '') + ' is still yours: give your address below, or write to ' + mail(r) + '.', warn: '' };
        case 'done': return { lead: 'The prize is spent' + (amt && r.status !== 'taken' ? ': ' + amt + ' went to your address' : '') + ', and our server has published the key: it is yours to see.', warn: '' };
        case 'taken': return { lead: 'The coins of the puzzle were spent by a transaction that is not the pool’s claim' + (r.spend ? ': ' + txLink(r.spend) : '') + '.', warn: writeNow(r, '', proof) };
        case 'second': return { lead: 'The key of puzzle #' + esc(r.puzzle) + ' was already found by another searcher' + (kind === 'pool' ? ' of the pool.' : ': our server had a find of it first.'),
          warn: V.info(kind === 'pool' ? 'Your piece is credited as searched, as every piece is. Nothing for you to do.' : 'The prize goes to that find. Nothing for you to do.') };
        // the payout address is a puzzle's own (keep.js reseals without it only while the page holds the key): our
        // server keeps the key; sending the same find again changes nothing
        case 'refused': if (kind !== 'pool' && KP.puzzlePayout(r.refused)) return { lead: 'Our server refused the payout address of your find: it is the address of a puzzle, not yours. Our server keeps the key.',
          warn: V.attn('<b>Write to ' + mail(r) + ' now</b> with the address your share should go to and the sealed find attached: this browser keeps it, and only our server can open it, so it is safe to send. ' + proof +
            '<div class="actions-row"><button class="btn solid" type="button" data-sealed>Save the sealed find</button></div>') };
          return { lead: 'Our server refused your find: ' + esc(r.refused.said) + '.',
          warn: V.attn('<b>Write to ' + mail(r) + ' now</b>, with the sealed find attached: this browser keeps it, and only our server can open it, so it is safe to send. ' + proof +
            '<div class="actions-row"><button class="btn solid" type="button" data-sealed>Save the sealed find</button><button class="btn ghost" type="button" data-retry>Try again</button></div>') };
        case 'late': {
          var why = r.noStorage ? 'This browser cannot keep your find (a private window, or storage turned off): if this tab closes before our server has it, the find is lost unless you save it as a file.' :
            navigator.onLine === false ? 'This device is offline: the page sends your find the moment it is back online, and on your next visit to any page of this site.' :
            'Our server has not answered for ' + Math.max(1, Math.round((Date.now() - r.first) / 60000)) + ' min' + (r.sent && r.sent.said ? ' (' + esc(r.sent.said) + ')' : '') + ': the page keeps trying by itself, and on your next visit to any page of this site.';
          return { lead: 'Your find is sealed, but our server does not have it yet.', warn: V.attn(why + ' ' + offer(r, '', true, proof)) };
        }
        case 'sending': return { lead: 'Sending your sealed find to our server. Nothing for you to do but wait a moment.', warn: '' };
      }
      // below: our server has the find
      // the finder's part: the bonus, and its own work share when the receipt pays more (its keys in the top)
      // (the whole searchers' part when there are no work shares to pay, as a find with no work before it)
      var sv = share(r, rc) || 0, mine = sv >= K.searchersSats(r.puzzle) && sv > K.finderSats(r.puzzle) ? ': the whole searchers’ part' : sv > K.finderSats(r.puzzle) ? ': the finder’s bonus and your own work share as one of the top ' + K.TOP : ': the finder’s bonus';
      var work = K.workSats(r.puzzle) > 0 && !(sv >= K.searchersSats(r.puzzle) && sv > K.finderSats(r.puzzle)), others = work ? ' The top ' + K.TOP + ' searchers get their shares of the work part in the same claim.' : '';
      var lead = st === 'pool' ? (amt ? amt + ' goes to your address' + mine + '.' : 'The finder’s bonus goes to your address.') + others + ' Our server has your find and sends the claim itself. Nothing for you to do.' :
        st === 'owed' ? 'The pool claimed the prize, as no payout address came before the deadline. Your share, ' + byHand(r, amt) :
        st === 'paid' ? (amt ? amt + ' goes to your address' + mine + ', as in the pool;' : 'The finder’s bonus goes to your address, as in the pool;') + (work ? ' the top ' + K.TOP + ' searchers of the pool get their shares of the work part, and' : '') + ' the rest of the prize goes to the pool. Our server has your key and sends the claim itself. Nothing for you to do.' :
        st === 'addr' ? 'Our server has your key and keeps it safe. Your payout address is on its way to it.' :
        st === 'over' ? 'No payout address came in time, so the pool claims the prize. Your share, ' + (amt || 'set by the rules') + ', is still yours: give the address it should go to, and it is paid there by hand.' :
        'Our server has your key and keeps it safe. Your share is ' + (amt || 'the one of the pool') + ': give the address it should go to.';
      var q = r.addr, warn = rc.has && !rc.good ? writeNow(r, 'The receipt our server gave for your find does not hold. ', proof) :
        asks(r) && q && q.refused ? V.attn('Our server refused your payout address: ' + esc(q.refused.said) + '. <b>Write to ' + mail(r) + '</b> with the address your share should go to' + (rc.good ? ' and the receipt attached' : '') + ', or give another one. ' + proof +
          '<div class="actions-row"><button class="btn ghost" type="button" data-unaddr>Give another address</button></div>') :
        asks(r) && q && !q.told && late(q) ? V.attn('Your payout address has not reached our server yet' + (q.sent && q.sent.said ? ' (' + esc(q.sent.said) + ')' : '') + ': the page keeps trying by itself, and on your next visit to any page of this site. ' + offer(r, ' (it carries your address, sealed too)', false, proof)) :
        asking(r) ? V.attn(wait(r) + ' ' + proof) : V.info(proof);
      return { lead: lead, warn: warn };
    }
    // redraw when a pending find or address turns late, to offer the file
    function lateRedraw(q) {
      clearTimeout(lateTimer);
      if (q && !q.told && !q.refused && q.first && !late(q)) lateTimer = setTimeout(render, Math.max(1000, KP.LATE - (Date.now() - q.first) + 200));
    }
    // a fingerprint of everything the card shows (retry counters left out): no redraw when it is unchanged
    var drawn = null;
    function print(r) {
      return JSON.stringify([r, navigator.onLine, late(r), r.addr && late(r.addr), !r.told && r.first && Math.round((Date.now() - r.first) / 60000), r.deadline && r.deadline <= Date.now(), luckyHours], function (k, v) {
        return k === 'tries' || k === 'foldClosed' || k === 'fresh' ? undefined : k === 'sent' && v ? [v.ok, v.status, v.said] : v;
      });
    }
    function render() {
      var r = rec();
      if (!r) { box.hidden = true; box.innerHTML = ''; drawn = null; return; }
      // no redraw while the key grows in (it would restart); redrawn when it ends
      if (animating) { later = true; return; }
      luckyWait();
      var fp = print(r);
      if (fp === drawn && box.innerHTML) return;
      drawn = fp;
      var rc = receipt(r), amt = amount(r, rc), cal = r.cal || [], calOk = cal.filter(function (c) { return c.ok; }).length;
      var proof = V.proof({ commit: r.commit, stamped: !!(r.stamped && calOk), receipt: rc.good, payout: r.payout });
      var st = state(r), w = words(st, r, rc, amt, proof), warn = w.warn;
      if (asking(r) && !r.done && !r.told) warn += V.info('This browser had no payout address saved. ' + wait(r));
      lateRedraw(r.told ? r.addr : r);
      var form = asking(r) ? addrForm(r) : '';
      var list = steps(r, rc);
      var html = V.head(r.puzzle, r.t) + '<p class="found-lead">' + w.lead + '</p>' + form + warn + V.bar(list, END[st] || 'Waiting') + V.fold(list, r.foldClosed);
      var growing = false;
      if (r.done && r.key) {
        growing = shownWaiting && !animating;
        html += V.tail(growing, DEPTH, V.key(BigInt(r.key), C.wif(BigInt(r.key))), paper(r, rc, amt));
        shownWaiting = false;
      } else if (!r.second) {
        shownWaiting = true;
        html += '<div class="found-tail">' + V.hidden(DEPTH) + '</div>';
      }
      // carried into the new card: confetti in flight (it stops if its canvas leaves the page), the typed address
      // and cursor
      var fw = box.querySelector('.panel-title .fw');
      var inp = box.querySelector('[data-addr-in]'), typed = inp ? { v: inp.value, f: document.activeElement === inp, a: inp.selectionStart, b: inp.selectionEnd, note: box.querySelector('[data-addr-note]').innerHTML } : null;
      box.hidden = false;
      box.innerHTML = html;
      var inp2 = box.querySelector('[data-addr-in]');
      if (inp2 && typed) { inp2.value = typed.v; box.querySelector('[data-addr-note]').innerHTML = typed.note; if (typed.f) { inp2.focus(); try { inp2.setSelectionRange(typed.a, typed.b); } catch (_) { /* not a text field */ } } }
      if (inp2) wireAddr(r);
      clearInterval(tick); tick = null;
      if (box.querySelector('[data-left]')) tick = setInterval(function () {
        var els = box.querySelectorAll('[data-left]'); if (!els.length) { clearInterval(tick); tick = null; return; }
        Array.prototype.forEach.call(els, function (el) { var ms = Number(el.getAttribute('data-left')) - Date.now(); if (ms <= 0) { clearInterval(tick); tick = null; render(); } else el.textContent = left(ms); });
      }, 1000);
      box.querySelector('.found-fold').addEventListener('toggle', function () { var c = !this.open, x = rec(); if (x && c !== !!x.foldClosed) { x.foldClosed = c; } });
      if (fw && box.querySelector('.panel-title .star')) box.querySelector('.panel-title .star').insertAdjacentElement('afterend', fw);
      if (r.fresh) { r.fresh = false; V.cheer(box); }
      Array.prototype.forEach.call(box.querySelectorAll('[data-sealed]'), function (b) { b.addEventListener('click', function () { var x = rec(); if (x && x.sealed) V.saveFile(KP.file(x)); }); });
      Array.prototype.forEach.call(box.querySelectorAll('[data-retry]'), function (b) { b.addEventListener('click', function () { KP.retry(src); }); });
      Array.prototype.forEach.call(box.querySelectorAll('[data-unaddr]'), function (b) { b.addEventListener('click', function () { KP.unaddr(src); }); });
      Array.prototype.forEach.call(box.querySelectorAll('[data-receipt]'), function (b) { b.addEventListener('click', function () { var x = rec(); if (x) V.saveFile(receiptFile(x)); }); });
      pics.wire(box);
      if (growing) { animating = true; V.grow(box.querySelector('.found-tail'), function () { animating = false; if (later) { later = false; render(); } }); }
      if (r.done && r.key && !revealed) { revealed = true; if (opt && opt.onReveal) opt.onReveal(BigInt(r.key)); }
    }
    function paper(r, rc, amt) {
      return V.paper({ puzzle: r.puzzle, t: r.t, payout: pay(r), signed: rc.good, toYou: pay(r) ? amt : null,
        rows: V.calsRow(r.cal || []) + V.hashRow('Commitment', r.commit) + V.hashRow('Salt', r.salt) + (r.spend ? V.hashRow('Transaction', r.spend) : '') }) +
        '<div class="actions-row found-acts">' + (kind === 'pool' ? '<a class="btn solid" href="/proof">Proof</a>' : '') +
        '<button class="btn" type="button" data-receipt>' + (rc.good ? 'Save the receipt' : 'Save the details') + '</button>' + pics.button + '</div>' + pics.panel();
    }
    // the signed receipt goes in as signed, so anyone can check it; one that does not hold is kept as evidence
    function receiptFile(r) {
      var rc = receipt(r), cal = r.cal || [], sats = share(r, rc), amt = sats ? K.btc(sats) + ' BTC' : null;
      var f = {
        puzzle: r.puzzle, address: r.address, found: new Date(r.t).toISOString(), source: kind,
        to_you: amt, payout: r.payout || null, payout_given_after: !r.payout && pay(r) ? pay(r) : undefined,
        timestamp: { calendars: cal.filter(function (c) { return c.ok; }).length + ' of ' + cal.length, ots: r.ots || null },
        commitment: r.commit, salt: r.salt, commitment_is: 'sha256(key ‖ payout address ‖ salt)',
        transaction: r.spend || null, signed_receipt: r.receipt || null,
      };
      return new File([JSON.stringify(f, null, 2)], 'bumblebeam-puzzle-' + r.puzzle + (rc.good ? '-receipt' : '-details') + '.json', { type: 'application/json' });
    }
    var pics = V.pics(function () {
      // (only ever asked for with sharecard.js there: findview.js pics())
      var r = rec(), lucky = kind === 'lucky', secs = r.secs == null ? null : r.secs, m = BBShare.message(r.puzzle, kind, secs);
      return { n: r.puzzle, secs: kind === 'play' ? secs : null, how: kind === 'pool' ? undefined : lucky ? 'lucky' : 'play', key: r.key, address: r.address, date: V.day(r.t),
        text: m.text, url: m.url };
    });
    self.render = render;
    function changed(s) { if (s === src) render(); }
    KP.on(changed);
    window.addEventListener('bb:leave', function () { KP.off(changed); clearTimeout(lateTimer); clearInterval(tick); cards = cards.filter(function (c) { return c !== self; }); }, { once: true });
    cards.push(self);
    render();
    KP.run(src);
    return self;
  }
  window.addEventListener('online', function () { cards.forEach(function (c) { c.render(); }); });
  window.addEventListener('offline', function () { cards.forEach(function (c) { c.render(); }); });

  // A source's finds kept aside (keep.js): each gets its own card after the box, so one with no payout address asks
  // for it there (else it goes to the pool once the time for the address is over). True if there is one
  function asides(box, src) {
    var list = KP.asides(src);
    list.forEach(function (slot) {
      if (!box.parentNode || Array.prototype.some.call(box.parentNode.querySelectorAll('[data-aside]'), function (x) { return x.getAttribute('data-aside') === slot; })) return;
      var b = box.cloneNode(false), last = Array.prototype.slice.call(box.parentNode.querySelectorAll('[data-aside]')).pop() || box;
      b.removeAttribute('id'); b.hidden = false; b.setAttribute('data-aside', slot);
      last.insertAdjacentElement('afterend', b);
      Card(b, slot);
    });
    return list.length > 0;
  }
  window.BBFound = {
    show: function (box) { var a = asides(box, 'pool'); if (!KP.get('pool')) return a; Card(box, 'pool'); return true; },
  };
  // opt: { box, source: 'play' | 'lucky', onReveal(key) }; show() is false when nothing is kept
  window.BBPrize = function (opt) {
    var card = null;
    return {
      show: function () { var a = asides(opt.box, opt.source); if (!KP.get(opt.source)) return a; if (!card) card = Card(opt.box, opt.source, opt); else card.render(); return true; },
    };
  };
  // resolves keep.js's card()
  window.dispatchEvent(new Event('bb:card'));
})();
