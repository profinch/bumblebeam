// A find on the server: /api/pool/found, /solo, /found/address, /found/check, /finds, and the watch that sends the
// claim until it is mined and then publishes the key. Flow, split and env: see README.
// Invariants: the claim goes only through MARA Slipstream (never the node, never the public mempool). Nothing is
// answered before it is on disk (vault file fsync'd, row, full WAL checkpoint), so a resent find gets the same
// answer. Every signed transaction is in the vault before it is sent (a signed claim shows the public key; a 70-bit
// key then falls in minutes). Nothing about a find is public before its claim is mined (see visible). Telegram gets
// no key, piece or address.
'use strict';

const crypto = require('crypto');
const UA = 'bumblebeam-puzzle/1.0';

function createFinds(o) {
  const S = o.secp, K = o.kit, T = o.tx, db = o.db, V = o.vault;
  const SLIP = (process.env.RELAY_SLIPSTREAM_URL || 'https://slipstream.mara.com').replace(/\/$/, '');
  const LUCKY_S = envNum('LUCKY_HOURS', 24, 0.0001, 8760) * 3600;
  const CHECK_S = envNum('FOUND_CHECK_SECONDS', 60, 1, 86400);
  const RESEND_S = envNum('FOUND_RESEND_SECONDS', 600, 1, 86400);
  const DEPTH = envNum('FOUND_CONFIRMATIONS', 6, 1, 1000, true);
  const KEYS_PER_MIN = envNum('FOUND_KEYS_PER_MINUTE', 10, 1, 1e6);
  // a find whose claim is still not signed after this is told to the owner (then hourly, and once it is)
  const UNSIGNED_S = envNum('FOUND_UNSIGNED_ALERT_MINUTES', 10, 1, 10080) * 60;
  // how long coins under MIN_COIN (anyone can send them, cheaply, again and again) and coins not confirmed (anyone can
  // send one with a fee too low for any block) hold the key's publication back after the claim is deep: swept while
  // they come (once confirmed), then they hold nothing
  const SMALL_HOLD_S = envNum('FOUND_SMALL_HOLD_HOURS', 6, 0, 8760) * 3600;
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const notify = o.notify || (() => {});

  db.exec(`
    CREATE TABLE IF NOT EXISTS finds (commitment TEXT PRIMARY KEY, lease TEXT UNIQUE, puzzle INTEGER, payout TEXT, created INTEGER,
      ots TEXT, receipts TEXT, relays TEXT, txids TEXT, coins TEXT, finder_sats INTEGER, status TEXT,
      spend_txid TEXT, spend_height INTEGER, spend_time INTEGER, piece_from TEXT, piece_to TEXT, key TEXT, salt TEXT, claim_hex TEXT, bumps TEXT);
  `);
  // one row per puzzle address: the first key that came for it. Keys and salts live in the vault files, not here
  db.exec(`CREATE TABLE IF NOT EXISTS vault (address TEXT PRIMARY KEY, puzzle INTEGER, key TEXT, source TEXT, payout TEXT, lease TEXT,
    commitment TEXT, ots TEXT, created INTEGER, status TEXT, claim_txid TEXT, claim_hex TEXT, sent INTEGER)`);
  // the same key later from another holder of the piece: genuine, no prize
  db.exec('CREATE TABLE IF NOT EXISTS also_found (commitment TEXT PRIMARY KEY, lease TEXT, puzzle INTEGER, payout TEXT, created INTEGER, receipt TEXT)');
  // Added columns. vault.kept: the no-address commitment of a /play or lucky key. vault.owed: { payout, at, receipt,
  // txids } for an address given too late (never the salt: it would let anyone test keys against the commitment).
  // finds.swept: the pool's own sweep of an unclaimed prize, fixed at write time so a later change of the pool's
  // payout address changes no find. finds.shares: the work part's shares [{ addr, keys, sats }] fixed when the find is
  // written (the pool goes on crediting pieces until the claim is mined: a later bump signs the same outputs; null or
  // []: no work, the searchers' part all to the finder). finds.committed: the payout form the commitment was made over, when it is not the
  // find's payout ('' for a kept key whose address came later; null: the payout). vault.held: legacy, read below
  const toPool = (f) => f.source !== 'pool' && !!o.payout && T.normAddr(f.payout) === T.normAddr(o.payout);
  const KEPT = "UPDATE vault SET kept = commitment WHERE source IN ('play', 'lucky') AND payout IS NULL"
    + ' AND commitment IS NOT NULL';
  const COMMITTED = "UPDATE finds SET committed = '' WHERE commitment IN"
    + ' (SELECT kept FROM vault WHERE kept IS NOT NULL)';
  const SHOWN = 'UPDATE finds SET shown = mined WHERE mined IS NOT NULL';
  for (const [t, c, type, backfill] of [['finds', 'receipt', 'TEXT'], ['finds', 'rest', 'TEXT'],
    ['finds', 'mined', 'INTEGER'], ['finds', 'source', 'TEXT'], ['finds', 'claim', 'TEXT'], ['finds', 'watch', 'TEXT'],
    ['vault', 'held', 'TEXT'], ['vault', 'piece', 'TEXT'], ['vault', 'kept', 'TEXT', KEPT], ['vault', 'owed', 'TEXT'],
    ['finds', 'swept', 'INTEGER'], ['finds', 'shown', 'INTEGER', SHOWN], ['vault', 'told', 'INTEGER'],
    ['vault', 'coins', 'TEXT'], ['vault', 'empties', 'INTEGER'], ['finds', 'committed', 'TEXT', COMMITTED],
    ['vault', 'alert', 'INTEGER'], ['finds', 'shares', 'TEXT'], ['vault', 'shares', 'TEXT']]) {
    if (!addColumn(db, t, c, type, backfill) || c !== 'swept') continue;
    for (const f of db.prepare('SELECT commitment, source, payout FROM finds').all()) {
      db.prepare('UPDATE finds SET swept = ? WHERE commitment = ?').run(toPool(f) ? 1 : 0, f.commitment);
    }
  }
  // legacy plaintext keys: moved into the sealed files, then wiped (secure_delete zeroes the pages, the checkpoint
  // empties the WAL that still had them)
  const plain = db.prepare('SELECT address, key, held, claim_hex FROM vault WHERE key IS NOT NULL OR held IS NOT NULL OR claim_hex IS NOT NULL').all();
  if (plain.length) {
    for (const r of plain) {
      const sec = V.get(r.address) || {}, held = r.held ? JSON.parse(r.held) : {};
      const hexes = [].concat(held.txs || [], held.rest || []).map((t) => t.hex).concat(r.claim_hex ? [r.claim_hex] : []);
      V.put(r.address, Object.assign(sec, r.key ? { key: r.key } : {}, held.salt ? { salt: held.salt } : {}, { txs: Object.assign({}, sec.txs, ...hexes.map((h) => ({ [T.parse(h).txid]: h }))) }));
    }
    db.exec('PRAGMA secure_delete = ON');
    db.prepare('UPDATE vault SET key = NULL, held = NULL, claim_hex = NULL').run();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    console.log(`finds: ${plain.length} vault key(s) moved out of the database into sealed files`);
  }
  // call before answering: a WAL commit with synchronous NORMAL doesn't wait for the disk, a full checkpoint does
  const durable = () => db.exec('PRAGMA wal_checkpoint(FULL)');

  const J = (s, d) => (s ? JSON.parse(s) : d);
  const findOf = (puzzle) => db.prepare('SELECT * FROM finds WHERE puzzle = ? ORDER BY created LIMIT 1').get(puzzle);
  const findBy = (c) => db.prepare('SELECT * FROM finds WHERE commitment = ?').get(String(c || '').toLowerCase());
  const alsoBy = (c) => db.prepare('SELECT * FROM also_found WHERE commitment = ?').get(String(c || '').toLowerCase());
  const vaultAt = (addr) => db.prepare('SELECT * FROM vault WHERE address = ?').get(addr);
  const coinId = (c) => c.txid + ':' + c.vout;
  const hex64 = (s) => /^[0-9a-f]{64}$/.test(String(s || ''));
  function set(f, v) {
    const keys = Object.keys(v), vals = keys.map((k) => (v[k] !== null && typeof v[k] === 'object' ? JSON.stringify(v[k]) : v[k]));
    db.prepare(`UPDATE finds SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE commitment = ?`).run(...vals, f.commitment);
    keys.forEach((k, i) => { f[k] = vals[i]; });
  }
  const normAddr = T.normAddr;
  // the payout form the commitment was made over (lower-cased, or as sent: older pages), or null. The form is stored
  // so the published commitment checks
  function committed(key, payout, salt, commitment) {
    const c = String(commitment || '').toLowerCase(), raw = String(payout || '').trim();
    if (!hex64(salt)) return null;
    for (const form of [normAddr(raw), raw]) if (K.commitment(key, form, salt) === c) return form;
    return null;
  }
  // a bad .ots is dropped, never the find
  function otsOf(b64, commitment) {
    if (!b64) return null;
    try {
      const bytes = Buffer.from(String(b64), 'base64');
      if (bytes.length > 16384) throw new Error('too large');
      if (K.otsRead(new Uint8Array(bytes)).digest !== commitment) throw new Error('it stamps another digest');
      return bytes.toString('base64');
    } catch (e) { console.log('finds: the .ots file sent with a find is left out: ' + e.message); return null; }
  }

  // The page sends a find first and stamps it after (keep.js): the .ots comes with the same find sent again, and is
  // kept if the find has none yet
  // f: the find's row, as the caller read it
  function laterOts(f, b64) {
    if (!b64 || !f || f.ots) return;
    const ots = otsOf(b64, f.commitment);
    if (!ots) return;
    db.prepare('UPDATE finds SET ots = ? WHERE commitment = ?').run(ots, f.commitment);
    db.prepare('UPDATE vault SET ots = ? WHERE commitment = ?').run(ots, f.commitment);
    durable();
  }

  // ---------- the outside: the node and Slipstream ----------
  function short(s, n) { return String(s == null ? '' : s).slice(0, n || 300); }
  async function relayPost(url, body) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(url, { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(body) });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch (_) { /* text */ }
      const err = j && j.error ? (j.error.message || j.error) : null;
      return { ok: r.ok && !err, status: r.status, json: !!j, said: short(err || (j && (j.result || j.txid || j.message)) || text || r.status), t: now() };
    } catch (e) { return { ok: false, status: 0, said: short(e.name === 'AbortError' ? 'no answer in 20 s' : e.message), t: now() }; } finally { clearTimeout(t); }
  }
  // A send that never reached Slipstream's judgement (no answer, 5xx, 403 from a WAF, 408, 429, a non-JSON answer):
  // it says nothing of the fee. Only a 4xx with a JSON error is a refusal; so is a record without a status
  const unreachable = (a) => !!a && a.ok === false && a.status !== undefined && (a.status === 0 || a.status >= 500 || [403, 408, 429].includes(a.status) || a.json === false);
  async function getJson(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'user-agent': UA } });
    if (!r.ok) throw new Error(url + ': ' + r.status);
    return await r.json();
  }
  function send1(hex) { return relayPost(SLIP + '/api/transactions', { tx_hex: hex }); }
  async function market() { try { return Number((await o.node('/v1/fees/recommended')).fastestFee) || 0; } catch (_) { return 0; } }
  async function slipMin() { try { return Number((await getJson(SLIP + '/api/rates')).submit_fee_rate) || 0; } catch (_) { return 0; } }
  async function rateNow() { const [m, s] = await Promise.all([market(), slipMin()]); return K.chooseRate(m, s); }
  async function coinsOf(addr) { return ((await o.node(`/address/${addr}/utxo`)) || []).map((x) => ({ txid: x.txid, vout: x.vout, value: x.value, confirmed: !x.status || x.status.confirmed !== false })); }
  const outspend = (c) => o.node(`/tx/${c.txid}/outspend/${c.vout}`);
  // a coin's outspend when its spend is in a block, else null
  const deep = (s) => (s && s.spent && s.status && s.status.confirmed ? s : null);
  async function spentDeep(c) { return deep(await outspend(c)); }
  // how deep a spend in a block is (0: no height); tip: the round's tip()
  async function depthOf(os, tip) { return os.status.block_height ? (await tip()) - os.status.block_height + 1 : 0; }

  // Every coin's amount is proven from the transaction that made it (K.outValues: the raw tx must hash to its txid)
  // before anything is signed: a legacy signature doesn't cover input amounts, so an amount understated by the node
  // would go to the miner as fee. Proven amounts are cached per tx (they never change). A mismatch refuses the
  // signing, logged every time, told to the owner once per coin
  const txOuts = new Map(); // txid -> its outputs' amounts, read from a raw tx that hashes to it
  const badCoins = new Set(); // coins the owner was told about
  async function proveCoins(f, coins) {
    for (const c of coins) {
      let values = txOuts.get(c.txid), why = null, value = null;
      if (!values) {
        // a node that doesn't answer is no mismatch: thrown, and the watch tries again
        const hex = String(await o.node(`/tx/${c.txid}/hex`, 15000)).trim().toLowerCase();
        try { values = K.outValues(hex, c.txid); txOuts.set(c.txid, values); } catch (e) { why = 'the node\'s raw transaction is not it: ' + e.message; }
      }
      if (!why) { if (c.vout >= 0 && c.vout < values.length) value = values[c.vout]; else why = 'that transaction has no output ' + c.vout; }
      if (!why && value !== c.value) why = `the node says ${c.value} sat, its transaction ${value} sat`;
      if (!why) continue;
      console.error(`finds: !!! puzzle #${f.puzzle}: a coin's amount does not check (${c.txid}:${c.vout}: ${why}): nothing signed. Check the node`);
      if (!badCoins.has(coinId(c))) {
        badCoins.add(coinId(c));
        notify(`⚠️ Puzzle #${f.puzzle}: the node gave a coin amount its own transaction does not show: the server refuses to sign until it checks. Check the node. Details on the server`);
      }
      throw Object.assign(new Error('a coin\'s amount does not check (' + why + ')'), { code: 'coin-mismatch' });
    }
  }

  // ignore dust anyone can send to the address
  const prizeCoins = (coins) => coins.filter((c) => c.value >= K.MIN_COIN);
  const spentAlready = (puzzle) => [409, { error: 'puzzle #' + puzzle + '’s prize is spent already' }];
  // a coin worth sweeping once the claim is mined: more than the fee its input costs at `rate` (a coin under MIN_COIN
  // too: once the key is published anyone could take it)
  const IN_VB = T.sweepSize(2, []) - T.sweepSize(1, []);
  const worth = (coins, rate) => coins.filter((c) => c.value > IN_VB * rate);
  // one of the puzzles' own addresses as a payout address: the share would go back into a puzzle's prize (its own: the
  // pool's sweep takes it; another's: lost). Refused as the lease refuses it
  const puzzleAddr = (a) => o.puzzleOf(a) > 0;
  const PUZZLE_PAYOUT = [422, { error: 'that is a puzzle address, not yours: give your own payout address' }];
  // null while the prize is there, else the refusal
  async function prizeOn(addr, puzzle) {
    let coins;
    try { coins = await coinsOf(addr); } catch (_) { return [503, { error: 'the puzzle’s coins cannot be read right now: send it again in a minute (the key is kept)' }]; }
    return prizeCoins(coins).length ? null : spentAlready(puzzle);
  }

  // ---------- one at a time ----------
  // Run every request and watch round for a puzzle through serial(), so none overwrites what another just wrote
  // (vault file, claim, fee bump)
  const chains = new Map();
  function serial(puzzle, fn) {
    const p = (chains.get(puzzle) || Promise.resolve()).catch(() => {}).then(() => fn());
    chains.set(puzzle, p);
    const clear = () => { if (chains.get(puzzle) === p) chains.delete(puzzle); };
    p.then(clear, clear);
    return p;
  }
  // Checking a key costs a point multiplication: one at a time, queue of QUEUE_MAX, KEYS_PER_MIN per client. A resent
  // find is known by its commitment and skips it. Keys with no lease (/solo, a dropped lease's) take at most
  // QUEUE_NO_LEASE places, so keys from many networks can't turn a lease's find away. A lease's keys take the
  // places past that only PER_LEASE at a time (its find needs one): any more count as keys with no lease, so one
  // lease can't fill them with wrong keys
  const QUEUE_MAX = 256, QUEUE_NO_LEASE = 192, PER_LEASE = 2;
  let queue = Promise.resolve(), waiting = 0;
  const byLease = new Map(); // lease id → its keys waiting on the lease's places
  // true, false, or null when the queue is full (for a key with no lease: at QUEUE_NO_LEASE); lease: the id of a
  // lease whose find is taken, else null
  function opens(key, address, lease) {
    const mine = lease != null && (byLease.get(lease) || 0) < PER_LEASE;
    if (waiting >= (mine ? QUEUE_MAX : QUEUE_NO_LEASE)) return Promise.resolve(null);
    waiting++;
    if (mine) byLease.set(lease, (byLease.get(lease) || 0) + 1);
    const p = queue.then(() => new Promise((r) => setImmediate(r))).then(() => {
      try { return S.hash160OfKey(key) === S.addressToHash160(address); } finally {
        waiting--;
        if (mine) { const n = byLease.get(lease) - 1; if (n) byLease.set(lease, n); else byLease.delete(lease); }
      }
    });
    queue = p.catch(() => {});
    return p;
  }
  const keysBy = new Map();
  // client: pool.js's keyed network hash; null for in-process calls
  function allowKey(client) {
    if (client == null) return true;
    const t = Date.now(), list = (keysBy.get(client) || []).filter((x) => t - x < 60000);
    keysBy.delete(client); // re-inserted, so map order is LRU
    if (list.length >= KEYS_PER_MIN) { keysBy.set(client, list); return false; }
    list.push(t); keysBy.set(client, list);
    if (keysBy.size > 10000) keysBy.delete(keysBy.keys().next().value);
    return true;
  }
  const TOO_MANY = [429, { error: 'too many keys from your network: send it again in a minute' }];
  const BUSY = [503, { error: 'too many keys waiting to be checked: send it again in a minute' }];
  const NOT_READ = [503, { error: 'the puzzle addresses are not read yet: send it again in a minute' }];
  const REPLAY = [409, { error: 'this piece’s find is already recorded with another commitment: refused as a replay' }];
  // the body's payout address, trimmed, or null when it is none
  function payoutOf(body) { const raw = String(body.payout || '').trim(); return raw && o.isAddress(raw) ? raw : null; }
  // null when the key opens addr, else the refusal; lease: the id of a lease whose find is taken (opens)
  async function gate(client, key, addr, wrong, lease) {
    if (!allowKey(client)) return TOO_MANY;
    const good = await opens(key, addr, lease);
    return good === null ? BUSY : good ? null : wrong;
  }
  // { key } within lo..hi, else { no: refusal }
  function parseKey(body, lo, hi, outside) {
    if (!/^0x[0-9a-f]{1,64}$/i.test(String(body.key || ''))) return { no: [400, { error: 'key: 0x and up to 64 hex digits' }] };
    const key = BigInt(body.key);
    return key < lo || key > hi ? { no: outside } : { key };
  }

  // ---------- the vault: keys written down for good ----------
  const WHY = {
    play: 'found on /play without a payout address: if the finder gives none in ' + Math.round(LUCKY_S / 3600) + ' hours, the server sweeps the prize to the pool',
    lucky: 'the home page\'s lucky key, found without a payout address: if the finder gives none in ' + Math.round(LUCKY_S / 3600) + ' hours, the server sweeps the prize to the pool',
    failed: 'a pool searcher sent the key, but its find failed a check (see the server\'s log): kept here with its piece; the finder\'s browser may still send it again',
    refused: 'a pool searcher sent the key from a piece it had given back (or whose report failed): not taken as a find, kept here with its piece; the piece is searched on by whoever holds it now',
    badcommit: 'a /play or lucky key came with a commitment that does not match it (its page is broken): not taken as a find, kept here; the finder was told 422',
    pruned: 'a pool searcher sent the key from a lease dropped long ago (given back, run out or credited more than 30 days before): not taken as a find; the finder was told to write to support',
    badpayout: 'a /play or lucky key came with a puzzle\'s own address as its payout address: not taken as a find, kept here; the finder was told 422',
    unknown: 'a key written into the vault just before a stop, its row not: found by the vault\'s files on start; how it came is not known (see the server\'s log)',
  };
  // the held rows a /play or lucky key with the same key takes over (keep): no one's find. Never a pool find's own
  // (held only on its way to its row: reconcile)
  const TAKEN_OVER = ['refused', 'failed', 'pruned', 'badcommit', 'badpayout', 'unknown'];
  // The vault file first (fsync'd), then the row. The first row per address stays; a find takes it over. Nothing is
  // ever removed. A find (v.find) writes all it is made of into the file at once (`find`, with the salt), so one cut
  // off before its row was written (a restart) is resumed from the vault (reconcile). Returns { row, created, sec }
  function keep(v) {
    const addr = o.address(v.puzzle), hex = '0x' + BigInt(v.key).toString(16);
    let sec = V.get(addr);
    const find = v.find && v.salt ? { commitment: v.commitment, salt: v.salt, payout: v.payout, source: v.source, lease: v.lease || null, piece: v.piece || null, ots: v.ots || null } : null;
    // a /play or lucky key with a payout address taken while the node could not be read (503): its salt kept, so the
    // finder's own find (its commitment) is made from the vault once the coins read (vaultTick)
    const held = !v.find && v.salt && v.payout && v.commitment ? { commitment: v.commitment, salt: v.salt, payout: v.payout } : null;
    if (!sec || sec.key !== hex || find || (held && !sec.held)) { sec = Object.assign(sec || {}, { key: hex, txs: (sec && sec.txs) || {} }, find ? { find } : {}, held ? { held } : {}); V.put(addr, sec); }
    const was = vaultAt(addr);
    // a /play or lucky key: the work shares fixed now, the moment of the find, though its find row may come only when
    // its address does (createFind takes them from here); unreadable: none here, createFind reads them then
    const playShares = () => {
      try { return o.workShares ? JSON.stringify(o.workShares(v.puzzle, null)) : null; } catch (e) { console.error(`finds: puzzle #${v.puzzle}: the work shares could not be read at the key (${e.message}): read when its find is written`); return null; }
    };
    if (!was) {
      const kept = (v.source === 'play' || v.source === 'lucky') && !v.payout && v.commitment ? v.commitment : null;
      db.prepare("INSERT INTO vault (address, puzzle, source, payout, lease, commitment, ots, created, status, piece, kept) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)")
        .run(addr, v.puzzle, v.source, v.payout || null, v.lease || null, v.commitment || null, v.ots || null, now(), v.piece ? JSON.stringify(v.piece) : null, kept);
      if (v.source === 'play' || v.source === 'lucky') db.prepare('UPDATE vault SET shares = ? WHERE address = ?').run(playShares(), addr);
      durable();
      console.log(`finds: puzzle #${v.puzzle}'s key is in the vault (${v.source})`);
      // Never a key, piece or address in Telegram. Critical for a puzzle the radar has not solved: its prize waits on
      // the owner. 'info' for a solved one (anyone holding its public key can cause it; server.js may drop it at its
      // limit), and while the address is not read yet (a first start), raised to critical once it is read and the
      // puzzle is open (vault.alert, vaultTick)
      if (WHY[v.source] && !v.find) {
        const unread = !!(o.unread && o.unread(v.puzzle));
        if (unread) db.prepare('UPDATE vault SET alert = 1 WHERE address = ?').run(addr);
        notify(`🔐 Puzzle #${v.puzzle}: a key is in the vault (${WHY[v.source]}).${unread ? ' Its address is not read from the node yet: told again as critical once it is, if the puzzle is open.' : ''} Details on the server`, unread || (o.solved && o.solved(v.puzzle)) ? 'info' : 'critical');
      }
    } else if ((v.source === 'play' || v.source === 'lucky') && !v.find && (v.commitment || v.payout) && was.status === 'held' && TAKEN_OVER.includes(was.source)) {
      // A /play or lucky key whose address has a held row of another kind (TAKEN_OVER: no one's find): the row becomes
      // this key's as if it came first (source, payout, commitment, `kept`, .ots, deadline from now), so
      // /found/address, found/check and the sweep work for it. The owner is told again
      const kept = !v.payout && v.commitment ? v.commitment : null;
      db.prepare('UPDATE vault SET source = ?, payout = ?, commitment = ?, kept = ?, ots = COALESCE(?, ots), created = ?, empties = 0 WHERE address = ?')
        .run(v.source, v.payout || null, v.commitment || null, kept, v.ots || null, now(), addr);
      db.prepare('UPDATE vault SET shares = ? WHERE address = ?').run(playShares(), addr);
      durable();
      console.log(`finds: puzzle #${v.puzzle}'s key held in the vault (${was.source}) came again as a ${v.source} key: the row is that key's now`);
      notify(`🔐 Puzzle #${v.puzzle}: the key held in the vault (${was.source}) came again: ${WHY[v.source]}. Details on the server`, o.solved && o.solved(v.puzzle) ? 'info' : 'critical');
    }
    return { row: vaultAt(addr), created: !was, sec };
  }
  // store a signed tx in the vault before it is sent anywhere; sec: the caller's copy of the file, if read already
  function keepTx(addr, t, sec) {
    sec = sec || V.get(addr);
    sec.txs = Object.assign({}, sec.txs, { [t.txid]: t.hex });
    V.put(addr, sec);
  }

  const sign = ({ puzzle, lease, commitment, payout = '', sats = 0, txids = [], received = now() }) =>
    K.receiptSign(o.receiptKey, { puzzle, lease, commitment, payout, finder_sats: sats, txids, received });

  // ---------- the claim ----------
  // share: the finder's sats in the claim (the bonus, K.finderSats, and the finder's own work share if in the top);
  // others: the other searchers' outputs (f.shares, the work part, K.workSats); pool: where the claim's rest goes;
  // rest: where later coins go. No work shares: the whole searchers' part to the finder. A swept find has no finder:
  // its bonus is the pool's, the work shares are paid all the same (all of it the pool's with none)
  const swept = (f) => !!f.swept;
  const sharesOf = (f) => J(f.shares, null) || [];
  function splitOf(f) {
    const sh = sharesOf(f), mine = sh.find((x) => !swept(f) && normAddr(x.addr) === normAddr(f.payout));
    const others = sh.filter((x) => x !== mine).map((x) => ({ address: x.addr, value: x.sats }));
    // a swept find's payout is the pool's address as it was when the find was written (all its outputs fixed then)
    if (swept(f)) return sh.length ? { share: 0, others, pool: f.payout, rest: o.payout } : { share: Infinity, others: [], pool: null, rest: o.payout };
    const share = sh.length ? K.finderSats(f.puzzle) + (mine ? mine.sats : 0) : K.searchersSats(f.puzzle);
    return { share, others, pool: o.payout || null, rest: o.payout || null };
  }
  // signed, parsed back and checked, stored in the vault; returns the row's `claim`
  async function signClaim(f, key, coins, rate, sec) {
    const use = K.spendable(prizeCoins(coins));
    if (!use.length) throw Object.assign(new Error('no coin of the prize on the address'), { code: 'no-coin' });
    await proveCoins(f, use);
    const sp = splitOf(f), t = K.build({ key, utxos: use, payout: f.payout, poolPayout: sp.pool, rate, share: sp.share, others: sp.others });
    K.checkTx(t.hex, { key, coins: Object.fromEntries(use.map((c) => [coinId(c), c.value])), outs: t.outs });
    keepTx(o.address(f.puzzle), t, sec);
    return { txid: t.txid, coins: use.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value })), total: t.total, fee: t.fee, rate: t.rate, finder: t.finder, searchers: t.searchers, pool: t.pool };
  }
  // a later or left-over coin, all to `to` less the fee; null when below dust after the fee, or no `to`
  const sweepFee = (coins, to, rate) => Math.ceil(T.sweepSize(coins.length, [{ address: to, value: 0 }]) * rate);
  function restTx(key, coins, rate, to) {
    if (!to) return null;
    const total = coins.reduce((a, c) => a + c.value, 0), fee = sweepFee(coins, to, rate);
    if (total - fee < K.DUST) return null;
    return Object.assign(T.sweep(key, coins, [{ address: to, value: total - fee }]), { total, fee, rate });
  }
  // restTx on coins proven first (proveCoins); rate: sat/vB, or a function that gives it, asked once they are
  async function restTxProven(f, key, coins, rate) {
    await proveCoins(f, coins);
    return restTx(key, coins, typeof rate === 'function' ? await rate() : rate, splitOf(f).rest);
  }
  const restWho = (f) => (splitOf(f).rest === o.payout ? 'the pool' : 'the finder');
  // the finder's satoshis in a signed claim: none in a swept find's (all of it is the pool's)
  const finderOf = (f, claim) => (swept(f) ? 0 : claim.finder);
  // what a /play or lucky finder is owed when its address came too late: the bonus, or the whole searchers' part when
  // the sweep paid no work shares (none, or a sweep from before them), as a find with none would have paid it
  // (v: the key's vault row: before the sweep, its shares fixed when the key came tell the same)
  const owedSats = (n, sw, v) => ((sw ? !sharesOf(sw).length : !!v && v.shares === '[]') ? K.searchersSats(n) : K.finderSats(n));

  // The key is in the vault already. Claim (if the coins can be read now, else the watch signs it), receipt and rows
  // are on disk before this returns; then the claim is sent. x.sec: the vault file read in this serial() turn
  const sharesTold = new Set(); // addresses whose failed read of the shares the owner was told of (once each)
  async function createFind(x) {
    const addr = o.address(x.puzzle), sec = x.sec || V.get(addr);
    Object.assign(sec, { salt: x.salt, commitment: x.commitment });
    // the work shares, fixed with the find: now (a pool find's own piece counted), or a /play or lucky key's from the
    // moment it came (keep). Never [] for a failed read (that would pay the searchers' part to the finder): the
    // error goes up, the find is not written, and the vault's key resumes it (afterKeep, reconcile)
    const vr = vaultAt(addr);
    let shares;
    if ((x.source === 'play' || x.source === 'lucky') && vr && vr.source === x.source && vr.shares) shares = JSON.parse(vr.shares);
    else {
      try { shares = o.workShares ? o.workShares(x.puzzle, x.source === 'pool' ? x.lease : null) : []; } catch (e) {
        if (!sharesTold.has(addr)) { sharesTold.add(addr); notify(`🔑 Puzzle #${x.puzzle}: a find could not read the work shares (${e.message}): not written yet, tried again from the vault. Details on the server`, 'critical'); }
        throw e;
      }
    }
    const f = { commitment: x.commitment, puzzle: x.puzzle, payout: x.payout, source: x.source, swept: x.swept || toPool(x) ? 1 : 0, shares: JSON.stringify(shares) };
    let claim = null;
    try { claim = await signClaim(f, x.key, ...(await Promise.all([coinsOf(addr), rateNow()])), sec); } catch (e) { console.log(`finds: puzzle #${x.puzzle}: no claim signed yet (${e.message}): the watch signs it`); }
    if (!claim) V.put(addr, sec);
    // a swept find (the pool's own sweep, or a payout that is the pool's address) has no finder's share: 0, not the
    // claim's whole output to the pool
    const received = now(), finder = f.swept ? 0 : claim ? claim.finder : splitOf(f).share;
    // stored, so a resent find gets the same receipt
    const receipt = sign({ puzzle: x.puzzle, lease: x.lease || x.source, commitment: x.commitment, payout: x.payout, sats: finder, txids: claim ? [claim.txid] : [], received });
    db.prepare(`INSERT INTO finds (commitment, lease, puzzle, payout, created, ots, receipts, relays, txids, coins, finder_sats, status, piece_from, piece_to, bumps, receipt, source, claim, rest, swept, committed, shares)
      VALUES (?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, 'pending', ?, ?, '[]', ?, ?, ?, '[]', ?, ?, ?)`)
      .run(x.commitment, x.lease || null, x.puzzle, x.payout, received, x.ots || null, JSON.stringify(claim ? [claim.txid] : []), JSON.stringify(claim ? claim.coins : []), finder,
        x.piece ? '0x' + x.piece.from.toString(16) : null, x.piece ? '0x' + x.piece.to.toString(16) : null, JSON.stringify(receipt), x.source, claim ? JSON.stringify(claim) : null, f.swept,
        x.committed == null || x.committed === x.payout ? null : x.committed, f.shares);
    db.prepare("UPDATE vault SET source = ?, payout = ?, lease = ?, commitment = ?, ots = ?, status = 'find' WHERE address = ?").run(x.source, x.payout, x.lease || null, x.commitment, x.ots || null, addr);
    durable();
    console.log(`finds: puzzle #${x.puzzle} found (${x.source}${x.lease ? ', lease ' + x.lease.slice(0, 8) + '…' : ''}): ${claim ? 'the claim signed, sending it through Slipstream' : 'the claim is signed once the coins can be read'}`);
    notify(x.swept
      ? `🔐 Puzzle #${x.puzzle}: nobody gave a payout address for the ${x.source === 'play' ? '/play' : 'lucky'} key's prize in ${Math.round(LUCKY_S / 3600)} hours: the server sweeps it to the pool through Slipstream`
      : `🔑 Puzzle #${x.puzzle}: a ${x.source === 'play' ? '/play' : x.source === 'lucky' ? 'lucky key' : 'pool'} find. ${claim ? 'The server sends the claim through Slipstream until it is mined' : 'The claim is NOT signed yet (the coins could not be read or checked): the watch keeps trying, and says so if it still is not in ' + Math.round(UNSIGNED_S / 60) + ' min'}. Details on the server`);
    const row = findBy(x.commitment);
    if (claim) setImmediate(() => serial(x.puzzle, () => { const r = findBy(x.commitment); return r && r.status === 'pending' && sendAll(r); }).catch((e) => console.error('finds: send', e.message)));
    return row;
  }

  // ---------- what a finder is told ----------
  const receiptOf = (f) => J(f && f.receipt, null);
  // what the finder sees: no key until published
  function view(f) {
    const v = { recorded: true, puzzle: f.puzzle, commitment: f.commitment, payout: f.payout, source: f.source || 'pool', status: f.status, created: f.created,
      receipt: receiptOf(f), finder_sats: f.finder_sats, txids: J(f.txids, []) };
    if (f.spend_txid) v.spend = { txid: f.spend_txid, height: f.spend_height, time: f.spend_time };
    if (f.key) v.published = { key: f.key, salt: f.salt };
    return v;
  }
  const alsoView = (a, receipt = J(a.receipt, null)) => ({ recorded: true, puzzle: a.puzzle, commitment: a.commitment, payout: a.payout, status: 'already_found', created: a.created, receipt, finder_sats: 0, txids: [] });
  const keptRow = (c) => (c ? db.prepare('SELECT * FROM vault WHERE kept = ?').get(c) : null);
  // a kept key's view: the find (address given in time), owed, already_found, or kept (+ swept past the deadline)
  function keptView(v, c) {
    c = c || v.kept || '';
    const mine = c && findBy(c);
    if (mine) return view(mine);
    const first = findOf(v.puzzle), sw = first && swept(first) ? first : null, ow = J(v.owed, null);
    const base = { recorded: true, puzzle: v.puzzle, commitment: c, source: v.source === 'pool' ? 'play' : v.source, created: v.created, deadline: v.created + LUCKY_S, finder_sats: owedSats(v.puzzle, sw, v) };
    if (ow) return Object.assign(base, { status: 'owed', payout: ow.payout, receipt: ow.receipt, txids: sw ? J(sw.txids, []) : ow.txids });
    if (first && !sw) {
      return Object.assign(base, { status: 'already_found', payout: null, finder_sats: 0, txids: [],
        receipt: sign({ puzzle: v.puzzle, lease: base.source, commitment: c, received: v.created }) });
    }
    return Object.assign(base, { status: 'kept', payout: null, txids: sw ? J(sw.txids, []) : [],
      receipt: sign({ puzzle: v.puzzle, lease: base.source, commitment: c, sats: base.finder_sats, received: v.created }) },
    sw || now() >= base.deadline ? { swept: !!sw } : {});
  }
  function viewOf(c) {
    const f = findBy(c);
    if (f) return view(f);
    const a = alsoBy(c);
    if (a) return alsoView(a);
    const v = keptRow(c);
    return v ? keptView(v) : null;
  }
  // The commitment is public (stamped at four OpenTimestamps calendars), so found/check tells a find only once it is
  // shown (claim in a block), and before that only to whoever proves the salt, sent sealed (seal.js: a salt in the
  // clear would let a proxy give a kept key's payout address). A kept key or an also_found key is never shown, only
  // told with the salt. The proof: the commitment made again from the vault's key (no salt is stored for a kept
  // key). Anyone else gets { hidden: true } for every commitment; a salt that does not prove it gets
  // { recorded: false }, as for an unknown commitment
  function shownAt(c) {
    const f = findBy(c);
    return !!f && visible(f);
  }
  function proves(c, salt) {
    if (!hex64(salt)) return false;
    const f = findBy(c), a = !f && alsoBy(c), v = !f && !a && keptRow(c), row = f || a || v;
    const addr = row && (v ? v.address : o.address(row.puzzle));
    if (!addr) return false;
    let sec = null;
    try { sec = V.get(addr); } catch (e) { console.error('finds: vault', e.message); return false; }
    if (!sec || !sec.key) return false;
    const key = BigInt(sec.key), raw = String(row.payout || '');
    // a kept key's commitment is over no address, also once the address was given (its find keeps that commitment)
    return [...new Set(v ? [''] : [raw, normAddr(raw), ''])].some((p) => K.commitment(key, p, salt) === c);
  }
  // A .ots that came after the find (a reload before the calendars answered): kept for the find (laterOts), or for a
  // kept key's vault row (its find, once the address is given, takes it from there), only while it has none and only
  // if it stamps the commitment; a bad one is dropped without a word. True when the find or the row has a .ots now
  function otsLater(c, b64) {
    const f = findBy(c);
    if (f) { laterOts(f, b64); return !!findBy(c).ots; }
    const v = keptRow(c);
    if (!v) return false;
    if (b64 && !v.ots) {
      const ots = otsOf(b64, c);
      if (ots) { db.prepare('UPDATE vault SET ots = ? WHERE address = ? AND ots IS NULL').run(ots, v.address); durable(); }
    }
    return !!keptRow(c).ots;
  }
  // body: { commitment } in the clear, or { commitment, salt, ots? } with proved true (it came sealed). With the salt
  // proved: a .ots sent with it is kept as above, and the answer says `ots: true` once there is one (never in the clear)
  function check(body, proved) {
    const c = String((body && body.commitment) || '').toLowerCase();
    if (!hex64(c)) return [400, { error: 'commitment: 64 hex digits' }];
    if (!proved && !shownAt(c)) return [200, { hidden: true }];
    const mine = !!proved && proves(c, String(body.salt || '').toLowerCase());
    if (proved && !shownAt(c) && !mine) return [200, { recorded: false }];
    const ots = mine && otsLater(c, body.ots ? String(body.ots) : null);
    // a kept key must answer as kept: "not recorded" makes the page send the find again
    const v = viewOf(c) || { recorded: false };
    return [200, ots ? Object.assign(v, { ots: true }) : v];
  }

  // ---------- POST /api/pool/found { lease, key, salt, payout, commitment, ots? } ----------
  async function found(body, client) {
    const k = parseKey(body, 1n, S.N - 1n, [400, { error: 'key: out of range' }]);
    if (k.no) return k.no;
    const key = k.key, l = o.leaseRow(String(body.lease || ''));
    if (!l) return pruned(body, key, client);
    const addr = o.address(l.puzzle);
    if (!addr) return [503, { error: 'the puzzle addresses are not read yet' }];
    // A key outside the lease's piece but in its puzzle's range: the GPU engine walks up to ~0.4% past a piece's end
    // (its threads' segments are whole steps). A genuine one is the lease's find like any other (anyone with the key
    // could sweep it, and /solo takes any genuine key of an open puzzle), but gives no credit; the piece the key is in
    // is never handed out again (pool.js closePiece), and its holder sending it later is a second find (also()). Once a
    // find stands, a key outside the piece and not just past its end (K.pastEnd) is 422 (record()). Not genuine: 422.
    // The cheap range check comes before the point multiplication
    const piece = o.piece(l), outside = key < piece.from || key > piece.to;
    const notHere = [422, { error: 'the key is not in this lease’s piece' }];
    if (outside && (key < 1n << BigInt(l.puzzle - 1) || key >= 1n << BigInt(l.puzzle))) return notHere;
    // a resent find: its commitment was made with the key that opened the address, so no multiplication
    const salt = String(body.salt || '').toLowerCase(), c = String(body.commitment || '').toLowerCase();
    const mine = findBy(c), known = mine || alsoBy(c);
    if (known && known.lease === l.id && committed(key, body.payout, salt, c)) { laterOts(mine, body.ots); return [200, { ok: true, already: true, find: viewOf(c) }]; }
    // a lease whose find is taken (open, run out, sent back for a redo): the whole queue (PER_LEASE keys at a time)
    const taken = l.status !== 'released' && l.status !== 'failed';
    const wrong = [422, { error: 'the key does not open puzzle #' + l.puzzle + '’s address' }];
    const no = await gate(client, key, addr, outside ? notHere : wrong, taken ? l.id : null);
    if (no) return no;
    return serial(l.puzzle, () => record(body, o.leaseRow(l.id), key, piece, notHere));
  }
  // the key is genuine (in the piece, or outside it): from here on it goes to the vault whatever else is wrong, but
  // for a key outside the piece and not just past its end once another lease's find of the puzzle stands: its holder
  // could not have met it, and the key may be public by now (also() would write a row and a receipt for anyone who
  // read it)
  async function record(body, l, key, piece, notHere) {
    const f0 = (key < piece.from || key > piece.to) && !K.pastEnd(piece.from, piece.to, key) && findOf(l.puzzle);
    if (f0 && f0.lease !== l.id) return notHere;
    const where = Object.assign({ chunk: String(l.chunk) }, l.sub != null ? { sub: l.sub } : {}, { from: '0x' + piece.from.toString(16), to: '0x' + piece.to.toString(16) });
    // a given-back or failed piece is someone else's now, or wasn't searched honestly: no find. One that ran out
    // ('expired': the finder's network dropped, its pings stopped) or went back for a redo ('redo') is taken: its
    // holder searched it, and the first find of the puzzle stands whoever holds the piece now (README)
    if (l.status === 'released' || l.status === 'failed') {
      keep({ key, puzzle: l.puzzle, source: 'refused', payout: l.addr, lease: l.id, piece: where });
      return [409, { error: 'this piece was given back (or its report failed): a find from it is not taken' }];
    }
    // why, in the log (the vault's row says only 'failed'): never the key, the address or the piece
    const fail = (code, error) => {
      console.log(`finds: puzzle #${l.puzzle}: a pool key kept as 'failed' (${code}: ${error})`);
      keep({ key, puzzle: l.puzzle, source: 'failed', payout: l.addr, lease: l.id, piece: where });
      return [code, { error }];
    };
    if (!l.addr) return fail(422, 'this piece was searched without a payout address');
    // (or the piece was searched under an address merged since into the one its credit moved to: the find is
    // committed to the address it was searched under, and pays it)
    const pay = normAddr(body.payout);
    if (pay !== normAddr(l.addr) && !(o.mergedTo && o.mergedTo(pay) === normAddr(l.addr))) return fail(422, 'the payout address is not the one this piece was searched for');
    const salt = String(body.salt || '').toLowerCase();
    if (!hex64(salt)) return fail(400, 'salt: 64 hex digits');
    const form = committed(key, body.payout, salt, body.commitment);
    if (form === null) return fail(422, 'the commitment does not match the key, the payout address and the salt');
    const commit = K.commitment(key, form, salt);
    const first = findOf(l.puzzle);
    if (first) {
      if (first.commitment === commit) return [200, { ok: true, already: true, find: view(first) }];
      if (first.lease === l.id) return REPLAY;
      return also(l, commit, form);
    }
    // the key into the vault first, then the piece closed for good: a vault write that fails (a full disk)
    // leaves the piece open, so the finder's page sends it again, or the piece goes back and is searched again; never
    // a piece closed with its key nowhere on the server
    const ots = otsOf(body.ots, commit);
    const { sec } = keep({ key, puzzle: l.puzzle, source: 'pool', payout: form, lease: l.id, commitment: commit, piece: where, ots, find: true, salt });
    const f = await afterKeep(l.puzzle, () => {
      o.close(l, key);
      return createFind({ key, salt, commitment: commit, payout: form, puzzle: l.puzzle, source: 'pool', lease: l.id,
        ots, piece, sec });
    });
    return [200, { ok: true, find: view(f) }];
  }
  // A find that fails after its key went into the vault with `find` (a write, the database): thrown on (500, the page
  // sends it again), and the next round resumes it from the vault (reconcile), as after a restart, in case the page
  // is gone. The owner told once per address
  const cutTold = new Set();
  async function afterKeep(puzzle, fn) {
    try { return await fn(); } catch (e) {
      reconciled = false; cuts++;
      console.error(`finds: !!! puzzle #${puzzle}: a find failed after its key went into the vault (${e.message}): `
        + 'resumed from the vault at the next round');
      const addr = o.address(puzzle);
      if (!cutTold.has(addr)) {
        cutTold.add(addr);
        notify(`⚠️ Puzzle #${puzzle}: a find failed after its key went into the vault: the next round resumes it from `
          + 'there. Details on the server', 'critical');
      }
      throw e;
    }
  }
  // the same key from another lease of the piece (or of the one just before it: the key just past its end, as the
  // find's own may be; record() lets no other through): the first find stands. This lease is left open, so its holder
  // learns nothing. One per lease: another commitment from it is a replay (anyone who once held the piece could
  // otherwise make a row and a notice for every salt once the key is public); the notice is 'info', one an hour
  // per puzzle
  const alsoTold = new Map(); // puzzle -> last notice
  function also(l, commit, payout) {
    if (alsoBy(commit)) return [200, { ok: true, already: true, find: viewOf(commit) }];
    if (db.prepare('SELECT 1 FROM also_found WHERE lease = ?').get(l.id)) return REPLAY;
    const received = now(), receipt = sign({ puzzle: l.puzzle, lease: l.id, commitment: commit, payout, received });
    db.prepare('INSERT INTO also_found (commitment, lease, puzzle, payout, created, receipt) VALUES (?, ?, ?, ?, ?, ?)').run(commit, l.id, l.puzzle, payout, received, JSON.stringify(receipt));
    durable();
    console.log(`finds: puzzle #${l.puzzle}'s key sent again from another lease of its piece (${l.id.slice(0, 8)}…): the first find stands`);
    if (now() - (alsoTold.get(l.puzzle) || 0) >= 3600) {
      alsoTold.set(l.puzzle, now());
      notify(`🔑 Puzzle #${l.puzzle}: the same key came from another holder of its piece; the first find stands, no prize for this one. Details on the server`, 'info');
    }
    return [200, { ok: true, already: true, find: viewOf(commit) }];
  }
  // a lease pruned after POOL_KEEP_DAYS: the key's bit length gives the puzzle; a genuine key is kept in the vault
  // unless the radar counts its puzzle solved (its settled state, never one coins read: a node's empty answer or a
  // spend in the mempool must not lose a key of an open puzzle)
  async function pruned(body, key, client) {
    const n = key.toString(2).length, addr = n <= 160 && o.address(n);
    // the addresses not read yet (a first start): no "no such lease" for good, the page sends it again
    if (!addr && n <= 160) return NOT_READ;
    if (!addr) return [404, { error: 'no such lease' }];
    const no = await gate(client, key, addr, [404, { error: 'no such lease' }]);
    if (no) return no;
    return serial(n, async () => {
      if (o.solved && o.solved(n)) return [404, { error: 'no such lease, and puzzle #' + n + '’s prize is spent already' }];
      const payout = payoutOf(body);
      keep({ key, puzzle: n, source: 'pruned', payout, lease: String(body.lease || '').slice(0, 64) });
      return [404, { error: 'no such lease (it was dropped long ago): the key is kept for the pool’s owner; write to support' }];
    });
  }

  // ---------- POST /api/pool/solo { puzzle, source: 'play' | 'lucky', key, salt?, payout?, commitment?, ots? } ----------
  // a key found outside the pool. With a payout: a find split as a pool find. Without: kept LUCKY_HOURS for
  // giveAddress, then swept to the pool (vaultTick)
  async function solo(body, client) {
    const puzzle = Number(body.puzzle), source = body.source === 'lucky' ? 'lucky' : 'play';
    if (!(puzzle >= 1 && puzzle <= 160)) return [400, { error: 'puzzle: 1 to 160' }];
    // the addresses not read yet (a first start, an empty state.json): sent again, never a refusal for good
    if (!o.address(puzzle)) return NOT_READ;
    const wrong = [422, { error: 'the key does not open puzzle #' + puzzle + '’s address' }];
    const k = parseKey(body, 1n << BigInt(puzzle - 1), (1n << BigInt(puzzle)) - 1n, wrong);
    if (k.no) return k.no;
    const key = k.key, addr = o.address(puzzle);
    const payout = payoutOf(body);
    const salt = String(body.salt || '').toLowerCase(), c = String(body.commitment || '').toLowerCase();
    if (c && !hex64(salt)) return [400, { error: 'salt: 64 hex digits' }];
    // resent (a find, or a kept key): known by its commitment, no multiplication
    const known = c && findBy(c), kv = !payout && keptRow(c);
    const again = known && known.puzzle === puzzle && committed(key, payout || '', salt, c) !== null ? {}
      : kv && kv.puzzle === puzzle && committed(key, '', salt, c) !== null ? { kept: kv.created, first: false } : null;
    // a .ots with it (keep.js sends the find again once it is stamped): the find's, or a kept key's vault row's (its
    // find, once the address is given, takes it from there), as found/check takes it
    if (again) { if (known) laterOts(known, body.ots); else otsLater(c, body.ots ? String(body.ots) : null); const find = viewOf(c); return [200, Object.assign({ ok: true, already: true }, again, { receipt: find.receipt, find })]; }
    // Only an unsolved puzzle by the radar (a prize being spent in the mempool still counts as unsolved): a solved
    // one's key is public, with no prize; nothing is kept, checked or told. Before the point multiplication
    if (o.solved && o.solved(puzzle)) return [409, { error: 'puzzle #' + puzzle + ' is solved: its key is public, there is no prize' }];
    const no = await gate(client, key, addr, wrong);
    if (no) return no;
    // From here the key is genuine and its puzzle open by the radar: it goes into the vault before any "spent" (one
    // coins read is no settled state: an empty answer, a mempool spend that may lose). Address not read yet, or no
    // prize coin on the node while the radar says open: 503, the key kept first (keep.js sends it again)
    const prize = async () => {
      if (o.unread && o.unread(puzzle)) return [503, { error: 'puzzle #' + puzzle + '’s address is not read from the node yet: send it again in a minute' }];
      const no = await prizeOn(addr, puzzle);
      if (!no || no[0] === 503 || findOf(puzzle)) return no;
      return [503, { error: 'puzzle #' + puzzle + '’s coins do not show on the node right now: send it again in a minute (the key is kept)' }];
    };
    return serial(puzzle, async () => {
      // a puzzle's own address as the payout: refused, the genuine key kept for the owner
      if (payout && puzzleAddr(payout)) { keep({ key, puzzle, source: 'badpayout', payout: null }); return PUZZLE_PAYOUT; }
      let form = payout, commitment = null;
      if (c) {
        form = committed(key, payout || '', salt, c);
        if (form === null) {
          // the key is genuine (it opened the address): kept whatever is wrong with its commitment
          keep({ key, puzzle, source: 'badcommit', payout: payout || null });
          return [422, { error: 'the commitment does not match the key, the address and the salt' }];
        }
        commitment = c;
      }
      const ots = otsOf(body.ots, commitment);
      const no = await prize();
      if (no && no[0] === 503) keep({ key, puzzle, source, payout: form, commitment, ots, salt: commitment ? salt : null });
      if (no) return no;
      const first = findOf(puzzle);
      if (first) {
        const same = commitment ? first.commitment === commitment : first.source === source && !!payout && normAddr(first.payout) === normAddr(payout);
        if (same) return [200, { ok: true, already: true, receipt: receiptOf(first), find: view(first) }];
        const receipt = sign({ puzzle, lease: source, commitment: commitment || '', payout: form || '' });
        return [200, { ok: true, already: true, receipt, find: alsoView({ puzzle, commitment, payout: form, created: receipt.body.received }, receipt) }];
      }
      if (payout) {
        // no commitment sent: made here with a server salt (published with the key, so it still checks)
        let s = salt;
        if (!commitment) { s = crypto.randomBytes(32).toString('hex'); commitment = K.commitment(key, form, s); }
        const { sec } = keep({ key, puzzle, source, payout: form, commitment, ots, find: true, salt: s });
        const f = await afterKeep(puzzle, () => createFind({ key, salt: s, commitment, payout: form, puzzle, source,
          ots, sec }));
        return [200, { ok: true, first: true, receipt: receiptOf(f), find: view(f) }];
      }
      const v = keep({ key, puzzle, source, payout: form, commitment, ots });
      const kf = keptView(v.row, commitment || v.row.commitment || '');
      return [200, { ok: true, kept: v.row.created, first: v.created, receipt: kf.receipt, find: kf }];
    });
  }

  // ---------- POST /api/pool/found/address { commitment, salt, payout } ----------
  // A kept key's payout address given later; the salt proves the finder (kept commitment = sha256(key ‖ '' ‖ salt)).
  // In time: a find with the original commitment. Too late: owed, paid by hand. Another address later: 409
  async function giveAddress(body, client) {
    const c = String((body && body.commitment) || '').toLowerCase(), salt = String((body && body.salt) || '').toLowerCase(), raw = String((body && body.payout) || '').trim();
    if (!hex64(c)) return [400, { error: 'commitment: 64 hex digits' }];
    if (!hex64(salt)) return [400, { error: 'salt: 64 hex digits' }];
    if (!o.isAddress(raw)) return [422, { error: 'payout: not a Bitcoin mainnet address' }];
    if (puzzleAddr(raw)) return PUZZLE_PAYOUT;
    const payout = normAddr(raw), v0 = keptRow(c);
    let sec = null;
    try { sec = v0 && V.get(v0.address); } catch (e) { console.error('finds: vault', e.message); }
    if (!sec || !sec.key || K.commitment(BigInt(sec.key), '', salt) !== c) {
      if (!allowKey(client)) return TOO_MANY;
      return [404, { error: 'no key is kept for this commitment and salt' }];
    }
    return serial(v0.puzzle, async () => {
      const v = vaultAt(v0.address);
      const given = findBy(c), ow = J(v.owed, null), first = findOf(v.puzzle);
      if (given || ow) {
        if ((given ? normAddr(given.payout) : ow.payout) !== payout) return [409, { error: 'another payout address was given for this key already' }];
        return [200, { ok: true, already: true, find: keptView(v) }];
      }
      if (first && !swept(first)) return [200, { ok: true, already: true, find: keptView(v) }]; // another find came first
      if (!allowKey(client)) return TOO_MANY;
      if (!first && v.status === 'spent') return spentAlready(v.puzzle); // not by the pool: it has no find
      if (!first && now() < v.created + LUCKY_S) {
        const no = await prizeOn(v.address, v.puzzle);
        if (no) return no;
        // the commitment stays the one made at the find, over no address
        const f = await createFind({ key: BigInt(sec.key), salt, commitment: c, payout, committed: '', puzzle: v.puzzle, source: v.source, ots: v.ots });
        return [200, { ok: true, find: view(f) }];
      }
      const at = now(), share = owedSats(v.puzzle, first && swept(first) ? first : null, v), txids = first ? J(first.txids, []) : [];
      const receipt = sign({ puzzle: v.puzzle, lease: v.source, commitment: c, payout, sats: share, txids, received: at });
      db.prepare('UPDATE vault SET owed = ? WHERE address = ?').run(JSON.stringify({ payout, at, receipt, txids }), v.address);
      durable();
      console.log(`finds: puzzle #${v.puzzle}: the ${v.source} key's finder gave a payout address after ${first ? 'the sweep to the pool' : 'the deadline'}: the share is owed`);
      notify(`💸 Puzzle #${v.puzzle}: the finder of the ${v.source === 'play' ? '/play' : 'lucky'} key gave a payout address after ${first ? 'its prize was swept to the pool' : 'the ' + Math.round(LUCKY_S / 3600) + ' hours'}: the finder's share (${share / 1e8} BTC) is owed, to be paid by hand. Details on the server`);
      return [200, { ok: true, find: keptView(vaultAt(v.address)) }];
    });
  }

  // ---------- the watch: spent yet? if not, send again, and in a while sign again at a higher rate ----------
  const lastSent = new Map(); // commitment -> last send; empty after a restart, so all are resent at once
  const due = (f) => now() - (lastSent.get(f.commitment) || 0) >= RESEND_S;
  // relays.slipstream: the claim's last send; relays.rest: the later sweeps' last sends (all taken or not);
  // relays.down: since when Slipstream refuses (the owner told once, and again only after it took one; at most once
  // an hour, relays.told), so a relay that is down is neither silent nor a flood
  const ALERT_GAP = 3600;
  async function sendAll(f) {
    const sec = V.get(o.address(f.puzzle)) || {}, txs = sec.txs || {}, claim = J(f.claim, null);
    lastSent.set(f.commitment, now());
    const relays = J(f.relays, {}), said = [];
    if (claim && !f.mined && txs[claim.txid]) {
      relays.slipstream = Object.assign({ txid: claim.txid }, await send1(txs[claim.txid]));
      said.push(relays.slipstream);
    }
    const rest = J(f.rest, []).filter((t) => txs[t.txid]);
    if (rest.length) {
      const a = await Promise.all(rest.map((t) => send1(txs[t.txid])));
      const bad = a.find((x) => !x.ok);
      relays.rest = { ok: !bad, status: bad ? bad.status : 200, said: bad ? bad.said : 'taken', t: now() };
      said.push(relays.rest);
    }
    if (said.length) {
      const fail = said.find((x) => !x.ok);
      if (fail) {
        console.error(`finds: puzzle #${f.puzzle}: Slipstream did not take ${fail === relays.rest ? 'a later coin\'s sweep' : 'the claim'}: ${fail.said}`);
        if (!relays.down) {
          relays.down = now();
          if (now() - (relays.told || 0) >= ALERT_GAP) {
            relays.told = now();
            notify(`⚠️ Puzzle #${f.puzzle}: Slipstream ${unreachable(fail) ? 'cannot be reached' : 'refuses the claim'} (${short(fail.said, 120).replace(/[0-9a-f]{16,}/gi, '…').replace(/<[^>]*>/g, ' ')}). The server keeps sending it${unreachable(fail) ? '; no fee bump while it cannot be reached' : ''}. Details on the server`);
          }
        }
      } else if (relays.down) {
        console.log(`finds: puzzle #${f.puzzle}: Slipstream takes it again (it refused for ${now() - relays.down} s)`);
        delete relays.down;
        // MARA's next template may predate this send: its next block doesn't count as missed
        const w = J(f.watch, {});
        if (w.height) { w.after = Math.max(w.after || 0, w.height + 1); set(f, { watch: w }); }
      }
    }
    set(f, { relays });
  }
  // the last send of the claim (or of the later sweeps) never reached Slipstream: a block of MARA's without it says
  // nothing of the fee. A refusal does (Slipstream's minimum may have risen): that one is signed again
  const offline = (f, which) => unreachable(J(f.relays, {})[which]);
  // Only a MARA block (coinbase tag) without the claim means the fee is too low; other miners can't include Slipstream
  // txs. w.height: last block looked at; blocks up to w.after don't count (MARA's template may predate the (re)sign).
  // Stored with the find, so a restart resumes
  async function maraMissed(f, w, tipNow) {
    const tip = await tipNow();
    if (!w.height) { w.height = tip; w.after = tip + 1; set(f, { watch: w }); return false; }
    // at most 12 blocks a round (w.height moves in the loop: the end is fixed before it)
    let missed = false;
    const last = Math.min(tip, w.height + 12);
    for (let n = w.height + 1; n <= last; n++) {
      try {
        const hash = String(await o.node(`/block-height/${n}`)).trim();
        const cb = (await o.node(`/block/${hash}/txs/0`))[0];
        // the full tag, not just "MARA" (another pool's text could have it)
        if (n > (w.after || 0) && /MARA Made in USA/i.test(Buffer.from((cb.vin[0] && cb.vin[0].scriptsig) || '', 'hex').toString('latin1'))) missed = true;
      } catch (_) { break; } // the rest on the next round
      w.height = n;
    }
    set(f, { watch: w });
    return missed;
  }
  // why a claim is not signed, told to the owner: by the error's code (claimkit's, signClaim's, proveCoins'); a coins
  // read that failed, or anything else, is the node
  const UNSIGNED_WHY = { 'node-down': 'the node does not answer', 'no-coin': 'the prize is gone', 'coin-mismatch': 'a coin amount does not check',
    'rate-above-top': 'the fee rate asked is above our top rate', 'fee-cap': 'the fee would pass the 0.3% cap' };
  async function watch(commitment) {
    const f = findBy(commitment);
    if (!f || f.status !== 'pending') return;
    const addr = o.address(f.puzzle);
    if (!addr) return; // the addresses are not read yet (just started)
    const sec = V.get(addr);
    if (!sec || !sec.key) { console.error(`finds: puzzle #${f.puzzle}'s find has no sealed key in the vault`); return; }
    const key = BigInt(sec.key), w = J(f.watch, {});
    let tipP = null; // the chain's tip, asked once a round
    const tip = () => (tipP = tipP || Promise.resolve().then(() => o.node('/blocks/tip/height')).then(Number));
    let claim = J(f.claim, null);
    if (!claim) {
      // The coins could not be read or checked at the find: signed now. Still unsigned after UNSIGNED_S: the owner is
      // told the reason's kind (no coin, address or key), hourly, and once signed. The prize gone meanwhile:
      // prizeGone
      let coins = null;
      try {
        coins = await coinsOf(addr);
        const prize = prizeCoins(coins);
        if (prize.length) w.coins = K.spendable(prize).map((c) => ({ txid: c.txid, vout: c.vout, value: c.value }));
        claim = await signClaim(f, key, coins, await rateNow(), sec);
      } catch (e) {
        const code = coins ? e.code : 'node-down', why = UNSIGNED_WHY[code] || UNSIGNED_WHY['node-down'];
        console.error(`finds: puzzle #${f.puzzle}: still no claim (${e.message})`);
        if (code === 'no-coin') return prizeGone(f, w, sec, tip);
        if (now() - f.created >= UNSIGNED_S && now() - (w.unsignedTold || 0) >= ALERT_GAP) {
          w.unsignedTold = now(); set(f, { watch: w });
          notify(`⚠️ Puzzle #${f.puzzle}: the claim is still NOT signed, ${Math.round((now() - f.created) / 60)} min after the find: ${why}. The watch keeps trying. Details on the server`);
        } else set(f, { watch: w });
        return;
      }
      if (w.unsignedTold) {
        notify(`🔑 Puzzle #${f.puzzle}: the claim is signed now, ${Math.round((now() - f.created) / 60)} min after the find, and on its way through Slipstream`);
        delete w.unsignedTold;
      }
      set(f, { claim, coins: claim.coins, finder_sats: finderOf(f, claim), txids: J(f.txids, []).concat([claim.txid]), watch: w });
      console.log(`finds: puzzle #${f.puzzle}: the claim signed, sending it through Slipstream`);
      return sendAll(f);
    }
    // A signed transaction missing from the vault file (read from its .prev: vault.js): signed again on the same coins
    // at the same rate (the same transaction: RFC 6979), else sendAll would send nothing until a fee bump. Told once
    if (!f.mined || J(f.rest, []).length) {
      const txs = sec.txs || {}, lostClaim = !f.mined && !txs[claim.txid], lostRest = J(f.rest, []).filter((t) => !txs[t.txid]);
      if (lostClaim || lostRest.length) {
        console.error(`finds: !!! puzzle #${f.puzzle}: ${lostClaim ? 'the claim' : ''}${lostClaim && lostRest.length ? ' and ' : ''}${lostRest.length ? lostRest.length + ' later sweep(s)' : ''} not in the vault file: signed again`);
        if (!w.lostTold) { w.lostTold = now(); set(f, { watch: w }); notify(`⚠️ Puzzle #${f.puzzle}: a signed transaction of the find was not in its vault file (read from its .prev): signed again and sent. Details on the server`, 'critical'); }
        try {
          if (lostClaim) {
            const n = await signClaim(f, key, claim.coins, claim.rate, sec);
            if (n.txid !== claim.txid) { set(f, { claim: n, coins: n.coins, finder_sats: finderOf(f, n), txids: J(f.txids, []).concat([n.txid]) }); claim = n; }
          }
          const rest = J(f.rest, []);
          for (const t of rest.filter((x) => !txs[x.txid])) {
            const n = await restTxProven(f, key, t.coins, t.rate);
            if (!n) continue;
            keepTx(o.address(f.puzzle), n, sec);
            if (n.txid !== t.txid) { Object.assign(t, { txid: n.txid, fee: n.fee }); set(f, { rest, txids: J(f.txids, []).concat([n.txid]) }); }
          }
        } catch (e) { console.error(`finds: puzzle #${f.puzzle}: not signed again yet (${e.message}): the next round`); return; }
        lastSent.delete(f.commitment);
        await sendAll(f);
      }
    }
    // A claim of several coins one of which someone else spent (the key leaked: a race): it can never be mined. Signed
    // again at once on the coins left at the top rate, the owner told once
    let out0 = null; // coin 0's outspend, if read here
    if (!f.mined && claim.coins.length > 1) {
      const ours = new Set(J(f.txids, []));
      const outs = await Promise.all(claim.coins.map((c) => outspend(c).catch(() => null)));
      out0 = outs[0];
      const lost = claim.coins.filter((c, i) => outs[i] && outs[i].spent && !ours.has(outs[i].txid));
      const left = claim.coins.filter((c, i) => outs[i] && !outs[i].spent);
      if (lost.length && left.length) {
        console.error(`finds: !!! puzzle #${f.puzzle}: ${lost.length} of the claim's coins spent by another transaction: signing it again on the ${left.length} left at the top rate`);
        if (!w.raced) { w.raced = now(); set(f, { watch: w }); notify(`⚠️ Puzzle #${f.puzzle}: someone else spent ${lost.length} of the claim's ${claim.coins.length} coins (the key has leaked). The server signs the claim again on the coins left at the top fee rate and sends it. Details on the server`); }
        if (await resign(f, key, left, w, topRate(f, left), 'some of its coins were spent by another transaction', { raced: true })) {
          lastSent.delete(f.commitment);
          return sendAll(f);
        }
      }
    }
    // coin 0's outspend read above when there is one (a failed read is asked again)
    const os = out0 ? deep(out0) : await spentDeep(claim.coins[0]);
    if (os) {
      // mined: the find is public from now on (shown, never taken back: visible), and the pool moves on (pool.js
      // target). w.spend: the spend seen, so one replaced in a reorganisation is told too
      const ours = J(f.txids, []).includes(os.txid), other = !!w.spend && w.spend !== os.txid;
      if (!f.mined || w.spend !== os.txid) {
        w.spend = os.txid;
        set(f, { mined: f.mined || now(), shown: f.shown || now(), watch: w });
        if (!ours) notify(`⚠️ Puzzle #${f.puzzle}: the prize was spent by a transaction that is not the pool's claim. Details on the server`);
        else if (other) console.log(`finds: puzzle #${f.puzzle}: another of the claim's signings is in a block now`);
      }
      // Don't sweep other coins before the claim is mined: another tx signed with the key could be mined first and
      // show the public key while the prize is still there
      await sweepRest(f, key, claim, w);
      if (J(f.rest, []).length && (await maraMissed(f, w, tip))) await bumpRest(f, key, w);
      const depth = await depthOf(os, tip);
      const waitMore = async () => { if (J(f.rest, []).length && due(f)) await sendAll(f); };
      if (depth < DEPTH) return waitMore(); // mined, not deep enough yet
      // coins under MIN_COIN (the later sweeps' too) and unconfirmed ones hold the key back only SMALL_HOLD_S from the
      // claim's depth
      if (!w.deep) { w.deep = now(); set(f, { watch: w }); }
      const small = now() - w.deep < SMALL_HOLD_S;
      const others = claim.coins.slice(1).concat(...J(f.rest, []).map((t) => t.coins)).filter((c) => small || c.value >= K.MIN_COIN);
      if ((await Promise.all(others.map(spentDeep))).some((s) => !s)) return waitMore(); // a coin not spent yet
      // never publish while a confirmed coin worth sweeping is left: the key would hand it to anyone
      if (await prizeLeft(f, small, w)) return;
      if (!small) {
        console.log(`finds: puzzle #${f.puzzle}: coins under ${K.MIN_COIN} sat or not confirmed no longer hold the key `
          + `back (${Math.round(SMALL_HOLD_S / 3600)} h after the claim was deep)`);
      }
      return publish(f, os, sec, ours);
    }
    if (f.mined) {
      // The claim's block is gone (a reorganisation shallower than DEPTH) and its signature has shown the public key:
      // anyone may outbid it. Signed again at once at topRate and sent, the owner told. The find stays shown and the
      // pool stays moved on
      console.error(`finds: !!! puzzle #${f.puzzle}: the block with the claim is no longer in the chain (a reorganisation): signing it again at the top rate and sending it`);
      delete w.spend;
      const t = await tip();
      if (w.height > t) w.height = t; // a shorter chain for now: its blocks are looked at again as they come
      set(f, { mined: null, watch: w });
      notify(`⚠️ Puzzle #${f.puzzle}: the block with the claim is gone (a reorganisation) and the key is public. The server signs the claim again at the top fee rate and sends it through Slipstream. Details on the server`);
      lastSent.delete(f.commitment);
      const top = topRate(f, claim.coins);
      if (top > claim.rate) await resign(f, key, claim.coins, w, top, 'after the reorganisation');
      return sendAll(f);
    }
    // Slipstream refused the claim (a 4xx with an error in JSON) and asks for more than it pays: signed again at once
    // at its minimum, or at the most the claim can pay. Asking more than that: the owner told once, and the claim
    // sent only every FOUND_RESEND_SECONDS, not every round
    const last = J(f.relays, {}).slipstream;
    if (last && last.ok === false && !unreachable(last) && last.txid === claim.txid) {
      const s = Math.ceil(await slipMin());
      if (s > claim.rate) {
        const top = topRate(f, claim.coins), rate = Math.min(top, s);
        const signed = rate > claim.rate && (await resign(f, key, claim.coins, w, rate, 'Slipstream refused it and asks for ' + s + ' sat/vB'));
        if (s > top && !w.capTold) {
          w.capTold = now(); set(f, { watch: w });
          notify(`⚠️ Puzzle #${f.puzzle}: Slipstream asks ${s} sat/vB for the claim, more than it can pay (${top} sat/vB: the top rate or the 0.3% fee cap). The server keeps sending it at ${Math.max(rate, claim.rate)}. Details on the server`);
        }
        if (signed || due(f)) return sendAll(f);
        return;
      }
    }
    if (await maraMissed(f, w, tip)) return bump(f, key, claim, w);
    if (due(f)) return sendAll(f);
  }
  // The highest rate a claim on these coins can pay: MAX_RATE, or what keeps the fee within the 0.3% cap (K.maxRate:
  // as build() sizes it)
  function topRate(f, coins) {
    const sp = splitOf(f);
    return K.maxRate(K.spendable(prizeCoins(coins)), sp.share, f.payout, sp.pool, sp.others);
  }
  // the prize is gone before any claim was signed: the coins last seen tell by whom; `taken` (the key published, as
  // after any foreign spend) once that is deep. Told once
  async function prizeGone(f, w, sec, tip) {
    const os = w.coins && w.coins.length ? await spentDeep(w.coins[0]) : null;
    if (!w.goneTold) {
      w.goneTold = now(); set(f, { watch: w });
      notify(`⚠️ Puzzle #${f.puzzle}: the prize was spent by someone else before the claim was signed (the key has leaked): no claim. Details on the server`);
    }
    if (!os) return; // not in a block yet, or no coin seen: looked at again next round
    if ((await depthOf(os, tip)) < DEPTH) return;
    set(f, { mined: f.mined || now(), shown: f.shown || now() });
    return publish(f, os, sec, false);
  }
  // the claim signed again at `rate` on `coins` (the claim's, or those left after a race; the finder's output stays,
  // the pool pays the fee); tag: added to its bump ({ raced: true }). True if signed
  async function resign(f, key, coins, w, rate, why, tag) {
    let n;
    try { n = await signClaim(f, key, coins, rate); } catch (e) { console.error(`finds: puzzle #${f.puzzle}: not signed again at ${rate} sat/vB: ${e.message}`); return false; }
    w.after = (w.height || 0) + 1; // the next block may be built without it
    set(f, { claim: n, coins: n.coins, finder_sats: finderOf(f, n), watch: w, txids: J(f.txids, []).concat([n.txid]), bumps: J(f.bumps, []).concat([Object.assign({ t: now(), rate, txids: [n.txid] }, tag)]) });
    console.log(`finds: puzzle #${f.puzzle}: ${why}: signed again at ${rate} sat/vB`);
    return true;
  }
  // re-sign at max(1.5x, market, Slipstream minimum), at most topRate. Not while Slipstream cannot be reached: a MARA
  // block without a claim it never got says nothing of the fee
  async function bump(f, key, claim, w) {
    if (offline(f, 'slipstream')) { console.log(`finds: puzzle #${f.puzzle}: MARA mined a block without the claim, but Slipstream could not be reached: no fee bump, sent again`); return sendAll(f); }
    const [m, s] = await Promise.all([market(), slipMin()]);
    const rate = Math.min(topRate(f, claim.coins), Math.max(Math.ceil(claim.rate * 1.5), Math.ceil(s), Math.ceil(m)));
    if (rate <= claim.rate) return sendAll(f); // at the cap already: the same one again
    await resign(f, key, claim.coins, w, rate, 'MARA mined a block without the claim');
    return sendAll(f);
  }
  async function sweepRest(f, key, claim, w) {
    const rest = J(f.rest, []), taken = new Set(claim.coins.concat(...rest.map((t) => t.coins)).map(coinId));
    // every confirmed coin worth more than its input's fee, not only the prize's (>= MIN_COIN): the key is published
    // after this, and anyone could take what is left. K.spendable: the large ones first, at most 20
    const left = (await coinsOf(o.address(f.puzzle))).filter((c) => c.confirmed && !taken.has(coinId(c)));
    if (!left.length) return;
    const rate = await rateNow(), use = K.spendable(worth(left, rate));
    if (!use.length) return; // only coins the fee would eat: they never hold the key back (prizeLeft)
    const t = await restTxProven(f, key, use, rate);
    if (!t) { console.log(`finds: puzzle #${f.puzzle}: a later coin too small to sweep at today's rate: left (it does not hold the key back)`); return; }
    keepTx(o.address(f.puzzle), t);
    w.after = (w.height || 0) + 1;
    set(f, { rest: rest.concat([{ txid: t.txid, coins: use.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value })), total: t.total, fee: t.fee, rate: t.rate }]), txids: J(f.txids, []).concat([t.txid]), watch: w });
    const a = await send1(t.hex);
    console.log(`finds: puzzle #${f.puzzle}: ${use.length} more coin(s) of the prize (${t.total} sat) swept to ${restWho(f)}: Slipstream ${a.ok ? 'took it' : 'said ' + a.said}`);
    // small ones (under MIN_COIN: anyone can send them, a notice each would be anyone's to cause) only in the log
    if (t.total >= K.MIN_COIN) notify(`🔑 Puzzle #${f.puzzle}: a later coin of the prize (${t.total} sat) swept to ${restWho(f)} through Slipstream (${t.txid})`);
  }
  // same as bump for the later sweeps: same coins, so the new one replaces the old
  async function bumpRest(f, key, w) {
    if (offline(f, 'rest')) return; // never reached Slipstream: no higher fee for it (sent again by the watch)
    const m = await market(), rest = J(f.rest, []), add = [];
    for (const t of rest) {
      if (await spentDeep(t.coins[0])) continue; // mined already
      const rate = Math.min(K.MAX_RATE, Math.max(Math.ceil((t.rate || 1) * 1.5), Math.ceil(m)));
      const n = rate > t.rate && (await restTxProven(f, key, t.coins, rate));
      if (!n) continue; // at the cap, or the fee would eat it: the one before stays
      keepTx(o.address(f.puzzle), n);
      Object.assign(t, { txid: n.txid, fee: n.fee, rate });
      add.push(n.txid);
      console.log(`finds: puzzle #${f.puzzle}: MARA mined a block without a later coin's sweep, signed again at ${rate} sat/vB`);
    }
    if (!add.length) return;
    w.after = w.height + 1;
    set(f, { rest, txids: J(f.txids, []).concat(add), watch: w });
    await sendAll(f);
  }
  // True while a coin worth sweeping is on the address. Anyone can send a coin with a fee too low for any block, again
  // and again: unconfirmed, one under MIN_COIN holds nothing and a larger one holds only while `small` (SMALL_HOLD_S
  // after the claim is deep; the owner told once that it holds, once that the key went out past it). Confirmed, one
  // under MIN_COIN holds only while `small`; a larger one always (sweepRest takes it)
  async function prizeLeft(f, small, w) {
    const all = await coinsOf(o.address(f.puzzle));
    if (!all.length) return false;
    let rate = K.MAX_RATE;
    try { rate = await rateNow(); } catch (_) { /* the dearest */ }
    // any coin worth more than its input's fee, as sweepRest takes them (one not confirmed yet: swept once it is)
    const big = (c) => c.value >= K.MIN_COIN, cands = worth(all, rate);
    const left = cands.filter((c) => (c.confirmed ? big(c) || small : small && big(c)));
    const waiting = cands.filter((c) => !c.confirmed && big(c)), sats = waiting.reduce((a, c) => a + c.value, 0);
    const hours = Math.round(SMALL_HOLD_S / 3600);
    const past = () => {
      if (small || !waiting.length || w.unconfPast) return;
      w.unconfPast = now(); set(f, { watch: w });
      console.error(`finds: puzzle #${f.puzzle}: the key is published past ${waiting.length} coin(s) not confirmed `
        + `(${sats} sat)`);
      notify(`⚠️ Puzzle #${f.puzzle}: the key is published past a coin of ${sats} sat that is still not confirmed, `
        + `${hours} h after the claim was deep: once it confirms anyone may take it. Details on the server`);
    };
    if (!left.length) { past(); return false; }
    const to = splitOf(f).rest, total = left.reduce((a, c) => a + c.value, 0), fee = to ? sweepFee(left, to, rate) : 0;
    if (!to || total - fee < K.DUST) {
      console.log(`finds: puzzle #${f.puzzle}: ${total} sat left on the address, too little to sweep: the key is `
        + 'published all the same');
      past();
      return false;
    }
    console.log(`finds: puzzle #${f.puzzle}: a coin of the prize is still on the address, the key is not published yet`);
    // told only while unconfirmed coins hold within their bound, not while a confirmed one holds past it
    if (small && waiting.length && !w.unconfHeld) {
      w.unconfHeld = now(); set(f, { watch: w });
      notify(`⏳ Puzzle #${f.puzzle}: a coin of ${sats} sat, not confirmed, holds the key's publication back: swept if `
        + `it confirms, else the key is published ${hours} h after the claim was deep. Details on the server`);
    }
    return true;
  }
  async function publish(f, os, sec, ours) {
    let hex = (sec.txs || {})[os.txid] || null;
    if (!hex) { try { hex = String(await o.node(`/tx/${os.txid}/hex`)).trim(); } catch (_) { /* later, by hand */ } }
    // the find's own salt: the one kept with its commitment (sec.salt, written by createFind, may be missing from a
    // file read from its .prev, sec.find's not: keep() writes it first)
    const salt = [sec, sec.find, sec.held].filter((x) => x && hex64(x.salt) && x.commitment === f.commitment).map((x) => x.salt)[0] || sec.salt || (sec.find && sec.find.salt) || null;
    set(f, { status: ours ? 'claimed' : 'taken', spend_txid: os.txid, spend_height: os.status.block_height || null, spend_time: os.status.block_time || null, claim_hex: hex, key: sec.key, salt });
    db.prepare("UPDATE vault SET status = 'published' WHERE address = ?").run(o.address(f.puzzle));
    durable();
    lastSent.delete(f.commitment);
    console.log(`finds: puzzle #${f.puzzle}'s coins are spent in ${os.txid} (${ours ? 'our claim' : 'NOT one of ours'}): the key is published`);
  }

  // a held vault key: marked spent, or a /play or lucky prize unclaimed after LUCKY_S becomes the pool's own find
  // A held key's prize is spent only when a coin seen before is spent in a block, or after EMPTY_READS empty reads in a
  // row (a node that answers [] once must not end it); told once
  const EMPTY_READS = 5;
  async function vaultTick(address) {
    const v = vaultAt(address);
    if (!v || v.status !== 'held') return;
    // a key kept while its address was not read (told as info): its address read now, the puzzle open, it is told as
    // critical; a solved one's (a public key) is not, nor its empty address (alert 0)
    if (v.alert === 1 && !(o.unread && o.unread(v.puzzle))) {
      const open = !(o.solved && o.solved(v.puzzle));
      db.prepare('UPDATE vault SET alert = ? WHERE address = ?').run(open ? null : 0, v.address);
      if (open && !findOf(v.puzzle)) notify(`🔐 Puzzle #${v.puzzle}: a key is in the vault (${WHY[v.source] || v.source}). Its address is read now and the puzzle is open. Details on the server`, 'critical');
    }
    const coins = prizeCoins(await coinsOf(v.address));
    if (!coins.length) {
      const seen = J(v.coins, []), os = seen.length ? await outspend(seen[0]) : null, gone = deep(os), n = (v.empties || 0) + 1;
      // the coin seen before is unspent by its own outspend: the empty list is the node's error; the count restarts
      if (os && os.spent === false) { if (v.empties) db.prepare('UPDATE vault SET empties = 0 WHERE address = ?').run(v.address); return; }
      // empty reads count only once the address is read and the radar no longer counts the puzzle open: only its
      // settled state ends a key's prize
      if (!gone && o.unread && o.unread(v.puzzle)) return;
      if (!gone && o.solved && !o.solved(v.puzzle)) return;
      if (!gone && n < EMPTY_READS) { db.prepare('UPDATE vault SET empties = ? WHERE address = ?').run(n, v.address); return; }
      db.prepare("UPDATE vault SET status = 'spent' WHERE address = ?").run(v.address);
      console.log(`finds: puzzle #${v.puzzle}'s vault key: its prize is spent (${gone ? 'in a block' : n + ' empty reads in a row'})`);
      notify(`🔐 Puzzle #${v.puzzle}: the prize of a key held in the vault (${v.source}) is spent${gone ? '' : ' (the node has listed no coin ' + n + ' times in a row)'}. Details on the server`, vaultAt(v.address).alert != null ? 'info' : 'critical');
      return;
    }
    const seen = JSON.stringify(coins.slice(0, 20).map((c) => ({ txid: c.txid, vout: c.vout })));
    if (seen !== v.coins || v.empties !== 0) db.prepare('UPDATE vault SET coins = ?, empties = 0 WHERE address = ?').run(seen, v.address);
    if ((v.source !== 'lucky' && v.source !== 'play') || !o.payout || findOf(v.puzzle)) return;
    const sec = V.get(v.address);
    if (!sec || !sec.key) { console.error(`finds: puzzle #${v.puzzle}'s vault row has no sealed key`); return; }
    const key = BigInt(sec.key);
    // a finder's payout address came with it (taken while the node could not be read): the finder's find, at once,
    // with its commitment when its salt is kept (else one made here, as /solo does without a commitment)
    if (v.payout) {
      const h = sec.held && sec.held.payout === v.payout && hex64(sec.held.salt) && K.commitment(key, v.payout, sec.held.salt) === v.commitment ? sec.held : null;
      const salt = h ? h.salt : crypto.randomBytes(32).toString('hex');
      console.log(`finds: puzzle #${v.puzzle}: a ${v.source} key held with the finder's payout address: its find made now`);
      await createFind({ key, salt, commitment: h ? h.commitment : K.commitment(key, v.payout, salt), payout: v.payout, puzzle: v.puzzle, source: v.source, ots: v.ots, sec });
      return;
    }
    if (now() - v.created < LUCKY_S) return;
    const salt = crypto.randomBytes(32).toString('hex');
    await createFind({ key, salt, commitment: K.commitment(key, o.payout, salt), payout: o.payout, puzzle: v.puzzle, source: v.source, swept: true, sec });
  }

  // The piece of a pool find cut off before it was written is closed for good first, whatever its lease is by now: it
  // may have run out meanwhile (sweep; after a restart the expiry is waited out), been sent back or given back to
  // `retry`/`subretry`, and the piece holding the key must not go to anyone else before the claim is mined. Read from
  // the vault files, not the rows: a file whose row was never written (a stop between them), and one whose row is of
  // another kind (the same key kept before as failed or refused: keep() leaves the first row) count too. Before the
  // addresses are read (the lease row names the puzzle) and whether the find can be resumed or not (another find
  // standing, a salt missing): the key in the file checks against its commitment, so it is the one that was found.
  // Sync (pool.js calls it at a start, before the first sweep) and again at each reconcile. A lease another searcher
  // holds of the piece now is left as is (closePiece). False if a file could not be looked at (the next round again; not
  // one that does not open)
  function closeCut() {
    let all = true;
    for (const addr of V.list ? V.list() : []) {
      try {
        const row = vaultAt(addr);
        if (row && row.status !== 'held') continue; // its find written: its lease closed before it (record)
        // a file that does not open (nor its .prev) is told by the vault and left, as reconcile leaves it: not tried
        // again every round
        let sec = null;
        try { sec = V.get(addr); } catch (e) { console.error('finds: ' + e.message); continue; }
        const x = sec && sec.find;
        if (!x || x.source !== 'pool' || !x.lease || !sec.key || !hex64(x.salt) || !hex64(x.commitment) || findBy(x.commitment)) continue;
        const key = BigInt(sec.key);
        if (K.commitment(key, x.payout, x.salt) !== x.commitment) continue;
        const lr = o.leaseRow(x.lease);
        if (!lr || lr.status === 'found') continue;
        console.error(`finds: !!! puzzle #${lr.puzzle}: the piece of a find cut off closed (its lease ${lr.status}${row ? '' : ', its vault row not written'})`);
        o.close(lr, key);
      } catch (e) { all = false; console.error('finds: closeCut', e.message); }
    }
    return all;
  }

  // On the first round, and the round after a find failed past the vault (afterKeep): the vault against the finds. A
  // find is written in steps (vault file, claim, row); a restart or an error between them leaves a key without its
  // find, its finder's browser maybe gone. Resumed from the file (keep's `find`), the owner told either way; one that
  // can't be resumed is told once (vault.told). A row whose find is written but not its status is put right. True
  // once every row was looked at (else again next round)
  async function reconcile() {
    let all = true;
    try { if (!closeCut()) all = false; } catch (e) { all = false; console.error('finds: closeCut', e.message); }
    // A vault file without its row (a stop between the file and the row; keep() writes the file first): a row made for
    // it, so the loop below resumes it (a find: `find` in the file) or holds it (anything else: 'unknown', the owner
    // told). A file not of a puzzle's address is left alone; the addresses not read yet: the next round
    const rows = new Set(db.prepare('SELECT address FROM vault').all().map((r) => r.address));
    for (const addr of V.list ? V.list() : []) {
      if (rows.has(addr)) continue;
      if (!o.address(1)) { all = false; break; }
      const n = o.puzzleOf(addr);
      if (!n) continue;
      let sec = null;
      try { sec = V.get(addr); } catch (e) { console.error('finds: ' + e.message); continue; }
      if (!sec || !sec.key) continue;
      const x = sec.find, h = sec.held;
      db.prepare("INSERT INTO vault (address, puzzle, source, payout, lease, commitment, ots, created, status, piece) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?)")
        .run(addr, n, x ? x.source : 'unknown', x ? x.payout : h ? h.payout : null, x ? x.lease : null, x ? x.commitment : h ? h.commitment : null, x ? x.ots : null, now(), x && x.piece ? JSON.stringify(x.piece) : null);
      durable();
      console.error(`finds: !!! puzzle #${n}: a vault file without its row (a stop between them): the row made now${x ? ', its find resumed below' : ''}`);
      if (!x) notify(`🔐 Puzzle #${n}: a key is in the vault (${WHY.unknown}). Details on the server`, o.solved && o.solved(n) ? 'info' : 'critical');
    }
    db.prepare("UPDATE vault SET status = 'find' WHERE status = 'held' AND commitment IS NOT NULL AND EXISTS (SELECT 1 FROM finds f WHERE f.commitment = vault.commitment)").run();
    for (const v0 of db.prepare("SELECT address, puzzle FROM vault WHERE status = 'held' AND told IS NULL").all()) {
      if (!o.address(v0.puzzle)) { all = false; continue; } // the addresses are not read yet: the next round
      await serial(v0.puzzle, async () => {
        const v = vaultAt(v0.address);
        if (!v || v.status !== 'held') return;
        let sec = null;
        try { sec = V.get(v.address); } catch (e) { console.error('finds: ' + e.message); return; }
        const x = sec && sec.find;
        // a pool key is held only on its way to a find: one from before `find` was written can't be resumed
        const lost = !x && v.source === 'pool' && v.commitment && !findBy(v.commitment);
        if (!lost && (!x || !sec.key || findBy(x.commitment))) return; // not a find (kept, refused, …), or written after all
        const key = sec && sec.key ? BigInt(sec.key) : 0n, first = findOf(v.puzzle);
        const fits = !lost && hex64(x.salt) && hex64(x.commitment) && K.commitment(key, x.payout, x.salt) === x.commitment;
        if (first || !fits) {
          const why = first ? 'another find stands' : lost ? 'its salt is not in the vault' : 'its vault file does not check';
          console.error(`finds: !!! puzzle #${v.puzzle}: a find was cut off before it was written (${why}): not resumed, see the vault`);
          db.prepare('UPDATE vault SET told = ? WHERE address = ?').run(now(), v.address);
          notify(`⚠️ Puzzle #${v.puzzle}: a find was cut off (a restart, an error) and cannot be resumed (${why}). `
            + 'The key is in the vault. Details on the server');
          return;
        }
        const piece = x.piece && x.piece.from ? { from: BigInt(x.piece.from), to: BigInt(x.piece.to) } : null;
        const lr = x.lease && o.leaseRow(x.lease);
        if (lr && lr.status !== 'found') o.close(lr, key);
        console.error(`finds: !!! puzzle #${v.puzzle}: a find cut off (a restart, an error) before it was written: `
          + 'resumed from the vault');
        await createFind({ key, salt: x.salt, commitment: x.commitment, payout: x.payout, puzzle: v.puzzle, source: x.source, lease: x.lease, ots: x.ots, piece, sec });
        notify(`⚠️ Puzzle #${v.puzzle}: a find cut off (a restart, an error) was resumed from the vault: its claim is `
          + 'on its way. Details on the server');
      }).catch((e) => { all = false; console.error('finds: reconcile', e.message); });
    }
    return all;
  }
  // A stop (server.js): new finds are turned away (503: a page sends again), and those under way, from the sealed body
  // read to the sealed answer sent (inFlight: a key still in gate() is in no serial() chain yet), and the rounds
  // (serial) are waited for, at most ms. True when all are done
  let stopping = false, inFlight = 0;
  async function drain(ms) {
    stopping = true;
    const end = Date.now() + ms;
    while ((chains.size || inFlight) && Date.now() < end) {
      let t;
      // a timer always (an empty allSettled resolves at once: the loop would never let I/O run)
      const tick50 = new Promise((r) => { t = setTimeout(r, Math.max(1, Math.min(50, end - Date.now()))); });
      await (chains.size ? Promise.race([Promise.allSettled([...chains.values()]), tick50]) : tick50);
      clearTimeout(t);
    }
    return chains.size === 0 && inFlight === 0;
  }

  // cuts: finds failed past the vault (afterKeep); one during a reconcile makes it run again
  let ticking = false, reconciled = false, cuts = 0;
  async function tick() {
    if (ticking || stopping) return; // a stop: no new round (the database closes)
    ticking = true;
    try {
      if (!reconciled) {
        const c = cuts;
        const all = await reconcile().catch((e) => { console.error('finds: reconcile', e.message); return false; });
        reconciled = all && c === cuts;
      }
      for (const f of db.prepare("SELECT commitment, puzzle FROM finds WHERE status = 'pending'").all()) {
        if (stopping) break;
        await serial(f.puzzle, () => watch(f.commitment)).catch((e) => console.error('finds: watch', e.message));
      }
      for (const v of db.prepare("SELECT address, puzzle FROM vault WHERE status = 'held'").all()) {
        if (stopping) break;
        await serial(v.puzzle, () => vaultTick(v.address)).catch((e) => console.error('finds: vault', e.message));
      }
    } finally { ticking = false; }
  }
  setInterval(tick, CHECK_S * 1000).unref();

  // ---------- a find told once its claim is in a block ----------
  // Nothing about a find is shown before its claim is mined: the claim may wait hours for a MARA block, and anyone
  // who learned of it could search the pieces he gave back and outbid it in the public mempool. So the pool, stats,
  // /finds and .ots act as if nothing happened until then
  // shown: the first time the claim was in a block; kept after a reorganisation (what was public stays public)
  const visible = (f) => f.status !== 'pending' || !!f.mined || !!f.shown;
  // the puzzles the pool is past: a find shown (its claim in a block), or done (claimed, taken: the radar may not
  // have read the spend yet)
  // (asked at every ping and lease: kept until `finds` is written, by whatever code, or a transaction rolled back)
  let past = null;
  db.function('bb_finds', () => { past = null; return null; });
  for (const w of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`CREATE TEMP TRIGGER finds_${w.toLowerCase()} AFTER ${w} ON main.finds BEGIN SELECT bb_finds(); END`);
  if (db.rolledBack) db.rolledBack.push(() => { past = null; });
  function passed() { return past || (past = db.prepare("SELECT DISTINCT puzzle FROM finds WHERE status != 'pending' OR shown IS NOT NULL OR mined IS NOT NULL").all().map((r) => r.puzzle)); }
  // shown, key not yet published; latest first
  function announced() { return db.prepare("SELECT puzzle, shown AS mined FROM finds WHERE status = 'pending' AND shown IS NOT NULL ORDER BY shown DESC").all(); }

  // ---------- public: GET /api/pool/finds ----------
  // Before the spend: no piece (anyone could search it in minutes), no transaction. After it, everything
  function list() {
    return {
      finds: db.prepare('SELECT * FROM finds ORDER BY created DESC').all().filter(visible).map((f) => {
        // swept: the pool's own sweep (no finder, the payout the pool's address): /proof says so
        const pub = { id: f.commitment, puzzle: f.puzzle, address: o.address(f.puzzle), payout: f.payout, source: f.source || 'pool', commitment: f.commitment, created: f.created, status: f.status, ots: f.ots || null, swept: !!f.swept };
        if (f.status === 'pending') return pub;
        return Object.assign(pub, {
          // commit_payout: what the commitment was made over with the key and salt ('' for a kept key whose address
          // came later): the committed data and Verify on /proof use it
          key: f.key || null, salt: f.salt || null, commit_payout: f.committed != null ? f.committed : f.payout, piece: f.piece_from ? { from: f.piece_from, to: f.piece_to } : null, coins: J(f.coins, []), finder_sats: f.finder_sats,
          txids: J(f.txids, []), bumps: J(f.bumps, []), rest: J(f.rest, []), relays: J(f.relays, {}),
          spend: { txid: f.spend_txid, height: f.spend_height, time: f.spend_time }, claim_hex: f.claim_hex || null,
          receipt: receiptOf(f),
          // the work part's shares the claim pays (null: a find from before them, all to the finder)
          shares: J(f.shares, null),
        });
      }),
    };
  }

  // ---------- the dash stats (dash.js): every find, the vault's rows and Slipstream, without a key, salt,
  // commitment, payout, lease or transaction ----------
  // status: the find's own, 'mined' while pending with its claim in a block (or shown), 'already_found' for the same
  // key later; published_at: its spend's block time (the key published). The vault's kinds: a find's row (find,
  // published), the keys taken as no find (refused, failed, pruned), else held (any other source) or its status
  // (spent); awaiting_owner: the rows held. Slipstream: the last send it took, and the last one it did not when that
  // is the newer (unreachable or refused, and the HTTP status: never its words)
  function dashStats() {
    const list = db.prepare('SELECT puzzle, source, status, created, mined, shown, spend_time, watch FROM finds ORDER BY created').all().map((f) => {
      const w = J(f.watch, null) || {}, pending = f.status === 'pending';
      return { puzzle: f.puzzle, source: f.source || 'pool', status: pending && (f.mined || f.shown) ? 'mined' : f.status, found_at: f.created,
        mined_at: f.mined || f.shown || null, published_at: pending ? null : f.spend_time || null, held_by_unconfirmed: pending && !!w.unconfHeld && !w.unconfPast };
    }).concat(db.prepare('SELECT puzzle, created FROM also_found ORDER BY created').all().map((a) => ({ puzzle: a.puzzle, source: 'pool',
      status: 'already_found', found_at: a.created, mined_at: null, published_at: null, held_by_unconfirmed: false })));
    const vault = { rows: 0, awaiting_owner: 0, kinds: { find: 0, refused: 0, failed: 0, pruned: 0, held: 0 } };
    for (const r of db.prepare('SELECT source, status, COUNT(*) AS n FROM vault GROUP BY source, status').all()) {
      const kind = r.status === 'find' || r.status === 'published' ? 'find' : ['refused', 'failed', 'pruned'].includes(r.source) ? r.source : r.status === 'held' ? 'held' : String(r.status);
      vault.rows += r.n; vault.kinds[kind] = (vault.kinds[kind] || 0) + r.n;
      if (r.status === 'held') vault.awaiting_owner += r.n;
    }
    let good = null, bad = null;
    for (const f of db.prepare('SELECT relays FROM finds WHERE relays IS NOT NULL').all()) {
      const rs = J(f.relays, null) || {};
      for (const x of [rs.slipstream, rs.rest]) {
        if (!x || !Number.isFinite(x.t)) continue;
        if (x.ok) { if (!good || x.t > good.t) good = x; } else if (!bad || x.t > bad.t) bad = x;
      }
    }
    const t = now(), last = bad && (!good || bad.t > good.t) ? bad : null;
    return { finds: list, vault, slipstream: { last_ok_s: good ? Math.max(0, t - good.t) : null,
      last_error: last ? `${unreachable(last) ? 'unreachable' : 'refused'} (${last.status || 'no answer'})` : null } };
  }

  // ---------- HTTP ----------
  // Finds come sealed (seal.js), so no key is readable at Cloudflare or in a log. Plain bodies are refused; answers
  // are sealed, refusals plain. Anyone may repost a sealed body (/send, support); old transport keys still open it
  // counted in flight from the body read on (a body sent slowly holds no stop up), until its answer is sent
  const RESTARTING = { error: 'the server is restarting: send it again in a minute (the page does by itself)' };
  async function sealed(req, res, p, max, send, readJson, run) {
    if (stopping) { req.resume(); send(res, 503, RESTARTING); return; }
    const raw = await readJson(req, max);
    if (stopping) { send(res, 503, RESTARTING); return; }
    inFlight++;
    try { await sealedOne(res, p, raw, send, run); } finally { inFlight--; }
  }
  // the body opened under the first transport key that opens it (old keys still do), or null
  async function unseal(p, raw) {
    for (const k of o.transport.keys) {
      try { return await o.transport.seal.open(await k, p, raw); } catch (_) { /* the next key */ }
    }
    return null;
  }
  async function sealedOne(res, p, raw, send, run) {
    if (!raw) { send(res, 400, { error: 'JSON body' }); return; }
    const x = await unseal(p, raw);
    if (!x) { send(res, 400, { error: 'a sealed body is required (web/engine/seal.js)' }); return; }
    if (!x.body || typeof x.body !== 'object') { send(res, 400, { error: 'JSON body' }); return; }
    const r = await run(x.body);
    send(res, r[0], r[0] === 200 ? await x.reply(r[1]) : r[1]);
  }
  async function handle(req, res, url, send, readJson, client) {
    const p = url.pathname;
    if (client == null) client = '';
    if (req.method === 'POST' && p === '/api/pool/found') { await sealed(req, res, p, 98304, send, readJson, (b) => found(b, client)); return true; }
    if (req.method === 'POST' && p === '/api/pool/solo') { await sealed(req, res, p, 98304, send, readJson, (b) => solo(b, client)); return true; }
    if (req.method === 'POST' && p === '/api/pool/found/address') { await sealed(req, res, p, 16384, send, readJson, (b) => giveAddress(b, client)); return true; }
    if (req.method === 'POST' && p === '/api/pool/found/check') {
      // { commitment } in the clear, or { commitment, salt } sealed (the answer is plain: /send can't open a sealed one)
      // a sealed check may carry the find's .ots (up to 16 KB, sealed and in base64 twice)
      const b = await readJson(req, 49152);
      let r = b ? null : [400, { error: 'JSON body' }];
      if (!r && b.seal === 1) {
        const x = await unseal(p, b);
        r = x && x.body && typeof x.body === 'object' ? check(x.body, true) : [400, { error: 'a sealed body that does not open here' }];
      }
      r = r || check(b);
      send(res, r[0], r[1]);
      return true;
    }
    if (req.method === 'GET' && p === '/api/pool/finds') { send(res, 200, list(), 30); return true; }
    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/pool\/finds\/([0-9a-f]{64})\.ots$/))) {
      const f = db.prepare('SELECT ots, status, mined, shown FROM finds WHERE commitment = ?').get(m[1]);
      if (!f || !f.ots || !visible(f)) { send(res, 404, { error: 'no .ots file for this commitment' }); return true; }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="puzzle-find-${m[1].slice(0, 12)}.ots"`, 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
      res.end(Buffer.from(f.ots, 'base64'));
      return true;
    }
    return false;
  }

  // a vault file the key doesn't open (vault.js refuses to start when none does): told once a start
  if (V.bad && V.bad.length) notify(`⚠️ The vault: ${V.bad.length} file(s) do not open with POOL_VAULT_KEY. Details on the server`);
  if (V.checkRemade) notify(`⚠️ The vault's check file was damaged (the key opens the key files): made again. Details on the server`);
  if (V.checkMade) notify(`🔐 The vault's check file was made under the key with fingerprint ${V.keyId}: compare it with the copy kept off the server (and set POOL_VAULT_KEY_ID=${V.keyId})`);

  return { handle, found, solo, giveAddress, check, list, dashStats, tick, drain, reconcile, closeCut, announced, passed, luckyHours: LUCKY_S / 3600, _vault: V };
}

// migration: add a column if missing, then run the backfill SQL. True when it was added
function addColumn(db, table, col, type, backfill) {
  if (db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  if (backfill) db.exec(backfill);
  return true;
}

// A number from the env (POOL_*, FOUND_*): unset or empty is `def`; anything else must be a finite number from min to
// max (whole when `int`), or the API refuses to start, naming it (server.js refuseStart): a NaN limit would silently
// be off
function envNum(name, def, min, max, int) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return def;
  const v = Number(String(raw).trim());
  if (Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v))) return v;
  throw new Error(`${name} must be ${int ? 'a whole number' : 'a number'} from ${min} to ${max} (or unset: ${def}), not ${JSON.stringify(String(raw).slice(0, 40))}`);
}

module.exports = { createFinds, envNum, addColumn };
