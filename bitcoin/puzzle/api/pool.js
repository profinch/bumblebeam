// The pool coordinator: hands out pieces (chunks) of the target puzzle's range with hidden check keys, takes the
// reports, keeps totals and searchers. See README.
//
// Chunk order is a secret Feistel permutation (keyed from POOL_SECRET), so nobody can tell which parts are done. A
// Shuffle is one permutation plus a counter; a new one starts every 210 blocks, keyed with that block's hash, and
// skips chunks any Shuffle gave out (`issued`: one row per chunk handed out, so a lease costs one lookup at any number
// of Shuffles). Given-back chunks go to `retry`, handed out first. The bookkeeping grows with the chunks handed out,
// not with the 2^(N-1-33) pieces of puzzle #N's range (2^37 for #71).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createPool(o) {
  let stopped = false; // stop() below
  // the module's timers, cleared by stop(): from then on they leave the database alone (it is closed next)
  const timers = [];
  // (a timer's write that fails, a lock held by another process or a disk error, is told and tried again at its next
  // turn: thrown out of the timer it would end the process. The same words once a minute at most)
  const timerErr = new Map();
  const guarded = (fn) => {
    try { fn(); } catch (e) {
      const t = Date.now(), k = (fn.name || 'timer') + ': ' + e.message;
      if (t - (timerErr.get(k) || 0) >= 60000) { if (timerErr.size > 100) timerErr.clear(); timerErr.set(k, t); console.error('pool: timer', k); }
    }
  };
  const every = (ms, fn) => { timers.push(setInterval(() => guarded(fn), ms).unref()); };
  const S = o.secp, TX = o.tx, KIT = o.kit, { envNum, addColumn } = require('./finds.js');
  const CHUNK_BITS = envNum('POOL_CHUNK_BITS', 33, 8, 62, true); // (62 at most: provenOf's SQL shifts a 64-bit integer) // 8.6e9 keys: minutes on a gaming GPU, half an hour on a weak one
  // Check keys per piece: 1 + Poisson(CHECKS_MEAN - 1) at uniform places, padded with decoys to slots - 1. Poisson, not
  // a fixed count: what a client found tells nothing about what is left, and skipping a share s passes with odds
  // e^(-CHECKS_MEAN·s). At least one, so an empty report is never credited. All slots - 1 places (255) are drawn and
  // hashed every time (ringers.js), so a lease's timing doesn't leak how many are real.
  // A page whose engine holds fewer than TARGETS slots is told to reload (426): fewer slots, fewer checks, and skipping
  // a share would pass far more often.
  // A failed report sends back that browser's (`who`) last REDO_WINDOW credited pieces, or all of REDO_DAYS at a
  // second failure within STRIKE_DAYS.
  const CHECKS_MEAN = envNum('POOL_CHECKS_MEAN', 192, 1, 10000);
  const TARGETS = envNum('POOL_TARGETS', 256, 2, 65536, true);
  const REDO_WINDOW = envNum('POOL_REDO_WINDOW', 64, 1, 1e6, true), REDO_DAYS = envNum('POOL_REDO_DAYS', 30, 1, 3650), STRIKE_DAYS = envNum('POOL_STRIKE_DAYS', 7, 1, 3650);
  // on POOL_RINGER_THREADS threads of their own (0: on the event loop)
  const RINGERS = require('./ringers.js').makeRingerPool(o.secp, envNum('POOL_RINGER_THREADS', 1, 0, 16, true));
  // Knuth's Poisson draw from crypto random bytes, capped at max
  function poisson(mean, max) {
    const L = Math.exp(-mean), rb = crypto.randomBytes(6 * (max + 1));
    let k = 0, p = 1;
    for (;;) { p *= (rb.readUIntBE(6 * k, 6) + 1) / 281474976710657; if (p <= L || k >= max) return Math.min(k, max); k++; }
  }
  const LEASE_MIN = envNum('POOL_LEASE_MINUTES', 90, 1, 1440, true);
  // pings extend a lease up to LEASE_MAX (seconds from issue); a report is taken up to GRACE s after it ran out
  const LEASE_MAX = 4 * LEASE_MIN * 60, GRACE = 600;
  // a lease that pinged and then went silent (not idle) goes back after SILENT seconds
  const SILENT = 300;
  // caps on a browser's claimed speed (keys/s), so a made-up rate can't blow up the shown speed; UNPROVEN_MAX before
  // its first finished piece
  const RATE_MAX = 1e10;
  const UNPROVEN_MAX = 5e9;
  // bech32 in lower case, so BC1Q… and bc1q… are one searcher
  const normAddr = TX.normAddr;
  // ---------- per network (an IPv4 address or an IPv6 /48): leases a minute and pieces open at once ----------
  // Sized for fast cards: an RTX 3090 (~1.7 G keys/s) searches a 2^33 piece in ~5 s, ~12 a minute; a 5090 up to ~36 a
  // minute. A farm of 8 x 5090 behind one IP takes up to ~290 pieces a minute and holds ~16 open (each tab its piece
  // and the next, asked for ahead); an office or CGNAT with 100 browsers holds ~200 open, at a few leases a minute.
  // Leases a minute: LEASES_PER_MIN (300: that farm from a cold start) plus RATE_PER_DONE per piece a minute the
  // network was credited over the last RATE_WINDOW s (twice what it proves it searches: a farm of any size, once it
  // reports). Only leases given count: a refusal costs nothing, so a page waiting out a 429 doesn't push its window on.
  // Open at once: MAX_OPEN (256: an office of 128 browsers from a cold start) plus OPEN_PER_BROWSER per browser (`who`)
  // the network was credited a piece for in the last OPEN_WINDOW s (its piece, the next, one kept by a Stop).
  // A flood of leases with no reports stays at MAX_OPEN open, and the pieces it gives back count against MAX_BACK_*:
  // a hoarder gains only by searching for real.
  // `who` is the page's own random token, so a new one per credited piece counts as a new browser each time: the whole
  // is capped at OPEN_CAP (1024: an office of ~340 browsers credited lately, or 64 farms of 8 x 5090 behind one IP)
  const MAX_OPEN = envNum('POOL_MAX_OPEN', 256, 1, 1e9, true), OPEN_PER_BROWSER = 3, OPEN_WINDOW = 2 * 3600;
  // never under MAX_OPEN: the base is open to anyone
  const OPEN_CAP = Math.max(MAX_OPEN, envNum('POOL_MAX_OPEN_CAP', 4 * MAX_OPEN, 1, 4e9, true));
  const LEASES_PER_MIN = envNum('POOL_LEASES_PER_MINUTE', 300, 1, 1e9, true), RATE_PER_DONE = 2, RATE_WINDOW = 300;
  // pieces given back unsearched a day beyond those finished, per payout address and per network
  const MAX_BACK_ADDR = envNum('POOL_MAX_BACK_ADDR', 21, 0, 1e9, true);
  const MAX_BACK_NET = envNum('POOL_MAX_BACK_NET', 210, 0, 1e9, true);
  const PAYOUT = process.env.POOL_PAYOUT_ADDRESS || ''; // the pool's share of a prize goes here (from the env only)
  envNum('POOL_TEST_PUZZLE', 0, 0, 160, true); // server.js's (tests only): checked with the others
  // the finder's bonus and the searchers' work part fixed per puzzle (claimkit finderSats, workSats); the pool keeps
  // the rest and pays fees
  const prizeBtc = (n) => n / 10;
  const finderBtc = (n) => KIT.finderSats(n) / 1e8;
  const SHUFFLE_BLOCKS = 210;
  // ---------- slices: a piece cut into SLICES of 2^SLICE_BITS keys (2^24 in production) for slow devices ----------
  // Only a lease that asks `size: 'slice'` gets one (the CPU engine, a board): the GPU engine walks whole steps and
  // would run far past a slice's end, so the server never picks a slice on its own. Only while POOL_SLICES is 1, only
  // for a puzzle whose pieces are whole (sliceable), and only for a browser (`who`) that has not proved it searches a
  // piece in SLICE_PIECE_S (a fast one gets a piece). A new piece for slices comes from nextChunk() like any (so it is
  // in `issued` and no whole lease gets it), one open at a time (`splits`); a given-back slice goes to `subretry`, a
  // slice holding a find's key to `subkeyed` (never handed out again). Credit: `slices` next to `chunks`, which counts
  // whole pieces only
  const SLICE_LOG = 9, SLICES = 1 << SLICE_LOG, SLICE_BITS = CHUNK_BITS - SLICE_LOG;
  const SLICES_ON = envNum('POOL_SLICES', 0, 0, 1, true) === 1 && SLICE_BITS >= 4;
  // Early bird: a badge for the searchers who put in real work while the pool is young. 1 (the default): an address
  // gets it once its keys checked reach the keys of EARLY_PIECES whole pieces (2^CHUNK_BITS each), at a credit or at
  // start; 0: nobody new gets it, those who have it keep it (players.early, the time it was given)
  const EARLY_ON = envNum('POOL_EARLY_BIRD', 1, 0, 1, true) === 1;
  const EARLY_PIECES = envNum('POOL_EARLY_BIRD_PIECES', 1000, 1, 1e9, true), EARLY_KEYS = EARLY_PIECES * Math.pow(2, CHUNK_BITS);
  const SLICE_PIECE_S = 1800, SLICE_RATE_MAX = Math.pow(2, CHUNK_BITS) / SLICE_PIECE_S;
  // a slice's weight in the limit on pieces given back (a piece's is SLICES): a board rebooting or a closed tab costs
  // little, yet a flood of tiny leases cannot write 512 times the rows a piece's limit allows
  const SLICE_W = 16;
  // slice leases a minute per network: SLICES_PER_MIN plus 2 per slice credited a minute over RATE_WINDOW, at most
  // SLICES_PER_MIN_CAP (a fast card asking for slices would otherwise raise its own limit without end)
  const SLICES_PER_MIN = envNum('POOL_SLICES_PER_MINUTE', 120, 1, 1e6, true), SLICES_PER_MIN_CAP = envNum('POOL_SLICES_PER_MINUTE_CAP', 600, 1, 1e6, true);
  // A run of slices in one lease (leases.subn, NULL for one): a processor searching a slice in seconds asks for as many
  // as take it about BATCH_S, so it asks the pool every few minutes, not every few seconds, and one row stands for them
  // all. At most BATCH_MAX (1/8 of a piece) and at most what its browser (`who`) proved it searches in BATCH_S: an
  // unproven one gets one slice. Consecutive slices of the open split only; a slice given back comes back alone
  const BATCH_MAX = 64, BATCH_S = 900;
  // Several whole pieces in one request (body.pieces; bbsearch asks for those that take its card ~PIECES_S): a farm
  // behind one IP crediting ~20 pieces a second would otherwise make ~20 leases and ~20 reports a second, and the
  // front's limits per network (puzzle-web default.conf) stop it there. Each piece is still a lease of its own (its row,
  // checks, limits, report): only the requests are fewer. At most PIECES_MAX and what its card (`who`) proved it
  // searches in PIECES_S: an unproven one gets one. Reports the same way (body.reports, at most PIECES_MAX)
  const PIECES_MAX = 16, PIECES_S = 30;
  // ---------- ranges and packs (ranges.js; POOL_RANGES=1) ----------
  // The Shuffles' order goes over ranges of 4096 pieces instead of single pieces, and a card that searches many pieces
  // in PACK_S gets them as one lease: a pack of 2^k pieces in a row (leases.pn, NULL for one), one row, one set of check
  // keys, one report. At most PACK_MAX (2^40 keys: the most bbsearch 0.4.0 takes) and what the card (`who`) proved it
  // searches in PACK_S; an unproven one gets one piece. Only for bbsearch PACK_BBSEARCH and later on a card: pages,
  // boards and processors get pieces and slices as before.
  // Once on, on for good (meta `ranges`): the pieces it hands out are in the ranges' bits, not in `issued`, so without
  // them the pool would hand them out again
  const PACK_S = 300, PACK_MAX = envNum('POOL_PACK_MAX', 128, 1, 128, true), PACK_BBSEARCH = '0.4.0';
  const RANGES_WORKING = envNum('POOL_RANGES_WORKING', 64, 1, 4096, true);
  // credited pieces and slices this old at the month's kept backup fold into one row per address and puzzle
  // (slice_folds, fold()): a redo reaches no further
  const FOLD_DAYS = REDO_DAYS;

  // ---------- the keys ----------
  // a hex key: env if valid(text, true), else DATA_DIR/file if valid(text, false), else make() written there (0600)
  function loadKey(envName, file, valid, make) {
    const env = process.env[envName] || '';
    if (env && valid(env, true)) return env;
    const f = path.join(o.dataDir, file);
    let t = '';
    try { t = fs.readFileSync(f, 'utf8').trim(); } catch (_) { /* first start */ }
    if (valid(t, false)) return t;
    t = make();
    fs.mkdirSync(o.dataDir, { recursive: true });
    fs.writeFileSync(f, t, { mode: 0o600 });
    return t;
  }
  const random32 = () => crypto.randomBytes(32).toString('hex');
  const hex64 = (t) => /^[0-9a-f]{64}$/i.test(t);
  if (process.env.POOL_SECRET && !/^([0-9a-f]{2}){16,}$/i.test(process.env.POOL_SECRET)) throw new Error('POOL_SECRET must be hex, 32 characters or more');
  const secret = Buffer.from(loadKey('POOL_SECRET', 'pool-secret', (t) => Buffer.from(t, 'hex').length >= 16, random32), 'hex');
  const hmac = (...parts) => crypto.createHmac('sha256', secret).update(parts.join('|')).digest();
  // BPRX shadow mode (bprx-shadow.js): off unless POOL_BPRX=1; never changes what is credited
  let SHADOW = { on: false };
  // receipt signing key (finds.js); its public key must match claimkit.js RECEIPT_PUB or receipts are worthless.
  // A bad env value is passed over, not refused
  const receiptKey = BigInt('0x' + loadKey('POOL_RECEIPT_KEY', 'receipt-key', (t, env) => {
    if (env && !hex64(t)) return false;
    try { return BigInt('0x' + t) !== 0n; } catch (_) { return false; }
  }, random32));

  // vault key: from the env, never written on the server; a key on disk next to the vault is for tests only
  // (server.js refuses it outside testing)
  if (process.env.POOL_VAULT_KEY && !hex64(process.env.POOL_VAULT_KEY)) throw new Error('POOL_VAULT_KEY must be 64 hex digits');
  const vaultKeyOnDisk = !process.env.POOL_VAULT_KEY;
  // o.vaultKeyOnDisk false (server.js outside testing): refused here, before a key file or the vault's check file is
  // written under a key that is not the real one (the next start with the real key would then be refused)
  if (vaultKeyOnDisk && o.vaultKeyOnDisk === false) throw new Error('POOL_VAULT_KEY is not set: the vault\'s key would lie on this disk next to the keys it seals');
  const vaultKey = Buffer.from(loadKey('POOL_VAULT_KEY', 'vault-key', (t) => Buffer.from(t, 'hex').length === 32, random32), 'hex');

  // transport key (P-256) that finds are sealed for (seal.js TRANSPORT_PUB must match outside testing).
  // POOL_TRANSPORT_KEYS_OLD are tried after it, so a .bbfind sealed before a key change still opens
  const SEAL = (() => { for (const p of [path.join(__dirname, 'seal.js'), path.join(__dirname, '../web/engine/seal.js')]) if (fs.existsSync(p)) return require(p); throw new Error('seal.js not found'); })();
  if (process.env.POOL_TRANSPORT_KEY && !hex64(process.env.POOL_TRANSPORT_KEY)) throw new Error('POOL_TRANSPORT_KEY must be 64 hex digits');
  let transportD = loadKey('POOL_TRANSPORT_KEY', 'transport-key', hex64, () => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return e.getPrivateKey('hex').padStart(64, '0'); });
  const oldD = String(process.env.POOL_TRANSPORT_KEYS_OLD || '').split(/[\s,]+/).filter(Boolean);
  if (oldD.some((d) => !hex64(d))) throw new Error('POOL_TRANSPORT_KEYS_OLD: 64 hex digits each, separated by commas');
  const imported = (d) => { const e = crypto.createECDH('prime256v1'); e.setPrivateKey(Buffer.from(d, 'hex')); const pub = e.getPublicKey('hex'); return { pub, key: SEAL.importPrivate(d, pub) }; };
  const current = imported(transportD), transportPub = current.pub;
  const transport = { seal: SEAL, keys: [current.key].concat(oldD.map((d) => imported(d).key)) };
  transportD = null;

  // ---------- database ----------
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(o.dataDir, 'pool.db'));
  // statements cached by SQL (compiling costs more than running); shared with finds.js. Safe because each is run to
  // its end (get, all, run) before the next caller
  const stmts = new Map(), compile = db.prepare.bind(db);
  db.prepare = (sql) => { let st = stmts.get(sql); if (!st) { st = compile(sql); stmts.set(sql, st); } return st; };
  // WAL + NORMAL: a process crash loses nothing; a power cut may lose the last whole commits, never half of one.
  // journal_size_limit: the WAL file is cut back to 64 MB after a checkpoint (it is never made smaller otherwise, and a
  // long reader, a backup, or the VACUUM below lets it grow to the size of what was written meanwhile)
  // leases.checks is no longer written (lease_checks below): the column stays, NULL, so the table is not rewritten
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA journal_size_limit = 67108864;
    CREATE TABLE IF NOT EXISTS shuffles (puzzle INTEGER, idx INTEGER, height INTEGER, hash TEXT, counter INTEGER, PRIMARY KEY (puzzle, idx));
    CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, puzzle INTEGER, chunk TEXT, addr TEXT, client TEXT, issued INTEGER,
      expires INTEGER, checks TEXT, status TEXT, rate REAL, done_at INTEGER);
    CREATE INDEX IF NOT EXISTS leases_open ON leases (status, expires);
    CREATE INDEX IF NOT EXISTS leases_done ON leases (status, done_at);
    CREATE TABLE IF NOT EXISTS retry (puzzle INTEGER, chunk TEXT, PRIMARY KEY (puzzle, chunk));
    CREATE TABLE IF NOT EXISTS players (addr TEXT PRIMARY KEY, ref TEXT, first INTEGER, last INTEGER, chunks INTEGER DEFAULT 0, keys REAL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS totals (puzzle INTEGER PRIMARY KEY, chunks INTEGER DEFAULT 0, keys REAL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS leases_client ON leases (client, status, done_at);
    CREATE INDEX IF NOT EXISTS leases_addr ON leases (addr, status, done_at);
    -- (they served one minute of back()'s day and a new searcher's first piece: ~110 bytes a piece for that)
    DROP INDEX IF EXISTS leases_addr_issued;
    DROP INDEX IF EXISTS leases_client_issued;
    CREATE INDEX IF NOT EXISTS players_ref ON players (ref);
    CREATE INDEX IF NOT EXISTS players_rank ON players (keys, chunks, addr);
    DROP INDEX IF EXISTS players_keys; -- (keys) alone: players_rank begins with it
  `);
  // the invite is written with the searcher's first credited piece, not at lease (anyone can lease in any address's
  // name); the lease carries it until then. The backfill drops invites stored the old way
  addColumn(db, 'leases', 'ref', 'TEXT', 'UPDATE players SET ref = NULL WHERE chunks = 0');
  // limit data for api/limits.js. No IPs: `client` is the keyed hash
  // pinged: 1 once a ping came for it (any, idle too: one given back before that is a page's piece asked for ahead),
  // 2 once a ping with a speed came (a piece being searched: back())
  for (const [c, t] of [['who', 'TEXT'], ['open_client', 'INTEGER'], ['open_addr', 'INTEGER'], ['ext', 'INTEGER DEFAULT 0'], ['silent', 'INTEGER DEFAULT 0'], ['over', 'INTEGER'], ['pinged', 'INTEGER']]) addColumn(db, 'leases', c, t);
  // held: the quiet time (an outage in front of the API, s) a ping wrote into the lease, moving its end and cap on by
  // as much; at most HOLD_MAX in all (ping())
  addColumn(db, 'leases', 'held', 'INTEGER DEFAULT 0');
  // held_to: up to when a ping took the quiet time into account (into `held`, or covered by its extension): quiet
  // time counts only after it, so an outage is not counted twice when the lease's last ping is unknown (an idle ping
  // between, a restart: beats are memory only)
  addColumn(db, 'leases', 'held_to', 'INTEGER');
  // issue and report in ms, for a report's speed: a fast card's piece takes ~2 s, too short for whole seconds
  addColumn(db, 'leases', 'issued_ms', 'INTEGER'); addColumn(db, 'leases', 'done_ms', 'INTEGER');
  // joined: time of the first credited piece
  addColumn(db, 'players', 'joined', 'INTEGER', "UPDATE players SET joined = (SELECT MIN(done_at) FROM leases l WHERE l.addr = players.addr AND l.status = 'done') WHERE chunks > 0");
  db.exec('CREATE INDEX IF NOT EXISTS players_joined ON players (joined)');
  db.exec('CREATE INDEX IF NOT EXISTS leases_who ON leases (who, status, done_at)');
  // a lease's share in the limit on pieces given back (back() below): b given back (or failed) after a ping, u given
  // back before any, p open and pinged with a speed, d done; none for a puzzle that was over
  // Pieces and slices apart (bs, us, ps, ds: `sub` set), so an open slice offsets slices only: a piece pinged would
  // otherwise write off 512 slices given back before their first ping
  addColumn(db, 'leases', 'sub', 'INTEGER'); // NULL: a whole piece; else the slice (0 .. SLICES - 1)
  addColumn(db, 'leases', 'subn', 'INTEGER'); // a run of slices from `sub`: how many (NULL: one)
  addColumn(db, 'leases', 'pn', 'INTEGER'); // a pack of whole pieces from `chunk`: how many (NULL: one)
  addColumn(db, 'leases', 'paid', 'INTEGER'); // 1: a find's lease that was credited before the find came (closePiece)
  // the runs of slices credited (the Live list's): a partial index, so its newest are read without walking every slice
  db.exec("CREATE INDEX IF NOT EXISTS leases_runs_done ON leases (done_at) WHERE status = 'done' AND subn IS NOT NULL");
  const BACK_COLS = ['b', 'u', 'p', 'd', 'bs', 'us', 'ps', 'ds'];
  const BACK_ONE = (r) => [`${r}.status IN ('released', 'failed', 'expired') AND ${r}.over IS NULL AND (${r}.pinged IS NOT NULL OR ${r}.status = 'failed')`,
    `${r}.status IN ('released', 'expired') AND ${r}.over IS NULL AND ${r}.pinged IS NULL`, `${r}.status = 'open' AND ${r}.pinged = 2 AND ${r}.over IS NULL`, `${r}.status = 'done'`];
  // (a run of slices counts as its slices: subn. A pack counts as one: MAX_BACK_* is in leases, and a card stopped once in a pack must not be shut out for a day)
  const BACK_OF = (r) => BACK_ONE(r).map((x) => `(${x}) AND ${r}.sub IS NULL`).concat(BACK_ONE(r).map((x) => `((${x}) AND ${r}.sub IS NOT NULL) * COALESCE(${r}.subn, 1)`));
  const BACK_SUMS = BACK_OF('leases').map((x, i) => `SUM(${x}) AS ${BACK_COLS[i]}`).join(', ').replace(/leases\./g, '');
  db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
  // a meta value (undefined when there is none); written as given (every caller gives a string)
  const metaGet = (k) => (db.prepare('SELECT v FROM meta WHERE k = ?').get(k) || {}).v;
  const META_SET = 'INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v';
  const metaSet = (k, v) => db.prepare(META_SET).run(k, v);
  // ---------- a lease's check keys: in a table of their own, only while the lease is open ----------
  // The offsets of a lease's check keys (JSON, ~2 KB at 192 keys) are needed from the lease to its report only. In the
  // lease's own row they made it ~2 KB at its insert, one or two rows a page; the report then cut the row to ~150
  // bytes, and SQLite never merges pages emptied by an UPDATE (only by a DELETE): every piece ever credited kept its
  // 2 KB of file for good (a 1.7 GB file for 200 MB of data). Here a row lives from the lease to its end and is then
  // deleted: its pages come free whole and are taken again by the next leases, so this table stays the size of the
  // leases open at once, and a row of `leases` is small from its first write.
  // The triggers drop the row with every way out of `open` (done, failed, released, expired, found; a lease deleted),
  // whatever code writes it, as back_counts' do; made again at every start, so they are this build's. checksSweep()
  // (at start and once a day) checks both ways all the same: no row without an open lease, no open lease without one.
  // A plain rowid table: rows are added at its end and go in about the order they came, so whole pages come free
  // (WITHOUT ROWID, keyed by the random id, would spread each row over a leaf and an overflow page)
  db.exec(`CREATE TABLE IF NOT EXISTS lease_checks (id TEXT PRIMARY KEY, checks TEXT NOT NULL);
    DROP TRIGGER IF EXISTS leases_checks_upd; DROP TRIGGER IF EXISTS leases_checks_del;
    CREATE TRIGGER leases_checks_upd AFTER UPDATE OF status ON leases WHEN new.status IS NOT 'open' BEGIN DELETE FROM lease_checks WHERE id = old.id; END;
    CREATE TRIGGER leases_checks_del AFTER DELETE ON leases BEGIN DELETE FROM lease_checks WHERE id = old.id; END;
    -- the rows still holding check keys the old way: none on a database of this build, so the move below reads
    -- nothing at a start (made once, on a database from before: one walk of the table)
    CREATE INDEX IF NOT EXISTS leases_checks_old ON leases (id) WHERE checks IS NOT NULL;`);
  // A database from before: the open leases' check keys move over (their reports are checked as before), and every
  // row's `checks` is set NULL (pieces given back or run out kept theirs until pruned). At every start, in one
  // transaction: done once it is a no-op (the partial index is empty), and should an older build ever have written
  // rows in between, they are moved the same way. The build before this one reads leases.checks, so started
  // on this database as it is, the report of every lease this build gave would fail there (500, the piece goes back
  // when it runs out). The way back, the API stopped: UPDATE leases SET checks = (SELECT checks FROM lease_checks c
  // WHERE c.id = leases.id) WHERE status = 'open'; that build then works as it did (it reads `checks` only of an open
  // lease at its report; lease_checks, the triggers and the index are nothing to it), and this move runs again at
  // the next start of this build (README, Deploy). The space the old rows took is given back by compact() below.
  // Before the fingerprint check further down: a database of another secret is moved too, then refused as ever (the
  // move depends on no secret and loses nothing)
  {
    db.exec('BEGIN IMMEDIATE');
    try {
      const moved = db.prepare("INSERT OR IGNORE INTO lease_checks (id, checks) SELECT id, checks FROM leases INDEXED BY leases_checks_old WHERE checks IS NOT NULL AND status = 'open'").run().changes;
      const cleared = db.prepare('UPDATE leases INDEXED BY leases_checks_old SET checks = NULL WHERE checks IS NOT NULL').run().changes;
      if (cleared) {
        metaSet('vacuum', 'due');
        console.log(`pool: check keys out of the lease rows: ${moved} open leases' moved to lease_checks, ${cleared} rows cleared`);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // back() reads the last day only: the counts keep the leases issued after `back_from` (meta; at least BACK_DAYS
  // back, moved on by prune(), never back). The triggers pass over older ones, so prune() dropping an old piece costs
  // one delete, not two writes into back_counts for minutes nobody reads. back() counts from the leases themselves
  // when its day reaches past back_from (a clock set back). Moved on only, so every lease issued after it was counted
  // at every write of it
  const BACK_DAYS = 2;
  const backFromSql = "CAST(COALESCE((SELECT v FROM meta WHERE k = 'back_from'), 0) AS INTEGER)";
  let backFrom = Number(metaGet('back_from')) || 0;
  // per payout address (col 'addr') and network ('client'), by minute of issue (m)
  const add = (r, sign, col) => `INSERT INTO back_counts (col, k, m, ${BACK_COLS.join(', ')}) SELECT '${col}', COALESCE(${r}.${col}, ''), CAST(COALESCE(${r}.issued, 0) AS INTEGER) / 60, ${BACK_OF(r).map((x) => `${sign}COALESCE(${x}, 0)`).join(', ')}
      WHERE COALESCE(${r}.issued, 0) > ${backFromSql}
      ON CONFLICT (col, k, m) DO UPDATE SET ${BACK_COLS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')};`;
  const both = (r, sign) => add(r, sign, 'addr') + add(r, sign, 'client');
  // (the update trigger on its own too: mergeMove() drops it for a batch and moves the counts itself)
  const BACK_UPD = `CREATE TRIGGER leases_back_upd AFTER UPDATE OF status, over, pinged, issued, addr, client ON leases BEGIN ${both('old', '-')} ${both('new', '')} END;`;
  const BACK_DDL = `CREATE TABLE back_counts (col TEXT, k TEXT, m INTEGER, ${BACK_COLS.map((c) => c + ' INTEGER').join(', ')}, PRIMARY KEY (col, k, m)) WITHOUT ROWID;
      CREATE TRIGGER leases_back_ins AFTER INSERT ON leases BEGIN ${both('new', '')} END;
      ${BACK_UPD}
      CREATE TRIGGER leases_back_del AFTER DELETE ON leases BEGIN ${both('old', '-')} END;`;
  // the counts' version: a hash of what makes them (the table, the triggers, BACK_SUMS). On a mismatch (BACK_OF
  // changed, a trigger or the table missing) they are rebuilt from the leases, so the triggers and back() never count
  // two ways
  const BACK_VERSION = crypto.createHash('sha256').update(BACK_DDL + '\n' + BACK_SUMS).digest('hex').slice(0, 16);
  const backHave = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('back_counts', 'leases_back_ins', 'leases_back_upd', 'leases_back_del')").get().n;
  const backWas = metaGet('back_version');
  if (backHave !== 4 || backWas !== BACK_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TRIGGER IF EXISTS leases_back_ins; DROP TRIGGER IF EXISTS leases_back_upd; DROP TRIGGER IF EXISTS leases_back_del; DROP TABLE IF EXISTS back_counts;');
      // built from the leases of the last BACK_DAYS only (older minutes are never read), in one go
      backFrom = Math.max(backFrom, Math.floor(Date.now() / 1000) - BACK_DAYS * 86400);
      metaSet('back_from', String(backFrom));
      db.exec(BACK_DDL);
      for (const col of ['addr', 'client']) {
        db.prepare(`INSERT INTO back_counts (col, k, m, ${BACK_COLS.join(', ')}) SELECT '${col}', COALESCE(${col}, ''), CAST(COALESCE(issued, 0) AS INTEGER) / 60, ${BACK_OF('leases').map((x) => `SUM(COALESCE(${x}, 0))`).join(', ')}
          FROM leases WHERE COALESCE(issued, 0) > ? GROUP BY 2, 3`).run(backFrom);
      }
      metaSet('back_version', BACK_VERSION);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS limit_log (t INTEGER, kind TEXT, client TEXT, addr TEXT, open_client INTEGER, open_addr INTEGER);
    CREATE INDEX IF NOT EXISTS limit_log_t ON limit_log (t);`);
  // ---------- slices' tables ----------
  // splits: a piece cut into slices; next: its first slice never handed out, done: slices credited, map: one bit a
  // slice credited (the coverage, kept when old slice leases fold). subretry: slices given back, handed out first.
  // subkeyed: slices holding a find's key, never handed out again. slice_folds: credited slices (n) and
  // whole pieces (pieces) folded out of `leases`
  db.exec(`CREATE TABLE IF NOT EXISTS splits (puzzle INTEGER, chunk TEXT, next INTEGER DEFAULT 0, done INTEGER DEFAULT 0, made INTEGER, map BLOB, PRIMARY KEY (puzzle, chunk)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS splits_open ON splits (puzzle, made) WHERE next < ${SLICES};
    CREATE TABLE IF NOT EXISTS subretry (puzzle INTEGER, chunk TEXT, sub INTEGER, PRIMARY KEY (puzzle, chunk, sub));
    CREATE TABLE IF NOT EXISTS subkeyed (puzzle INTEGER, chunk TEXT, sub INTEGER, PRIMARY KEY (puzzle, chunk, sub)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS slice_folds (addr TEXT, puzzle INTEGER, n INTEGER, first INTEGER, joined INTEGER, last INTEGER, PRIMARY KEY (addr, puzzle)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS leases_sub ON leases (puzzle, chunk, sub) WHERE sub IS NOT NULL;
    CREATE INDEX IF NOT EXISTS leases_slices_done ON leases (done_at) WHERE status = 'done' AND sub IS NOT NULL;`);
  // (named in its queries, INDEXED BY: with no ANALYZE the planner takes leases_done and scans every credited lease)
  addColumn(db, 'players', 'slices', 'INTEGER DEFAULT 0');
  addColumn(db, 'slice_folds', 'pieces', 'INTEGER DEFAULT 0');
  // each puzzle's own count of an address's credited work (players keeps the count over all puzzles, of every address:
  // the lifetime rating). A find pays the work part of its puzzle's prize by this one (workShares), so each puzzle
  // starts from zero. Filled from leases and slice_folds on the first start with it (fillPuzzlePlayers)
  db.exec(`CREATE TABLE IF NOT EXISTS puzzle_players (puzzle INTEGER, addr TEXT, chunks INTEGER DEFAULT 0, slices INTEGER DEFAULT 0, keys REAL DEFAULT 0, PRIMARY KEY (puzzle, addr)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS puzzle_players_rank ON puzzle_players (puzzle, keys, chunks, addr);`);
  addColumn(db, 'players', 'early', 'INTEGER');
  if (EARLY_ON) db.prepare('UPDATE players SET early = ? WHERE early IS NULL AND keys >= ?').run(Math.floor(Date.now() / 1000), EARLY_KEYS);
  addColumn(db, 'totals', 'slices', 'INTEGER DEFAULT 0');
  // a Map in last-touched order: past COUNTERS_MAX entries the oldest one goes, never the whole map (clearing it would
  // reset every network's count, so asking from 20000 networks would reset one's own limit too)
  const COUNTERS_MAX = 20000;
  function touch(map, k, v) {
    map.delete(k); map.set(k, v);
    if (map.size > COUNTERS_MAX) map.delete(map.keys().next().value);
  }
  // a refusal logged at most once a minute per client and kind
  const refusedAt = new Map();
  function refused(kind, client, addr, openClient, openAddr) {
    const k = kind + ':' + client;
    if (now() - (refusedAt.get(k) || 0) < 60) return;
    touch(refusedAt, k, now());
    try {
      db.prepare('INSERT INTO limit_log (t, kind, client, addr, open_client, open_addr) VALUES (?, ?, ?, ?, ?, ?)').run(now(), kind, client, addr || null,
        openClient ?? openCount('client', client), addr ? (openAddr ?? openCount('addr', addr)) : null);
    } catch (e) { console.error('limit_log:', e.message); }
  }
  // `+expires` keeps SQLite on the (client|addr, status) index, not (status, expires), which walks every open piece.
  // Open: up to its end, its grace and the most an outage holds it past them (HOLD_MAX): a lease held by an outage is
  // still its holder's
  const byCol = (sql) => ({ client: db.prepare(sql('client')), addr: db.prepare(sql('addr')) });
  const openSql = byCol((col) => `SELECT COUNT(*) AS n FROM leases WHERE ${col} = ? AND status = 'open' AND +expires > ?`);
  function openCount(col, v) { return openSql[col].get(v, now() - GRACE - HOLD_MAX).n; }
  // Pieces given back unsearched minus pieces finished, last 24 h, per address or network: stops taking pieces just
  // to learn which ones others search. Not counted: pieces of a puzzle over (solved) when they ended (the pool ended
  // them, 410: leases.over), and pieces given back or run out before their first ping (the page's piece asked for
  // ahead, given back on a Stop or a closed tab), but only one such per open piece pinged with a speed (being
  // searched, or kept by a Stop: its page asks for at most one ahead), not over. A finished piece already offsets one
  // given back and a ping with no speed earns nothing, so a client that never searches counts every one.
  // The four sums are kept per minute of issue in `back_counts` by triggers on `leases`, so every write of a lease, by
  // any code, keeps them: back() adds the last day's minutes, the one the day begins in whole (up to 59 s over the day), and
  // reads no lease (reading the day on every lease asked for, refused too, stalls the API at a farm's ~420k a day)
  const backSql = byCol((col) => `SELECT ${BACK_SUMS} FROM leases WHERE ${col} = ? AND issued >= ?`);
  const backMinutes = db.prepare(`SELECT ${BACK_COLS.map((c) => `SUM(${c}) AS ${c}`).join(', ')} FROM back_counts WHERE col = ? AND k = ? AND m >= ?`);
  // in pieces: a slice counts SLICE_W / SLICES of one (1/32), pieces and slices each net of their own unpinged ones
  // slices never below 0: credited slices offset slices given back only, never whole pieces (else 16 cheap slices would
  // buy back a piece given back)
  const backOf = (n) => n('b') + Math.max(0, n('u') - n('p')) - n('d') + Math.max(0, n('bs') + Math.max(0, n('us') - n('ps')) - n('ds')) * SLICE_W / SLICES;
  function back(col, v) {
    flushPings();
    const t = now() - 86400, m = Math.floor(t / 60);
    // a day that reaches past back_from (a clock set back): its leases counted themselves
    if (t < backFrom + 60) { const f = backSql[col].get(v, 60 * m); return backOf((x) => f[x] || 0); }
    const r = backMinutes.get(col, v, m);
    return backOf((x) => r[x] || 0);
  }
  const tooBack = (addr, client) => back('addr', addr) >= MAX_BACK_ADDR || back('client', client) >= MAX_BACK_NET;
  // what a browser (`who`, else its network) proved it searches: the highest speed of its last PROVEN_LAST finished
  // pieces, or 0. The highest, not the last: a piece kept over a Stop or a hidden tab measures its whole time held
  // (report()), and one such piece must not cap every ping of the network until the next
  const PROVEN_LAST = 8;
  const provenSql = (col) => db.prepare(`SELECT MAX(rate) AS r FROM (SELECT rate FROM leases WHERE ${col} = ? AND status = 'done' ORDER BY done_at DESC LIMIT ${PROVEN_LAST})`);
  const provenClient = provenSql('client'), provenWho = provenSql('who');
  // the browser's own proof only (never its network's): whether it gets a slice or a piece. A board on a network with
  // a fast card must not be handed a piece it cannot finish
  const provenWhoOnly = (who) => (who ? provenWho.get(who).r || 0 : 0);
  function provenRate(client, who) {
    const w = who ? provenWho.get(who).r : 0;
    return w || provenClient.get(client).r || 0;
  }
  // the same for what is only shown (a ping's cap, the live speed), kept up to 10 minutes or until the network or
  // browser is credited or fails. (Not one of touch()'s maps: with more networks than those hold, each ping would find
  // its own just dropped)
  const provenMemo = new Map();
  function provenShown(client, who) {
    const k = client + '/' + (who || ''), t = now(), c = provenMemo.get(k);
    if (c && c.t <= t && t - c.t < 600) return c.r;
    const r = provenRate(client, who);
    if (provenMemo.size >= 500000) provenMemo.clear();
    provenMemo.set(k, { t, r });
    return r;
  }
  const provenForget = (l) => { provenMemo.delete(l.client + '/'); provenMemo.delete(l.client + '/' + (l.who || '')); };

  // Don't start if the secret or CHUNK_BITS changed: the piece order would break (pieces handed out twice, others never)
  // (meta is made above, with back_counts)

  // ---------- fault counters: statistics only ----------
  // A credited report may carry the page's counts of its engine's troubles since its last report (failed checks,
  // repair passes, hard faults, step-downs, pauses, relapses: gpu-wrong again within 30 min of a self-test that
  // replayed the keys it got wrong and passed) and the card's words; kept per day, card, browser and network for
  // `node api/faults.js`. They change nothing (credit, leases, limits). Only a credited report counts, so a row costs
  // real work; each count is clamped and the card's name is made by gpuname.js from the browser's words, never trusted
  db.exec(`CREATE TABLE IF NOT EXISTS fault_stats (day TEXT, gpu TEXT, browser TEXT, client TEXT, pieces INTEGER DEFAULT 0,
    checks INTEGER DEFAULT 0, repairs INTEGER DEFAULT 0, faults INTEGER DEFAULT 0, steps INTEGER DEFAULT 0, pauses INTEGER DEFAULT 0,
    PRIMARY KEY (day, gpu, browser, client))`);
  addColumn(db, 'fault_stats', 'relapses', 'INTEGER DEFAULT 0');
  const FAULT_KEYS = ['checks', 'repairs', 'faults', 'steps', 'pauses', 'relapses'], FAULT_MAX = 100;
  const browserOf = (ua) => (/Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'other');
  // pieces: whole pieces credited; slices: slices credited (a slice's counts are its engine's since its last report too)
  addColumn(db, 'fault_stats', 'slices', 'INTEGER DEFAULT 0');
  const faultSql = db.prepare(`INSERT INTO fault_stats (day, gpu, browser, client, pieces, slices, ${FAULT_KEYS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ${FAULT_KEYS.map(() => '?').join(', ')})
    ON CONFLICT (day, gpu, browser, client) DO UPDATE SET pieces = pieces + excluded.pieces, slices = slices + excluded.slices, ${FAULT_KEYS.map((k) => `${k} = ${k} + excluded.${k}`).join(', ')}`);
  const faultCounts = (body) => {
    const s = body.stats && typeof body.stats === 'object' ? body.stats : {};
    return Object.fromEntries(FAULT_KEYS.map((k) => [k, Math.max(0, Math.min(FAULT_MAX, Math.floor(Number(s[k]) || 0)))]));
  };
  // the card's name as gpuname.js makes it, or null
  function cardOf(body, ua) {
    const g = o.gpuName ? o.gpuName(String(body.gpu || '').slice(0, 300), String(ua || '').slice(0, 400)) : null;
    return (g && g.name) || null;
  }
  // slices: the slices the report credited (0 for a whole piece; a run counts as its slices)
  function countFaults(body, client, ua, gpu, slices, pieces) {
    const n = faultCounts(body);
    faultSql.run(new Date(now() * 1000).toISOString().slice(0, 10), gpu || 'unknown', browserOf(String(ua || '').slice(0, 400)), String(client || ''), pieces, slices || 0, ...FAULT_KEYS.map((k) => n[k]));
  }

  // ---------- suspect pieces: kept for the owner, nothing acts on them ----------
  // A card that computes wrong now and then is caught only sometimes in the piece where it happens, so pieces it was
  // credited for before may hold a hole. A credited report with wrong-result counts (failed checks, repair passes,
  // hard faults, relapses; not pauses, which come only with a hard fault, nor step-downs, a pace) lists the done
  // pieces of the same network and card (an unnamed card: the network's, any card) credited since that pair's last
  // such report, at most SUSPECT_HOURS back and SUSPECT_MAX pieces, the reported one among them. One row a piece,
  // never dropped: a later listing adds its counts, a later credit (searched again) takes the row (lease, network,
  // card). `node api/faults.js` counts them, the owner decides. A lying client can list only its own network's pieces,
  // each pair's windows follow one another, and nothing is told. Whole pieces only: slices come from the CPU engine and
  // boards, whose arithmetic is not the GPU's, and one row a piece cannot hold its 512 slices
  const SUSPECT_KEYS = ['checks', 'repairs', 'faults', 'relapses'], SUSPECT_HOURS = 24, SUSPECT_MAX = 20000;
  addColumn(db, 'leases', 'gpu', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS suspects (puzzle INTEGER, chunk TEXT, lease TEXT, client TEXT, gpu TEXT, done_at INTEGER, flagged_at INTEGER,
      events INTEGER DEFAULT 1, ${SUSPECT_KEYS.map((k) => k + ' INTEGER DEFAULT 0').join(', ')}, PRIMARY KEY (puzzle, chunk));
    CREATE TABLE IF NOT EXISTS suspect_events (t INTEGER, client TEXT, gpu TEXT, lease TEXT, ${SUSPECT_KEYS.map((k) => k + ' INTEGER').join(', ')}, listed INTEGER);
    CREATE INDEX IF NOT EXISTS suspect_events_by ON suspect_events (client, gpu, t);`);
  addColumn(db, 'suspects', 'pn', 'INTEGER'); // a pack from `chunk`: how many pieces (NULL: one)
  function flagSuspects(l, body, gpu) {
    const n = faultCounts(body);
    if (!SUSPECT_KEYS.some((k) => n[k] > 0)) return 0;
    const t = now(), prev = db.prepare('SELECT MAX(t) AS t FROM suspect_events WHERE client = ? AND gpu IS ?').get(l.client, gpu).t;
    const since = Math.max(t - SUSPECT_HOURS * 3600, prev || 0), c = SUSPECT_KEYS.map((k) => n[k]);
    return atomic(() => {
      const listed = db.prepare(`INSERT INTO suspects (puzzle, chunk, pn, lease, client, gpu, done_at, flagged_at, ${SUSPECT_KEYS.join(', ')})
        SELECT puzzle, chunk, pn, id, client, gpu, done_at, ?, ${SUSPECT_KEYS.map(() => '?').join(', ')} FROM leases
        WHERE client = ? AND status = 'done' AND sub IS NULL AND done_at >= ? AND (? IS NULL OR gpu = ?) ORDER BY done_at DESC LIMIT ?
        ON CONFLICT (puzzle, chunk) DO UPDATE SET events = events + 1, ${SUSPECT_KEYS.map((k) => `${k} = ${k} + excluded.${k}`).join(', ')},
          ${['pn', 'lease', 'client', 'gpu', 'done_at'].map((k) => `${k} = CASE WHEN excluded.done_at > done_at THEN excluded.${k} ELSE ${k} END`).join(', ')}`)
        .run(t, ...c, l.client, since, gpu, gpu, SUSPECT_MAX).changes;
      db.prepare(`INSERT INTO suspect_events (t, client, gpu, lease, ${SUSPECT_KEYS.join(', ')}, listed) VALUES (?, ?, ?, ?, ${SUSPECT_KEYS.map(() => '?').join(', ')}, ?)`).run(t, l.client, gpu, l.id, ...c, listed);
      return listed;
    });
  }
  {
    const fp = hmac('fingerprint').toString('hex').slice(0, 16) + '/' + CHUNK_BITS;
    const was = metaGet('fingerprint');
    if (was === undefined) metaSet('fingerprint', fp);
    // (`/ranges`: written when ranges are switched on, so that a build from before them refuses to start here)
    else if (was !== fp && was !== fp + '/ranges') throw new Error('the pool\'s secret or POOL_CHUNK_BITS is not the one this database was made with: the order of the pieces would break (restore the secret, or start a new database)');
  }

  let statsCache = null, statsOld = false; // statsOld: something was written since
  // one transaction: a crash must not lose a piece. Every piece change goes through here (it also clears statsCache)
  function atomic(f) {
    db.exec('BEGIN IMMEDIATE');
    let r;
    inTx = true;
    try { writePings(); r = f(); db.exec('COMMIT'); pingDue.clear(); } catch (e) { db.exec('ROLLBACK'); throw e; } finally { inTx = false; }
    statsOld = true;
    return r;
  }
  const now = () => Math.floor(Date.now() / 1000);
  // pings are kept in memory only: lease id -> { rate, seen[, idle] }; alive() s without one = not searching
  const beats = new Map();
  // How often a client should ping, told in every lease and ping answer (`ping_s`): POOL_PING_S (20 s), longer as
  // more leases are open (400 pings a second up to 20,000 of them), at most 50 s: under the outage rule's window (a
  // sweep, a minute), so each window hears every page, and far under SILENT. A client that does not know the word pings every 5 s as before. A lease counts as searched for 2.5 times the
  // longest told in the last 2 minutes (a client may still be on that one), never under 30 s
  const PING_MIN = envNum('POOL_PING_S', 20, 5, 50, true), PING_MAX = 50, ALIVE_MIN = 30;
  let pingLong = { s: PING_MIN, t: 0 };
  function pingS() {
    const s = Math.max(PING_MIN, Math.min(PING_MAX, Math.ceil(openLeases().size / 400))), t = now();
    if (s >= pingLong.s || t - pingLong.t > 120 || t < pingLong.t) pingLong = { s, t };
    return s;
  }
  const startedAt = now();
  const alive = () => { pingS(); return Math.max(ALIVE_MIN, Math.ceil(2.5 * pingLong.s)); };

  // A lease's first ping, and its first with a speed, are written to its row (`pinged`). Up to PING_NOW a second at once;
  // more (a start with every device waiting) wait here for the next transaction or second and go in together. back()
  // and every write of a lease come after them (atomic())
  const PING_NOW = 50, pingDue = new Map();
  let pingSec = 0, pingN = 0;
  const writePings = () => { for (const [id, v] of pingDue) db.prepare("UPDATE leases SET pinged = ? WHERE id = ? AND status = 'open'").run(v, id); };
  let inTx = false;   // inside atomic(), which has written them already
  // a write of a lease on its own, outside atomic(): failed (a full disk), the copy of the open leases is read again
  const alone = (f) => { try { return f(); } catch (e) { openStale = true; throw e; } };
  const flushPings = () => { if (pingDue.size && !inTx) atomic(() => {}); };
  function markPinged(id, v) {
    const s = Math.floor(Date.now() / 1000);
    if (s !== pingSec) { pingSec = s; pingN = 0; }
    if (++pingN <= PING_NOW && !pingDue.has(id)) alone(() => db.prepare('UPDATE leases SET pinged = ? WHERE id = ?').run(v, id)); else pingDue.set(id, v);
  }

  // ---------- the open leases, in memory ----------
  // Every ping looks its lease up and the live speed walks them all each second: with tens of thousands of devices the
  // database is too slow for either. The copy is kept by triggers of this connection (TEMP: nothing of them is in the
  // file), so whatever code writes `leases`, the copy has it; after a rollback it is read again at its next use
  const OPEN_COLS = ['id', 'puzzle', 'client', 'issued', 'expires', 'who', 'addr', 'worker', 'held', 'held_to', 'pinged'];
  const openMap = new Map();
  let openStale = true;
  const openRow = (v) => ({ id: v[0], puzzle: v[1], client: v[2], issued: v[3], expires: v[4], who: v[5], addr: v[6], worker: v[7], held: v[8], held_to: v[9], pinged: v[10] });
  db.function('bb_open', { varargs: true }, (status, ...v) => {
    if (!openStale) { if (status === 'open') openMap.set(v[0], openRow(v)); else openMap.delete(v[0]); }
    return null;
  });
  {
    const cols = OPEN_COLS.map((c) => 'new.' + c).join(', ');
    db.exec(`CREATE TEMP TRIGGER open_ins AFTER INSERT ON main.leases WHEN new.status = 'open' BEGIN SELECT bb_open(new.status, ${cols}); END;
      CREATE TEMP TRIGGER open_upd AFTER UPDATE ON main.leases WHEN new.status = 'open' OR old.status = 'open' BEGIN SELECT bb_open(new.status, ${cols}); END;
      CREATE TEMP TRIGGER open_del AFTER DELETE ON main.leases WHEN old.status = 'open' BEGIN SELECT bb_open('gone', old.id); END;`);
    // db.rolledBack: what to call at a rollback (finds.js keeps a copy the same way)
    const exec = db.exec.bind(db);
    db.rolledBack = [() => { openStale = true; }];
    db.exec = (sql) => { if (/^\s*ROLLBACK/i.test(sql)) for (const f of db.rolledBack) f(); return exec(sql); };
  }
  function openLeases() {
    if (openStale) {
      openMap.clear();
      for (const r of db.prepare(`SELECT ${OPEN_COLS.join(', ')} FROM leases WHERE status = 'open' ORDER BY rowid`).iterate()) openMap.set(r.id, r);
      openStale = false;
    }
    return openMap;
  }

  // ---------- the permutation: a Feistel network over w bits, cycle-walking down to the chunk count ----------
  // Don't change F, the split or the round order: the piece order of every existing Shuffle depends on it bit for bit
  function feistel(key, w) {
    const h = Math.ceil(w / 2), lo = BigInt(w - h), hiBits = BigInt(h);
    const maskL = (1n << lo) - 1n, maskH = (1n << hiBits) - 1n;
    // F = first 64 bits of HMAC-SHA256(key, "r:x"), with the pads prehashed (same bytes as createHmac, 7x faster)
    const kb = Buffer.alloc(64);
    (key.length > 64 ? crypto.createHash('sha256').update(key).digest() : key).copy(kb);
    const IN = crypto.createHash('sha256').update(kb.map((b) => b ^ 0x36)), OUT = crypto.createHash('sha256').update(kb.map((b) => b ^ 0x5c));
    const F = (r, x, bits) => OUT.copy().update(IN.copy().update(r + ':' + x.toString(16)).digest()).digest().readBigUInt64BE(0) & ((1n << bits) - 1n);
    // L = high h bits, R = low w - h bits; four unbalanced rounds
    function enc(x) {
      let L = x >> lo, R = x & maskL;
      for (let r = 0; r < 4; r++) {
        if (r % 2 === 0) L = (L ^ F(r, R, hiBits)) & maskH; else R = (R ^ F(r, L, lo)) & maskL;
      }
      return (L << lo) | R;
    }
    return { enc };
  }
  // the secret permutation of 0 .. count - 1 that a key makes
  function permOf(key, count) {
    const f = feistel(key, Math.max(2, (count - 1n).toString(2).length));
    return {
      fwd(x) { let y = f.enc(x); while (y >= count) y = f.enc(y); return y; },
    };
  }
  const permFor = (puzzle, sh) => permOf(hmac('shuffle', puzzle, sh.idx, sh.hash), chunkCount(puzzle));
  function chunkCount(puzzle) { return 1n << BigInt(Math.max(0, puzzle - 1 - CHUNK_BITS)); }
  function chunkSize(puzzle) { return puzzle - 1 > CHUNK_BITS ? 1n << BigInt(CHUNK_BITS) : 1n << BigInt(puzzle - 1); }
  // a puzzle whose pieces are whole (2^CHUNK_BITS keys): only those are cut into SLICES
  const sliceable = (puzzle) => puzzle - 1 >= CHUNK_BITS;
  const SLICE_SIZE = SLICE_BITS > 0 ? 1n << BigInt(SLICE_BITS) : 1n;
  // a lease's keys: a slice's or its piece's
  // the slices a lease holds: 0 for a whole piece, else its run (subn, NULL for one)
  const subsOf = (l) => (l.sub == null ? 0 : l.subn || 1);
  // the whole pieces a lease holds: 0 for slices, else its pack (pn, NULL for one)
  const piecesOf = (l) => (l.sub == null ? l.pn || 1 : 0);
  const leaseSize = (l) => (l.sub == null ? chunkSize(l.puzzle) * BigInt(piecesOf(l)) : SLICE_SIZE * BigInt(subsOf(l)));
  // SQL: a row's slices, 0 for a whole piece
  const SUBS = 'CASE WHEN sub IS NULL THEN 0 ELSE COALESCE(subn, 1) END';
  // SQL: a row's whole pieces, 0 for slices; and its pieces or slices, whichever it holds
  const PCS = 'CASE WHEN sub IS NULL THEN COALESCE(pn, 1) ELSE 0 END';
  const UNITS = 'COALESCE(CASE WHEN sub IS NULL THEN pn ELSE subn END, 1)';

  // ---------- a searcher's own speed over time and its devices (its page: /api/pool/me/history, /me/devices) ----------
  // Kept as the pieces are credited, so a farm's page never walks its hundreds of thousands of pieces a day. A piece's
  // keys spread evenly from its issue to its report, as the pool's chart. addr_5m: 5-minute buckets of the last 26 hours
  // (the 24h chart); addr_1h: hours, kept (7d, 30d, all). addr_devices: per device (`who`: a browser's token, one card
  // of the native client, a board) and hour of the last 26 hours: pieces, slices, keys, the card's name and the worker
  // name the client sent (bbsearch --worker; a rig's name on HiveOS). A redo takes its pieces back out of all three.
  // A device is shown by a keyed hash of its `who`, never the token (a failed report under it would send back its
  // pieces)
  addColumn(db, 'leases', 'worker', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS addr_5m (addr TEXT, t INTEGER, keys REAL, PRIMARY KEY (addr, t)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS addr_1h (addr TEXT, t INTEGER, keys REAL, PRIMARY KEY (addr, t)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS addr_devices (addr TEXT, dev TEXT, h INTEGER, pieces INTEGER DEFAULT 0, slices INTEGER DEFAULT 0,
      keys REAL DEFAULT 0, last INTEGER, gpu TEXT, worker TEXT, app TEXT, PRIMARY KEY (addr, dev, h)) WITHOUT ROWID;`);
  // (app: what searched - bbsearch 0.3.2, bbsearch-cpu 0.3.4, 3BMiner 1.3.3, Chrome - from the client's User-Agent at its last credit)
  // kept a little over the day the pages read (the 24h chart, the devices of the last 24 hours)
  const ADDR_FINE_S = 26 * 3600, DEV_HOURS = 26, DEV_MAX = 256;
  const histSql = (t) => db.prepare(`INSERT INTO ${t} (addr, t, keys) VALUES (?, ?, ?) ON CONFLICT (addr, t) DO UPDATE SET keys = keys + excluded.keys`);
  const histUp = { addr_5m: histSql('addr_5m'), addr_1h: histSql('addr_1h') };
  // the pool's own chart the same way, for all searchers together: 5 minutes for 8 days (the 7d chart's 15-minute
  // steps), hours for ever. Read by history() a few thousand rows at most, whatever the number of pieces
  db.exec(`CREATE TABLE IF NOT EXISTS pool_5m (t INTEGER PRIMARY KEY, keys REAL);
    CREATE TABLE IF NOT EXISTS pool_1h (t INTEGER PRIMARY KEY, keys REAL, pieces REAL DEFAULT 0);`);
  // (pool_1h.pieces: pieces credited in the hour, by their report, slices as their share of a piece: the dash's)
  const POOL_FINE_S = 8 * 86400;
  const poolSql = (t) => db.prepare(`INSERT INTO ${t} (t, keys) VALUES (?, ?) ON CONFLICT (t) DO UPDATE SET keys = keys + excluded.keys`);
  const poolUp = { pool_5m: poolSql('pool_5m'), pool_1h: poolSql('pool_1h') };
  const poolPieces = db.prepare('INSERT INTO pool_1h (t, keys, pieces) VALUES (?, 0, ?) ON CONFLICT (t) DO UPDATE SET pieces = pieces + excluded.pieces');
  const devUp = db.prepare(`INSERT INTO addr_devices (addr, dev, h, pieces, slices, keys, last, gpu, worker, app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (addr, dev, h) DO UPDATE SET pieces = pieces + excluded.pieces, slices = slices + excluded.slices, keys = keys + excluded.keys,
      last = MAX(last, excluded.last), gpu = COALESCE(excluded.gpu, gpu), worker = COALESCE(excluded.worker, worker), app = COALESCE(excluded.app, app)`);
  // the client by its User-Agent: the native client and the board with their versions, else the browser's name
  function appOf(ua) {
    const u = String(ua || '').slice(0, 300);
    let m = /^bbsearch\/(\d+(?:\.\d+){1,3})\b/.exec(u);
    if (m) return (/^\S+ \(cpu\)/.test(u) ? 'bbsearch-cpu ' : 'bbsearch ') + m[1];   // the processor build: bbsearch/<v> (cpu)
    m = /^3BMiner\/v?(\d+(?:\.\d+){1,3})\b/.exec(u);
    if (m) return '3BMiner ' + m[1];
    // a board behind a head (3bminer docs/head.md): the head sends its requests under its own name, the P4's or
    // tools/head.py's; the board's version is not in them, its model is (modelOf)
    if (/^(?:3BMiner|BumbleBeam)-head\//.test(u)) return '3BMiner (USB head)';
    const b = browserOf(u);
    return b === 'other' ? null : b;
  }
  // a device's model for its row: the card's name (gpuname.js), a board's own (its report's "3BMiner <board>"), or
  // CPU for bbsearch's processor build and a browser's slices (the CPU engine); null when none is known
  function modelOf(body, gpu, app, slice) {
    if (/^bbsearch-cpu /.test(app || '')) return 'CPU';
    if (gpu) return gpu;
    const g = String(body.gpu || '');
    if (/^3BMiner /.test(app || '')) { const b = g.replace(/^3BMiner\s+/, '').replace(/[^A-Za-z0-9 ._()-]/g, '').trim().slice(0, 40); return b || null; }
    return slice && app && !/^bbsearch /.test(app) ? 'CPU' : null;
  }
  const devHas = db.prepare('SELECT 1 FROM addr_devices WHERE addr = ? AND dev = ? AND h = ?');
  const devCount = db.prepare('SELECT COUNT(*) AS n FROM addr_devices WHERE addr = ? AND h = ?');
  // a piece's keys spread evenly from its issue a to its report b (s) over buckets of `step` s: fn(bucket start, keys)
  // for each one it reaches. The pool's chart (history) and the searchers' (addr_5m, addr_1h) count alike
  function spreadKeys(a, b, keys, step, fn) {
    b = Math.max(b, a + 1);
    const per = keys / (b - a);
    for (let t = Math.floor(a / step) * step; t < b; t += step) {
      const lo = Math.max(a, t), hi = Math.min(b, t + step);
      if (hi > lo) fn(t, per * (hi - lo));
    }
  }
  const spread = (table, st, addr, a, b, keys, sign) => spreadKeys(a, b, keys, st, (t, k) => histUp[table].run(addr, t, sign * k));
  // inside atomic: a lease credited (sign 1, done at `done`) or taken back by a redo (-1)
  function addrCount(l, done, gpu, sign, app) {
    // a redo of a piece of an address merged since, not yet moved (mergeMove): taken back where its rows went
    if (sign < 0 && l.addr) { const f = mergedTo(l.addr); if (f) l = Object.assign({}, l, { addr: f }); }
    const keys = Number(leaseSize(l)), a = l.issued || done;
    if (done > now() - POOL_FINE_S - 3600) spreadKeys(a, done, keys, 300, (t, k) => poolUp.pool_5m.run(t, sign * k));
    spreadKeys(a, done, keys, 3600, (t, k) => poolUp.pool_1h.run(t, sign * k));
    poolPieces.run(Math.floor(done / 3600) * 3600, sign * (l.sub == null ? piecesOf(l) : subsOf(l) / SLICES));
    if (!l.addr) return;
    if (done > now() - ADDR_FINE_S - 3600) spread('addr_5m', 300, l.addr, a, done, keys, sign);
    spread('addr_1h', 3600, l.addr, a, done, keys, sign);
    const ns = subsOf(l);
    // (a redo passes no card or app and its row no worker: COALESCE keeps the row's own)
    // (a redo of a piece credited before the hours kept writes no row of its own)
    const h = Math.floor(done / 3600);
    if (h < Math.floor(now() / 3600) - DEV_HOURS) return;
    // at most DEV_MAX devices an address and hour: past them, a new one counts in the row of no device (''), so new
    // tokens by the thousand fill no one's Devices; a redo takes back from the row its credit went to
    let dev = l.who || '', named = true;
    if (dev && !devHas.get(l.addr, dev, h) && (sign < 0 || devCount.get(l.addr, h).n >= DEV_MAX)) { dev = ''; named = false; }
    // (the row of no device takes no one's names)
    devUp.run(l.addr, dev, h, sign * piecesOf(l), sign * ns, sign * keys, done, named ? gpu || null : null, named ? l.worker || null : null, named ? app || null : null);
    if (sign < 0) meDev.delete(l.addr);
  }
  // once: the tables filled from the pieces credited before them
  if (metaGet('addr_tables') !== '1') {
    const t0 = Date.now(), tn = Math.floor(t0 / 1000);
    atomic(() => {
      // anew (a lost meta key with rows left must not double them)
      db.exec('DELETE FROM addr_5m; DELETE FROM addr_1h; DELETE FROM addr_devices');
      // hours: a piece within one hour (nearly all) in a group per address, puzzle and hour; one across hours spread
      // from its issue to its report, as the live path and a redo do
      for (const r of db.prepare(`SELECT addr, puzzle, sub IS NOT NULL AS sl, done_at / 3600 AS h, SUM(${UNITS}) AS n FROM leases WHERE status = 'done' AND addr IS NOT NULL AND done_at IS NOT NULL AND issued / 3600 = done_at / 3600 GROUP BY 1, 2, 3, 4`).iterate()) {
        histUp.addr_1h.run(r.addr, r.h * 3600, r.n * Number(r.sl ? SLICE_SIZE : chunkSize(r.puzzle)));
      }
      for (const l of db.prepare("SELECT addr, puzzle, sub, subn, pn, issued, done_at FROM leases WHERE status = 'done' AND addr IS NOT NULL AND done_at IS NOT NULL AND issued / 3600 <> done_at / 3600").iterate()) {
        spread('addr_1h', 3600, l.addr, l.issued || l.done_at, l.done_at, Number(leaseSize(l)), 1);
      }
      for (const l of db.prepare("SELECT addr, puzzle, sub, subn, pn, issued, done_at FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at > ? AND addr IS NOT NULL").iterate(tn - ADDR_FINE_S)) {
        spread('addr_5m', 300, l.addr, l.issued || l.done_at, l.done_at, Number(leaseSize(l)), 1);
      }
      // devices: keys per piece of its own puzzle (as a redo takes them back)
      for (const r of db.prepare(`SELECT addr, COALESCE(who, '') AS dev, done_at / 3600 AS h, puzzle, SUM(${PCS}) AS p, SUM(${SUBS}) AS sl, MAX(done_at) AS last, MAX(gpu) AS gpu
        FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at > ? AND addr IS NOT NULL GROUP BY 1, 2, 3, 4`).iterate(tn - DEV_HOURS * 3600)) {
        devUp.run(r.addr, r.dev, r.h, r.p, r.sl, r.p * Number(chunkSize(r.puzzle)) + r.sl * Number(SLICE_SIZE), r.last, r.gpu, null, null);
      }
      metaSet('addr_tables', '1');
    });
    const ms = Date.now() - t0;
    if (ms > 200) console.log(`pool: searchers' speed and device tables filled from the credited pieces in ${ms} ms`);
  }
  // once: the pool's chart tables. Hours: the searchers' hours added up (every credit is in them, folded slices too);
  // 5 minutes: the pieces of the last 8 days, a piece within 5 minutes (nearly all) summed by SQL, one across spread
  if (metaGet('pool_tables') !== '1') {
    const t0 = Date.now(), tn = Math.floor(t0 / 1000), size = (r) => r.n * Number(r.sl ? SLICE_SIZE : chunkSize(r.puzzle));
    atomic(() => {
      db.exec('DELETE FROM pool_5m; DELETE FROM pool_1h; INSERT INTO pool_1h (t, keys) SELECT t, SUM(keys) FROM addr_1h GROUP BY t');
      // (credits of no address are in no searcher's hours: added from the pieces, as the searchers' were)
      for (const l of db.prepare("SELECT puzzle, sub, subn, pn, issued, done_at FROM leases WHERE status = 'done' AND addr IS NULL AND done_at IS NOT NULL").iterate()) {
        spreadKeys(l.issued || l.done_at, l.done_at, Number(leaseSize(l)), 3600, (t, k) => poolUp.pool_1h.run(t, k));
      }
      for (const r of db.prepare(`SELECT puzzle, sub IS NOT NULL AS sl, done_at / 300 AS b, SUM(${UNITS}) AS n
        FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at > ? AND COALESCE(issued, done_at) / 300 = done_at / 300 GROUP BY 1, 2, 3`).iterate(tn - POOL_FINE_S)) {
        poolUp.pool_5m.run(r.b * 300, size(r));
      }
      for (const l of db.prepare("SELECT puzzle, sub, subn, pn, issued, done_at FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at > ? AND COALESCE(issued, done_at) / 300 <> done_at / 300").iterate(tn - POOL_FINE_S)) {
        spreadKeys(l.issued || l.done_at, l.done_at, Number(leaseSize(l)), 300, (t, k) => poolUp.pool_5m.run(t, k));
      }
      // pieces an hour (the dash's last 7 days): the 8 days' pieces grouped by the hour of their report
      for (const r of db.prepare(`SELECT done_at / 3600 * 3600 AS h, SUM(CASE WHEN sub IS NULL THEN COALESCE(pn, 1) * 1.0 ELSE COALESCE(subn, 1) * 1.0 / ${SLICES} END) AS n
        FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at > ? GROUP BY 1`).iterate(tn - POOL_FINE_S)) poolPieces.run(r.h, r.n);
      metaSet('pool_tables', '1');
    });
    const ms = Date.now() - t0;
    if (ms > 200) console.log(`pool: the pool's speed tables filled from the credited pieces in ${ms} ms`);
  }

  // ---------- Shuffles ----------
  const permCache = new Map();
  // the current Shuffle (the last), or undefined
  function lastShuffle(puzzle) { return db.prepare('SELECT * FROM shuffles WHERE puzzle = ? ORDER BY idx DESC LIMIT 1').get(puzzle); }
  function perm(puzzle, sh) {
    const k = puzzle + ':' + sh.idx;
    if (!permCache.has(k)) permCache.set(k, permFor(puzzle, sh));
    return permCache.get(k);
  }
  // one at a time per puzzle: parallel leases at a Shuffle's boundary share one (it awaits the block's hash). The
  // promise to wait for, or null when there is nothing to wait for (no tip yet, or the current Shuffle is in)
  const shuffling = new Map();
  function maybeShuffle(puzzle) {
    if (!shuffling.has(puzzle)) {
      const tip = o.tip();
      if (!tip) return null;
      const boundary = tip - (tip % SHUFFLE_BLOCKS);
      const last = lastShuffle(puzzle);
      if (last && last.height >= boundary) return null;
      shuffling.set(puzzle, shuffleAt(puzzle, boundary, last).finally(() => shuffling.delete(puzzle)));
    }
    return shuffling.get(puzzle);
  }
  async function shuffleAt(puzzle, boundary, last) {
    let hash;
    try { hash = await o.blockHash(boundary); } catch (e) { console.error('shuffle: block hash', e.message); return; }
    const idx = last ? last.idx + 1 : 1;
    db.prepare('INSERT OR IGNORE INTO shuffles (puzzle, idx, height, hash, counter) VALUES (?, ?, ?, ?, 0)').run(puzzle, idx, boundary, hash);
    console.log(`pool: Shuffle ${Math.floor((boundary % 210000) / SHUFFLE_BLOCKS)}/1000 (the pool's #${idx}) for #${puzzle} at block ${boundary}`);
  }
  // the next chunk: a random retry first (in table order, whoever gave pieces back could tell who got them next),
  // never a found piece (nor one that holds a find's key, `keyed`); then the current Shuffle's next one, or with ranges
  // on a pack of up to `want` pieces out of those being worked on (`retry` then holds only pieces of ranges not opened
  // yet: a piece of an opened one given back is free again in its range). { chunk, n, retry }
  function nextChunk(puzzle, want) {
    const pick = () => {
      const m = db.prepare('SELECT (SELECT MIN(rowid) FROM retry) AS a, (SELECT MAX(rowid) FROM retry) AS b').get()   /* two selects: both in one read every row */;
      if (m.a == null) return null;
      const at = m.a + Number(randBelow(BigInt(m.b - m.a + 1)));
      return db.prepare('SELECT chunk FROM retry WHERE rowid >= ? AND +puzzle = ? ORDER BY rowid LIMIT 1').get(at, puzzle) || db.prepare('SELECT chunk FROM retry WHERE rowid >= ? AND +puzzle = ? ORDER BY rowid LIMIT 1').get(m.a, puzzle);
    };
    for (let r; (r = pick());) {
      db.prepare('DELETE FROM retry WHERE puzzle = ? AND chunk = ?').run(puzzle, r.chunk);
      if (!db.prepare("SELECT 1 FROM leases WHERE puzzle = ? AND chunk = ? AND status = 'found'").get(puzzle, r.chunk) && !db.prepare('SELECT 1 FROM keyed WHERE puzzle = ? AND chunk = ?').get(puzzle, r.chunk)) return { chunk: BigInt(r.chunk), n: 1, retry: true };
    }
    const cur = lastShuffle(puzzle);
    if (!cur) return null;
    if (KEYRANGES) { const p = KEYRANGES.take(puzzle, want || 1); return p && { chunk: p.chunk, n: p.n, retry: false }; }
    const count = chunkCount(puzzle), P = perm(puzzle, cur);
    let ctr = BigInt(cur.counter);
    for (let guard = 0; guard < 100000 && ctr < count; guard++) {
      const c = P.fwd(ctr); ctr++;
      // written down in the lease's transaction: a chunk an earlier Shuffle gave out is passed over
      if (db.prepare('INSERT OR IGNORE INTO issued (puzzle, chunk) VALUES (?, ?)').run(puzzle, c.toString()).changes) {
        db.prepare('UPDATE shuffles SET counter = ? WHERE puzzle = ? AND idx = ?').run(Number(ctr), puzzle, cur.idx);
        return { chunk: c, n: 1, retry: false };
      }
    }
    db.prepare('UPDATE shuffles SET counter = ? WHERE puzzle = ? AND idx = ?').run(Number(ctr), puzzle, cur.idx);
    return null; // this Shuffle is used up (or the range is done)
  }
  // the next slice for a slice lease, inside the lease's transaction, or null: a given-back one first (at random, as
  // retry), passing over slices that hold a find's key or are credited or found already; then the open split piece's
  // next; then a new piece from nextChunk() becomes the open split. The split is never closed early: a split that moved
  // on before its last slice would tell every slice searcher that a key was found there
  // a slice not to hand out: holds a find's key, credited (its bit: folded leases are gone), or a lease of it is open,
  // done or found
  const creditedBit = (puzzle, chunk, sub) => { const sp = db.prepare('SELECT map FROM splits WHERE puzzle = ? AND chunk = ?').get(puzzle, String(chunk)); return !!sp && (sp.map[sub >> 3] & (1 << (sub & 7))) !== 0; };
  const sliceGone = (puzzle, chunk, sub) => !!(db.prepare('SELECT 1 FROM subkeyed WHERE puzzle = ? AND chunk = ? AND sub = ?').get(puzzle, chunk, sub)
    || creditedBit(puzzle, chunk, sub)
    || db.prepare(`SELECT 1 FROM leases WHERE puzzle = ? AND chunk = ? AND sub <= ? AND sub > ? AND sub + COALESCE(subn, 1) > ? AND status IN ('found', 'done', 'open')`).get(puzzle, chunk, sub, sub - BATCH_MAX, sub));
  // want: how many slices in a row (a run from the open split; a given-back slice comes alone). { chunk, sub, n }
  function nextSlice(puzzle, want) {
    const pick = () => {
      const m = db.prepare('SELECT (SELECT rowid FROM subretry WHERE +puzzle = ? ORDER BY rowid LIMIT 1) AS a, (SELECT rowid FROM subretry WHERE +puzzle = ? ORDER BY rowid DESC LIMIT 1) AS b').get(puzzle, puzzle);
      if (m.a == null) return null;
      const at = m.a + Number(randBelow(BigInt(m.b - m.a + 1)));
      return db.prepare('SELECT chunk, sub FROM subretry WHERE rowid >= ? AND +puzzle = ? ORDER BY rowid LIMIT 1').get(at, puzzle);
    };
    for (let r; (r = pick());) {
      db.prepare('DELETE FROM subretry WHERE puzzle = ? AND chunk = ? AND sub = ?').run(puzzle, r.chunk, r.sub);
      if (!sliceGone(puzzle, r.chunk, r.sub)) return { chunk: BigInt(r.chunk), sub: r.sub, n: 1, retry: true };
    }
    for (let guard = 0; guard < 4; guard++) {
      let sp = db.prepare(`SELECT chunk, next FROM splits WHERE puzzle = ? AND next < ${SLICES} ORDER BY made LIMIT 1`).get(puzzle);
      if (!sp) {
        const nc = nextChunk(puzzle);
        if (!nc) return null;
        db.prepare('INSERT INTO splits (puzzle, chunk, next, done, made, map) VALUES (?, ?, 0, 0, ?, zeroblob(?))').run(puzzle, nc.chunk.toString(), now(), SLICES / 8);
        sp = { chunk: nc.chunk.toString(), next: 0 };
      }
      let s = sp.next;
      while (s < SLICES && sliceGone(puzzle, sp.chunk, s)) s++;
      // the run: from s on while the slices are free, at most `want` and to the split's end
      let e = s + 1;
      while (e < SLICES && e - s < (want || 1) && !sliceGone(puzzle, sp.chunk, e)) e++;
      db.prepare('UPDATE splits SET next = ? WHERE puzzle = ? AND chunk = ?').run(Math.min(SLICES, e), puzzle, sp.chunk);
      if (s < SLICES) return { chunk: BigInt(sp.chunk), sub: s, n: e - s, retry: false };
    }
    return null;
  }
  // a slice credited (sign 1) or taken back (-1): the split's count and its bit
  function splitMark(puzzle, chunk, sub, sign) {
    const sp = db.prepare('SELECT map, done FROM splits WHERE puzzle = ? AND chunk = ?').get(puzzle, String(chunk));
    if (!sp) return;
    const map = Buffer.from(sp.map), bit = 1 << (sub & 7), had = (map[sub >> 3] & bit) !== 0;
    if (sign > 0 === had) return;
    map[sub >> 3] = sign > 0 ? map[sub >> 3] | bit : map[sub >> 3] & ~bit;
    db.prepare('UPDATE splits SET map = ?, done = done + ? WHERE puzzle = ? AND chunk = ?').run(map, sign, puzzle, String(chunk));
    // every slice credited: the piece is; one taken back: it is not (it stays handed out, its slice is in `subretry`)
    if (KEYRANGES && sp.done + sign === SLICES) KEYRANGES.credit(puzzle, chunk, 1);
    else if (KEYRANGES && sp.done === SLICES) KEYRANGES.uncredit(puzzle, chunk, 1);
  }
  // every chunk handed out from the permuted order, by any Shuffle. On a database from before it, built once from the
  // Shuffles' counters (each position below a counter was handed out or skipped as handed out before) and the leases
  db.exec('CREATE TABLE IF NOT EXISTS issued (puzzle INTEGER, chunk TEXT, PRIMARY KEY (puzzle, chunk)) WITHOUT ROWID');
  // the pieces that hold a find's key found outside its lease's piece (closePiece): never handed out again
  db.exec('CREATE TABLE IF NOT EXISTS keyed (puzzle INTEGER, chunk TEXT, PRIMARY KEY (puzzle, chunk)) WITHOUT ROWID');
  if (metaGet('issued') === undefined) {
    atomic(() => {
      const add = db.prepare('INSERT OR IGNORE INTO issued (puzzle, chunk) VALUES (?, ?)');
      for (const sh of db.prepare('SELECT * FROM shuffles ORDER BY puzzle, idx').all()) {
        const P = permFor(sh.puzzle, sh);
        for (let i = 0n; i < BigInt(sh.counter); i++) add.run(sh.puzzle, P.fwd(i).toString());
      }
      db.exec('INSERT OR IGNORE INTO issued (puzzle, chunk) SELECT DISTINCT puzzle, chunk FROM leases');
      metaSet('issued', '1');
    });
  }
  // what the tables from before ranges say of a piece, asked once, when its range is opened: null: never handed out;
  // 'back': given back (out of `retry` here: from now on it is free in its range); 'out': held by an open lease, cut
  // into slices not all credited, or a find's; else handed out and neither: credited (its lease may be folded)
  function legacyPiece(puzzle, chunk) {
    if (db.prepare('DELETE FROM retry WHERE puzzle = ? AND chunk = ?').run(puzzle, chunk).changes) return keyedOrFound(puzzle, chunk) ? 'out' : 'back';
    if (!db.prepare('SELECT 1 FROM issued WHERE puzzle = ? AND chunk = ?').get(puzzle, chunk)) return null;
    const sp = db.prepare('SELECT done FROM splits WHERE puzzle = ? AND chunk = ?').get(puzzle, chunk);
    if (sp) return sp.done >= SLICES ? 'done' : 'out';
    return keyedOrFound(puzzle, chunk) || db.prepare("SELECT 1 FROM leases INDEXED BY leases_open WHERE status = 'open' AND puzzle = ? AND chunk = ?").get(puzzle, chunk) ? 'out' : 'done';
  }
  const keyedOrFound = (puzzle, chunk) => !!(db.prepare('SELECT 1 FROM keyed WHERE puzzle = ? AND chunk = ?').get(puzzle, chunk)
    || db.prepare("SELECT 1 FROM leases INDEXED BY leases_open WHERE status = 'found' AND puzzle = ? AND chunk = ?").get(puzzle, chunk));
  let KEYRANGES = null;
  if (envNum('POOL_RANGES', 0, 0, 1, true) === 1 || metaGet('ranges') === '1') {
    if (metaGet('ranges') !== '1') {
      atomic(() => {
        metaSet('ranges', '1');
        // A build from before ranges on this database would hand out again what they gave: the fingerprint it checks at
        // its start is no longer the one it knows
        metaSet('fingerprint', metaGet('fingerprint') + '/ranges');
        // a found piece is kept from going out by its lease; in a range by `keyed` (giveBack: another lease of the same
        // piece, credited before, may be redone)
        db.exec("INSERT OR IGNORE INTO keyed (puzzle, chunk) SELECT puzzle, chunk FROM leases INDEXED BY leases_open WHERE status = 'found' AND sub IS NULL");
      });
      console.log('pool: ranges on (for good: the pieces handed out from now on are kept in the ranges\' bits)');
    }
    KEYRANGES = require('./ranges.js').createRanges({
      db, pieces: chunkCount, order: (name, count) => permOf(hmac(name), count),
      bytes: (name, n) => crypto.createCipheriv('aes-256-ctr', hmac(name), Buffer.alloc(16)).update(Buffer.alloc(n)), shuffle: lastShuffle, legacy: legacyPiece,
      randomInt: (n) => crypto.randomInt(n), now: () => now(), open: RANGES_WORKING, packLog: Math.floor(Math.log2(PACK_MAX)),
    });
  }
  // the pieces a card gets in one lease: what it proved it searches in PACK_S, a power of two (see PACK_S above)
  function packFor(puzzle, who, ua) {
    const app = /^bbsearch (\S+)$/.exec(appOf(ua) || '');
    if (!KEYRANGES || !app || versionCmp(app[1], PACK_BBSEARCH) < 0 || !sliceable(puzzle)) return 1;
    const n = Math.floor(provenWhoOnly(who) * PACK_S / Number(chunkSize(puzzle)));
    return n < 2 ? 1 : Math.min(PACK_MAX, 1 << Math.min(7, Math.floor(Math.log2(n))));
  }

  // ---------- leases ----------
  function randBelow(n) { // uniform in [0, n): 8 extra bytes make the modulo bias negligible
    const bytes = Math.ceil(n.toString(16).length / 2) + 8;
    return BigInt('0x' + crypto.randomBytes(bytes).toString('hex')) % n;
  }
  // leases given per network in this minute and the one before: the last 60 s are `cur` and the share of `prev` still
  // in them (a sliding window in two numbers, however fast a farm)
  const leaseRate = new Map(), sliceRate = new Map(); // client -> { m (minute), cur, prev }: leases, slice leases
  function given(client, t, map = leaseRate) {
    const e = map.get(client), m = Math.floor(t / 60000);
    if (!e) return 0;
    const cur = e.m === m ? e.cur : 0, prev = e.m === m ? e.prev : e.m === m - 1 ? e.cur : 0;
    return cur + prev * (1 - (t % 60000) / 60000);
  }
  // a lease given: counted (a slice lease in both: it is a lease too)
  function counted(client, map = leaseRate) {
    const t = Date.now(), m = Math.floor(t / 60000), e = map.get(client);
    const n = e && e.m === m ? e : { m, cur: 0, prev: e && e.m === m - 1 ? e.cur : 0 };
    n.cur++;
    touch(map, client, n);
  }
  // over the slice lease rate: SLICES_PER_MIN plus 2 per slice credited a minute, at most SLICES_PER_MIN_CAP
  function sliceLimited(client) {
    const e = sliceRate.get(client);
    if (!e) return false;
    touch(sliceRate, client, e);
    const n = given(client, Date.now(), sliceRate);
    return n >= Math.min(SLICES_PER_MIN_CAP, SLICES_PER_MIN + RATE_PER_DONE * provenOf(client).slices * 60 / RATE_WINDOW);
  }
  // what a network proved lately, from its credited pieces (asked of the database only past the base limits, and
  // kept 10 s)
  const proven = new Map(); // client -> { t, done (leases), pieces, slices, browsers, keys }
  function provenOf(client) {
    const t = now(), c = proven.get(client);
    if (c && c.t > t - 10) return c;
    // whole pieces only for the piece limits; slices for the slice limit
    const { n: done, p: pieces } = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(pn, 1)), 0) AS p FROM leases WHERE client = ? AND status = 'done' AND done_at > ? AND sub IS NULL").get(client, t - RATE_WINDOW);
    const slices = db.prepare("SELECT COALESCE(SUM(COALESCE(subn, 1)), 0) AS n FROM leases WHERE client = ? AND status = 'done' AND done_at > ? AND sub IS NOT NULL").get(client, t - RATE_WINDOW).n;
    const browsers = db.prepare("SELECT COUNT(DISTINCT who) AS n FROM leases WHERE client = ? AND status = 'done' AND done_at > ?").get(client, t - OPEN_WINDOW).n;
    // the keys of them all, each piece at its own puzzle's size (a piece of an older target can be smaller)
    const keys = db.prepare(`SELECT COALESCE(SUM(CASE WHEN sub IS NULL THEN (1 << MIN(puzzle - 1, ${CHUNK_BITS})) * COALESCE(pn, 1) ELSE ${Number(SLICE_SIZE)} * COALESCE(subn, 1) END), 0) AS k FROM leases WHERE client = ? AND status = 'done' AND done_at > ?`).get(client, t - RATE_WINDOW).k;
    const v = { t, done, pieces, slices, browsers, keys };
    touch(proven, client, v);
    return v;
  }
  // over the lease rate (a network at it is touched, so its counter is never the oldest while it asks)
  function limited(client) {
    const e = leaseRate.get(client);
    if (!e) return false;
    touch(leaseRate, client, e);
    const n = given(client, Date.now());
    return n >= LEASES_PER_MIN && n >= LEASES_PER_MIN + RATE_PER_DONE * provenOf(client).done * 60 / RATE_WINDOW;
  }
  // open pieces at its limit
  // Pieces asked for ahead in runs (body.pieces) are held open while they wait their turn: a lease asked with `pieces` may take a
  // network up to twice what it was credited in PIECES_S over the limit, earned by real work only (so past OPEN_CAP
  // too: a farm of 60 cards each holding its run and the next). A flood of leases with no reports earns nothing here;
  // a lease asked for alone is held to the limit as before
  // (in pieces: a pack earns what its pieces would one by one, or a farm of cards on packs would lose its allowance)
  const openEarned = (p) => Math.ceil(2 * PIECES_S * p.pieces / RATE_WINDOW);
  const tooOpen = (client, open, run) => {
    if (open < MAX_OPEN) return false;
    const p = provenOf(client);
    return open >= Math.min(OPEN_CAP, MAX_OPEN + OPEN_PER_BROWSER * p.browsers) + (run ? openEarned(p) : 0);
  };

  // the radar's first target without a mined claim. Until the claim is mined the pool goes on with a found puzzle as
  // if nothing happened: nothing about a find shows before its claim is in a block. Passed for good once it is (also
  // once the find is claimed or taken, before the radar reads the spend)
  function target() {
    const done = new Set(finds.passed());
    for (const n of (o.targets ? o.targets() : [o.target()]) || []) if (n && !done.has(n)) return n;
    return null;
  }

  // which of the 160 puzzles' own addresses `a` is (0: none), compared as payout addresses are (normAddr). The one
  // check for the lease, finds.js (a payout address, a vault file's address) and the vault's notices
  function puzzleOf(a) {
    const x = normAddr(a);
    if (!x) return 0;
    for (let n = 1; n <= 160; n++) { const p = o.address(n); if (p && normAddr(p) === x) return n; }
    return 0;
  }
  const isPuzzle = (a) => puzzleOf(a) > 0;
  // At a Shuffle's boundary a lease waits for the block's hash at most this long, then takes the Shuffle before (the
  // new one comes in when the hash does): well under nginx's 30 s, so no lease is written after its 504
  const SHUFFLE_WAIT_MS = envNum('POOL_SHUFFLE_WAIT_MS', 8000, 0, 25000, true);
  // a lease request: one piece (or a run of slices) as always, or with `pieces` (2..PIECES_MAX, whole pieces only)
  // { leases: [...] }, each one as a single lease's answer. Asked one by one under every limit: past the first, a
  // refusal ends the run with what it got
  async function lease(body, client, ua) {
    const n = Math.floor(Number(body.pieces) || 0);
    if (n < 2 || body.size === 'slice') return leaseOne(body, client, false, ua);
    const who = /^[0-9a-f]{32}$/.test(String(body.who || '')) ? hmac('who', body.who).toString('hex').slice(0, 16) : null;
    const puzzle = target(), size = puzzle ? Number(chunkSize(puzzle)) : 0;
    const want = Math.max(1, Math.min(PIECES_MAX, n, size ? Math.floor(provenWhoOnly(who) * PIECES_S / size) : 1));
    const got = [], t0 = Date.now();
    for (let i = 0; i < want; i++) {
      // only the first piece waits for a Shuffle (each wait could be SHUFFLE_WAIT_MS: a run must answer well inside
      // nginx's 30 s, or its leases are written after the client gave up); the run ends with what it got at a
      // boundary still pending, or past SHUFFLE_WAIT_MS in all
      if (i && Date.now() - t0 > SHUFFLE_WAIT_MS) break;
      // (a pack only as the first: later ones would pile up behind it on one card)
      const r = await leaseOne(body, client, i > 0, i ? null : ua);
      if (r[0] !== 200) { if (!got.length) return r; break; }
      // a pack is a run's work in one lease: it goes out alone
      got.push(r[1]);
      if (r[1].pieces > 1) break;
      runIds.set(r[1].lease, now());
      // the event loop free between pieces (pings and the live stream wait out no whole run)
      await new Promise((res) => setImmediate(res));
    }
    // kept only while it counts in liveRates (issued within alive())
    if (runIds.size > 20000) for (const [id, t] of runIds) if (t <= now() - alive()) runIds.delete(id);
    return [200, { leases: got }];
  }
  // the leases of runs issued lately (id -> issued, s): one not pinged yet waits its turn on its card, so liveRates
  // counts a card's such leases as one tab at most, not one for every two
  const runIds = new Map();
  const RUN_PENDING = [503, { error: 'a Shuffle is pending' }];
  async function leaseOne(body, client, noWait, ua) {
    const puzzle = target();
    if (!puzzle) return [503, { error: 'no open puzzle to search' }];
    // required: the commitment and claim are made the moment a key is found
    const addr = normAddr(body.addr) || null;
    if (!addr) return [400, { error: 'a payout address is required to search: if your browser finds the key, your share goes to it' }];
    if (!TX.isAddress(addr)) return [400, { error: 'not a Bitcoin mainnet address' }];
    if (isPuzzle(addr)) return [400, { error: 'that is a puzzle address, not yours' }];
    // an address merged into another gets no new pieces or slices: a find under it would pay the finder's bonus to
    // it, not to the address kept (what it still holds is credited there, credit())
    const into = mergedTo(addr);
    // (400: every bbsearch and 3BMiner release stops on it and shows the words; a 409 they would ask again forever)
    if (into) return [400, { error: 'this address was merged into ' + into + ': search under that address', merged_into: into }];
    let ref = normAddr(body.ref) || null;
    // an invite link of an address merged since invites for the address kept
    if (ref) ref = mergedTo(ref) || ref;
    if (ref && (!TX.isAddress(ref) || ref === addr || isPuzzle(ref))) ref = null;
    const slots = Math.min(TARGETS, Math.floor(Number(body.slots) || 0));
    if (slots < TARGETS) return [426, { error: 'this page is out of date: reload it to go on searching' }];
    const who = /^[0-9a-f]{32}$/.test(String(body.who || '')) ? hmac('who', body.who).toString('hex').slice(0, 16) : null;
    // the name of the device or machine, shown on the searcher's page (bbsearch --worker, a board's or a browser's
    // name). The rule lives here: letters, digits . _ - and spaces kept, any other character a dash, at most 32; a name
    // with no letter or digit left is none. Never refused
    const wk = typeof body.worker === 'string' ? body.worker.replace(/[^A-Za-z0-9._ -]/g, '-').trim().slice(0, 32) : '';
    const worker = /[A-Za-z0-9]/.test(wk) ? wk : null;
    // a slice only when asked for (see SLICES_ON); a browser that proved it searches a piece in SLICE_PIECE_S gets one.
    // Slice leases count under their own limit only (SLICES_PER_MIN), pieces under LEASES_PER_MIN
    const proved = provenWhoOnly(who), slice = SLICES_ON && body.size === 'slice' && sliceable(puzzle) && proved < SLICE_RATE_MAX;
    // a run of slices: as many as asked (body.slices), at most BATCH_MAX and what this browser proved in BATCH_S
    const want = slice ? Math.max(1, Math.min(BATCH_MAX, Math.floor(Number(body.slices) || 1), Math.floor(proved * BATCH_S / Number(SLICE_SIZE)) || 1)) : 0;
    if (slice ? sliceLimited(client) : limited(client)) { refused(slice ? 'slices' : 'rate', client, addr); return [429, { error: 'too many requests, please slow down' }]; }
    // BPRX shadow mode: a client that can (bprx_proof) may get a proof task first (search a block again, paths back),
    // under the same rate limit as a piece. A fault in it is logged and the client gets a piece as without it
    if (SHADOW.on && !slice && body.bprx_proof === true && !(Number(body.pieces) >= 2)) {
      let task = null;
      try { task = SHADOW.proofLease(body, who, addr, client); } catch (e) { console.error('pool: bprx proof lease:', e.message); }
      if (task) return [200, task];
    }
    let open = openCount('client', client), openAddr = openCount('addr', addr);
    // asked for with `pieces` (bbsearch sends it always, 1 too): the open limit counts what the network earned
    const run = !slice && body.pieces != null;
    const TOO_BACK = [429, { error: 'too many pieces given back unsearched in the last 24 hours: please search the pieces you take to the end' }];
    const TOO_OPEN = [429, { error: 'too many pieces open at once. Finish or release one first' }];
    // the refusal (logged) when open pieces or pieces given back are over their limits, else null
    const overLimit = () => {
      if (tooOpen(client, open, run)) { refused('open', client, addr, open, openAddr); return TOO_OPEN; }
      if (tooBack(addr, client)) { refused('back', client, addr, open, openAddr); return TOO_BACK; }
      return null;
    };
    const over = overLimit();
    if (over) return over;
    const shuffle = maybeShuffle(puzzle);
    if (shuffle && noWait) return RUN_PENDING;
    if (shuffle) {
      let t;
      await Promise.race([shuffle, new Promise((r) => { t = setTimeout(r, SHUFFLE_WAIT_MS); })]);
      clearTimeout(t);
    }
    const id = crypto.randomBytes(16).toString('hex'), exp = now() + LEASE_MIN * 60, tms = Date.now();
    let size = slice ? SLICE_SIZE : chunkSize(puzzle);
    // chunk and lease in one transaction, or a crash loses the chunk (counter moved, no lease or retry holds it)
    let nc = null, from = 0n, to = 0n, offsets = [], nChecks = 0, no = null;
    atomic(() => {
      // the limits again after a wait for the Shuffle: requests that passed them above at once (all waiting on it)
      // must not all get one. With no wait nothing ran between the checks above and here
      if (shuffle) {
        open = openCount('client', client); openAddr = openCount('addr', addr);
        no = overLimit();
        if (no) return;
        // and a merge of this address while it waited
        if (mergedTo(addr)) { no = [400, { error: 'this address was merged into ' + mergedTo(addr) + ': search under that address', merged_into: mergedTo(addr) }]; return; }
      }
      nc = slice ? nextSlice(puzzle, want) : nextChunk(puzzle, packFor(puzzle, who, ua));
      if (!nc) return;
      size *= BigInt(nc.n);
      ({ from, to } = piece(puzzle, nc.chunk, slice ? nc.sub : null, nc.n));
      const most = Math.min(slots - 2, Number(size) - 1);
      nChecks = Math.min(most, 1 + poisson(CHECKS_MEAN - 1, most));
      // always slots - 1 places (timing); the first nChecks are the checks. 16 random bytes each: modulo bias negligible
      const seen = new Set();
      const rb = crypto.randomBytes((slots + 8) * 16);
      for (let i = 0; offsets.length < Math.min(slots - 1, Number(size)); i++) {
        const x = i < slots + 8 ? ((rb.readBigUInt64BE(i * 16) << 64n) | rb.readBigUInt64BE(i * 16 + 8)) % size : randBelow(size);
        if (!seen.has(x)) { seen.add(x); offsets.push(x); }
      }
      db.prepare("INSERT INTO leases (id, puzzle, chunk, sub, subn, addr, client, issued, expires, status, ref, open_client, open_addr, who, issued_ms, worker, pn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)")
        .run(id, puzzle, nc.chunk.toString(), slice ? nc.sub : null, slice && nc.n > 1 ? nc.n : null, addr, client, Math.floor(tms / 1000), exp, ref, open + 1, openAddr + 1, who, tms, worker, !slice && nc.n > 1 ? nc.n : null);
      // its check keys' offsets, kept while it is open (lease_checks above)
      db.prepare('INSERT INTO lease_checks (id, checks) VALUES (?, ?)').run(id, JSON.stringify(offsets.slice(0, nChecks).map((x) => x.toString(16))));
    });
    if (no) return no;
    if (!nc) return [503, { error: 'no chunk available right now' }];
    counted(client, slice ? sliceRate : leaseRate);
    const checks = (await RINGERS.hashes(from, offsets)).slice(0, nChecks);
    // decoys: random 160-bit values
    const dec = crypto.randomBytes(20 * (slots - 1 - checks.length)).toString('hex');
    for (let i = 0; checks.length < slots - 1; i += 40) checks.push(dec.slice(i, i + 40));
    // the puzzle's target first, then checks and decoys shuffled
    const ob = crypto.randomBytes(6 * checks.length);
    const order = checks.map((c, i) => [ob.readUIntLE(6 * i, 6), c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    return [200, {
      lease: id, puzzle, address: o.address(puzzle), from: '0x' + from.toString(16), to: '0x' + to.toString(16),
      keys: Number(size), size: slice ? 'slice' : 'piece', slices: slice ? nc.n : undefined, pieces: !slice && nc.n > 1 ? nc.n : undefined, targets: [S.addressToHash160(o.address(puzzle))].concat(order), expires: exp,
      // how long past its end and grace the pool may still hold the piece for an outage in front of it (s): the page
      // keeps a report it cannot get through that much longer (web/pool.js reportDeadline)
      hold: HOLD_MAX,
      ping_s: pingS(),
      // the finder's page builds the commitment offline at the find, so it needs this now
      pool_payout: PAYOUT || null,
      // BPRX shadow mode: the fingerprint the pool asks for (absent while off: old clients see nothing new)
      bprx: SHADOW.on ? bprxInfo(puzzle, slice ? SLICE_SIZE : chunkSize(puzzle), nc.n) : undefined,
    }];
  }

  // the lease's BPRX ask; a fault in it costs the ask only, never the lease
  function bprxInfo(puzzle, size, n) { try { return SHADOW.leaseInfo(puzzle, size, n); } catch (e) { console.error('pool: bprx lease info:', e.message); return undefined; } }

  // inside atomic: mark the lease and put its chunk on the retry list (a slice: the slice on `subretry`, unless it holds
  // a find's key). Every caller must read `sub` with the lease: without it a slice would go back as its whole piece,
  // searched twice and credited twice
  function giveBack(l, status, extra = {}) {
    if (!('sub' in l) || !('subn' in l) || !('pn' in l)) throw new Error('giveBack: the lease row has no `sub`, `subn` or `pn`');
    const cols = Object.keys(extra);
    db.prepare(`UPDATE leases SET status = ?${cols.map((c) => ', ' + c + ' = ?').join('')} WHERE id = ?`).run(status, ...cols.map((c) => extra[c]), l.id);
    // pieces of an opened range are free again there, but for those that hold a find's key
    if (l.sub == null && KEYRANGES && KEYRANGES.giveBack(l.puzzle, l.chunk, piecesOf(l))) {
      const a = BigInt(l.chunk), b = a + BigInt(piecesOf(l));
      for (const k of db.prepare('SELECT chunk FROM keyed WHERE puzzle = ?').all(l.puzzle)) if (BigInt(k.chunk) >= a && BigInt(k.chunk) < b) KEYRANGES.close(l.puzzle, k.chunk, 1);
    } else if (l.sub == null) db.prepare('INSERT OR IGNORE INTO retry (puzzle, chunk) VALUES (?, ?)').run(l.puzzle, l.chunk);
    // each slice of a run back on its own (one that holds a find's key never)
    else for (let k = l.sub; k < l.sub + subsOf(l); k++) if (!db.prepare('SELECT 1 FROM subkeyed WHERE puzzle = ? AND chunk = ? AND sub = ?').get(l.puzzle, l.chunk, k)) db.prepare('INSERT OR IGNORE INTO subretry (puzzle, chunk, sub) VALUES (?, ?, ?)').run(l.puzzle, l.chunk, k);
  }
  // inside atomic: credit (1) or take back (-1; the address is then fixed by recount())
  function credit(l, sign) {
    const size = Number(leaseSize(l)), sl = l.sub != null, col = sl ? 'slices' : 'chunks', cnt = sl ? subsOf(l) : piecesOf(l);
    db.prepare(`INSERT INTO totals (puzzle, ${col}, keys) VALUES (?, ?, ?) ON CONFLICT(puzzle) DO UPDATE SET ${col} = ${col} + excluded.${col}, keys = keys + excluded.keys`).run(l.puzzle, sign * cnt, sign * size);
    if (sl) for (let k = l.sub; k < l.sub + cnt; k++) splitMark(l.puzzle, l.chunk, k, sign);
    // (taken back: giveBack() did it)
    else if (KEYRANGES && sign > 0) KEYRANGES.credit(l.puzzle, l.chunk, cnt);
    if (!l.addr) return;
    if (sign < 0) return;
    // a piece searched under an address merged since: credited to the address kept (its lease row too, so a redo
    // and recount() find it there)
    const fwd = mergedTo(l.addr);
    if (fwd) { db.prepare('UPDATE leases SET addr = ? WHERE id = ?').run(fwd, l.id); l.addr = fwd; }
    // its invite the same way, never one to itself
    if (l.ref) { const r = mergedTo(l.ref) || l.ref; l.ref = r === l.addr ? null : r; }
    // a searcher row only from the first credited piece or slice; the invite with it
    if (!db.prepare('SELECT 1 FROM players WHERE addr = ?').get(l.addr)) db.prepare('INSERT INTO players (addr, first, last) VALUES (?, (SELECT MIN(issued) FROM leases WHERE addr = ?), ?)').run(l.addr, l.addr, now());
    db.prepare('UPDATE players SET ref = ? WHERE addr = ? AND ref IS NULL AND chunks = 0 AND slices = 0 AND ? IS NOT NULL').run(l.ref || null, l.addr, l.ref || null);
    db.prepare(`UPDATE players SET joined = COALESCE(joined, ?), ${col} = ${col} + ?, keys = keys + ?, last = ? WHERE addr = ?`).run(now(), cnt, size, now(), l.addr);
    db.prepare(`INSERT INTO puzzle_players (puzzle, addr, ${col}, keys) VALUES (?, ?, ?, ?) ON CONFLICT (puzzle, addr) DO UPDATE SET ${col} = ${col} + excluded.${col}, keys = keys + excluded.keys`).run(l.puzzle, l.addr, cnt, size);
    if (EARLY_ON) db.prepare('UPDATE players SET early = ? WHERE addr = ? AND early IS NULL AND keys >= ?').run(now(), l.addr, EARLY_KEYS);
  }

  // rebuild a searcher row from its still-credited pieces and slices (those folded included) after a redo (none left:
  // row and invite go); the history caches are dropped as they counted the pieces taken back
  function recount(addr) {
    // an address merged away has no row of its own: the address kept is counted, with the credited leases still
    // under the addresses merged into it (mergeMove() has not moved them all yet)
    addr = mergedTo(addr) || addr;
    const all = '(SELECT ?1 UNION ALL SELECT src FROM merges WHERE dst = ?1)';
    const rows = db.prepare(`SELECT puzzle, SUM(${PCS}) AS n, SUM(${SUBS}) AS ns, MIN(issued) AS first, MIN(done_at) AS joined, MAX(done_at) AS last FROM leases
      WHERE addr IN ${all} AND status = 'done' GROUP BY puzzle`).all(addr)
      .concat(db.prepare(`SELECT puzzle, pieces AS n, n AS ns, first, joined, last FROM slice_folds WHERE addr IN ${all}`).all(addr));
    db.prepare('DELETE FROM puzzle_players WHERE addr = ?').run(addr);
    if (!rows.length) db.prepare('DELETE FROM players WHERE addr = ?').run(addr);
    else {
      const per = new Map();
      for (const r of rows) {
        const x = per.get(r.puzzle) || { n: 0, ns: 0 };
        x.n += r.n; x.ns += r.ns; per.set(r.puzzle, x);
      }
      for (const [pz, x] of per) {
        db.prepare('INSERT INTO puzzle_players (puzzle, addr, chunks, slices, keys) VALUES (?, ?, ?, ?, ?)').run(pz, addr, x.n, x.ns, x.n * Number(chunkSize(pz)) + x.ns * Number(SLICE_SIZE));
      }
      const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
      // (a fold may have no date: never a 0 for it)
      const ext = (m, f) => { const v = rows.map(f).filter((x) => x != null); return v.length ? m(...v) : null; };
      db.prepare('UPDATE players SET chunks = ?, slices = ?, keys = ?, first = ?, last = ?, joined = ? WHERE addr = ?').run(sum((r) => r.n), sum((r) => r.ns),
        sum((r) => r.n * Number(chunkSize(r.puzzle)) + r.ns * Number(SLICE_SIZE)),
        ext(Math.min, (r) => r.first), ext(Math.max, (r) => r.last), ext(Math.min, (r) => r.joined), addr);
    }
    histCache.clear(); playersCache = null; sharesCache = null;
  }
  // puzzle_players from the credited pieces and slices (those folded included), as recount() per address: on the first
  // start with the table (empty while players is not)
  function fillPuzzlePlayers() {
    if (db.prepare('SELECT 1 FROM puzzle_players LIMIT 1').get() || !db.prepare('SELECT 1 FROM players LIMIT 1').get()) return 0;
    const per = new Map();
    const add = (pz, addr, n, ns) => {
      if (!addr) return;
      addr = normAddr(addr); // early leases kept the address as typed
      const k = pz + ' ' + addr, x = per.get(k) || { pz, addr, n: 0, ns: 0 };
      x.n += n; x.ns += ns; per.set(k, x);
    };
    for (const r of db.prepare(`SELECT puzzle, addr, SUM(${PCS}) AS n, SUM(${SUBS}) AS ns FROM leases WHERE status = 'done' AND addr IS NOT NULL GROUP BY puzzle, addr`).iterate()) add(r.puzzle, r.addr, r.n, r.ns);
    for (const r of db.prepare('SELECT puzzle, addr, pieces, n FROM slice_folds').iterate()) add(r.puzzle, r.addr, r.pieces, r.n);
    atomic(() => {
      for (const x of per.values()) {
        db.prepare('INSERT INTO puzzle_players (puzzle, addr, chunks, slices, keys) VALUES (?, ?, ?, ?, ?)').run(x.pz, x.addr, x.n, x.ns, x.n * Number(chunkSize(x.pz)) + x.ns * Number(SLICE_SIZE));
      }
    });
    console.log(`pool: puzzle_players filled from the credited pieces: ${per.size} rows`);
    return per.size;
  }
  fillPuzzlePlayers();

  // ---------- merging two addresses of one owner (POST /api/pool/merge) ----------
  // The owner signs one message with each address (a wallet's "sign message": the 65-byte signature, Electrum style or
  // BIP-137, or BIP-322 simple; msgsig.js). Every credit of `from` then belongs to `to`, at once and for good: its
  // credited pieces and slices (leases, slice folds), its charts and devices, its invites both ways, and the rating
  // over all puzzles and of each one (recount(to)). Open leases stay under `from` (a find on one is committed to that
  // address and must keep it); when they are reported they are credited to `to` (credit()). From then on `from` gets
  // no new pieces or slices (leaseOne: 400). A find already made keeps the shares it froze. Only credited leases move: a find on any lease of `from`, even one
  // moved, is taken with `from` as its payout (finds.js, mergedTo). The same rule for
  // everyone: two valid signatures, nothing else.
  // The signatures are kept and listed (GET /api/pool/merges), so anyone can check every merge.
  db.exec(`CREATE TABLE IF NOT EXISTS merges (src TEXT PRIMARY KEY, dst TEXT NOT NULL, signed_to TEXT NOT NULL, at INTEGER NOT NULL, sig_src TEXT NOT NULL,
      sig_dst TEXT NOT NULL, keys REAL DEFAULT 0, chunks INTEGER DEFAULT 0, slices INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS merges_dst ON merges (dst);`);
  const MSG = require('./msgsig.js');
  MSG.init(TX);
  // the exact text both addresses sign (one line, as wallets' message boxes keep it)
  const mergeMessage = (from, to) => `BumbleBeam puzzle pool: I own both addresses. Move all work of ${from} to ${to}`;
  // where an address's credit goes now: the address it was merged into, or null
  const mergedTo = (addr) => (addr ? (db.prepare('SELECT dst FROM merges WHERE src = ?').get(addr) || {}).dst || null : null);
  // merge tries a network may make (each one costs two signature checks: a few ms of BigInt work)
  const MERGE_PER_MIN = envNum('POOL_MERGE_PER_MIN', 6, 1, 1000);
  // and all networks together: the tries that come as far as the signatures (many networks at once still cost the
  // event loop at most this many checks a minute, ~2-4 ms each; garbage tries never use it up for the others)
  const MERGE_ALL_PER_MIN = envNum('POOL_MERGE_ALL_PER_MIN', 600, 1, 100000);
  const mergeTries = new Map();
  let mergeAll = [];
  function mergeLimited(client) {
    const t = now(), w = (mergeTries.get(client) || []).filter((x) => x > t - 60);
    w.push(t); touch(mergeTries, client, w);
    return w.length > MERGE_PER_MIN;
  }
  function mergeAllLimited() {
    const t = now();
    mergeAll = mergeAll.filter((x) => x > t - 60);
    if (mergeAll.length >= MERGE_ALL_PER_MIN) return true;
    mergeAll.push(t);
    return false;
  }
  function mergeCheck(body) {
    const from = normAddr(body && body.from), to = normAddr(body && body.to);
    if (!TX.isAddress(from) || !TX.isAddress(to)) return [400, { error: 'both addresses must be Bitcoin mainnet addresses' }];
    if (from === to) return [400, { error: 'the two addresses are the same' }];
    if (isPuzzle(from) || isPuzzle(to)) return [400, { error: 'that is a puzzle address, not yours' }];
    const was = mergedTo(from);
    if (was) return [409, { error: 'this address was already merged into ' + was, merged_into: was }];
    const toWas = mergedTo(to);
    if (toWas) return [409, { error: 'the address to keep was itself merged into ' + toWas + ': keep that one', merged_into: toWas }];
    const p = db.prepare('SELECT chunks, slices, keys FROM players WHERE addr = ?').get(from);
    if (!p || !(p.chunks > 0 || p.slices > 0)) return [404, { error: 'this address has no credited work to move' }];
    return [200, { from, to, message: mergeMessage(from, to), keys: p.keys, chunks: p.chunks, slices: p.slices || 0 }];
  }
  function merge(body, client) {
    if (mergeLimited(client)) return [429, { error: 'too many requests, please slow down' }];
    const c = mergeCheck(body);
    if (c[0] !== 200) return c;
    const { from, to, message } = c[1];
    const sf = String(body.sig_from || '').trim(), st = String(body.sig_to || '').trim();
    // (two signatures that are not even of a signature's form never use up the others' checks)
    if (!MSG.plausible(sf)) return [403, { error: 'the signature of the address to merge does not match the message', message }];
    if (!MSG.plausible(st)) return [403, { error: 'the signature of the address to keep does not match the message', message }];
    if (mergeAllLimited()) return [429, { error: 'too many merges at once, please try again in a minute' }];
    if (!MSG.verify(from, message, sf)) return [403, { error: 'the signature of the address to merge does not match the message', message }];
    if (!MSG.verify(to, message, st)) return [403, { error: 'the signature of the address to keep does not match the message', message }];
    const r = atomic(() => {
      // checked again inside the transaction (two requests at once)
      if (mergedTo(from) || mergedTo(to)) return null;
      const p = db.prepare('SELECT * FROM players WHERE addr = ?').get(from);
      if (!p) return null;
      const keep = db.prepare('SELECT * FROM players WHERE addr = ?').get(to);
      // the credited lease rows move after this, in batches (mergeMove: a farm's millions of rows would stop the API
      // for long); the counts move here, so the kept address has all its work at once. (leases.ref needs no move:
      // credit() reads it through mergedTo)
      db.prepare(`INSERT INTO slice_folds (addr, puzzle, n, pieces, first, joined, last) SELECT ?, puzzle, n, pieces, first, joined, last FROM slice_folds WHERE addr = ? AND true
        ON CONFLICT (addr, puzzle) DO UPDATE SET n = n + excluded.n, pieces = pieces + excluded.pieces, first = MIN(first, excluded.first), joined = MIN(COALESCE(joined, excluded.joined), COALESCE(excluded.joined, joined)), last = MAX(last, excluded.last)`).run(to, from);
      db.prepare('DELETE FROM slice_folds WHERE addr = ?').run(from);
      for (const t of ['addr_5m', 'addr_1h']) {
        db.prepare(`INSERT INTO ${t} (addr, t, keys) SELECT ?, t, keys FROM ${t} WHERE addr = ? AND true ON CONFLICT (addr, t) DO UPDATE SET keys = keys + excluded.keys`).run(to, from);
        db.prepare(`DELETE FROM ${t} WHERE addr = ?`).run(from);
      }
      db.prepare(`INSERT INTO addr_devices (addr, dev, h, pieces, slices, keys, last, gpu, worker, app) SELECT ?, dev, h, pieces, slices, keys, last, gpu, worker, app FROM addr_devices WHERE addr = ? AND true
        ON CONFLICT (addr, dev, h) DO UPDATE SET pieces = pieces + excluded.pieces, slices = slices + excluded.slices, keys = keys + excluded.keys, last = MAX(last, excluded.last),
          gpu = COALESCE(gpu, excluded.gpu), worker = COALESCE(worker, excluded.worker), app = COALESCE(app, excluded.app)`).run(to, from);
      db.prepare('DELETE FROM addr_devices WHERE addr = ?').run(from);
      // the searcher row: the kept address's own invite, else the merged one's (never an invite to itself); those
      // invited by the merged address now count as the kept one's; the earliest "early bird"
      const cand = keep && keep.ref ? keep.ref : p.ref, ref = cand && cand !== from && cand !== to ? cand : null;
      if (!keep) db.prepare('INSERT INTO players (addr, first, last, joined) VALUES (?, ?, ?, ?)').run(to, p.first, p.last, p.joined);
      else db.prepare(`UPDATE players SET first = MIN(COALESCE(first, ?1), COALESCE(?1, first)), last = MAX(COALESCE(last, ?2), COALESCE(?2, last)),
        joined = MIN(COALESCE(joined, ?3), COALESCE(?3, joined)) WHERE addr = ?4`).run(p.first, p.last, p.joined, to);
      db.prepare('UPDATE players SET chunks = chunks + ?, slices = slices + ?, keys = keys + ? WHERE addr = ?').run(p.chunks || 0, p.slices || 0, p.keys || 0, to);
      db.prepare(`INSERT INTO puzzle_players (puzzle, addr, chunks, slices, keys) SELECT puzzle, ?, chunks, slices, keys FROM puzzle_players WHERE addr = ? AND true
        ON CONFLICT (puzzle, addr) DO UPDATE SET chunks = chunks + excluded.chunks, slices = slices + excluded.slices, keys = keys + excluded.keys`).run(to, from);
      const early = [p.early, keep && keep.early].filter((x) => x != null);
      db.prepare('UPDATE players SET ref = ?, early = ? WHERE addr = ?').run(ref, early.length ? Math.min(...early) : null, to);
      db.prepare('UPDATE players SET ref = ? WHERE ref = ? AND addr <> ?').run(to, from, to);
      db.prepare('UPDATE players SET ref = NULL WHERE addr = ? AND ref = ?').run(to, to);
      db.prepare('DELETE FROM players WHERE addr = ?').run(from);
      db.prepare('DELETE FROM puzzle_players WHERE addr = ?').run(from);
      // an address merged into `from` before now goes to `to` too (one step, never a chain; `signed_to` keeps the
      // address its signatures name)
      db.prepare('UPDATE merges SET dst = ? WHERE dst = ?').run(to, from);
      db.prepare('INSERT INTO merges (src, dst, signed_to, at, sig_src, sig_dst, keys, chunks, slices) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(from, to, to, now(), sf, st, p.keys, p.chunks, p.slices || 0);
      return { keys: p.keys, chunks: p.chunks, slices: p.slices || 0 };
    });
    if (!r) return [409, { error: 'this address was merged a moment ago' }];
    histCache.clear(); playersCache = null; sharesCache = null; meHist.clear(); meDev.clear();
    mergeMove();
    console.log(`pool: merged ${from} into ${to} (${r.chunks} pieces, ${r.slices} slices)`);
    if (o.notify) o.notify(`🔗 Merged ${short(from)} into ${short(to)}: ${r.chunks} pieces, ${r.slices} slices (both signatures checked)`);
    return [200, { ok: true, from, to, keys: r.keys, chunks: r.chunks, slices: r.slices }];
  }
  // the credited lease rows of merged addresses onto the addresses kept, MOVE_BATCH a turn of the event loop (the
  // counts moved with the merge; recount() reads both meanwhile). Started by a merge and at the end of createPool (one
  // cut short by a restart goes on). The update trigger of back_counts is dropped for a batch (its four upserts a row
  // took minutes for a farm) and its counts moved here in one statement a side (~12 us a row, ~40 ms a batch)
  const MOVE_BATCH = envNum('POOL_MERGE_MOVE_BATCH', 2000, 1, 1e6);
  db.exec('CREATE TEMP TABLE IF NOT EXISTS merge_move (id TEXT PRIMARY KEY)');
  const moveBack = (sign) => `INSERT INTO back_counts (col, k, m, ${BACK_COLS.join(', ')}) SELECT 'addr', ?, CAST(COALESCE(l.issued, 0) AS INTEGER) / 60,
      ${BACK_OF('l').map((x) => `${sign}SUM(COALESCE(${x}, 0))`).join(', ')} FROM merge_move v CROSS JOIN leases l ON l.id = v.id WHERE COALESCE(l.issued, 0) > ${backFromSql}
      GROUP BY 3 ON CONFLICT (col, k, m) DO UPDATE SET ${BACK_COLS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}`;
  let moving = null;
  function mergeMove() {
    if (moving) return moving;
    moving = new Promise((resolve) => {
      const step = () => {
        let more = false;
        if (!stopped) try {
          more = atomic(() => {
            // folded slices of an address merged away (a fold by an older build, or one cut in): to the address kept
            if (db.prepare('SELECT 1 FROM slice_folds f JOIN merges m ON m.src = f.addr LIMIT 1').get()) {
              db.prepare(`INSERT INTO slice_folds (addr, puzzle, n, pieces, first, joined, last) SELECT m.dst, f.puzzle, f.n, f.pieces, f.first, f.joined, f.last FROM slice_folds f JOIN merges m ON m.src = f.addr WHERE true
                ON CONFLICT (addr, puzzle) DO UPDATE SET n = n + excluded.n, pieces = pieces + excluded.pieces, first = MIN(first, excluded.first), joined = MIN(COALESCE(joined, excluded.joined), COALESCE(excluded.joined, joined)), last = MAX(last, excluded.last)`).run();
              db.prepare('DELETE FROM slice_folds WHERE addr IN (SELECT src FROM merges)').run();
            }
            const m = db.prepare("SELECT src, dst FROM merges m WHERE EXISTS (SELECT 1 FROM leases WHERE addr = m.src AND status = 'done') LIMIT 1").get();
            if (!m) return false;
            db.exec('DELETE FROM merge_move');
            db.prepare("INSERT INTO merge_move (id) SELECT id FROM leases WHERE addr = ? AND status = 'done' LIMIT ?").run(m.src, MOVE_BATCH);
            db.prepare(moveBack('-')).run(m.src);
            db.prepare(moveBack('')).run(m.dst);
            db.exec('DROP TRIGGER leases_back_upd');
            db.prepare('UPDATE leases SET addr = ? WHERE id IN (SELECT id FROM merge_move)').run(m.dst);
            db.exec(BACK_UPD);
            return true;
          });
        } catch (e) {
          // (the database busy a moment: again in a while, never left half moved)
          console.error('pool: moving merged leases:', e.message);
          if (!stopped) return setTimeout(step, 5000).unref();
        }
        if (more) return setImmediate(step);
        moving = null; histCache.clear(); meHist.clear();
        resolve();
      };
      setImmediate(step);
    });
    return moving;
  }
  // the merges done, newest first (public: each with both signatures and the message they sign: `signed_to`, the
  // address they name, and `to`, where the work is now, after a later merge of that one), a page of MERGES_PAGE
  const MERGES_PAGE = 500;
  function merges(page) {
    const n = Math.min(1e6, Math.max(0, Math.floor(Number(page) || 0)));
    const rows = db.prepare('SELECT src, dst, signed_to, at, sig_src, sig_dst, keys, chunks, slices FROM merges ORDER BY at DESC, src LIMIT ? OFFSET ?').all(MERGES_PAGE + 1, n * MERGES_PAGE);
    return { merges: rows.slice(0, MERGES_PAGE).map((m) => ({ from: m.src, to: m.dst, signed_to: m.signed_to, at: m.at, keys: m.keys, pieces: m.chunks, slices: m.slices,
      message: mergeMessage(m.src, m.signed_to), sig_from: m.sig_src, sig_to: m.sig_dst })), page: n, more: rows.length > MERGES_PAGE };
  }

  // ---------- the work part of a prize (claimkit workSplit) ----------
  // The top KIT.TOP of `puzzle` by its keys (pieces, then the address break a tie, as /api/pool/top). extra: a lease
  // whose work counts too (a find's own piece: 'found', never credited), added to its address before the ranking.
  // `paid`: its report was credited before the find came, so its keys are among the address's already
  function workRows(puzzle, extra) {
    // never a share to an address a claim cannot pay or must not (one a lease of an early version took: not a mainnet
    // address as this build reads them, or a puzzle's own); the next ones move up
    const payable = (a) => TX.isAddress(a) && !isPuzzle(a);
    const rows = [];
    for (const r of db.prepare('SELECT addr, chunks, slices, keys FROM puzzle_players WHERE puzzle = ? ORDER BY keys DESC, chunks DESC, addr').iterate(puzzle)) {
      if (payable(r.addr)) rows.push(r);
      if (rows.length >= KIT.TOP) break;
    }
    // (a find on a piece leased under an address merged since: ranked with the address kept, where its work is)
    if (extra && extra.addr && mergedTo(extra.addr)) extra = Object.assign({}, extra, { addr: mergedTo(extra.addr) });
    if (extra && extra.addr && extra.puzzle === puzzle && extra.status !== 'done' && !extra.paid && payable(extra.addr)) {
      let r = rows.find((x) => x.addr === extra.addr);
      if (!r) {
        r = db.prepare('SELECT addr, chunks, slices, keys FROM puzzle_players WHERE puzzle = ? AND addr = ?').get(puzzle, extra.addr) || { addr: extra.addr, chunks: 0, slices: 0, keys: 0 };
        rows.push(r);
      }
      r.keys += Number(leaseSize(extra));
      r.chunks += piecesOf(extra);
      rows.sort((a, b) => b.keys - a.keys || b.chunks - a.chunks || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
    }
    return rows.slice(0, KIT.TOP);
  }
  // the shares a find of `puzzle` pays now: [{ addr, keys, sats }] (empty: no work, all of it to the finder). leaseId:
  // the find's own lease, if any
  function workShares(puzzle, leaseId) {
    const l = leaseId ? db.prepare('SELECT * FROM leases WHERE id = ?').get(leaseId) : null;
    return KIT.workSplit(workRows(puzzle, l), KIT.workSats(puzzle));
  }
  // the current puzzle's shares now, for /api/pool/top and /me: kept 10 s
  let sharesCache = null;
  function sharesNow(puzzle) {
    if (!puzzle) return new Map();
    if (sharesCache && sharesCache.p === puzzle && sharesCache.t > now() - 10) return sharesCache.m;
    const m = new Map(workShares(puzzle, null).map((x) => [x.addr, x.sats]));
    sharesCache = { p: puzzle, t: now(), m };
    return m;
  }

  // A puzzle is over when the radar read its prize spent or a find's claim is in a block: a ping or report of its
  // piece gets 410 (the page ends it). Only then: a puzzle merely no longer the target (the radar moved on for a
  // while) keeps its pieces' work
  const over = (n) => !!(o.solved && o.solved(n)) || finds.passed().includes(n);
  const OVER = (n) => [410, { error: 'puzzle #' + n + ' is solved: the pool has moved on to the next one' }];
  // a lease of a puzzle that is over: marked, so its end (run out, given back) is not counted against its searcher.
  // Its beat goes too: the page pings no more, and a solved puzzle's pages going quiet at once must not look like an
  // outage in front of the API (which would hold everyone's leases)
  const overLease = (l) => { alone(() => db.prepare('UPDATE leases SET over = 1 WHERE id = ?').run(l.id)); beats.delete(l.id); return OVER(l.puzzle); };
  // reports: one ({ lease, keys, ... }) or a run ({ reports: [...] }, at most PIECES_MAX): { results: [[status,
  // answer], ...] } in their order, each as its own report's
  function reports(body, client, ua) {
    if (!Array.isArray(body.reports)) return report(body, client, ua);
    if (!body.reports.length || body.reports.length > PIECES_MAX) return [400, { error: 'reports: 1 to ' + PIECES_MAX + ' of them' }];
    const results = body.reports.map((r) => (r && typeof r === 'object' && !Array.isArray(r) ? report(r, client, ua) : [400, { error: 'a JSON object, please' }]));
    return [200, { results, credited: results.reduce((a, r) => a + (r[0] === 200 ? r[1].credited : 0), 0) }];
  }
  // ---------- a redo ----------
  // A failed report sends back what its device was credited for: the last REDO_WINDOW pieces, or at a second one in
  // STRIKE_DAYS all of REDO_DAYS. That may be hundreds of thousands of leases (~0.15 ms each): REDO_BATCH with the
  // report, the rest in batches with the event loop free between them, kept in `redo_due` over a restart
  const REDO_BATCH = envNum('POOL_REDO_BATCH', 250, 1, 1e6, true);
  db.exec('CREATE TABLE IF NOT EXISTS redo_due (who TEXT PRIMARY KEY, since INTEGER, until INTEGER) WITHOUT ROWID');
  const redoRows = db.prepare("SELECT id, puzzle, chunk, sub, subn, pn, addr, who, issued, done_at FROM leases WHERE who = ? AND status = 'done' AND done_at > ? AND done_at <= ? ORDER BY done_at DESC LIMIT ?");
  // inside atomic: credited leases back to the pool and out of every count; returns how many pieces
  function takeBack(rows) {
    const per = new Map(); // address -> puzzle -> { n, ns }
    const all = () => {
      for (const d of rows) {
        giveBack(d, 'redo');
        credit(d, -1);
        addrCount(d, d.done_at, null, -1);
        // (a row of an address merged away and not moved yet: the address kept)
        const a = mergedTo(d.addr) || d.addr;
        if (!a) continue;
        if (!per.has(a)) per.set(a, new Map());
        const m = per.get(a), x = m.get(d.puzzle) || { n: 0, ns: 0 };
        x.n += piecesOf(d); x.ns += subsOf(d); m.set(d.puzzle, x);
      }
    };
    if (KEYRANGES) KEYRANGES.batch(all); else all();
    for (const [a, m] of per) {
      for (const r of Object.keys(RANGES)) meHist.delete(a + ' ' + r);
      // taken off the address's rows, not counted anew from all it has left (recount: seconds for a farm)
      for (const [pz, x] of m) {
        const keys = x.n * Number(chunkSize(pz)) + x.ns * Number(SLICE_SIZE);
        db.prepare('UPDATE puzzle_players SET chunks = chunks - ?, slices = slices - ?, keys = keys - ? WHERE puzzle = ? AND addr = ?').run(x.n, x.ns, keys, pz, a);
        db.prepare('DELETE FROM puzzle_players WHERE puzzle = ? AND addr = ? AND chunks <= 0 AND slices <= 0').run(pz, a);
        db.prepare('UPDATE players SET chunks = chunks - ?, slices = slices - ?, keys = keys - ? WHERE addr = ?').run(x.n, x.ns, keys, a);
      }
      const p = db.prepare('SELECT chunks, slices, joined, first FROM players WHERE addr = ?').get(a);
      // its last and first credit are those of the pieces left (one step in an index each); its first lease then the one
      // credited first (recount: the one issued first; they differ by a lease's length at most)
      const e = db.prepare(`SELECT MAX(hi) AS last, MIN(lo) AS joined FROM (SELECT (SELECT MAX(done_at) FROM leases WHERE addr = x.a AND status = 'done') AS hi, (SELECT MIN(done_at) FROM leases WHERE addr = x.a AND status = 'done') AS lo
          FROM (SELECT ?1 AS a UNION ALL SELECT src FROM merges WHERE dst = ?1) x UNION ALL SELECT last, joined FROM slice_folds WHERE addr = ?1 OR addr IN (SELECT src FROM merges WHERE dst = ?1))`).get(a);
      if (!p || (p.chunks <= 0 && p.slices <= 0) ) recount(a);
      else {
        let first = p.first;
        if (e.joined !== p.joined) {
          const f = db.prepare(`SELECT MIN(v) AS v FROM (SELECT (SELECT issued FROM leases WHERE addr = x.a AND status = 'done' ORDER BY done_at LIMIT 1) AS v FROM (SELECT ?1 AS a UNION ALL SELECT src FROM merges WHERE dst = ?1) x
            UNION ALL SELECT first FROM slice_folds WHERE addr = ?1 OR addr IN (SELECT src FROM merges WHERE dst = ?1))`).get(a);
          first = f.v;
        }
        db.prepare('UPDATE players SET last = ?, joined = ?, first = ? WHERE addr = ?').run(e.last, e.joined, first, a);
      }
    }
    histCache.clear(); playersCache = null; sharesCache = null;
    return rows.reduce((a, d) => a + (piecesOf(d) || 1), 0);
  }
  // a device whose batch fails REDO_TRIES times in a row waits for the next start, so it holds up no other's
  const REDO_TRIES = 5, redoFails = new Map();
  let redoing = false;
  function redoRest() {
    if (redoing) return;
    redoing = true;
    const step = () => {
      if (stopped) return;
      const h = performance.now();
      let more = false, wait = 0, d = null;
      try {
        d = db.prepare('SELECT * FROM redo_due').all().find((x) => !(redoFails.get(x.who) >= REDO_TRIES));
        if (d) more = atomic(() => {
          const rows = redoRows.all(d.who, d.since, d.until, REDO_BATCH);
          if (rows.length) takeBack(rows);
          if (rows.length < REDO_BATCH) db.prepare('DELETE FROM redo_due WHERE who = ?').run(d.who);
          else db.prepare('UPDATE redo_due SET until = ? WHERE who = ?').run(rows[rows.length - 1].done_at, d.who);
          return true;
        });
        if (d) redoFails.delete(d.who);
      } catch (e) {
        console.error('pool: taking back a device\'s pieces:', e.message);
        const n = d ? (redoFails.get(d.who) || 0) + 1 : 0;
        if (d) redoFails.set(d.who, n);
        if (n === REDO_TRIES && o.notify) o.notify('⚠️ Puzzle pool: the pieces of a device whose checks failed twice could not all be taken back (tried ' + n + ' times); tried again at the next start. Details in the server\'s log', 'owner');
        more = true; wait = 5000;
      }
      if (!more) { redoing = false; return; }
      // a third of the time at most
      setTimeout(step, wait || Math.max(5, 2 * (performance.now() - h))).unref();
    };
    setImmediate(step);
  }
  function report(body, client, ua) {
    if (SHADOW.on && String(body.lease || '').startsWith('bp-')) { try { return SHADOW.proofReport(body); } catch (e) { console.error('pool: bprx proof report:', e.message); return [500, { error: 'the proof report could not be taken' }]; } }
    const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(String(body.lease || ''));
    if (!l) return [404, { error: 'no such lease' }];
    if (l.status !== 'open') return [409, { error: 'this lease is ' + l.status }];
    if (over(l.puzzle)) return overLease(l);
    if (lapsed(l, now())) return [410, { error: 'the lease expired' }];
    const size = leaseSize(l), { from } = piece(l);
    const ck = db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id);
    // an open lease with no check keys (never, by the triggers and the sweep; a database written by hand): nothing to
    // check its report against, so no credit: the piece goes back as one run out and counts as one (no failed
    // report, so no redo; in the limit on pieces given back as any lease run out)
    if (!ck) {
      console.error('pool: lease ' + l.id.slice(0, 8) + '… is open with no check keys: given back, its report refused');
      atomic(() => giveBack(l, 'expired'));
      beats.delete(l.id);
      return [410, { error: 'the lease expired' }];
    }
    const want = JSON.parse(ck.checks);
    const got = new Set();
    try { for (const k of (body.keys || []).slice(0, 1024)) got.add((BigInt(String(k).startsWith('0x') ? k : '0x' + k) - from).toString(16)); } catch (_) { got.clear(); }
    const ok = want.every((w) => got.has(w));
    const rate = reportRate(l, body, Number(size), Date.now());
    beats.delete(l.id);
    provenForget(l);
    if (!ok) {
      let back = 0, rest = false;
      atomic(() => {
        giveBack(l, 'failed', { done_at: now() });
        if (l.who && REDO_WINDOW > 0) {
          const strikes = db.prepare("SELECT COUNT(*) AS n FROM leases WHERE who = ? AND status = 'failed' AND done_at > ?").get(l.who, now() - STRIKE_DAYS * 86400).n;
          const since = now() - REDO_DAYS * 86400, rows = redoRows.all(l.who, since, now(), strikes >= 2 ? REDO_BATCH + 1 : REDO_WINDOW);
          // REDO_WINDOW is in pieces: packs reach it in a lease or two (a run of slices counts as one, as before)
          if (strikes < 2) { let k = 0, n = 0; while (k < rows.length && n < REDO_WINDOW) n += piecesOf(rows[k++]) || 1; rows.length = k; }
          // more than a batch: the rest after this answer (redoRest)
          else if (rows.length > REDO_BATCH) {
            rows.length = REDO_BATCH; rest = true;
            db.prepare('INSERT INTO redo_due (who, since, until) VALUES (?, ?, ?) ON CONFLICT (who) DO UPDATE SET since = MIN(since, excluded.since), until = MAX(until, excluded.until)').run(l.who, since, rows[rows.length - 1].done_at);
          }
          back = takeBack(rows);
        }
      });
      if (rest) redoRest();
      return [422, { error: 'the check keys are not all there: the piece goes back to the pool, no credit' + (rest ? ', and so do all the pieces this browser was credited for in the last ' + REDO_DAYS + ' days (they are searched again)' : back ? ', and so ' + (back === 1 ? 'does the piece' : 'do the ' + back + ' pieces') + ' this browser was credited for lately (they are searched again)' : ''), back }];
    }
    let gpu = null;
    try { gpu = cardOf(body, ua); } catch (e) { console.error('pool: card name:', e.message); }
    atomic(() => {
      // one time for the row and the address's tables (a redo takes back what was added at done_at)
      const td = now();
      db.prepare("UPDATE leases SET status = 'done', done_at = ?, done_ms = ?, rate = ?, gpu = ? WHERE id = ?").run(td, Date.now(), rate, gpu, l.id);
      credit(l, 1);
      const app = appOf(ua);
      addrCount(l, td, modelOf(body, gpu, app, l.sub != null), 1, app);
      if (SHADOW.on) try { SHADOW.credited(l, body, from, l.sub == null ? chunkSize(l.puzzle) : SLICE_SIZE, piecesOf(l) || subsOf(l), td); } catch (e) { console.error('pool: bprx nodes:', e.message); }
    });
    try { countFaults(body, client, ua, gpu, subsOf(l), piecesOf(l)); } catch (e) { console.error('pool: fault counters:', e.message); }
    // a slice's report flags no pieces (a CPU or phone report names no card: it would flag every piece of its network)
    if (l.sub == null) try { flagSuspects(l, body, gpu); } catch (e) { console.error('pool: suspect pieces:', e.message); }
    return [200, { ok: true, credited: Number(size) }];
  }

  // A report's speed (statistics only: the pool's speed, a ping's cap, the events): the page's own figure, at most
  // twice the server's measure, so a page cannot claim much more than it could have searched and an honest one is
  // never cut. The measure: the piece's keys over the time it can have been searched, in ms, from its lease or, if
  // later, the report of the browser's (`who`) previous piece: a page asks for its next piece halfway through the
  // current one, so the time from the lease holds ~1/3 waiting. At least a quarter of the time from its lease (two
  // pieces of one `who` searched side by side and reported a moment apart measure at most 8 x what they ran). A piece
  // kept over a Stop or a hidden tab measures its whole time held: lower, never higher (provenRate takes the highest)
  const prevDoneSql = db.prepare("SELECT done_at, done_ms FROM leases WHERE who = ? AND status = 'done' ORDER BY done_at DESC, done_ms DESC LIMIT 1");
  function reportRate(l, body, size, tms) {
    const issued = l.issued_ms != null ? l.issued_ms : (l.issued || 0) * 1000;
    let from = issued;
    if (l.who) {
      const p = prevDoneSql.get(l.who), pd = p ? (p.done_ms != null ? p.done_ms : p.done_at * 1000) : 0;
      if (pd > from && pd <= tms) from = pd;
    }
    const ran = Math.max(1, tms - from, (tms - issued) / 4);
    return Math.max(0, Math.min(RATE_MAX, Number(body.rate) || 0, 2 * size / (ran / 1000)));
  }

  function ping(body) {
    const l = openLeases().get(String(body.lease || ''));
    if (!l) return [404, { error: 'no such open lease' }];
    if (over(l.puzzle)) return overLease(l);
    const t = now();
    // run out (not swept yet): not kept alive again, as a report of it is refused
    if (lapsed(l, t)) return [410, { error: 'the lease expired' }];
    // a pinged speed is only shown, never credited; capped at twice the network's proven rate
    const proven = provenShown(l.client);
    const cap = proven ? Math.min(RATE_MAX, 2 * proven) : UNPROVEN_MAX;
    const rate = Math.max(0, Math.min(cap, Number(body.rate) || 0));
    // its first ping, and its first with a speed: written down (back()), once in its life
    const b0 = beats.get(l.id), sped = !body.idle && rate > 0;
    const was = pingDue.get(l.id) || l.pinged;
    if (sped ? was !== 2 : was == null) markPinged(l.id, sped ? 2 : 1);
    // The quiet time let off a lease is counted from its last ping (else its issue: lapsed()); a ping without `idle`
    // moves that to now and would wipe out what an outage held the lease for. A ping's extension covers it up to the
    // lease's cap (LEASE_MAX); what an outage held it past the cap is written into the lease first, moving its cap and
    // end on by as much (`held`, at most HOLD_MAX in all). Otherwise a lease at its cap held past its end by an outage
    // would expire at the first ping after it: report 410, piece back to the pool, dropped by the page. Quiet time
    // taken into account counts no more (`held_to`, heardFrom()): an idle ping (a hidden tab) forgets the last ping, as
    // a restart does, and the next ping would count the same outage again from the lease's issue
    let exp = l.expires, held = l.held || 0, ext = 0, heldTo = l.held_to;
    if (!body.idle) {
      const q = excused(heardFrom(l, b0), t, held);
      if (q > 0) heldTo = t;
      const add = exp + q - (l.issued + LEASE_MAX + held);
      if (add > 0) { held += add; exp = l.issued + LEASE_MAX + held; }
    }
    // idle: stopped but keeping the piece for later (not swept as silent)
    beats.set(l.id, body.idle ? { rate: 0, seen: 0, idle: true, sped: !!(b0 && b0.sped), client: l.client } : { rate, seen: t, sped: sped || !!(b0 && b0.sped), client: l.client });
    const most = l.issued + LEASE_MAX + held;
    if (!body.idle && exp < t + 600 && exp < most) { exp = Math.min(most, t + 600); ext = 1; }
    if (exp !== l.expires || held !== (l.held || 0) || heldTo !== l.held_to) alone(() => db.prepare('UPDATE leases SET expires = ?, held = ?, held_to = ?, ext = ext + ? WHERE id = ?').run(exp, held, heldTo, ext, l.id));
    // its end now, and how much longer an outage may still hold it past that end and its grace: the page's deadline
    // for its report is the server's (web/pool.js reportDeadline), at its cap too
    return [200, { ok: true, expires: exp, hold: HOLD_MAX - held, ping_s: pingS() }];
  }

  // releases: one ({ lease }) or a run ({ leases: [ids] }, at most PIECES_MAX: a stopping bbsearch gives back the
  // pieces it held ahead): { results: [[status, answer], ...] } in their order
  function releases(body) {
    if (!Array.isArray(body.leases)) return release(body);
    if (!body.leases.length || body.leases.length > PIECES_MAX) return [400, { error: 'leases: 1 to ' + PIECES_MAX + ' of them' }];
    return [200, { results: body.leases.map((id) => release({ lease: id })) }];
  }
  function release(body) {
    const l = db.prepare("SELECT * FROM leases WHERE id = ? AND status = 'open'").get(String(body.lease || ''));
    if (!l) return [404, { error: 'no such open lease' }];
    atomic(() => {
      giveBack(l, 'released', Object.assign({ done_at: now() }, over(l.puzzle) ? { over: 1 } : {}));
    });
    beats.delete(l.id);
    return [200, { ok: true }];
  }

  // a lease's first and last key (a pack of pieces, a run of slices): piece(lease row), or piece(puzzle, chunk[, sub[, n]])
  function piece(l, chunk, sub, n) {
    const row = chunk === undefined, p = row ? l.puzzle : l, s = row ? l.sub : sub;
    let size = chunkSize(p), from = (1n << BigInt(p - 1)) + BigInt(row ? l.chunk : chunk) * size;
    if (s != null) { from += BigInt(s) * SLICE_SIZE; size = SLICE_SIZE * BigInt(row ? subsOf(l) : n || 1); }
    else size *= BigInt(row ? piecesOf(l) : n || 1);
    return { from, to: from + size - 1n };
  }
  // the piece with the key is never handed out again (nextChunk skips pieces with a 'found' lease). Only the finder's
  // lease is marked: another open lease of the piece is left as is, so its holder learns nothing before the claim is
  // mined. A key outside the lease's piece (just past its end: the GPU engine walks whole steps): the piece holding it
  // is never handed out either (`keyed`; out of `retry`, into `issued` so no Shuffle draws it). An open lease of it is
  // left as is too: it ends as any (credited, or into `retry`, which nextChunk passes over), and its holder sending
  // the key is a second find (finds.js also())
  function closePiece(l, key) {
    const size = chunkSize(l.puzzle), base = 1n << BigInt(l.puzzle - 1);
    const inRange = key != null && key >= base && key < base + chunkCount(l.puzzle) * size;
    const kc = inRange ? ((key - base) / size).toString() : null;
    const ks = inRange && sliceable(l.puzzle) ? Number(((key - base) % size) / SLICE_SIZE) : null;
    atomic(() => {
      db.prepare("UPDATE leases SET paid = CASE WHEN status = 'done' THEN 1 ELSE paid END, status = 'found', done_at = COALESCE(done_at, ?) WHERE id = ?").run(now(), l.id);
      if (l.sub == null) db.prepare('DELETE FROM retry WHERE puzzle = ? AND chunk = ?').run(l.puzzle, l.chunk);
      else db.prepare('DELETE FROM subretry WHERE puzzle = ? AND chunk = ? AND sub >= ? AND sub < ?').run(l.puzzle, l.chunk, l.sub, l.sub + subsOf(l));
      if (kc === null) return;
      // the key in a split piece (the lease's own slice, a slice next to it, or a whole lease's key in a piece that went
      // back and was cut into slices since): only the slice that holds it is never handed out again. The split goes on
      // to its last slice as if nothing happened: moving on early would tell every slice searcher
      if (ks !== null && db.prepare('SELECT 1 FROM splits WHERE puzzle = ? AND chunk = ?').get(l.puzzle, kc)) {
        db.prepare('INSERT OR IGNORE INTO subkeyed (puzzle, chunk, sub) VALUES (?, ?, ?)').run(l.puzzle, kc, ks);
        db.prepare('DELETE FROM subretry WHERE puzzle = ? AND chunk = ? AND sub = ?').run(l.puzzle, kc, ks);
        return;
      }
      // a piece of an opened range: out of it for good. In `keyed` even when the lease holds it: a pack's other pieces may
      // have come back to the pool with it
      const inRanges = !!KEYRANGES && KEYRANGES.close(l.puzzle, kc, 1);
      if (!KEYRANGES && l.sub == null && kc === String(l.chunk)) return;
      db.prepare('INSERT OR IGNORE INTO keyed (puzzle, chunk) VALUES (?, ?)').run(l.puzzle, kc);
      db.prepare('INSERT OR IGNORE INTO issued (puzzle, chunk) VALUES (?, ?)').run(l.puzzle, kc);
      db.prepare('DELETE FROM retry WHERE puzzle = ? AND chunk = ?').run(l.puzzle, kc);
    });
    beats.delete(l.id);
  }
  // a vault file read from its .prev (vault.js, once an address): the owner told at once (never the address in Telegram)
  function vaultPrev(addr, why) {
    const n = puzzleOf(addr);
    if (o.notify) o.notify(`🔐 ${n ? 'Puzzle #' + n + ': its' : 'A'} vault file ${why === 'gone' ? 'is gone' : 'does not open (a disk fault?)'}: read from the copy of the write before it (.prev). A transaction signed after that is signed again; check the disk. Details on the server`, 'critical');
  }
  const finds = require('./finds.js').createFinds({
    db, secp: S, tx: TX, kit: KIT, node: o.node, address: o.address, puzzleOf, payout: PAYOUT, piece, close: closePiece, now: o.now, receiptKey,
    notify: o.notify, isAddress: TX.isAddress, mergedTo: (a) => mergedTo(a), transport, vault: require('./vault.js').createVault(path.join(o.dataDir, 'vault'), vaultKey, { keyId: process.env.POOL_VAULT_KEY_ID || '', onPrev: vaultPrev }),
    // (a BPRX proof lease, `bp-`, as a lease row: a key found while searching one is a find like any)
    leaseRow: (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id) || (SHADOW.on ? SHADOW.leaseRowOf(id) : undefined),
    workShares, // the work part of a find's prize, frozen into the find's row when it is made
    solved: o.solved, // /solo: the radar's solved puzzles are refused
    unread: o.unread, // and those whose address is not read yet are asked again (503)
  });
  // the pieces of finds cut off by a stop closed before the first sweep can give their leases back (finds.js closeCut)
  try { finds.closeCut(); } catch (e) { console.error('pool: closeCut', e.message); }

  // ---------- an outage in front of the API: time in which it heard (almost) nobody is not counted ----------
  // The finder is the one whose find the server writes down first (README), so a piece must not go to someone else
  // while its holder could not reach us. When nginx, puzzle-web or Cloudflare is down and this process is not, no ping
  // comes in from anyone: without this rule every lease would go silent after SILENT s, its piece to whoever asked
  // next, and the pages would get 404 for their pieces.
  // Each sweep (once a minute) looks at the window since the one before: the leases that pinged with no `idle` and are
  // still open (`beats`) are the pages expected to ping; if at most OUTAGE_SHARE of them pinged in it, the window is
  // quiet (the API's own observation, of everyone at once). A lease's silence, and its time past expiry, leave out the
  // quiet time since its last ping (its issue), up to HOLD_MAX: an outage, real or faked, holds any lease at most
  // HOLD_MAX longer. The window that hears the pages again is not quiet; silence counts on from there, so the pages
  // have SILENT s to ping again (they back off up to a minute while failing), not one sweep.
  // Abuse: a quiet window needs (almost) no ping from any searching page, so nobody makes one by pinging; keeping
  // everyone's pings away is a real outage of the front. Pinging keeps alive only one's own leases (up to LEASE_MAX).
  // Inflating the expected count (many leases pinged once, then silent, from many networks: MAX_OPEN each) until the
  // honest pings are under OUTAGE_SHARE of it holds the silent leases, the abuser's too, at most HOLD_MAX longer; his
  // own then count as given back (MAX_BACK_*). The pool never stalls on it: new pieces come from the Shuffle whenever
  // `retry` is empty; only a piece given back by silence waits, at most HOLD_MAX.
  // A window counts only with at least OUTAGE_PAGES pages expected from at least OUTAGE_NETS networks: a few
  // searchers, or one farm or office going quiet (a laptop closed, a line down), is no outage, and their leases go
  // after SILENT as any (with too few pages, one page alone could make a quiet window and hold its own lease). A pool
  // smaller than that has no outage rule
  const OUTAGE_SHARE = 0.02, HOLD_MAX = 6 * SILENT, OUTAGE_PAGES = 10, OUTAGE_NETS = 3;
  // the sweep's period, s: a minute; POOL_SWEEP_MS is for tests (a stack whose clock is moved: tests/clock.js), at
  // least a second (a sweep looks at the window since the one before: hearing()), at most an hour
  const SWEEP_S = envNum('POOL_SWEEP_MS', 60000, 1000, 3600000, true) / 1000;
  const quiet = []; // [from, to] (s), merged; dropped once older than any open lease could need
  // the same windows kept for a day, for the dash stats only (memory, and what came back from meta at a start)
  const quietDay = [], addQuiet = (w) => { quiet.push(w); quietDay.push(w); };
  let lastSweep = now();
  // Kept over a restart (meta 'hearing', written at each sweep): the quiet windows, the last sweep and the pages it
  // expected; beats are memory only, so otherwise the first sweep after a restart during an outage would give away
  // every lease it held. At a start the quiet windows come back; the time the API itself was down (since its last
  // sweep) is quiet too if it expected enough pages then (none could reach it); and until those pages ping again it
  // expects them as before (`expect`, at most HOLD_MAX): an outage that goes on after the restart is still one. A
  // lease is held by all of it at most HOLD_MAX
  let expect = null;
  {
    let h = null;
    try { const v = metaGet('hearing'); h = v !== undefined ? JSON.parse(v) : null; } catch (_) { h = null; }
    const t0 = lastSweep;
    if (h && Array.isArray(h.quiet)) for (const w of h.quiet) if (Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1]) && w[0] < w[1] && w[1] <= t0) addQuiet([w[0], w[1]]);
    if (h && Number.isFinite(h.t) && h.t <= t0 && h.alive >= OUTAGE_PAGES && h.nets >= OUTAGE_NETS) {
      const last = quiet[quiet.length - 1];
      if (last && last[1] >= h.t) last[1] = t0; else addQuiet([h.t, t0]);
      expect = { alive: h.alive, nets: h.nets, until: t0 + HOLD_MAX };
    }
  }
  function quietIn(a, b) {
    let n = 0;
    for (const [x, y] of quiet) { const lo = Math.max(a, x), hi = Math.min(b, y); if (hi > lo) n += hi - lo; }
    return n;
  }
  // the quiet time a lease heard from last at `from` is let off, at `t`; held: what its pings wrote into it already
  // (ping()), so no lease is held more than HOLD_MAX in all
  const excused = (from, t, held) => (quiet.length ? Math.max(0, Math.min(HOLD_MAX - (held || 0), quietIn(from, t))) : 0);
  // from when a lease's quiet time counts: its last ping (else its issue), and never before the time a ping already
  // took it into account up to (held_to: ping())
  const heardFrom = (l, b) => Math.max((b && b.seen) || l.issued, l.held_to || 0);
  // ran out past its GRACE (ping, report, sweep), the quiet time let off
  function lapsed(l, t) {
    if (l.expires + GRACE >= t) return false;
    return l.expires + GRACE < t - excused(heardFrom(l, beats.get(l.id)), t, l.held);
  }
  function hearing(t) {
    if (t <= lastSweep) { lastSweep = t; return; } // a clock set back
    let alive = 0, heard = 0;
    const nets = new Set();
    for (const b of beats.values()) if (!b.idle && b.seen) { alive++; nets.add(b.client); if (b.seen >= lastSweep) heard++; }
    let n = nets.size;
    // after a start, the pages expected before it until they are heard again (or HOLD_MAX)
    if (expect && (t >= expect.until || alive >= expect.alive || heard > OUTAGE_SHARE * expect.alive)) expect = null;
    if (expect) { alive = expect.alive; n = expect.nets; }
    const enough = alive >= OUTAGE_PAGES && n >= OUTAGE_NETS, outage = enough && heard <= OUTAGE_SHARE * alive;
    // The API itself stood still: a sweep much later than its period (a process, container or VM paused, a host
    // asleep, the event loop held up) or a clock that jumped on (a gap no ping could fill). Nobody reached it then, as
    // in an outage in front of it, whatever pings came before: quiet too, with the same pages expected
    const stood = enough && t - lastSweep > 2 * SWEEP_S;
    if (outage || stood) {
      const last = quiet[quiet.length - 1];
      if (last && last[1] === lastSweep) last[1] = t;
      else {
        addQuiet([lastSweep, t]);
        if (outage) console.log(`pool: no ping from ${alive} searching pages since ${new Date(lastSweep * 1000).toISOString()}: their silence is not counted (an outage in front of the API?), at most ${HOLD_MAX / 60} min`);
        else console.log(`pool: no sweep for ${t - lastSweep} s (this process stood still, or the clock jumped on): the silence of ${alive} searching pages in that time is not counted, at most ${HOLD_MAX / 60} min`);
      }
    }
    while (quiet.length && quiet[0][1] < t - (LEASE_MAX + GRACE + HOLD_MAX)) quiet.shift();
    while (quietDay.length && quietDay[0][1] < t - 86400) quietDay.shift();
    lastSweep = t;
    metaSet('hearing', JSON.stringify({ t, alive, nets: n, quiet }));
  }
  // give back leases expired past GRACE and those silent for SILENT s, the quiet time let off (beats are memory only:
  // after a restart a lease waits out its expiry, the quiet time kept over it let off)
  function sweep() {
    const t = now();
    hearing(t);
    const rows = db.prepare("SELECT id, puzzle, chunk, sub, subn, pn, issued, expires, held, held_to FROM leases WHERE status = 'open' AND expires < ?").all(t - GRACE).filter((l) => lapsed(l, t));
    const ids = new Set(rows.map((l) => l.id));
    for (const [id, b] of beats) {
      if (b.idle || !b.seen || t - b.seen - excused(b.seen, t) <= SILENT) continue;
      const l = ids.has(id) ? null : db.prepare("SELECT id, puzzle, chunk, sub, subn, pn FROM leases WHERE id = ? AND status = 'open'").get(id);
      if (l) rows.push(Object.assign(l, { silent: 1 }));
      beats.delete(id);
    }
    for (const id of ids) beats.delete(id);
    if (!rows.length) return;
    const ov = new Map(), isOver = (n) => { if (!ov.has(n)) ov.set(n, over(n)); return ov.get(n); };
    atomic(() => {
      for (const l of rows) giveBack(l, 'expired', Object.assign({ silent: l.silent || 0 }, isOver(l.puzzle) ? { over: 1 } : {}));
    });
    console.log(`pool: ${rows.length} leases expired or went silent, their chunks go back`);
  }

  // ---------- stats ----------
  // at most once a second unless something was written; a slow one (over 25 ms: tens of thousands of devices) never
  // more than a twentieth of the time, whatever was written: its numbers are a little older instead
  let statsMs = 0;
  function stats() {
    const tc = Date.now();
    const age = statsCache ? tc - statsCache.t : Infinity;
    if (age < 1000 && !statsOld || statsMs > 25 && age >= 0 && age < Math.min(20 * statsMs, 5000)) return statsCache.v;
    const h = performance.now();
    statsOld = false;
    statsCache = { t: tc, v: Object.assign(statsNow(), o.release ? { release: o.release() } : {}) };
    statsMs = performance.now() - h;
    return statsCache.v;
  }
  // liveRates: the pool's live speed and searching tabs (statsNow), and each payout address's live speed (the top's
  // Speed, /me). A network's speed is capped (netCap); an address gets its share of each network's capped speed
  // by what its leases there brought before the cap, so no address can show more than its networks, and the addresses
  // add up to the pool. A browser's (`who`) tabs are counted as before; their speed is split over its addresses by
  // their leases there. fresh: walked now (statsNow, which stats() caches itself); else a walk of the last 2 s is reused
  // (top() and every searcher page's /me)
  // A network's cap: NET_FLOOR (3 cards' worth, what one IP may show on its word alone), or twice the keys a second
  // its credited pieces and slices brought over the last RATE_WINDOW s if that is more, so a farm of any size behind
  // one router shows whole once it reports, while made-up pinged rates with no searching behind them stay under the
  // floor. Its credited pieces are read (provenOf, kept 10 s) only for a network past the floor
  const NET_FLOOR = envNum('POOL_NET_SPEED_FLOOR', 3 * RATE_MAX, 1, 1e15, true);
  const netCap = (puzzle, client, v) => {
    if (v <= NET_FLOOR) return NET_FLOOR;
    return Math.max(NET_FLOOR, 2 * provenOf(client).keys / RATE_WINDOW);
  };
  let lrMemo = null;
  function liveRates(puzzle, tn, fresh) {
    if (!fresh && lrMemo && lrMemo.puzzle === puzzle && tn >= lrMemo.tn && tn - lrMemo.tn < 2) return lrMemo.v;
    let speed = 0, active = 0;
    const live = alive();
    // byDev: address -> its devices (`who`, '' for a client that names none) -> { speed, worker }
    const byClient = new Map(), byWho = new Map(), byAddr = new Map(), byDev = new Map();
    // raw: a network's speed before its cap; parts: each device's part of it for an address, [client, addr, who,
    // keys/s, worker]. A browser's speed goes into raw once, then into its addresses' parts
    const raw = new Map(), parts = [];
    const add = (client, v) => raw.set(client, (raw.get(client) || 0) + v);
    if (puzzle) {
      // a network's or browser's proven rate, read once a call
      const provens = new Map();
      const proven = (client, who) => {
        const k = client + '/' + (who || '');
        if (!provens.has(k)) provens.set(k, provenShown(client, who));
        return provens.get(k);
      };
      for (const [id, t] of runIds) if (t <= tn - live) runIds.delete(id);
      for (const r of openLeases().values()) {
        if (r.puzzle !== puzzle || r.expires <= tn) continue;
        const b = beats.get(r.id);
        // (right after a start no one has pinged yet: a lease that was searched before it counts till its ping is due)
        if (b ? b.idle || b.seen <= tn - live : r.issued <= tn - live && !(r.pinged === 2 && tn - startedAt < live)) continue;
        const v = (b && b.rate) || 0;
        if (!r.who) { active++; const x = v || proven(r.client); add(r.client, x); if (r.addr) parts.push([r.client, r.addr, '', x, r.worker]); continue; }
        const k = r.client + '/' + r.who, g = byWho.get(k) || { client: r.client, who: r.who, rates: [], n: 0, q: 0, addrs: new Map(), worker: null };
        g.n++; if (v) g.rates.push(v);
        if (!b && runIds.has(r.id)) g.q++;
        if (r.worker) g.worker = r.worker;
        if (r.addr) g.addrs.set(r.addr, (g.addrs.get(r.addr) || 0) + 1);
        byWho.set(k, g);
      }
      for (const g of byWho.values()) {
        // a run's leases not pinged yet (waiting their turn on the card): one of them at most
        const tabs = Math.max(g.rates.length, Math.ceil((g.n - g.q + Math.min(g.q, 1)) / 2));
        active += tabs;
        const x = g.rates.reduce((a, y) => a + y, 0) + (tabs - g.rates.length) * (tabs > g.rates.length ? proven(g.client, g.who) : 0);
        add(g.client, x);
        for (const [a, n] of g.addrs) parts.push([g.client, a, g.who, x * n / g.n, g.worker]);
      }
      // at most NET_FLOOR per network, or twice what it proved lately if more (netCap)
      for (const [c, v] of raw) byClient.set(c, Math.min(netCap(puzzle, c, v), v));
      for (const v of byClient.values()) speed += v;
      // each part times its network's cap over its speed: the addresses' and devices' speeds add up to the pool's
      for (const [c, a, w, x, wk] of parts) {
        const y = raw.get(c) > 0 ? x * byClient.get(c) / raw.get(c) : 0;
        byAddr.set(a, (byAddr.get(a) || 0) + y);
        let m = byDev.get(a);
        if (!m) byDev.set(a, m = new Map());
        const d = m.get(w) || { speed: 0, worker: null };
        d.speed += y; if (wk) d.worker = wk;
        m.set(w, d);
      }
    }
    const v = { speed, active, byAddr, byDev };
    lrMemo = { puzzle, tn, v };
    return v;
  }
  let playersCache = null;
  function statsNow() {
    const puzzle = target();
    const t = (puzzle && db.prepare('SELECT * FROM totals WHERE puzzle = ?').get(puzzle)) || { chunks: 0, slices: 0, keys: 0 };
    // active: open leases pinged (or issued) within alive() s; speed: their pinged rates, else the proven rate.
    // A browser's (`who`) leases are its tabs: each searches one piece and holds the next, asked for ahead (not pinged
    // until searched; a fast card finishes a piece before its first ping, 5 s), so they count as max(pinged, half of
    // all) tabs, each at its pinged speed or else the browser's proven one
    const tn = now();
    const { speed, active } = liveRates(puzzle, tn, true);
    // searcher counts walk the whole table: once a minute
    if (!playersCache || playersCache.t <= tn - 60) {
      playersCache = { t: tn, players: db.prepare('SELECT COUNT(*) AS n FROM players WHERE chunks > 0 OR slices > 0').get().n,
        week: db.prepare('SELECT COUNT(*) AS n FROM players WHERE (chunks > 0 OR slices > 0) AND last > ?').get(tn - 7 * 86400).n };
    }
    const { players, week } = playersCache;
    const cur = puzzle ? lastShuffle(puzzle) : null;
    const range = puzzle ? Math.pow(2, puzzle - 1) : 0;
    return {
      puzzle, address: puzzle ? o.address(puzzle) : null,
      chunk_keys: puzzle ? Number(chunkSize(puzzle)) : null, chunks_total: puzzle ? Number(chunkCount(puzzle)) : null,
      // chunks_done: whole pieces; slices_done: slices (slice_keys each); keys_done: both
      chunks_done: t.chunks, slices_done: t.slices || 0, slice_keys: puzzle && sliceable(puzzle) ? Number(SLICE_SIZE) : null, keys_done: t.keys, share_done: range ? t.keys / range : 0,
      ...(KEYRANGES && puzzle ? { ranges: rangesNow(puzzle, tn) } : {}),
      speed, active, players, players_week: week,
      // a find with its claim mined and the key not yet published
      found: (() => { const f = finds.announced()[0]; return f ? { puzzle: f.puzzle, since: f.mined } : null; })(),
      // 1000 Shuffles per halving, numbered from its first block
      shuffle: cur ? shuffleInfo(cur) : null,
      prize_btc: puzzle ? prizeBtc(puzzle) : null, finder_btc: puzzle ? finderBtc(puzzle) : null, work_btc: puzzle ? KIT.workSats(puzzle) / 1e8 : null, work_top: KIT.TOP, lucky_hours: finds.luckyHours, early_bird: EARLY_ON, early_bird_keys: EARLY_KEYS, payout_address: PAYOUT || null, checks_mean: CHECKS_MEAN, lease_minutes: LEASE_MIN,
    };
  }
  // the ranges as the page shows them; counting their bits walks up to 8 MB, so once a minute
  let rangesCache = null;
  function rangesNow(puzzle, tn) {
    if (!rangesCache || rangesCache.puzzle !== puzzle || tn - rangesCache.t >= 60 || tn < rangesCache.t) {
      const g = KEYRANGES.stats(puzzle);
      rangesCache = { puzzle, t: tn, v: { keys: KEYRANGES.RANGE_PIECES * Number(chunkSize(puzzle)), total: g.total, opened: g.taken, done: g.done } };
    }
    return rangesCache.v;
  }
  function shuffleInfo(sh) {
    return {
      number: Math.floor((sh.height % 210000) / SHUFFLE_BLOCKS), of: 210000 / SHUFFLE_BLOCKS, halving: Math.floor(sh.height / 210000),
      height: sh.height, next: sh.height + SHUFFLE_BLOCKS, here: sh.idx,
    };
  }
  function short(a) { return a.length > 16 ? a.slice(0, 8) + '…' + a.slice(-6) : a; }
  // whole addresses: each links to that searcher's public page
  // The current puzzle's top KIT.TOP by its keys checked (each puzzle from zero: the ones a find of it pays; share_sats:
  // what a find now would pay each); keys_all: the address's keys over all puzzles. No puzzle: the top over all
  function top() {
    const pz = target(), shares = sharesNow(pz);
    const rows = pz
      ? db.prepare('SELECT q.addr, q.chunks, q.slices, q.keys, p.keys AS keys_all, p.last, p.early, (SELECT COUNT(*) FROM players r WHERE r.ref = q.addr) AS refs FROM puzzle_players q LEFT JOIN players p ON p.addr = q.addr WHERE q.puzzle = ? AND (q.chunks > 0 OR q.slices > 0) ORDER BY q.keys DESC, q.chunks DESC, q.addr LIMIT ?').all(pz, KIT.TOP)
      : db.prepare('SELECT p.addr, p.chunks, p.slices, p.keys, p.keys AS keys_all, p.last, p.early, (SELECT COUNT(*) FROM players r WHERE r.ref = p.addr) AS refs FROM players p WHERE p.chunks > 0 OR p.slices > 0 ORDER BY p.keys DESC, p.chunks DESC, p.addr LIMIT ?').all(KIT.TOP);
    // speed: the address's live keys/s now (its tabs searching, as the pool's speed counts them), 0 when it is not searching
    const sp = liveRates(target(), now()).byAddr;
    return { puzzle: pz, work_btc: pz ? KIT.workSats(pz) / 1e8 : null, players: rows.map((r) => ({ addr: r.addr, chunks: r.chunks, slices: r.slices || 0, keys: r.keys,
      keys_all: r.keys_all == null ? r.keys : r.keys_all, share_sats: shares.get(r.addr) || 0, refs: r.refs, last: r.last, early: r.early || null, speed: Math.round(sp.get(r.addr) || 0) })) };
  }

  // ---------- the pool's speed over time, from the finished pieces themselves ----------
  // a finished piece's keys spread evenly from issue to report; the last point is the live speed
  // as CoinMarketCap's charts: a range runs from its start, or from the first piece ever issued if the pool is younger
  // (so 7d of a 2-day-old pool is the same as all), to now, in the smallest of these steps that keeps it to at most 720
  // buckets: a young pool is drawn in 5 minutes, not squeezed into a coarse step
  const RANGES = { '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400, all: Infinity };
  const STEPS = [300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 2 * 86400, 4 * 86400, 7 * 86400, 14 * 86400, 28 * 86400];
  const MAX_BUCKETS = 720;
  // the pool's tables (pool_5m, pool_1h) read for the range: each row's keys spread over its own 5 minutes or hour
  // into the range's buckets. A few thousand rows at most, whatever the number of pieces
  const histCache = new Map();
  function history(range) {
    const key = Object.hasOwn(RANGES, range) ? range : '24h';
    const c = histCache.get(key), tn = now();
    if (c && c.t > tn - 60) return Object.assign({}, c.v, { now: [tn, stats().speed] });
    const first = db.prepare('SELECT MIN(t) AS t FROM pool_1h').get().t;
    const from = Math.max(tn - RANGES[key], first ?? tn - 86400);
    const step = STEPS.find((st) => (tn - Math.floor(from / st) * st) / st <= MAX_BUCKETS) || STEPS[STEPS.length - 1];
    const t0 = Math.floor(from / step) * step;
    const n = Math.max(1, Math.ceil((tn - t0) / step));
    const keys = new Float64Array(n);
    // 5 minutes while they reach back far enough and the step is finer than an hour, else hours
    const fine = step < 3600 && t0 >= tn - POOL_FINE_S, w = fine ? 300 : 3600;
    for (const r of db.prepare(`SELECT t, keys FROM ${fine ? 'pool_5m' : 'pool_1h'} WHERE t > ? AND t < ?`).iterate(t0 - w, tn)) {
      spreadKeys(r.t, r.t + w, r.keys, step, (t, k) => { const i = (t - t0) / step; if (i >= 0 && i < n) keys[i] += k; });
    }
    const points = [];
    for (let i = 0; i < n; i++) points.push([t0 + i * step + step / 2, keys[i] / step]);
    // at: when these buckets were counted; piece: how long a piece takes now (the median of the last 51 finished), so
    // the page can leave out the buckets that pieces still under way will add to (a piece's keys count once it is done)
    const durs = db.prepare("SELECT done_at - issued AS d FROM leases WHERE status = 'done' AND done_at IS NOT NULL AND sub IS NULL ORDER BY done_at DESC LIMIT 51").all().map((x) => x.d).sort((a, b) => a - b);
    const v = { range: key, step, points, at: tn, piece: durs.length ? Math.max(1, durs[durs.length >> 1]) : 0 };
    histCache.set(key, { t: tn, v });
    return Object.assign({}, v, { now: [tn, stats().speed] });
  }

  // ---------- what happened lately: pieces finished, pieces that failed their checks, new searchers ----------
  function recent() {
    const ev = [];
    // one query per status, so each uses the (status, done_at) index
    const latest = ['done', 'failed'].flatMap((st) => db.prepare('SELECT puzzle, addr, done_at, rate, status, sub, pn FROM leases WHERE status = ? AND done_at IS NOT NULL AND sub IS NULL ORDER BY done_at DESC LIMIT 20').all(st));
    for (const l of latest.sort((a, b) => b.done_at - a.done_at).slice(0, 60)) {
      ev.push({ t: l.done_at, kind: l.status === 'done' ? 'piece' : 'failed', addr: l.addr || null, puzzle: l.puzzle, n: l.pn || undefined, keys: Number(leaseSize(l)), rate: l.rate || 0 });
    }
    // a run of slices (a processor's lease of several, every few minutes): an event of its own (kind run), at its
    // report with its speed
    const tn = now();
    for (const r of db.prepare("SELECT puzzle, addr, done_at, subn, rate FROM leases INDEXED BY leases_runs_done WHERE status = 'done' AND subn IS NOT NULL AND done_at > ? ORDER BY done_at DESC LIMIT 6").all(tn - 86400)) {
      ev.push({ t: r.done_at, kind: 'run', addr: r.addr || null, puzzle: r.puzzle, n: r.subn, keys: r.subn * Number(SLICE_SIZE), rate: r.rate || 0 });
    }
    // single slices: one event an address and hour (`n` slices), at the hour's start (a fixed time, so the page does
    // not take it for a new event at every read): a board would fill the list otherwise, and single slices' times are
    // not shown. This hour and the last only (the list keeps two): many boards' slices are not walked for a whole day
    for (const r of db.prepare("SELECT puzzle, addr, done_at / 3600 AS h, COUNT(*) AS n FROM leases INDEXED BY leases_slices_done WHERE status = 'done' AND sub IS NOT NULL AND subn IS NULL AND done_at > ? GROUP BY puzzle, addr, h ORDER BY h DESC, n DESC LIMIT 2").all((Math.floor(tn / 3600) - 1) * 3600)) {
      ev.push({ t: r.h * 3600, kind: 'slices', addr: r.addr || null, puzzle: r.puzzle, n: r.n, keys: r.n * Number(SLICE_SIZE) });
    }
    for (const p of db.prepare('SELECT addr, joined AS t, ref FROM players WHERE joined IS NOT NULL ORDER BY joined DESC LIMIT 2').all()) {
      if (p.t) ev.push({ t: p.t, kind: 'joined', addr: p.addr, ref: p.ref ? short(p.ref) : null });
    }
    // each kind its own share of the list, newest first: a busy pool's pieces (a dozen a second) would otherwise push
    // every run of slices, slice hour, failure and new searcher out of it within seconds
    const QUOTA = { piece: 18, failed: 2, run: 6, slices: 2, joined: 2 }, took = {}; // 30 in all: the Live list's rows
    ev.sort((a, b) => b.t - a.t || (a.kind === 'joined' ? -1 : 1));
    return { events: ev.filter((e) => (took[e.kind] = (took[e.kind] || 0) + 1) <= QUOTA[e.kind]).slice(0, 60) };
  }
  function me(addr) {
    addr = normAddr(addr);
    if (!TX.isAddress(addr)) return [400, { error: 'not a Bitcoin mainnet address' }];
    // an address merged into another has no numbers of its own any more: the page sends to the kept one
    const into = mergedTo(addr);
    if (into) return [200, { addr, merged_into: into, merged_at: (db.prepare('SELECT at FROM merges WHERE src = ?').get(addr) || {}).at || null, chunks: 0, slices: 0, keys: 0, speed: 0, early: null, refs: 0, ref_keys: 0, rank: null, referrals: [], puzzle: target(), puzzle_keys: 0, puzzle_rank: null, share_sats: 0, merged: [] }];
    // the addresses merged into this one
    const merged = db.prepare('SELECT src AS addr, at, keys FROM merges WHERE dst = ? ORDER BY at LIMIT 200').all(addr);
    const p = db.prepare('SELECT * FROM players WHERE addr = ?').get(addr);
    const refs = db.prepare('SELECT COUNT(*) AS n FROM players WHERE ref = ?').get(addr).n;
    const refKeys = db.prepare('SELECT COALESCE(SUM(keys), 0) AS k FROM players WHERE ref = ?').get(addr).k;
    const referrals = db.prepare('SELECT addr, chunks, slices, keys, first, last FROM players WHERE ref = ? ORDER BY keys DESC, first DESC LIMIT 200').all(addr);
    if (!p) return [200, { addr, chunks: 0, slices: 0, keys: 0, speed: Math.round(liveRates(target(), now()).byAddr.get(addr) || 0), early: null, refs, ref_keys: refKeys, rank: null, referrals, puzzle: target(), puzzle_keys: 0, puzzle_rank: null, share_sats: 0, merged }];
    // by keys checked, as /api/pool/top (pieces, then the address break a tie)
    const rank = db.prepare('SELECT COUNT(*) AS n FROM players WHERE keys > ? OR (keys = ? AND (chunks > ? OR (chunks = ? AND addr < ?)))').get(p.keys, p.keys, p.chunks, p.chunks, p.addr).n + 1;
    const speed = Math.round(liveRates(target(), now()).byAddr.get(addr) || 0);
    // the current puzzle's own keys, rank and share now (as /api/pool/top); keys and rank above: over all puzzles
    const pz = target(), q = pz ? db.prepare('SELECT chunks, keys FROM puzzle_players WHERE puzzle = ? AND addr = ?').get(pz, addr) : null;
    const prank = q ? db.prepare('SELECT COUNT(*) AS n FROM puzzle_players WHERE puzzle = ? AND (keys > ? OR (keys = ? AND (chunks > ? OR (chunks = ? AND addr < ?))))').get(pz, q.keys, q.keys, q.chunks, q.chunks, addr).n + 1 : null;
    return [200, { addr, chunks: p.chunks, slices: p.slices || 0, keys: p.keys, speed, refs, ref_keys: refKeys, rank, first: p.first, last: p.last, early: p.early || null, ref: p.ref ? short(p.ref) : null, referrals,
      puzzle: pz, puzzle_keys: q ? q.keys : 0, puzzle_rank: prank, share_sats: sharesNow(pz).get(addr) || 0, merged }];
  }

  // ---------- a searcher's own chart and devices (its page), from addr_5m / addr_1h / addr_devices ----------
  // history: as the pool's (/api/pool/history), from the address's first piece: 24h in 5-minute buckets, the longer
  // ranges in hours or the smallest of STEPS that keeps them to MAX_BUCKETS. A bucket still running is its keys over
  // the part of it gone by. now: the address's live speed. Kept 30 s per address and range
  const meHist = new Map(), ME_HIST_MAX = 400; // address and range -> { t, v }, the least lately asked dropped first
  function meHistory(addr, range) {
    addr = normAddr(addr);
    if (!TX.isAddress(addr)) return [400, { error: 'not a Bitcoin mainnet address' }];
    const key = Object.hasOwn(RANGES, range) ? range : '24h', tn = now(), live = () => [tn, Math.round(liveRates(target(), tn).byAddr.get(addr) || 0)];
    const c = meHist.get(addr + ' ' + key);
    if (c && c.t > tn - 30) return [200, Object.assign({}, c.v, { now: live() })];
    const p = db.prepare('SELECT first FROM players WHERE addr = ?').get(addr);
    const fine = key === '24h', table = fine ? 'addr_5m' : 'addr_1h';
    const first = p ? p.first : tn - 3600;
    const from = Math.max(tn - RANGES[key], Math.min(first, tn - 3600));
    const step = fine ? 300 : STEPS.find((st) => st >= 3600 && (tn - Math.floor(from / st) * st) / st <= MAX_BUCKETS) || STEPS[STEPS.length - 1];
    const t0 = Math.floor(from / step) * step, n = Math.max(1, Math.ceil((tn - t0) / step));
    const keys = new Float64Array(n);
    for (const r of db.prepare(`SELECT t, keys FROM ${table} WHERE addr = ? AND t >= ?`).iterate(addr, t0)) {
      const i = Math.floor((r.t - t0) / step);
      if (i >= 0 && i < n) keys[i] += r.keys;
    }
    const points = [];
    for (let i = 0; i < n; i++) { const b = t0 + i * step, span = Math.min(step, tn - b); points.push([b + step / 2, span > 0 ? Math.max(0, keys[i]) / span : 0]); }
    const v = { addr, range: key, step, points, at: tn };
    touch(meHist, addr + ' ' + key, { t: tn, v });
    if (meHist.size > ME_HIST_MAX) meHist.delete(meHist.keys().next().value);
    return [200, Object.assign({}, v, { now: live() })];
  }
  // devices: each device (a browser tab's token, a card of the native client) that searched for the address in the
  // last 24 hours or searches now: its card, worker name, live speed, pieces, slices and keys of the last 24 hours
  // (whole hours: up to 25), when it was last credited
  const devId = (who) => (who ? hmac('device', who).toString('hex').slice(0, 8) : '');
  // kept 10 s per address (the least lately asked dropped first): many readers of one farm's address cost one walk
  const meDev = new Map();
  function meDevices(addr) {
    addr = normAddr(addr);
    if (!TX.isAddress(addr)) return [400, { error: 'not a Bitcoin mainnet address' }];
    const c = meDev.get(addr);
    if (c && c.t > now() - 10) return [200, c.v];
    const r = meDevicesNow(addr);
    touch(meDev, addr, { t: now(), v: r[1] });
    if (meDev.size > ME_HIST_MAX) meDev.delete(meDev.keys().next().value);
    return r;
  }
  function meDevicesNow(addr) {
    const tn = now(), h0 = Math.floor(tn / 3600) - 24, devs = new Map();
    const devOf = (w) => { let d = devs.get(w); if (!d) devs.set(w, d = { id: devId(w), worker: null, app: null, gpu: null, speed: 0, pieces: 0, slices: 0, keys: 0, last: null }); return d; };
    for (const r of db.prepare('SELECT dev, h, pieces, slices, keys, last, gpu, worker, app FROM addr_devices WHERE addr = ? AND h >= ? ORDER BY h').iterate(addr, h0)) {
      const d = devOf(r.dev);
      d.pieces += r.pieces; d.slices += r.slices; d.keys += r.keys; d.last = Math.max(d.last || 0, r.last || 0) || null;
      d.gpu = r.gpu || d.gpu; d.worker = r.worker || d.worker; d.app = r.app || d.app;
    }
    // searching now; a device with no piece credited yet has its worker name from its open leases
    for (const [w, x] of liveRates(target(), tn).byDev.get(addr) || []) { const d = devOf(w); d.speed += x.speed; d.worker = d.worker || x.worker; }
    for (const d of devs.values()) { d.speed = Math.round(d.speed); for (const k of ['keys', 'pieces', 'slices']) d[k] = Math.max(0, d[k]); }
    const list = [...devs.values()].filter((d) => d.speed > 0 || d.pieces > 0 || d.slices > 0)
      .sort((a, b) => String(a.worker || '\uffff').localeCompare(String(b.worker || '\uffff')) || String(a.gpu || '').localeCompare(String(b.gpu || '')) || a.id.localeCompare(b.id));
    return [200, { addr, at: tn, devices: list.slice(0, 500) }];
  }

  // ---------- the dash stats (dash.js): counts only, never a lease, address or network ----------
  // pieces: issued (distinct pieces handed out by the Shuffles), done (credited now: totals), open; of the last day:
  // given back (released then, or run out: its end then), failed reports, credited then and sent back since by a redo.
  // keys_done exact (a string: past 2^53). history: per hour of the last 7 days, [start, keys/s, pieces credited],
  // from history('7d') (its buckets, 15 min or 5 min while the pool is young, averaged per hour). quiet: the windows of the last day the outage rule held leases over
  // the pieces given back, failed and searched again since t (s) - the dash's chart range; those older than KEEP_DAYS
  // are pruned, so a range past it counts what is kept
  function dashPeriod(since) {
    const n = (sql, ...v) => db.prepare(sql).get(...v).n;
    const of = (w) => ({
      back: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'released' AND done_at > ? AND ${w}`, since) + n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'expired' AND expires > ? AND ${w}`, since),
      failed: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'failed' AND done_at > ? AND ${w}`, since),
      redo: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'redo' AND done_at > ? AND ${w}`, since),
    });
    // whole pieces as before; the slices of the same period apart
    return Object.assign(of('sub IS NULL'), { slices: of('sub IS NOT NULL') });
  }
  function dashStats() {
    const t = now(), day = t - 86400, n = (sql, ...v) => db.prepare(sql).get(...v).n;
    let done = 0, sdone = 0, keys = 0n;
    for (const r of db.prepare('SELECT puzzle, chunks, slices FROM totals').all()) { done += r.chunks; sdone += r.slices || 0; keys += BigInt(r.chunks) * chunkSize(r.puzzle) + BigInt(r.slices || 0) * SLICE_SIZE; }
    const of24 = (w) => ({
      back_24h: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'released' AND done_at > ? AND ${w}`, day) + n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'expired' AND expires > ? AND ${w}`, day),
      failed_24h: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'failed' AND done_at > ? AND ${w}`, day),
      redo_24h: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'redo' AND done_at > ? AND ${w}`, day),
    });
    const pieces = Object.assign({
      issued: n('SELECT COUNT(*) AS n FROM issued'), done, open: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'open' AND sub IS NULL`),
    }, of24('sub IS NULL'));
    // slices: credited, open, given back etc. (24 h); split pieces still open (slices not all handed out), the oldest's
    // age, those with every slice handed out but not all credited, and what waits in subretry. Owner only: a split
    // that never finishes (a slice holding a find's key) must not show in public before the claim is mined
    const oldest = db.prepare(`SELECT MIN(made) AS t FROM splits WHERE next < ${SLICES}`).get().t;
    const slices = Object.assign({
      done: sdone, open: n(`SELECT COALESCE(SUM(${UNITS}), 0) AS n FROM leases WHERE status = 'open' AND sub IS NOT NULL`),
    }, of24('sub IS NOT NULL'), {
      splits: n('SELECT COUNT(*) AS n FROM splits'), splits_open: n(`SELECT COUNT(*) AS n FROM splits WHERE next < ${SLICES}`), split_oldest_age: oldest ? t - oldest : null,
      splits_unfinished: n(`SELECT COUNT(*) AS n FROM splits WHERE next >= ${SLICES} AND done < ${SLICES}`), subretry: n('SELECT COUNT(*) AS n FROM subretry'), subkeyed: n('SELECT COUNT(*) AS n FROM subkeyed'),
    });
    // the hours of the last 7 days (168, or 169 with the one the window starts in), in order; those before the
    // pool's first piece (7d starts there) at 0
    const hours = new Map();
    for (let h = Math.floor((t - 7 * 86400) / 3600) * 3600; h <= t; h += 3600) hours.set(h, [0, 0]);
    // buckets that pieces still under way will add to are left out (as the page does), or the last hour dips
    const h7 = history('7d'), settled = h7.at - Math.max(60, h7.piece || 0);
    for (const [mid, rate] of h7.points) { if (mid + h7.step / 2 > settled) continue; const x = hours.get(Math.floor(mid / 3600) * 3600); if (x) { x[0] += rate; x[1]++; } }
    // pieces credited an hour: whole pieces plus slices as their share of a piece
    const doneIn = new Map(db.prepare('SELECT t AS h, pieces AS n FROM pool_1h WHERE t > ?').all(t - 7 * 86400 - 3600).map((r) => [r.h, r.n]));
    // the last hours with nothing settled yet (a piece longer than an hour) carry the last settled speed, not 0
    let last = 0, tail = [...hours.values()].findLastIndex((x) => x[1] > 0);
    const hist = [...hours.entries()].map(([h, x], i) => {
      if (x[1]) last = Math.round(x[0] / x[1]);
      return [h, x[1] ? last : i > tail && tail >= 0 ? last : 0, doneIn.get(h) || 0];
    });
    let secs = 0;
    for (const [a, b] of quietDay) secs += Math.max(0, Math.min(b, t) - Math.max(a, day));
    // the devices that had credit this hour or the last, by what searched (bbsearch 0.3.2, 3BMiner 1.3.3, Chrome; a
    // browser's processor as "<browser> CPU"); the row of no device ('', past DEV_MAX) counts as one
    const h1 = Math.floor(t / 3600) - 1, devices = db.prepare(`SELECT COALESCE(app, 'unknown') || CASE WHEN gpu = 'CPU' THEN ' CPU' ELSE '' END AS app, COUNT(DISTINCT addr || '/' || dev) AS n, SUM(keys) AS keys
      FROM addr_devices WHERE h >= ? GROUP BY 1 ORDER BY n DESC`).all(h1).map((r) => ({ app: r.app, devices: r.n, keys: r.keys }));
    const tp = target();
    return { pieces, slices, ranges: KEYRANGES && tp ? KEYRANGES.stats(tp) : null, devices, keys_done: keys.toString(), history: hist, quiet: { windows_24h: quietDay.filter((w) => w[1] > day).length, seconds_24h: secs } };
  }

  // ---------- housekeeping: once at start and once a day ----------
  // drop given-back pieces, limit log and never-credited searchers after KEEP_DAYS. Done pieces and slices
  // are folded, not dropped (below, fold()); found ones stay for good: finds rest on them
  const KEEP_DAYS = envNum('POOL_KEEP_DAYS', 30, 1, 3650);
  function prune() {
    const before = now() - KEEP_DAYS * 86400;
    // the counts' window moved on first (back() reads one day of it), and their minutes before it dropped: the pieces
    // dropped below are older than it, so the triggers pass over them (one delete each)
    const bf = now() - BACK_DAYS * 86400;
    if (bf > backFrom) {
      atomic(() => {
        metaSet('back_from', String(bf));
        db.prepare('DELETE FROM back_counts WHERE m < ?').run(Math.floor(bf / 60));
      });
      backFrom = bf;
    }
    const a = db.prepare("DELETE FROM leases WHERE status IN ('released', 'expired', 'failed', 'redo') AND issued < ?").run(before).changes;
    const b = db.prepare('DELETE FROM limit_log WHERE t < ?').run(before).changes;
    const c = db.prepare('DELETE FROM players WHERE chunks = 0 AND slices = 0 AND last < ? AND NOT EXISTS (SELECT 1 FROM players r WHERE r.ref = players.addr)').run(before).changes;
    const d = db.prepare('DELETE FROM fault_stats WHERE day < ?').run(new Date(before * 1000).toISOString().slice(0, 10)).changes;
    // a searcher's fine chart and devices: their last 26 hours (addr_1h is kept, as the players' credit)
    db.prepare('DELETE FROM addr_5m WHERE t < ?').run(now() - ADDR_FINE_S - 3600);
    db.prepare('DELETE FROM pool_5m WHERE t < ?').run(now() - POOL_FINE_S - 3600);
    db.prepare('DELETE FROM addr_devices WHERE h < ?').run(Math.floor(now() / 3600) - DEV_HOURS);
    if (a + b + c + d) console.log(`pool: older than ${KEEP_DAYS} days dropped: ${a} pieces given back, run out or failed; ${b} limit log rows; ${c} searchers with no finished piece; ${d} fault counter rows`);
    return { leases: a, limitLog: b, players: c, faultStats: d };
  }
  // Credited pieces and slices past a redo's reach fold into one row per address and puzzle (they are nearly all of the
  // file: ~0.5 KB each with their indexes, up to 1.7 million a day), once a month and only after a backup that is kept
  // for good: the server's monthly job makes and checks a full archive of this file, then writes FOLD_OK with that
  // snapshot's time (s). What was credited FOLD_DAYS before the snapshot is in the archive row by row, and is
  // folded. No such file, or one already done (meta `folded`): nothing folds, the file only grows.
  // Their credit stays in players, totals, the charts' tables and the fold (recount()), their coverage in `issued` and
  // splits.map; gone from here is who searched a given piece, when and at what speed. A piece on the suspects list keeps
  // its row (report.js looks for a later credit of it). FOLD_BATCH a turn of the event loop, each whole in itself:
  // requests are answered in between, a restart goes on where it stopped (`folded` is written at the end). The room is
  // taken by the next rows, the file does not shrink. One of an address merged away and not moved yet folds under the
  // address kept
  const FOLD_OK = path.join(o.dataDir, 'fold-ok'), FOLD_BATCH = envNum('POOL_FOLD_BATCH', 500, 1, 1e6);
  db.exec('CREATE TEMP TABLE IF NOT EXISTS fold_move (id TEXT PRIMARY KEY)');
  let folding = null, foldBad = null;
  // the time of the kept backup's snapshot, or null: no file, not a time, one ahead of the clock, or one done
  function foldOk() {
    let t;
    try { t = fs.readFileSync(FOLD_OK, 'utf8').trim(); } catch (e) { if (e.code !== 'ENOENT') console.error('pool: fold-ok:', e.message); return null; }
    if (!/^\d{10}$/.test(t) || Number(t) > now() + 60) {
      if (foldBad !== t) console.error('pool: fold-ok is not the time of a past backup: nothing folded');
      foldBad = t;
      return null;
    }
    return Number(t) > Number(metaGet('folded') || 0) ? Number(t) : null;
  }
  // resolves to the number of rows folded
  function fold() {
    if (folding) return folding;
    const snap = foldOk();
    if (!snap) return Promise.resolve(0);
    const before = snap - FOLD_DAYS * 86400;
    let n = 0;
    folding = new Promise((resolve) => {
      const step = () => {
        let more = 0;
        if (!stopped) try {
          more = atomic(() => {
            db.exec('DELETE FROM fold_move');
            const k = db.prepare(`INSERT INTO fold_move (id) SELECT id FROM leases INDEXED BY leases_done WHERE status = 'done' AND done_at < ?
              AND (sub IS NOT NULL OR NOT EXISTS (SELECT 1 FROM suspects s WHERE s.puzzle = leases.puzzle AND s.chunk = leases.chunk)) LIMIT ?`).run(before, FOLD_BATCH).changes;
            if (!k) { metaSet('folded', String(snap)); return 0; }
            db.prepare(`INSERT INTO slice_folds (addr, puzzle, n, pieces, first, joined, last)
              SELECT COALESCE((SELECT dst FROM merges WHERE src = l.addr), l.addr, ''), l.puzzle, SUM(${SUBS}), SUM(${PCS}), MIN(l.issued), MIN(l.done_at), MAX(l.done_at) FROM fold_move v CROSS JOIN leases l ON l.id = v.id GROUP BY 1, 2
              ON CONFLICT (addr, puzzle) DO UPDATE SET n = n + excluded.n, pieces = pieces + excluded.pieces, first = MIN(COALESCE(first, excluded.first), COALESCE(excluded.first, first)), joined = MIN(COALESCE(joined, excluded.joined), COALESCE(excluded.joined, joined)), last = MAX(COALESCE(last, excluded.last), COALESCE(excluded.last, last))`).run();
            db.exec('DELETE FROM leases WHERE id IN (SELECT id FROM fold_move)');
            return k;
          });
        } catch (e) {
          console.error('pool: folding old pieces:', e.message);
          if (!stopped) return setTimeout(step, 5000).unref();
        }
        n += more;
        if (more) return setImmediate(step);
        folding = null;
        if (!stopped) console.log(`pool: the backup of ${new Date(snap * 1000).toISOString()} is kept: ${n} pieces and slices credited more than ${FOLD_DAYS} days before it folded`);
        resolve(n);
      };
      setImmediate(step);
    });
    return folding;
  }
  // lease_checks and the open leases, both ways (the triggers keep them so: this finds what they could not, a row
  // written by hand or by another build): a row whose lease is not open is dropped; an open lease without its row
  // goes back to the pool as one run out (report() does the same for one met before this)
  function checksSweep() {
    const r = atomic(() => {
      const rows = db.prepare("DELETE FROM lease_checks WHERE id NOT IN (SELECT id FROM leases WHERE status = 'open')").run().changes;
      const bare = db.prepare("SELECT id, puzzle, chunk, sub, subn, pn FROM leases WHERE status = 'open' AND id NOT IN (SELECT id FROM lease_checks)").all();
      for (const l of bare) { giveBack(l, 'expired', over(l.puzzle) ? { over: 1 } : {}); beats.delete(l.id); }
      return { rows, leases: bare.length };
    });
    if (r.rows + r.leases) console.error(`pool: lease_checks set right: ${r.rows} rows of leases no longer open dropped, ${r.leases} open leases with no check keys given back (neither should happen: the triggers leases_checks_* keep them)`);
    return r;
  }
  prune();
  checksSweep();
  // BPRX shadow mode: the module, and a look every 10 minutes for a window to build (or proofs to collect)
  SHADOW = require('./bprx-shadow.js').createShadow({
    db, dbPath: path.join(o.dataDir, 'pool.db'), dataDir: o.dataDir, envNum, loadKey, now, chunkSize, sliceSize: SLICE_SIZE, stopped: () => stopped, keepDays: KEEP_DAYS,
    // the target, and any puzzle with a window still open (a switch to the next puzzle leaves the last one's to finish)
    puzzles: () => { const t = target(); const ps = new Set(t ? [t] : []); for (const r of db.prepare("SELECT DISTINCT puzzle FROM bprx_windows WHERE status IN ('commit', 'proving', 'record')").all()) ps.add(r.puzzle); return [...ps]; },
    scan: o.bprxScan,
  });
  if (SHADOW.on) { every(600 * 1000, () => { if (!stopped) SHADOW.tick(); }); console.log('pool: BPRX shadow mode on, feed origin ' + SHADOW.origin.toString('hex')); }
  every(86400 * 1000, () => { prune(); checksSweep(); });
  every(600 * 1000, fold);

  // ---------- the file made small again: once, at the start after the check keys left the lease rows ----------
  // The rows of a database from before stay ~2 KB of file each until the file is rewritten (VACUUM): done here, before
  // the API listens (nobody waits on a lock; the pages try again, and the time the API did not run is quiet time for
  // the leases, hearing()), after prune() so what it dropped goes too. Only when it pays: at least POOL_DB_VACUUM_MB
  // and a third of the file to win (0: never here; `node api/db.js vacuum` with the API stopped does the same), and
  // only with room for it in DATA_DIR. It is all or nothing; when it cannot run (no room, an error) the start goes
  // on, says so, and the next start tries again. Never needed again by this layout: the pages a deleted row leaves
  // are taken by the next rows
  const VACUUM_MB = envNum('POOL_DB_VACUUM_MB', 64, 0, 1e6);
  function compact() {
    if (metaGet('vacuum') !== 'due') return null;
    const DB = require('./db.js'), MB = 1048576, mb = (b) => Math.round(b / MB) + ' MB';
    if (!VACUUM_MB) { console.log('pool: pool.db still holds the room of the old lease rows; POOL_DB_VACUUM_MB=0: left as it is (node api/db.js vacuum, the API stopped)'); return null; }
    // nothing here may stop the start (a dbstat that cannot read a page, a full disk): said, and tried again next time
    try {
      const file = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
      // dbstat reads every page: only for a file that can hold that much to win
      const used = file >= VACUUM_MB * MB ? DB.sizes(db).used : file;
      if (file - used < VACUUM_MB * MB || (file - used) * 3 < file) { metaSet('vacuum', 'no need'); return null; }
      const free = DB.freeIn(o.dataDir);
      if (free < DB.vacuumRoom(used)) { console.error(`pool: pool.db is ${mb(file)} for ${mb(used)} of data, but ${mb(free)} free in its directory is too little to rewrite it (${mb(DB.vacuumRoom(used))}): left as it is, tried again at the next start`); return null; }
      console.log(`pool: pool.db is ${mb(file)} for ${mb(used)} of data: rewriting it (VACUUM) before the API listens...`);
      const r = DB.vacuum(db, o.dataDir);
      metaSet('vacuum', 'done');
      console.log(`pool: pool.db rewritten: ${mb(r.was)} -> ${mb(r.now)} in ${r.s.toFixed(1)} s`);
      return r;
    } catch (e) { console.error('pool: pool.db not rewritten (' + e.message + '): left as it was, tried again at the next start'); return null; }
  }
  const compacted = compact();

  // ---------- live: the pool's numbers pushed to every open page (Server-Sent Events) ----------
  // changes batched (changed()); a 5 s check catches silent browsers; a comment every 25 s keeps idle connections
  // open through Cloudflare and nginx
  const LIVE_MAX = envNum('POOL_LIVE_MAX', 20000, 1, 1e6, true), live = new Set();
  let lastLive = '', liveTimer = null;
  // The Live list as it changes (event `recent`, the latest FEED_LIVE events) to the pages that asked for it (?feed=1:
  // the pool page; the home page's stream carries the numbers only). Worked out at a push only while such a page is
  // open, and sent only when it changed
  const FEED_LIVE = 30;
  // worked out at most once in 2 s, whatever the number of pages opening or pushes (a reconnect storm after a restart)
  let recentMemo = { t: 0, ev: null, v: null };
  const recentEv = () => {
    const t = Date.now();
    if (!recentMemo.v || t - recentMemo.t >= 2000) { const ev = recent().events.slice(0, FEED_LIVE); recentMemo = { t, ev, v: JSON.stringify({ events: ev }) }; }
    return recentMemo;
  };
  // a push carries only what changed since the last one (an hour's slices row that grew counts), at most FEED_PUSH,
  // newest first: the page shows a row or two a second, and thousands of pages would each get the whole list otherwise
  const FEED_PUSH = 8, sameEv = (a, b) => a.t === b.t && a.kind === b.kind && a.addr === b.addr && a.keys === b.keys && a.rate === b.rate && a.n === b.n;
  let lastRecent = null;
  function push(force) {
    if (!live.size || stopped) return;
    const s = JSON.stringify(stats());
    if (s !== lastLive || force) {
      lastLive = s;
      for (const res of live) liveWrite(res, 'data: ' + s + '\n\n');
    }
    let feeds = 0;
    for (const res of live) if (res.bbFeed) feeds++;
    if (!feeds) return;
    const r = recentEv();
    if (lastRecent && r.v === lastRecent.v) return;
    const prev = lastRecent;
    lastRecent = r;
    if (!prev) return; // (each page got the whole list as it opened)
    const delta = r.ev.filter((e) => !prev.ev.some((p) => sameEv(p, e))).slice(0, FEED_PUSH);
    if (!delta.length) return;
    const msg = 'event: recent\ndata: ' + JSON.stringify({ events: delta, delta: true }) + '\n\n';
    for (const res of live) if (res.bbFeed) liveWrite(res, msg);
  }
  // a client that doesn't read would make Node buffer without limit: close it (a slow page reconnects by `retry`)
  const LIVE_BUFFER = 256 * 1024;
  function liveWrite(res, chunk) {
    if (res.writableLength > LIVE_BUFFER) { res.destroy(); return; }
    res.write(chunk);
  }
  // at most once a second, at least 250 ms after a change; past 2000 pages open less often (half a ms a page), so writing
  // to them all stays a small part of the time
  let lastPush = 0;
  function changed() {
    if (liveTimer) return;
    liveTimer = setTimeout(() => { liveTimer = null; lastPush = Date.now(); guarded(push); }, Math.max(250, Math.max(1000, live.size / 2) - (Date.now() - lastPush)));
  }
  // a page turned away polls /api/pool instead
  const LIVE_PER_CLIENT = 16, liveBy = new Map();
  function liveOpen(req, res, client) {
    const mine = liveBy.get(client) || 0;
    if (live.size >= LIVE_MAX || mine >= LIVE_PER_CLIENT) { refused(mine >= LIVE_PER_CLIENT ? 'live' : 'live_all', client, null); res.writeHead(503, { 'content-type': 'text/plain' }); res.end('too many live pages; poll /api/pool'); return; }
    liveBy.set(client, mine + 1);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' });
    res.write('retry: 5000\n\ndata: ' + JSON.stringify(stats()) + '\n\n');
    // the Live list too (the pool page): what it is now, then as it changes
    if (new URL(req.url || '/', 'http://x').searchParams.get('feed') === '1') { res.bbFeed = true; const r = recentEv(); if (!lastRecent || ![...live].some((x) => x.bbFeed)) lastRecent = r; res.write('event: recent\ndata: ' + r.v + '\n\n'); } // (worked out for it alone: the others are told by push())
    live.add(res);
    let gone = false;
    const bye = () => {
      if (gone) return;
      gone = true; live.delete(res);
      const n = (liveBy.get(client) || 1) - 1;
      if (n > 0) liveBy.set(client, n); else liveBy.delete(client);
    };
    req.on('close', bye); res.on('close', bye); res.on('error', bye);
  }
  every(5000, () => push(false));
  // idle beats are dropped once their lease is no longer open
  function dropIdle() { const open = db.prepare("SELECT 1 FROM leases WHERE id = ? AND status = 'open'"); for (const [id, b] of beats) if (b.idle && !open.get(id)) beats.delete(id); }
  every(300000, dropIdle);
  every(25000, () => { for (const res of live) liveWrite(res, ': keep\n\n'); });

  // ---------- the oldest bbsearch and 3BMiner taken ----------
  // POOL_BBSEARCH_MIN (e.g. 0.3.3; empty: none): a native client older than it (User-Agent bbsearch/<version>) gets no
  // piece and no credit, 426 with the reason (every bbsearch release, 0.2.2 on, stops on a lease's 426 with its words, exit code 3; a
  // report's 426 it counts as refused and does not send again). Only leases and reports: a find (/found and the rest,
  // finds.js) is taken from any version, and browsers and anything else are not looked at. Checked before the
  // body is read: a refused client costs no database work.
  // POOL_3BMINER_MIN (e.g. 1.4.0; empty: none): the same for a board's firmware (3BMiner/<version>; since 1.3.2 at
  // least it stops on a lease's 426 and shows the words' first ~95 characters) and for a head's own (3BMiner-head/<version>,
  // docs/head.md). A head does not tell the versions of the boards behind it: an old board on a new head is not seen
  const BBSEARCH_MIN = String(process.env.POOL_BBSEARCH_MIN || '').trim();
  const BOARD_MIN = String(process.env.POOL_3BMINER_MIN || '').trim();
  for (const [name, v] of [['POOL_BBSEARCH_MIN', BBSEARCH_MIN], ['POOL_3BMINER_MIN', BOARD_MIN]]) if (v && !/^\d+(\.\d+){1,3}$/.test(v)) throw new Error(name + ': a version such as 0.3.3, or empty');
  const BBSEARCH_RELEASES = 'https://github.com/profinch/bumblebeam/releases';
  // -1, 0, 1 as version a is below, equal to or above b (missing parts are 0)
  function versionCmp(a, b) {
    const x = a.split('.').map(Number), y = b.split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
    return 0;
  }
  // [426, { error }] for a bbsearch, a board or a head below its minimum, else null
  function tooOld(ua) {
    if (!BBSEARCH_MIN && !BOARD_MIN) return null;
    const m = /^(bbsearch|3BMiner|3BMiner-head)\/v?(\d+(?:\.\d+){1,3})\b/.exec(String(ua || '').slice(0, 300));
    const min = m && (m[1] === 'bbsearch' ? BBSEARCH_MIN : BOARD_MIN);
    if (!min || versionCmp(m[2], min) >= 0) return null;
    return [426, { error: m[1] + ' ' + m[2] + ' is no longer taken by the pool: update to ' + min + ' or newer (' + BBSEARCH_RELEASES + ')', min, releases: BBSEARCH_RELEASES }];
  }

  // ---------- HTTP ----------
  // JSON content type only: another site can't send it without a CORS preflight (so it can't spend its visitors' IPs)
  function readJson(req, max) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { req.resume(); return Promise.resolve(null); }
    return new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > (max || 8192)) { resolve(null); req.destroy(); } });
      req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (_) { resolve(null); } });
      req.on('error', () => resolve(null));
    });
  }
  // limits count an IPv4 address as is and IPv6 by its /48 (one home or phone gets a whole prefix)
  function clientNet(ip) {
    // an IPv4-mapped address (::ffff:1.2.3.4, as Node and nginx write it) is its IPv4 address; any other ::ffff:… is
    // IPv6, left whole
    ip = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    if (ip.indexOf(':') < 0) return ip;
    const [head, tail] = ip.split('::'), h = head ? head.split(':') : [], t = tail !== undefined && tail ? tail.split(':') : [];
    const full = h.concat(Array(Math.max(0, 8 - h.length - t.length)).fill('0'), t);
    return full.slice(0, 3).map((x) => parseInt(x || '0', 16).toString(16)).join(':') + '::/48';
  }
  // Cloudflare's header, else nginx's, else the socket (also used by server.js)
  function clientIp(req) { return String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || ''); }
  // true when it answered
  async function handle(req, res, url, send) {
    if (!url.pathname.startsWith('/api/pool')) return false;
    // a keyed hash of the network: no IP is kept
    const client = hmac('client', clientNet(clientIp(req))).toString('hex').slice(0, 16);
    const p = url.pathname;
    try {
      if (await finds.handle(req, res, url, send, readJson, client)) return true;
      if (req.method === 'GET' && p === '/api/pool') { send(res, 200, Object.assign(stats(), { bbsearch_min: BBSEARCH_MIN || null, board_min: BOARD_MIN || null }), 5); return true; }
      if (req.method === 'GET' && p === '/api/pool/live') { liveOpen(req, res, client); return true; }
      if (req.method === 'GET' && p === '/api/pool/top') { send(res, 200, top(), 30); return true; }
      if (req.method === 'GET' && p === '/api/pool/history') { send(res, 200, history(url.searchParams.get('range') || '24h'), 60); return true; }
      if (req.method === 'GET' && p === '/api/pool/recent') { send(res, 200, recent(), 10); return true; }
      if (req.method === 'GET' && p === '/api/pool/me') { const r = me(url.searchParams.get('addr') || ''); send(res, r[0], r[1]); return true; }
      if (req.method === 'GET' && p === '/api/pool/me/history') { const r = meHistory(url.searchParams.get('addr') || '', url.searchParams.get('range') || '24h'); send(res, r[0], r[1]); return true; }
      if (req.method === 'GET' && p === '/api/pool/merges') { send(res, 200, merges(url.searchParams.get('page')), 30); return true; }
      if (req.method === 'GET' && p === '/api/pool/merge') { const r = mergeCheck({ from: url.searchParams.get('from'), to: url.searchParams.get('to') }); send(res, r[0], r[1]); return true; }
      if (req.method === 'POST' && p === '/api/pool/merge') {
        const body = await readJson(req, 8192);
        if (!body) { send(res, 400, { error: 'JSON body' }); return true; }
        const r = merge(body, client);
        send(res, r[0], r[1]);
        if (r[0] === 200) changed();
        return true;
      }
      if (req.method === 'GET' && p === '/api/pool/me/devices') { const r = meDevices(url.searchParams.get('addr') || ''); send(res, r[0], r[1]); return true; }
      if (req.method === 'POST' && ['/api/pool/lease', '/api/pool/report', '/api/pool/release', '/api/pool/ping'].includes(p)) {
        const old = (p === '/api/pool/lease' || p === '/api/pool/report') && tooOld(req.headers['user-agent']);
        if (old) { req.resume(); send(res, old[0], old[1]); return true; }
        // a report carries up to 254 check keys: 32 KB holds them for #160 (8 KB is too little past ~#105)
        // a run of reports (body.reports): up to PIECES_MAX of them
        const body = await readJson(req, p === '/api/pool/report' ? 32768 * PIECES_MAX : 8192);
        if (!body) { send(res, 400, { error: 'JSON body' }); return true; }
        const r = p === '/api/pool/lease' ? await lease(body, client, req.headers['user-agent']) : p === '/api/pool/report' ? reports(body, client, req.headers['user-agent']) : p === '/api/pool/ping' ? ping(body) : releases(body);
        send(res, r[0], r[1]);
        if (r[0] === 200) changed();
        return true;
      }
      send(res, 404, { error: 'not found', endpoints: ['GET /api/pool', 'GET /api/pool/live (event stream)', 'GET /api/pool/top', 'GET /api/pool/history?range=24h|7d|30d|all', 'GET /api/pool/recent', 'GET /api/pool/me?addr=', 'GET /api/pool/me/history?addr=&range=24h|7d|30d|all', 'GET /api/pool/me/devices?addr=', 'GET /api/pool/merges', 'GET /api/pool/merge?from=&to=', 'POST /api/pool/merge', 'POST /api/pool/lease', 'POST /api/pool/report', 'POST /api/pool/release', 'POST /api/pool/ping', 'POST /api/pool/found (sealed)', 'POST /api/pool/solo (sealed)', 'POST /api/pool/found/address (sealed)', 'POST /api/pool/found/check', 'GET /api/pool/finds', 'GET /api/pool/finds/{commitment}.ots'] });
    } catch (e) {
      // (an object where a word belongs, {"lease": {"toString": 1}}: the sender's mistake, not a fault to log)
      if (e instanceof TypeError && e.message === 'Cannot convert object to primitive value') { send(res, 400, { error: 'an object where a string or a number belongs' }); return true; }
      console.error('pool:', e);
      send(res, 500, { error: 'internal error' });
    }
    return true;
  }

  every(SWEEP_S * 1000, sweep);
  every(1000, flushPings);
  // a stop (server.js): the timers leave the database alone from now on (it is closed next); push() also looks at
  // `stopped`, as handlers call it (changed()) while the finds drain
  // code: the process's exit code (0: a clean stop, docker stop or SIGINT; else a crash)
  function stop(code) { try { flushPings(); } catch (e) { console.error('pool: first pings:', e.message); } stopped = true; timers.forEach(clearInterval); if (SHADOW.stop) SHADOW.stop(code); }
  // (a merge cut short by a restart: its lease rows go on moving; started once all above is made)
  mergeMove();
  redoRest();
  fold();
  return { bprx: SHADOW, ranges: KEYRANGES, stop, receiptPub: KIT.pubHex(receiptKey), transportPub, transportPublished: SEAL.TRANSPORT_PUB, vaultKeyOnDisk, clientNet, clientIp, handle, sweep, stats, liveWrite, whoHash: (who) => hmac('bench', clientNet(who)).toString('hex').slice(0, 12), db, finds, merge, merges, mergeMove, mergeCheck, mergeMessage, lease, report, reports, release, releases, ping, me, prune, fold, piece, target, dashStats, dashPeriod, history, keepDays: KEEP_DAYS,
    // for the tests only: no request reaches these
    _test: { checksSweep, compacted, limited, counted, back, dropIdle, beats: () => beats.size, openLeases, openCols: OPEN_COLS, close: closePiece, giveBack: (l, st) => atomic(() => giveBack(l, st)), SLICES, SLICE_BITS } };
}

module.exports = { createPool };
