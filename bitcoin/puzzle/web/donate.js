/* /donate: the pool's own address (/api/pool payout_address: set on the server, never in this repository), as text with
   a Copy button, a bitcoin: link for a wallet, the explorer, and a QR code of the bitcoin: URI */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  // a mainnet address as the pool takes one (base58 1…/3…, bech32 bc1…): anything else is not shown
  var ADDR = /^(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[02-9ac-hj-np-z]{11,87})$/;
  // the QR library (48 KB) only here and on the searcher's page, as pool.js loads it
  function qrLib() {
    if (window.QRCodeStyling) return Promise.resolve();
    return new Promise(function (ok, no) {
      var mine = document.querySelector('script[src*="/ui/components/qr.js"]'), v = mine ? mine.getAttribute('src').replace(/^[^?]*/, '') : '';
      var s = document.createElement('script');
      s.src = '/ui/vendor/qr-code-styling.js' + v; s.onload = ok; s.onerror = function () { no(new Error('no QR library')); };
      document.head.appendChild(s);
    });
  }
  var left = false, retry = 0;
  function fail(none) {
    if (left || !$('dn-addr')) return;
    $('dn-addr').textContent = none ? 'The pool has no address set right now: please come back later.' : 'Our server cannot be reached right now: try again in a minute.';
    $('dn-qr').hidden = true;
    $('dn-open').parentNode.hidden = true;
  }
  function on(el, href) { el.href = href; el.classList.remove('dn-wait'); el.removeAttribute('aria-hidden'); el.removeAttribute('tabindex'); }
  function show(a) {
    if (left || !$('dn-addr')) return;
    var uri = 'bitcoin:' + a;
    $('dn-addr').textContent = a;
    $('dn-copy').disabled = false;
    on($('dn-open'), uri);
    on($('dn-explorer'), '/api/go/address/' + encodeURIComponent(a));
    if (window.BB && BB.qr) {
      qrLib().then(function () { if (!left && $('dn-qr')) BB.qr($('dn-qr'), uri, BB.qrSizes.s); }, function () { if (!left && $('dn-qr')) $('dn-qr').textContent = 'QR code unavailable'; });
    }
  }
  function load(tries) {
    fetch('/api/pool', { headers: { accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (p) {
      var a = p && typeof p.payout_address === 'string' ? p.payout_address.trim() : '';
      if (!ADDR.test(a)) return fail(true);
      show(a);
    }).catch(function () {
      if (left) return;
      if (tries > 0) retry = setTimeout(function () { load(tries - 1); }, 5000); else fail(false);
    });
  }
  $('dn-copy').addEventListener('click', function () {
    var b = this;
    navigator.clipboard.writeText($('dn-addr').textContent).then(function () {
      b.classList.add('done'); clearTimeout(b._t); b._t = setTimeout(function () { b.classList.remove('done'); }, 2000);
    }).catch(function () { /* not allowed here */ });
  });
  // in-page navigation (nav.js): this page's work ends when it is left
  window.addEventListener('bb:leave', function () { left = true; clearTimeout(retry); }, { once: true });
  load(3);
})();
