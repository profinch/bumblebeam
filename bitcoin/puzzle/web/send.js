/* /send: posts a saved .bbfind (keep.js) to our server from any device, as is: `sealed` to `path`, then any
   address_request the same way. The sealed answers cannot be read here; the state comes from /api/pool/found/check
   with the file's `check` (its salt sealed for found/check; a file without one learns the state only once the claim
   is in a block), its receipt checked against the file. Needs BB.esc, BBKit, BBKeep, BBView; nav.js reruns it on
   every visit. */
(function () {
  'use strict';
  var esc = window.BB.esc, K = window.BBKit, KP = window.BBKeep, V = window.BBView, line = V.line;
  function $(id) { return document.getElementById(id); }
  if (!$('sf-box')) return;
  var PATHS = ['/api/pool/found', '/api/pool/solo'], ADDR_PATH = '/api/pool/found/address', CHECK_PATH = '/api/pool/found/check';
  var at = V.at, MAIL = V.mail();
  var file = null;
  function out(html) { $('sf-out').hidden = !html; $('sf-out').innerHTML = html; }

  // only a sealed body for one of the find endpoints is accepted
  function read(f) {
    out(''); $('sf-what').hidden = true; $('sf-acts').hidden = true; $('sf-check').hidden = true; file = null;
    $('sf-name').textContent = f.name;
    f.text().then(function (t) {
      var j; try { j = JSON.parse(t); } catch (_) { j = null; }
      if (!j || j.v !== 2 || PATHS.indexOf(j.path) < 0 || !j.sealed || j.sealed.seal !== 1 || typeof j.sealed.epk !== 'string' || !/^[0-9a-f]{64}$/.test(String(j.commitment || ''))) {
        out(line('bad', 'This file', 'is not a sealed find of this site (a .bbfind saved from the card of a find)')); return;
      }
      var q = j.address_request;
      if (q && (q.path !== ADDR_PATH || !q.sealed || q.sealed.seal !== 1 || typeof q.payout !== 'string')) q = j.address_request = null;
      if (j.check && (j.check.path !== CHECK_PATH || !j.check.sealed || j.check.sealed.seal !== 1 || typeof j.check.sealed.epk !== 'string')) j.check = null;
      file = j;
      $('sf-what').hidden = false;
      $('sf-what').innerHTML = line('', 'Puzzle', '#' + esc(j.puzzle) + (j.source === 'pool' ? ', found in the pool' : j.source === 'lucky' ? ', the lucky key of the home page' : ', found on Play')) +
        line('', 'Payout address', j.payout ? '<span class="mono">' + esc(j.payout) + '</span>' : q ? '<span class="mono">' + esc(q.payout) + '</span>, given after the find (sent after it)' : 'none') +
        line('', 'Commitment', V.hh(j.commitment)) +
        line('', 'Found', esc(String(j.created || '').replace('T', ' ').replace(/\.\d+Z$/, ' UTC')));
      $('sf-acts').hidden = false; $('sf-send').disabled = false;
    });
  }
  function postJson(path, body) { return KP.postJson(path, body, 20000).then(function (a) { if (a.said === 'cannot be reached') a.said = 'our server cannot be reached'; return a; }); }
  // every answer that says "send it again" gives the Send button back
  function again() { $('sf-send').disabled = false; }
  // taken, failed (send again by hand), or refused
  function said(a, name, ok, no) {
    // our server's sealed answer; any other 200 (a portal's page) is no delivery
    if (KP.isTaken(a)) return line('ok', name, ok);
    if (!KP.isRefusal(a.status, a.json)) { again(); return line('warn', name, esc(a.status === 200 ? 'the answer was not our server\'s (a portal or a proxy in between?)' : a.said) + ': send it again in a minute'); }
    return line('bad', name, 'said no: ' + esc(a.said) + '. ' + no);
  }
  async function send() {
    if (!file) return;
    var f = file;
    $('sf-send').disabled = true;
    out(line('wait', 'Our server', 'sending your sealed find'));
    var a = await postJson(f.path, f.sealed);
    if (f !== file) return;
    var html = said(a, 'Our server', 'has your find', 'Mail the file to ' + MAIL);
    out(html);
    // the address given after the find goes only once the server has the find
    var q = f.address_request;
    if (KP.isTaken(a) && q) {
      out(html + line('wait', 'Payout address', 'sending it'));
      var b = await postJson(q.path, q.sealed);
      if (f !== file) return;
      html += said(b, 'Payout address', 'our server has it: <span class="mono">' + esc(q.payout) + '</span>', 'Write to ' + MAIL + ' with the file and the address your share should go to');
      out(html);
    }
    if (KP.isTaken(a)) await check(html);
  }
  async function check(before) {
    var f = file; if (!f) return;
    var a = await postJson(CHECK_PATH, f.check ? f.check.sealed : { commitment: f.commitment });
    if (f !== file) return;
    var html = before || '';
    if (a.status !== 200 || !a.json) html += line('warn', 'Its state', 'could not be read (' + esc(a.said) + '): check again in a minute');
    else if (a.json.hidden) html += line('warn', 'Its state', 'told here once the claim is in a block (this file was saved before files could prove they are the finder\'s): the card in the browser that found the key shows it now');
    else if (!a.json.recorded) { again(); html += line('warn', 'Its state', 'not recorded: send it again'); }
    else {
      var j = a.json, rc = j.receipt;
      var share = Number(j.finder_sats) > 0 ? esc(K.btc(Number(j.finder_sats))) + ' BTC' : 'your share';
      if (j.status === 'already_found') html += line('ok', 'Its state', 'the key was already found by another searcher: your piece is credited. Nothing for you to do');
      // no payout address: only the finder's browser (it holds the salt) or a mail to support can give one
      else if (j.status === 'kept') {
        var dl = Number(j.deadline) * 1000, over = dl && dl <= Date.now();
        html += line(over ? 'bad' : 'warn', 'Its state', 'recorded, with no payout address: ' + (dl ? (over ? 'the time for it ended ' + esc(at(dl)) + ', the pool claims the prize and ' : 'until ' + esc(at(dl)) + ' the prize waits for it; after that the pool claims it and ') : 'the prize waits for it, then the pool claims it and ') +
          share + ' is paid by hand. Give it on the card in the browser that found the key, or write to ' + MAIL + ' with the address');
      } else if (j.status === 'owed') html += line('ok', 'Its state', 'the pool claimed the prize; ' + share + ' goes to <span class="mono">' + esc(j.payout || '') + '</span> by hand: we were told, nothing for you to do');
      else html += line('ok', 'Its state', j.published ? 'the claim is in the chain and the key is published: see <a href="/proof">the proof page</a>' : j.status === 'pending' ? 'recorded: our server sends the claim and publishes the key once it is six blocks deep' : 'recorded (' + esc(j.status || '') + ')');
      if (rc) {
        var fit = K.receiptFits(rc, { commitment: f.commitment, payout: f.payout, given: f.address_request && f.address_request.payout, puzzle: f.puzzle }), pub = fit.ok && rc.pub === K.RECEIPT_PUB;
        html += line(pub ? 'ok' : 'bad', 'Pool receipt', pub ? 'signed with the published key' + (fit.sats > 0 ? ', ' + esc(K.btc(fit.sats)) + ' BTC to your address' : '') : fit.ok ? 'signed, but NOT with the key the pool publishes' : 'it does not match this find or its signature does not hold');
      }
      if (Array.isArray(j.txids) && j.txids.length) html += line('ok', 'The claim', 'transaction ' + V.txLink(j.txids[j.txids.length - 1]));
    }
    out(html);
    $('sf-check').hidden = false;
  }

  $('sf-file').addEventListener('change', function () { if (this.files[0]) read(this.files[0]); this.value = ''; });
  var box = $('sf-box');
  box.addEventListener('dragover', function (e) { e.preventDefault(); box.classList.add('drop'); });
  box.addEventListener('dragleave', function () { box.classList.remove('drop'); });
  box.addEventListener('drop', function (e) { e.preventDefault(); box.classList.remove('drop'); var f = e.dataTransfer && e.dataTransfer.files[0]; if (f) read(f); });
  $('sf-send').addEventListener('click', send);
  $('sf-check').addEventListener('click', function () { check(''); });
})();
