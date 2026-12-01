/* A find card's helpers: the commitment's OpenTimestamps stamp and a published key's WIF. The page builds and sends
   no claim (the server does); for a find it talks only to the calendars, and only with the commitment's hash.
   Needs BBSecp, BBKit. Exposes BBClaim. */
(function () {
  'use strict';
  var S = window.BBSecp, K = window.BBKit;

  // WIF, compressed
  function wif(key) {
    var b = new Uint8Array(34); b[0] = 0x80; b.set(S.fromHex(key.toString(16).padStart(64, '0')), 1); b[33] = 1;
    var c = S.sha256(S.sha256(b)), full = new Uint8Array(38); full.set(b); full.set(c.slice(0, 4), 34);
    var A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', n = BigInt('0x' + S.toHex(full)), s = '';
    while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
    return s;
  }

  // only calendars that send CORS headers (catallaxy's does not). Returns { cal: [{ url, ok, said|stamp }], ots: base64 | null }
  var CALENDARS = ['https://a.pool.opentimestamps.org', 'https://b.pool.opentimestamps.org', 'https://a.pool.eternitywall.com', 'https://finney.calendar.eternitywall.com'];
  async function stamp(commit) {
    var d = S.fromHex(commit);
    // raw bytes, no headers: a simple request, as the calendars answer no preflight
    var cal = await Promise.all(CALENDARS.map(function (url) {
      var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, 6000);
      return fetch(url + '/digest', { method: 'POST', body: d, signal: ctl.signal, cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('answered ' + r.status); return r.arrayBuffer(); })
        // keep an answer only if it is small (the server takes .ots up to 16 KB) and stamps this commitment, so one
        // calendar's odd answer cannot spoil the others
        .then(function (b) { var s = new Uint8Array(b); if (s.length > 4096) throw new Error('an answer of ' + s.length + ' bytes'); if (K.otsRead(K.otsFile(commit, [s])).digest !== commit) throw new Error('an answer that does not stamp the commitment'); return { url: url, ok: true, stamp: K.b64(s) }; })
        .catch(function (e) { return { url: url, ok: false, said: e.name === 'AbortError' ? 'no answer in 6 s' : e.message === 'Failed to fetch' ? 'cannot be reached' : e.message }; })
        .finally(function () { clearTimeout(t); });
    }));
    var got = cal.filter(function (c) { return c.ok; });
    return { cal: cal, ots: got.length ? K.b64(K.otsFile(commit, got.map(function (c) { return K.unb64(c.stamp); }))) : null };
  }

  window.BBClaim = { wif: wif, stamp: stamp };
})();
