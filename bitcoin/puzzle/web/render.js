/* BBRender: the pages' live numbers as HTML, one copy for the browser and the server (api/pages.js), so the first
   paint has them and the page script's later drawing changes nothing. Pure: no DOM, no network.
   Each part returns { text: { id: string }, html: { id: string } }: textContent / innerHTML of that id in the
   browser, the <!--ssr:id-->…<!--/ssr--> span on the server; the two must render identically. */
(function (root) {
  'use strict';

  // ---------- strings ----------
  var STR = {
    lead: '<b>Over 900 bitcoin lie on the blockchain, waiting for whoever finds the right numbers.</b> In <code class="mark">2015</code>, in what became known as the Bitcoin puzzle (or the 1000 BTC puzzle), an unknown creator sent bitcoin to <code class="mark">256</code> addresses (<code class="mark">160</code> of which still count) and deliberately made the keys easy: the key for <code class="mark">puzzle #N</code> is simply a number with <code class="mark">N</code> binary digits. The small ones fell within weeks. The creator then kept raising the prizes, and today <code class="mark">#N</code> holds about <code class="mark">N/10</code> BTC. From <a href="/puzzle/65">puzzle #65</a> onwards, every fifth puzzle has its public key in the open, making it far easier to crack. The rest can only be guessed, number by number: <a href="/puzzle/71">puzzle #71</a>, the next one, has <code class="mark">2⁷⁰</code> keys to try. Everything here is read live from a Bitcoin node, and <a href="/learn#odds">the odds</a> are honest. Play for the thrill, not for a paycheck.',
    openSolved: function (o, s, u) { return s + ' solved' + (u ? ', ' + u + ' not read yet' : ''); },
    targetSub: function (b) { return b + ' BTC (brute force only)'; },
    targetTitle: function (n) { return 'Puzzle #' + n + ' → next in line'; },
    soonFor: function (sp, years) { return 'The easiest unsolved puzzle. Its public key has never been revealed, so the only known way in is to try the keys in its keyspace one by one. Alone, that is a lottery ticket: one RTX 4090 would need about ' + years + ' years to try them all. The BumbleBeam pool searches it together: each browser is given its own piece of the keyspace, no two browsers get the same piece, and a find pays <b>' + sp.finder + ' BTC</b> to the finder' + (sp.work ? ' and <b>' + sp.work + ' BTC</b> to the top ' + sp.top + ' searchers by keys checked' : '') + ', of <b>' + sp.prize + ' BTC</b>.'; },
    method: { bf: 'brute force', kg: 'kangaroo' },
    knock: function (x, sats) { return (x > 1 ? x + '×' : '') + '<b>' + sats + ' sats</b>'; },
    noKnocks: 'No knocks yet.',
    quiet: function (t) { return 'Quiet: nothing has moved since we started watching (' + t + ').'; },
    ev: {
      solved: function (e) { return 'Puzzle #' + e.n + ' solved: ' + fmtBtc(e.amount) + ' BTC taken'; },
      claiming: function (e) { return 'Puzzle #' + e.n + ': a spend of ' + fmtBtc(e.amount) + ' BTC is in the mempool'; },
      exposed: function (e) { return 'Puzzle #' + e.n + ': its public key is now on the chain'; },
      topup: function (e) { return 'Puzzle #' + e.n + ': +' + fmtBtc(e.delta) + ' BTC'; },
      target: function (e) { return 'Next in line moves from #' + e.from + ' to #' + e.to; },
    },
    claimingNow: function (p) { return 'Puzzle #' + p.n + ' is being claimed right now: a transaction spending ' + fmtBtc(p.balance) + ' BTC waits in the mempool.'; },
    sOpen: 'open', sSolved: 'solved', sClaiming: 'in mempool',
    // an address the server has not read from the node yet (unread: true): open or solved, and what it holds, unknown
    sUnread: 'not read yet', unreadTip: 'Our server has not read this address from the Bitcoin node yet: whether it is open or solved, and what it holds, shows once it has.',
    pkHidden: 'hidden', pkKnown: 'on chain', pkKnownTip: function (d) { return 'This address sent bitcoin out on ' + d + ', so its public key is visible on the blockchain. That makes the puzzle much easier to crack.'; },
  };

  // ---------- formatting ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function fmtBtc(x) { return x >= 100 ? x.toFixed(0) : x >= 1 ? (Math.round(x * 100) / 100).toString() : (Math.round(x * 1e4) / 1e4).toString(); }
  function fmtInt(x) { return Math.round(x).toLocaleString('en-US'); }
  function sup(n) { return String(n).split('').map(function (c) { return '⁰¹²³⁴⁵⁶⁷⁸⁹⁻'['0123456789-'.indexOf(c)] || c; }).join(''); }
  function sci(x) {
    if (!isFinite(x)) return '∞';
    if (x < 1e4) return x >= 100 ? fmtInt(x) : (Math.round(x * 100) / 100).toString();
    var e = Math.floor(Math.log10(x)), m = x / Math.pow(10, e);
    return m.toFixed(2).replace(/\.?0+$/, '') + ' × 10' + sup(e);
  }
  // an amount to the satoshi (a knock of 555 sats is 0.00000555, not 0)
  function exact(x) { return Number(x).toFixed(8).replace(/0+$/, '').replace(/\.$/, ''); }
  function date(t) { return t ? new Date(t * 1000).toISOString().slice(0, 10) : ''; }
  // keys a second: always two decimals ("16.50 Mkeys/s", "165.00 Mkeys/s"; none for nothing: "0 keys/s"), the unit
  // chosen after rounding (999.996e6 is "1.00 Gkeys/s", never "1000.00 Mkeys/s"). The same as common.js's rate()
  function rate(x, unit) {
    var u = ['', 'k', 'M', 'G', 'T', 'P'], i = 0, f = function (v) { return v.toFixed(2); };
    x = Number(x) || 0;
    while (i < u.length - 1 && Number(f(x)) >= 1000) { x /= 1000; i++; }
    return (x ? f(x) : '0') + ' ' + u[i] + (unit || 'keys/s');
  }
  function hexStart(n) { return '0x' + (BigInt(1) << BigInt(n - 1)).toString(16); }
  function hexEnd(n) { return '0x' + ((BigInt(1) << BigInt(n)) - BigInt(1)).toString(16); }
  function words(x) {
    var n = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion', 'septillion'], i = 0;
    x = Number(x);
    if (!(x > 0)) return '0';
    while (x >= 1000 && i < n.length - 1) { x /= 1000; i++; }
    var r = x >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
    // rounded up to a thousand: the next word ("1 million", never "1000 thousand")
    if (r >= 1000 && i < n.length - 1) { r = 1; i++; }
    return r + (n[i] ? ' ' + n[i] : '');
  }
  // one RTX 4090 brute-forcing, keys a second: the home page's yardstick (/learn's calculator rates it the same)
  var RTX4090 = 5e9;
  // years for one such card to try every key of puzzle n, two significant digits
  function cardYears(n) {
    var y = Math.pow(2, n - 1) / RTX4090 / 31557600, e = Math.pow(10, Math.max(0, Math.floor(Math.log10(y)) - 1));
    return fmtInt(Math.round(y / e) * e);
  }
  function cardTime(n) { var sec = Math.pow(2, n - 1) / RTX4090, y = sec / 31557600; return y >= 1e6 ? sci(y) + ' years' : sec > 86400 * 730 ? cardYears(n) + ' years' : C.dur(sec); }
  // the pool's and the benchmark's numbers: keep in step with common.js, which formats them for /play and /learn
  var C = {
    int: fmtInt,
    sci: function (x) {
      if (!isFinite(x)) return '∞';
      if (x < 1e6) return x >= 100 ? fmtInt(x) : (Math.round(x * 100) / 100).toString();
      var e = Math.floor(Math.log10(x)), m = x / Math.pow(10, e);
      return m.toFixed(2).replace(/\.?0+$/, '') + ' × 10' + sup(e);
    },
    rate: rate,
    dur: function (sec) {
      if (!isFinite(sec)) return '∞';
      if (sec < 1) return '< 1 s';
      if (sec < 90) return Math.round(sec) + ' s';
      if (sec < 5400) return Math.round(sec / 60) + ' min';
      if (sec < 86400 * 2) return Math.round(sec / 3600) + ' h';
      var d = sec / 86400;
      if (d < 730) return fmtInt(d) + ' days';
      var y = d / 365.25;
      return (y >= 1e6 ? C.sci(y) : fmtInt(y)) + ' years';
    },
  };
  function txLink(txid) { return '<a class="mono" href="/api/go/tx/' + esc(txid) + '" target="_blank" rel="noopener" title="' + esc(txid) + '">' + esc(txid.slice(0, 6) + '…' + txid.slice(-6)) + '</a>'; }
  function pzAddrLink(n, a) { return '<a class="mono" href="/puzzle/' + n + '">' + esc(a) + '</a>'; }
  function puzzleLink(n, p) { return n >= 1 && n <= 160 ? '<a href="/puzzle/' + n + '"' + (p ? ' title="' + esc(p.address) + '"' : '') + '>#' + n + '</a>' : '#' + esc(n); }

  // ---------- the home page ----------
  // d: /api/puzzles; events: /api/events' list; knocks: /api/knocks' list; pool: /api/pool (or null)
  // o: { sort: { knocks: {k, dir}, solves: {k, dir} }, seen: { id: 1 } (rows already shown), knocks: max rows }
  function bySort(st, when, n) {
    return function (a, b) { var x = st.k === 'n' ? (n(a) - n(b)) * st.dir : 0; return x || (when(a) - when(b)) * (st.k === 'when' ? st.dir : -1); };
  }
  var SORT0 = { knocks: { k: 'when', dir: -1 }, solves: { k: 'when', dir: -1 } };
  function home(d, events, knocks, pool, o) {
    o = o || {};
    var s = STR, ps = d.puzzles, text = {}, html = {};
    var solved = ps.filter(function (p) { return p.status === 'solved' && p.solved; }).sort(function (a, b) { return b.solved.time - a.solved.time; });
    if (d.btc_usd) text['btc-price-v'] = '$' + fmtInt(d.btc_usd);
    text['t-open'] = fmtBtc(d.open_btc) + ' BTC';
    text['t-open-s'] = d.btc_usd ? '≈ $' + fmtInt(d.open_btc * d.btc_usd) : '\u00a0';
    text['t-count'] = d.open + '/' + ps.length;
    // a puzzle not read yet counts as neither (older answers have no `unread`)
    var unread = ps.filter(function (p) { return p.unread; }).length;
    text['t-count-s'] = s.openSolved(d.open, d.solved - ps.filter(function (p) { return p.unread && p.status !== 'open'; }).length, unread);
    var t = d.target && ps[d.target - 1];
    if (t) {
      text['t-target'] = '#' + t.n;
      html.lead = s.lead.replace(/<a href="\/puzzle\/71">puzzle #71<\/a>, the next one, has <code class="mark">2⁷⁰/, '<a href="/puzzle/' + t.n + '">puzzle #' + t.n + '</a>, the next one, has <code class="mark">2' + sup(t.n - 1));
      html.soon = s.soonFor(prizeSplit(t.n), cardYears(t.n));
      text['t-target-s'] = s.targetSub(fmtBtc(t.balance));
      text['target-title'] = s.targetTitle(t.n);
      html['target-addr'] = pzAddrLink(t.n, t.address);
      text['target-range'] = hexStart(t.n) + ' … ' + hexEnd(t.n);
      text['target-keys'] = '2' + sup(t.n - 1) + ' ≈ ' + sci(Math.pow(2, t.n - 1));
      text['target-prize'] = fmtBtc(t.balance) + ' BTC' + (d.btc_usd ? ' ≈ $' + fmtInt(t.balance * d.btc_usd) : '');
    }
    var last = solved[0];
    if (last) {
      text['t-last'] = '#' + last.n;
      text['t-last-s'] = fmtBtc(last.solved.amount) + ' BTC (' + date(last.solved.time) + ')';
    }
    if (pool) Object.assign(text, poolFacts(pool));
    var sort = o.sort || SORT0;
    html['radar-now'] = radarNow(ps);
    html['radar-list'] = radarList(d, events, knocks, sort.knocks, o.seen, o.knocks);
    html.solves = solved.slice().sort(bySort(sort.solves, function (p) { return p.solved.time; }, function (p) { return p.n; })).map(function (p) {
      return '<tr><td class="dim">' + date(p.solved.time) + '</td><td class="name">' + puzzleLink(p.n, p) + '</td><td class="num">' + fmtBtc(p.solved.amount) + ' BTC</td><td>' + (p.exposed ? '<span class="badge solo">' + esc(s.method.kg) + '</span>' : '<span class="badge pending">' + esc(s.method.bf) + '</span>') + '</td><td>' + txLink(p.solved.txid) + '</td></tr>';
    }).join('');
    html.rows = rows(d);
    // the server's <head>: its description names the puzzle searched now
    var head = t ? { description: 'The Bitcoin puzzle live from a Bitcoin node: all 160 puzzle addresses, prizes, which keys are found, the shared search for #' + t.n + ' and the puzzle radar.' } : null;
    return { text: text, html: html, head: head, solved: solved };
  }
  // a share of the keyspace as a percentage with two significant digits, never in exponent form ("0.00026%")
  function rangePct(x) {
    var v = Math.max(0, Number(x) || 0) * 100;
    if (!v) return '0%';
    if (v >= 100) return '100%';
    if (v >= 10) return (Math.floor(v * 10) / 10) + '%'; // never 100% before the whole range is done
    var d = Math.min(20, 1 - Math.floor(Math.log10(v)));
    return v.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + '%';
  }
  // the tip of the home page's "Keys to check": the size of the target's keyspace in words
  function keysTip(n) { return 'How many numbers lie in the keyspace: about ' + words(Math.pow(2, n - 1)) + '. Every one may have to be tried before the right one turns up.'; }
  function poolFacts(p) {
    var on = p.speed && p.active;
    return {
      'pl-active': on ? String(p.active) : 'nobody',
      'pl-active-s': on ? (p.active === 1 ? 'device' : 'devices') : 'yet: be the first',
      'pl-keys': words(p.keys_done || 0),
      'pl-of': rangePct(p.share_done != null ? p.share_done : p.puzzle ? (p.keys_done || 0) / Math.pow(2, p.puzzle - 1) : 0) + ' of the keyspace',
    };
  }
  function radarNow(ps) {
    var s = STR;
    return ps.filter(function (p) { return p.claiming; }).map(function (p) { return '<div class="note bad radar-now">🚨 ' + esc(s.claimingNow(p)) + ' ' + txLink(p.claiming.txid) + '</div>'; }).join('');
  }
  // knocks grouped per puzzle, day and amount ('6 × 555 sats'), with the radar's own events among them
  function radarList(d, events, knocks, st, seen, max) {
    var s = STR, list = [];
    (knocks || []).forEach(function (k) {
      var l = list[list.length - 1];
      if (l && l.k && !l.note && !k.note && l.n === k.n && l.sats === k.sats && date(l.time) === date(k.time)) l.x++;
      else list.push({ k: true, n: k.n, time: k.time, sats: k.sats, txid: k.txid, x: 1, note: k.note || '' });
    });
    (events || []).forEach(function (e) { if (e.kind !== 'claiming') list.push({ k: false, e: e, time: e.time, n: e.n }); });
    list.sort(bySort(st || SORT0.knocks, function (r) { return r.time; }, function (r) { return r.n || 1e9; }));
    if (max) list = list.slice(0, max);
    var out = list.map(function (r) {
      var isNew = seen && !seen[rowId(r)];
      if (r.k) {
        return '<tr class="' + (isNew ? 'new' : '') + '"><td class="dim">' + date(r.time) + '</td><td class="name">' + puzzleLink(r.n, d.puzzles[r.n - 1]) + '</td><td class="num">' + s.knock(r.x, fmtInt(r.sats)) + '</td><td class="knote"' + (r.note ? ' title="' + esc(r.note) + '"><span>' + esc(r.note) + '</span>' : '>') + '</td><td>' + txLink(r.txid) + '</td></tr>';
      }
      var f = s.ev[r.e.kind];
      return '<tr class="ev' + (isNew ? ' new' : '') + '"><td class="dim">' + date(r.time) + '</td><td class="name">' + (r.n ? puzzleLink(r.n, d.puzzles[r.n - 1]) : '') + '</td><td colspan="2" title="' + esc(f ? f(r.e) : r.e.kind) + '">' + esc(f ? f(r.e) : r.e.kind) + '</td></tr>';
    }).join('');
    return out || '<tr><td colspan="5" class="dim">' + esc(d.updated ? s.quiet(date(d.updated)) : s.noKnocks) + '</td></tr>';
  }
  function rowId(r) { return r.k ? r.txid + r.n : 'e' + r.time + r.e.kind + r.n; }
  function radarIds(knocks, events) {
    var ids = {};
    (knocks || []).forEach(function (k) { ids[k.txid + k.n] = 1; });
    (events || []).forEach(function (e) { if (e.kind !== 'claiming') ids['e' + e.time + e.kind + e.n] = 1; });
    return ids;
  }
  // all 160 rows, always: the filter only hides rows (data-f, puzzle.css), so the page holds every puzzle
  function rows(d) {
    var s = STR;
    return d.puzzles.map(function (p) {
      // not read yet: shown with the open ones (it may be one), neither open nor solved, no prize
      if (p.unread) return '<tr class="is-unread' + (p.n === d.target ? ' is-target' : '') + '"><td class="name">' + puzzleLink(p.n, p) + '</td><td>' + pzAddrLink(p.n, p.address) + '</td><td class="mono dim">' + (p.n > 1 ? hexStart(p.n) : '0x1') + '</td><td class="num dim"></td><td><span class="badge info tipped" title="' + esc(s.unreadTip) + '">' + esc(s.sUnread) + '</span></td><td></td><td class="dim"></td></tr>';
      var st = p.claiming ? '<span class="badge bad">' + esc(s.sClaiming) + '</span>' : p.status === 'open' ? '<span class="badge ok">' + esc(s.sOpen) + '</span>' : '<span class="badge dimmed">' + esc(s.sSolved) + '</span>';
      var pk = p.exposed ? '<span class="badge solo tipped" title="' + esc(s.pkKnownTip(date(p.exposed.time))) + '">' + esc(s.pkKnown) + '</span>' : (p.status === 'open' ? '<span class="dim">' + esc(s.pkHidden) + '</span>' : '');
      var prize = p.status === 'open' ? fmtBtc(p.balance) : (p.solved ? '<span class="dim">' + fmtBtc(p.solved.amount) + '</span>' : '');
      return '<tr class="' + (p.status === 'open' ? 'is-open' : 'is-solved') + (p.exposed ? ' is-exposed' : '') + (p.n === d.target ? ' is-target' : '') + '"><td class="name">' + puzzleLink(p.n, p) + '</td><td>' + pzAddrLink(p.n, p.address) + '</td><td class="mono dim">' + (p.n > 1 ? hexStart(p.n) : '0x1') + '</td><td class="num">' + prize + '</td><td>' + st + '</td><td>' + pk + '</td><td class="dim">' + (p.solved ? date(p.solved.time) : '') + '</td></tr>';
    }).join('');
  }

  // ---------- /pool: the tiles ----------
  // What a find of puzzle n pays (as BBKit: searchersSats, finderSats, workSats, TOP): the searchers' part is the
  // prize's whole bitcoins but one; 1 BTC of it to the finder, the rest (work) shared by the top searchers of the
  // puzzle by keys checked; the pool keeps the rest. In BTC. s: /api/pool, whose numbers win when it has them
  function prizeSplit(n, s) {
    var all = Math.max(0, Math.floor(Number(n) / 10) - 1), finder = Math.min(1, all);
    var sp = { prize: Number(n) / 10, finder: finder, work: all - finder, top: 50 };
    if (s && s.finder_btc != null) sp.finder = s.finder_btc;
    if (s && s.work_btc != null) sp.work = s.work_btc;
    if (s && s.work_top) sp.top = s.work_top;
    if (s && s.prize_btc != null) sp.prize = s.prize_btc;
    return sp;
  }
  // the same in plain words, for a page's description: "1 BTC to the finder and 5 BTC to the top 50 searchers by keys checked"
  function payWords(sp) { return sp.finder + ' BTC to the finder' + (sp.work ? ' and ' + sp.work + ' BTC to the top ' + sp.top + ' searchers by keys checked' : ''); }
  // the /pool intro's words for it
  function splitHtml(sp) {
    return '<b>' + esc(sp.finder) + '&nbsp;BTC</b> to the finder' + (sp.work ? ' and <b>' + esc(sp.work) + '&nbsp;BTC</b> to the top ' + esc(sp.top) + ' searchers of the puzzle, shared by the keys each checked' : '') + ', of the prize of <b>' + esc(sp.prize) + '&nbsp;BTC</b>';
  }
  function poolTiles(s) {
    var sp = prizeSplit(s.puzzle, s);
    return { text: {
      'pl-title': 'Search #' + s.puzzle + ' together',
      't-speed': C.rate(s.speed || 0),
      't-speed-s': s.active ? s.active + (s.active === 1 ? ' device' : ' devices') : 'nobody searching',
      't-keys': C.sci(s.keys_done),
      't-share': s.share_done ? rangePct(s.share_done) + ' of the keyspace' : 'of 2' + sup(s.puzzle - 1) + ' keys',
      // whole pieces; the slices (1/512 of a piece) apart, under them
      // whole pieces and the slices' worth in whole pieces (512 to a piece)
      't-pieces': C.int((s.chunks_done || 0) + Math.floor((s.slices_done || 0) / 512)),
      // the pieces in full below a trillion; the slices on a line of their own (both fit the tile)
      't-pieces-s': 'of ' + (s.chunks_total >= 1e12 ? C.sci(s.chunks_total) : C.int(s.chunks_total)),

      't-players': C.int(s.players),
      't-players-s': (s.players_week || 0) + ' this week',
      't-prize': sp.work ? sp.finder + ' + ' + sp.work + ' BTC' : sp.finder + ' BTC',
      't-prize-s': sp.work ? 'finder + top ' + sp.top + ' shares' : 'to the finder, of ' + sp.prize + ' BTC',
      't-shuffle': s.shuffle ? s.shuffle.number + '/' + s.shuffle.of : 'not yet',
      't-shuffle-s': s.shuffle ? 'next at block ' + s.shuffle.next : 'starts with the first piece',
    }, html: s.prize_btc ? { 'pl-split': splitHtml(sp) } : {}, head: s.puzzle ? { description: 'Search the easiest unsolved Bitcoin puzzle together: each browser is given its own piece of the keyspace, and a find pays ' + payWords(sp) + ' (on #' + s.puzzle + ').' } : null };
  }
  // the /pool page's numbers that stand in several places (classes, filled by pooldash.js) and its haystack's scale
  function poolMarks(s) {
    if (!s.puzzle) return { text: {}, html: {} };
    var sp = prizeSplit(s.puzzle, s);
    return { text: {}, html: {
      'g-n': esc(s.puzzle),
      'g-finder': esc(sp.finder) + '&nbsp;BTC',
      'g-work': esc(sp.work) + '&nbsp;BTC',
      'g-hay-lo': '2' + sup(s.puzzle - 1),
      'g-hay-hi': '2' + sup(s.puzzle),
    } };
  }

  // ---------- /rules ----------
  // how long a search takes, roughly (one significant digit): "around 200,000 years", "under a second"
  function roughly(sec) {
    if (!(sec >= 1)) return 'under a second';
    var y = sec / 31557600;
    if (y < 2) return C.dur(sec);
    var e = Math.pow(10, Math.floor(Math.log10(y))), r = Math.round(y / e) * e;
    return (r >= 1e6 ? C.sci(r) : fmtInt(r)) + ' years';
  }
  // the rules' words on ranges and packs, only while the pool works that way (/api/pool's `ranges`)
  function rangesRule(s) {
    var g = s.ranges;
    return g ? '<p>The pieces are grouped into ranges: a range is ' + fmtInt(g.keys / s.chunk_keys) + ' pieces in a row, 2' + sup(Math.round(Math.log2(g.keys))) + ' keys. The secret order picks the ranges, a few dozen are worked on at once, and inside each one the pieces go out in a secret order too. A fast card on bbsearch 0.4.0 or later gets a pack: up to 128 pieces in a row as one task, about five minutes of its work. A pack follows the rules of a piece: one set of check keys, one report, credited or given back whole. The check keys are spread over all of it, so the odds of being caught below are those for a part of the pack; credit counts every piece in it, and when pieces are sent back after a failed report they go by whole packs.</p>' : '';
  }
  // the rules' numbers for the puzzle searched now (n) and the one after it: s is /api/pool
  var HOME_GPU = 1.7e9; // an RTX 3090 on the page (WebGPU), as /rules says
  function rules(s) {
    var n = s && s.puzzle;
    if (!n) return { text: {}, html: {} };
    var sp = prizeSplit(n, s), half = Math.pow(2, n - 2) / HOME_GPU;
    return { text: {
      'r-split': (sp.finder + sp.work) + ' of ' + fmtBtc(sp.prize) + ' BTC on #' + n,
      'r-work': sp.work ? sp.work + ' BTC on #' + n : 'none on #' + n,
      'r-n': '#' + n,
      'r-keys': '2' + sup(n - 1),
      'r-alone': (half >= 1 ? 'around ' : '') + roughly(half),
      'r-many': roughly(half / 1000),
    }, html: { 'r-ranges': rangesRule(s) }, head: { description: 'How the BumbleBeam puzzle pool works: pieces and slices, check keys, the fixed split (on #' + n + ', ' + payWords(sp) + '), how a find is sealed for the pool and claimed, the public proof of every find, what is stored, and what is not promised.' } };
  }

  // ---------- /bench: the table ----------
  var UNSURE = '<span class="badge pending">not sure</span>';
  // the tiles' and the column's names for the open target n
  function benchHeads(n) { return { 'b-71-k': '#' + n + ', 50% chance', 'b-71-h': '#' + n + ', 50% alone' }; }
  // n: the open target the last column is about
  function benchRows(list, n) {
    var half = Math.pow(2, n - 2);
    return list.length ? list.map(function (r) {
      return '<tr><td>' + esc(r.gpu) + (r.kind === 'cpu' ? ' <span class="badge info" title="Processors are grouped by their thread count: browsers do not tell the model">cpu</span>' : '') + (r.sure === false ? ' ' + UNSURE : '') + '</td><td class="num">' + (r.runs >= 3 ? C.rate(r.best) : '<span class="dim">none</span>') + '</td><td class="num">' + C.rate(r.median) + '</td><td class="num">' + esc(r.runs) + '</td><td class="num">' + C.dur(half / r.median) + '</td></tr>';
    }).join('') : '<tr><td colspan="5" class="dim">No results yet: be the first.</td></tr>';
  }

  // ---------- /proof: a find ----------
  // UTC on the server, the viewer's local time in a browser (UTC on hover)
  function day(t) {
    if (!t) return '';
    var d = new Date(t * 1000), two = function (n) { return (n < 10 ? '0' : '') + n; };
    var utc = two(d.getUTCDate()) + '.' + two(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear() + ', ' + two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ':' + two(d.getUTCSeconds()) + ' UTC';
    if (typeof window === 'undefined') return '<time datetime="' + d.toISOString() + '">' + utc + '</time>';
    return '<time datetime="' + d.toISOString() + '" title="' + utc + '">' + two(d.getDate()) + '.' + two(d.getMonth() + 1) + '.' + d.getFullYear() + ', ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) + '</time>';
  }
  function kv(k, v) { return '<div><div class="k">' + k + '</div><div class="mono">' + v + '</div></div>'; }
  var STATUS = { pending: 'waiting for the prize to be spent', claimed: 'claimed by the pool transaction', taken: 'spent by a transaction not from the pool' };
  function cpv(v) { return '<button type="button" class="cp" data-copy="' + esc(v) + '" title="' + esc(v) + '" aria-label="Copy ' + esc(v) + '"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>'; }
  function gov(href, title, out) { return '<a class="cp" href="' + esc(href) + '"' + (out ? ' target="_blank" rel="noopener"' : '') + ' title="' + esc(title) + '" aria-label="' + esc(title) + '"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>'; }
  function val(v, extra) { return '<span class="proof-v"><span>' + esc(v) + '</span>' + cpv(v) + (extra || '') + '</span>'; }
  function btcOf(sats) { return (Number(sats) / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, ''); }
  var NO_FINDS = 'No key has been found by the pool yet. When one is, its commitment shows here once its claim is in a block, and everything else once its claim is six blocks deep.';
  function proofCard(f) {
    var spent = f.status !== 'pending', c12 = f.commitment.slice(0, 12);
    // a /play or lucky key kept without a payout address, given after it: its commitment is over none
    var noAddr = f.commit_payout === '' && !!f.payout;
    // the pool's own sweep (no finder): its payout address is the pool's, its finder's share none
    var pooled = swept(f);
    // the work part's shares the claim pays (null: a find from before them); own: the finder's own, in its output
    var sh = f.shares || [], own = pooled ? null : sh.filter(function (x) { return x.addr === f.payout; })[0];
    var html = '<section class="panel proof-find" data-id="' + esc(f.commitment) + '"><div class="panel-head"><h2 class="panel-title"><a href="/puzzle/' + esc(f.puzzle) + '">Puzzle #' + esc(f.puzzle) + '</a></h2><div class="panel-meta">' + esc(STATUS[f.status] || f.status) + '</div></div>';
    // the same rows, order and names as the find's receipt
    html += '<div class="target-grid proof-grid">' +
      kv('Found', day(f.created)) +
      kv('Puzzle address', val(f.address, gov('/puzzle/' + f.puzzle, 'The page of puzzle #' + f.puzzle))) +
      (spent && pooled ? kv('To the finder', 'none: no finder, ' + (sh.length ? 'its bonus went to the pool' : 'the prize went to the pool')) : spent && f.finder_sats ? kv('To the finder', '<span class="accent-text">' + esc(btcOf(f.finder_sats)) + ' BTC</span>' + (own ? ' <span class="dim">(the bonus and its own work share, ' + esc(btcOf(own.sats)) + ' BTC)</span>' : '')) : '') +
      kv(pooled ? 'Payout address (the pool’s)' : 'Payout address', '<span class="proof-v"><a href="/pool/' + encodeURIComponent(f.payout) + '">' + esc(f.payout) + '</a>' + cpv(f.payout) + '</span>') +
      kv('Commitment', val(f.commitment));
    if (spent) {
      html += kv('Key', f.key ? '<span class="proof-v"><span class="accent-text">' + esc(f.key) + '</span>' + cpv(f.key) + '</span>' : 'not received yet: the browser of the finder sends it on its next visit') +
        kv('Salt', f.salt ? val(f.salt) : 'none') +
        kv('Piece', f.piece ? esc(f.piece.from) + ' … ' + esc(f.piece.to) : noPiece(f) || 'none') +
        kv('Transaction', val(f.spend.txid, gov('/api/go/tx/' + f.spend.txid, 'The transaction on the block explorer', true)));
    }
    html += '</div>' + (spent ? sharesTable(f) : '') + '<div class="actions-row proof-actions">' +
      '<button class="btn solid" type="button" data-verify' + (spent && f.key ? '' : ' disabled title="Once the prize is spent and the key published"') + '>Verify</button>' +
      (f.ots ? '<a class="btn ghost" href="/api/pool/finds/' + esc(f.commitment) + '.ots" download="puzzle-find-' + esc(c12) + '.ots" title="The OpenTimestamps proof that this commitment existed when its calendars wrote it to Bitcoin">Timestamp proof (.ots)</a>' : '<span class="dim">no calendar stamped it</span>') +
      (spent && f.key ? '<button class="btn ghost" type="button" data-bytes title="' + (noAddr ? 'The bytes key ‖ salt (the key was found with no payout address, given after it)' : 'The bytes key ‖ payout address ‖ salt') + ': their SHA-256 is the commitment">Committed data<svg class="btn-fp" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 18v-6a8 8 0 0 1 13.9-5.4"/><path d="M20 10.5V18"/><path d="M8 21v-9a4 4 0 0 1 8 0v6"/><path d="M12 12v9"/></svg></button>' : '') +
      '</div><ul class="checks proof-checks" hidden></ul>' +
      '<p class="dim proof-how">' + (spent && f.key
        ? 'The time of the commitment: open <a href="https://opentimestamps.org" target="_blank" rel="noopener">opentimestamps.org</a> and drop the timestamp proof there, then the committed data (key, ' + (noAddr ? 'no payout address' : 'payout address') + ' and salt, whose SHA-256 is the commitment). Once the calendars have written it to Bitcoin (a few hours after the find), it shows when the commitment existed: compare it with the block of the transaction.'
        : 'The timestamp proof shows when this commitment existed. The key, the salt and the transaction come once the claim is six blocks deep, and with them the committed data to check it on opentimestamps.org.') + '</p></section>';
    return html;
  }
  // The top searchers' shares of the work part the claim pays, fixed at the find (opens in place: up to 50 rows)
  function sharesTable(f) {
    var sh = f.shares || [];
    if (!sh.length) return '';
    var all = sh.reduce(function (a, x) { return a + Number(x.sats); }, 0);
    return '<div class="faq proof-shares"><details><summary>Work shares: ' + esc(btcOf(all)) + ' BTC to ' + sh.length + (sh.length === 1 ? ' searcher' : ' searchers') + ' of #' + esc(f.puzzle) + ', by keys checked</summary><div><div class="table-wrap"><table>' +
      '<thead><tr><th class="num">#</th><th>Address</th><th class="num">Keys</th><th class="num">Share</th></tr></thead><tbody>' +
      sh.map(function (x, i) {
        return '<tr' + (x.addr === f.payout && !swept(f) ? ' class="ours"' : '') + '><td class="num name">' + (i + 1) + '</td><td><a class="mono" href="/pool/' + encodeURIComponent(x.addr) + '">' + esc(x.addr) + '</a>' + (x.addr === f.payout && !swept(f) ? ' <span class="badge ok">finder</span>' : '') + '</td><td class="num">' + esc(sci(Number(x.keys))) + '</td><td class="num">' + esc(btcOf(x.sats)) + ' BTC</td></tr>';
      }).join('') + '</tbody></table></div></div></details></div>';
  }
  // a /play or lucky key has no piece, found outside the pool's pieces: what its Piece row says (the card, the
  // check in proof.js); null for a pool find
  // A swept find: the pool's own sweep of a /play or lucky key's prize (no payout address in time), or one whose payout
  // is the pool's address: no finder, the prize all the pool's. The server says so (swept), its receipt and
  // finder_sats are 0 (a pool find always has a share)
  function swept(f) {
    var b = f && f.receipt && f.receipt.body;
    return !!f && (f.swept === true || (f.source !== 'pool' && ((f.finder_sats != null && Number(f.finder_sats) === 0) || (!!b && Number(b.finder_sats) === 0))));
  }
  function noPiece(f) { return f.source && f.source !== 'pool' ? 'none: found outside the pool (' + (f.source === 'lucky' ? 'the lucky key' : '/play') + ')' : null; }
  function proof(finds) {
    return { text: {}, html: { finds: finds.length ? finds.map(proofCard).join('') : '<section class="panel proof-empty"><div class="panel-head"><h2 class="panel-title">Finds</h2></div><p class="dim proof-none" id="finds-none">' + esc(NO_FINDS) + '</p></section>' } };
  }

  // ---------- /puzzle/<n>: one puzzle ----------
  var SITE = 'https://puzzle.bumblebeam.org';
  // p: /api/puzzles/<n> (with its history); d: /api/puzzles (the target, the price), or null
  function puzzle(p, d) {
    var n = p.n, unread = !!p.unread, open = !unread && p.status === 'open', usd = d && d.btc_usd, isTarget = !!(d && d.target === n);
    function mk(x) { return '<code class="mark">' + esc(x) + '</code>'; }
    var keys = Math.pow(2, n - 1), pow = '2' + sup(n - 1), range = mk(n > 1 ? hexStart(n) : '0x1') + ' and ' + mk(hexEnd(n));
    var pkSince = p.exposed ? date(p.exposed.time) : '';
    var text = {}, html = {}, intro;
    var self = '<a href="/api/go/address/' + esc(p.address) + '" target="_blank" rel="noopener" title="' + esc(p.address) + ' on the block explorer">Puzzle #' + n + '</a>';
    if (unread) {
      intro = self + '’s address has not been read from the Bitcoin node yet: whether it is open or solved, and what it holds, shows here once it has. The key is a number between ' + range + ' (' + mk(pow) + ' keys).';
    } else if (open) {
      intro = self + ' is open: its address holds <b>' + fmtBtc(p.balance) + ' BTC</b>' + (usd ? ' (about $' + fmtInt(p.balance * usd) + ')' : '') + ', and its key has not been published by anyone. ' +
        'The key is a number between ' + range + ': ' + mk(pow + ' ≈ ' + sci(keys)) + ' keys. ';
      intro += p.exposed
        ? 'Its public key has been on the blockchain since ' + mk(pkSince) + ', which makes it far easier: the Pollard kangaroo needs about ' + mk('√(' + pow + ') ≈ ' + sci(Math.sqrt(keys))) + ' steps instead of trying every key (<a href="/learn">how</a>).'
        : 'Its public key has never been on the blockchain, so the only known way in is to try the keys one by one: one RTX 4090 would need about ' + mk(cardTime(n)) + ' for all of them.';
      if (isTarget) intro += ' It is the easiest open puzzle, the one <a href="/pool">the pool</a> searches now.';
      if (p.claiming) intro += ' <b>Right now a transaction spending it waits in the mempool:</b> someone is taking the prize.';
    } else if (!p.solved) {
      // solved, but the solve is not read yet
      intro = self + ' is solved: its prize has been taken. The key was a number between ' + range + ' (' + mk(pow) + ' keys).';
    } else {
      var sv = p.solved;
      intro = self + ' was solved on ' + mk(date(sv.time)) + ': whoever found its key took <b>' + fmtBtc(sv.amount || p.peak || 0) + ' BTC</b>' + (sv.txid ? ' in transaction ' + txLink(sv.txid) : '') + '. ' +
        'The key was a number between ' + range + ' (' + mk(pow) + ' keys). ' +
        (p.exposed ? 'Its public key had been on the blockchain since ' + mk(pkSince) + ', so the Pollard kangaroo could find it in about ' + mk('√(' + pow + ')') + ' steps.'
          : 'Its public key was not on the blockchain before, so the key was found by brute force: trying the keys one by one.');
      if (n >= 10 && n <= 48) intro += ' <a href="/play?n=' + n + '">Find it again in your browser</a>.';
    }
    html['pz-intro'] = intro;
    text['pz-title'] = 'Bitcoin Puzzle #' + n;
    text['pz-prize'] = unread ? '\u00a0' : (open ? fmtBtc(p.balance) : fmtBtc((p.solved && p.solved.amount) || p.peak || 0)) + ' BTC';
    text['pz-prize-s'] = unread ? STR.sUnread : open ? (usd ? '≈ $' + fmtInt(p.balance * usd) : '\u00a0') : p.solved ? 'taken ' + date(p.solved.time) : 'taken';
    // the explorer's balance is linked only from a puzzle's own page; every other puzzle link leads here
    html['pz-bal'] = '<a href="/api/go/address/' + esc(p.address) + '" target="_blank" rel="noopener" title="' + esc(p.address) + ' on the block explorer">' + (unread ? '\u00a0' : exact(p.balance || 0) + ' BTC') + '</a>';
    text['pz-bal-s'] = 'on the block explorer';
    text['pz-status'] = unread ? STR.sUnread : open ? (p.claiming ? 'being claimed' : 'open') : 'solved';
    text['pz-status-s'] = unread ? 'from the Bitcoin node' : open ? (isTarget ? 'next in line' : p.exposed ? 'public key known' : 'public key hidden') : (p.exposed ? 'by kangaroo' : 'by brute force');
    text['pz-keys'] = '2' + sup(n - 1);
    text['pz-keys-s'] = '≈ ' + sci(keys) + ' keys';
    text['pz-card'] = cardTime(n);
    text['pz-card-s'] = 'all keys on one RTX 4090';
    html['pz-addr'] = '<span class="pz-a">' + esc(p.address) + '</span><button type="button" class="cp" data-copy="' + esc(p.address) + '" title="' + esc(p.address) + '" aria-label="Copy the address"><svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><rect x=\"5\" y=\"5\" width=\"9\" height=\"9\" rx=\"1.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.5\"/><path d=\"M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.5\"/></svg></button><a class="cp" href="/api/go/address/' + esc(p.address) + '" target="_blank" rel="noopener" title="Its balance and transactions on the block explorer" aria-label="Its balance on the block explorer"><svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg></a>';
    text['pz-range'] = (n > 1 ? hexStart(n) : '0x1') + ' … ' + hexEnd(n);
    html['pz-pubkey'] = unread ? esc(STR.sUnread) : p.exposed ? 'on the blockchain since ' + esc(pkSince) + ' ' + txLink(p.exposed.txid) : esc(open ? 'never revealed' : 'not revealed before the solve');
    html['pz-solved'] = unread ? esc(STR.sUnread) : p.solved ? esc(date(p.solved.time)) + ' ' + txLink(p.solved.txid) : 'not yet';
    html['pz-actions'] = (open && isTarget ? '<a class="btn solid" href="/pool">Join the search</a><a class="btn ghost" href="/play?n=lottery">A lottery ticket</a>' : '') +
      (!open && !unread && n >= 10 && n <= 48 ? '<a class="btn solid" href="/play?n=' + n + '">Find it in your browser</a>' : '') +
      '<a class="btn ghost" href="/learn">How the puzzle works</a>';
    var hist = (p.history || []).slice(0, 200);
    html['pz-txs'] = hist.length ? hist.map(function (x) {
      // x.note: a sender's OP_RETURN note, present only once approved
      return '<tr><td class="dim">' + date(x.time) + '</td><td>' + txLink(x.txid) + '</td><td class="num">' + (x.in ? '+' + exact(x.in) : '') + '</td><td class="num">' + (x.out ? '−' + exact(x.out) : '') + '</td><td class="knote"' + (x.note ? ' title="' + esc(x.note) + '"><span>' + esc(x.note) + '</span>' : '>') + '</td></tr>';
    }).join('') : '<tr><td colspan="5" class="dim">No transactions read yet.</td></tr>';
    text['pz-txs-n'] = (p.history || []).length + ' transaction' + ((p.history || []).length === 1 ? '' : 's') + (hist.length < (p.history || []).length ? ', the latest ' + hist.length + ' here' : '');
    html['pz-nav'] = (n > 1 ? '<a class="btn ghost" href="/puzzle/' + (n - 1) + '">← #' + (n - 1) + '</a>' : '') + '<a class="btn ghost" href="/">All 160 puzzles</a>' + (n < 160 ? '<a class="btn ghost" href="/puzzle/' + (n + 1) + '">#' + (n + 1) + ' →</a>' : '');
    var title = unread ? 'Bitcoin Puzzle #' + n + ': Address, Key Range' : open ? 'Bitcoin Puzzle #' + n + ': Address, ' + fmtBtc(p.balance) + ' BTC Prize, Key Range' : p.solved ? 'Bitcoin Puzzle #' + n + ': Solved ' + date(p.solved.time) + ', ' + fmtBtc(p.solved.amount || p.peak || 0) + ' BTC' : 'Bitcoin Puzzle #' + n + ': Solved';
    var desc = unread ? 'Bitcoin puzzle #' + n + ' (' + p.address + '): its key lies in ' + (n > 1 ? hexStart(n) : '0x1') + '…' + hexEnd(n) + ' (2^' + (n - 1) + ' keys). Its address is not read from the Bitcoin node yet.' : !open && !p.solved ? 'Bitcoin puzzle #' + n + ' (' + p.address + ') is solved. Its key range and every transaction of the address.' : open
      ? 'Bitcoin puzzle #' + n + ' (' + p.address + '): ' + fmtBtc(p.balance) + ' BTC, unsolved. The key lies in ' + (n > 1 ? hexStart(n) : '0x1') + '…' + hexEnd(n) + ' (2^' + (n - 1) + ' keys); public key ' + (p.exposed ? 'on the blockchain since ' + pkSince : 'never revealed') + '. Live from a Bitcoin node, with every transaction.'
      : 'Bitcoin puzzle #' + n + ' (' + p.address + ') was solved on ' + date(p.solved && p.solved.time) + ': ' + fmtBtc((p.solved && p.solved.amount) || p.peak || 0) + ' BTC taken, ' + (p.exposed ? 'by the Pollard kangaroo (its public key was known)' : 'by brute force') + '. The key range, the solve transaction and every transaction of the address.';
    var url = SITE + '/puzzle/' + n;
    var ld = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'The Bitcoin puzzle', item: SITE + '/' },
      { '@type': 'ListItem', position: 2, name: 'Puzzle #' + n, item: url }] };
    // for the server's <head> only
    html.head = '<link rel="canonical" href="' + url + '">\n<meta property="og:url" content="' + url + '">\n<script type="application/ld+json">' + JSON.stringify(ld) + '</script>';
    return { text: text, html: html, head: { title: title + ' | BumbleBeam', description: desc, url: url, ogTitle: title } };
  }

  root.BBRender = {
    STR: STR, esc: esc, fmtBtc: fmtBtc, fmtInt: fmtInt, sup: sup, sci: sci, date: date, rate: rate, words: words, hexStart: hexStart, hexEnd: hexEnd,
    cardYears: cardYears, RTX4090: RTX4090, rangePct: rangePct, keysTip: keysTip, C: C, txLink: txLink, pzAddrLink: pzAddrLink, puzzleLink: puzzleLink,
    home: home, poolFacts: poolFacts, radarList: radarList, radarIds: radarIds, rows: rows, bySort: bySort,
    poolTiles: poolTiles, poolMarks: poolMarks, rules: rules, roughly: roughly, payWords: payWords, benchHeads: benchHeads, prizeSplit: prizeSplit, splitHtml: splitHtml, benchRows: benchRows, proof: proof, proofCard: proofCard, sharesTable: sharesTable, noPiece: noPiece, cpv: cpv, gov: gov, swept: swept, NO_FINDS: NO_FINDS, puzzle: puzzle,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.BBRender;
})(typeof self !== 'undefined' ? self : globalThis);
