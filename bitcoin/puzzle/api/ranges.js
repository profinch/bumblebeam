// Ranges: a puzzle's keyspace cut into ranges of RANGE_PIECES pieces (4096 x 2^33 = 2^45 keys; 2^25 of them in #71).
// The secret Feistel order of the Shuffles goes over the ranges; OPEN of them are worked on at once, and inside one the
// free pieces go out in a secret order of its own. A lease takes a pack: 2^k pieces in a row, aligned to 2^k, so a pack
// is one block of keys and one row in `leases`.
//
// What is stored does not grow with the share of the keyspace done:
//   range_pages  two bits a range (taken: opened once, never opened again; done: every piece credited), in pages of
//                PAGE ranges: 8 MB for all of #71
//   ranges       a row for each range opened and not done yet: two bits a piece (given: handed out, done: credited).
//                The row goes when the last piece is credited, and comes back if a redo takes one of them away
// Pieces handed out before there were ranges are read from the old tables through `legacy` when their range is opened.
//
// Every call that writes runs inside the caller's transaction, next to the lease's own row.
'use strict';

// the bits set in a byte
const ONES = Uint8Array.from({ length: 256 }, (_, v) => { let c = 0; for (; v; v &= v - 1) c++; return c; });
const RANGE_LOG = 12, RANGE_PIECES = 1 << RANGE_LOG, PAGE = 32768, OPEN_STEP = 2;

const get = (b, i) => (b[i >> 3] >> (i & 7)) & 1;
function put(b, from, n, on) { for (let i = from; i < from + n; i++) if (on) b[i >> 3] |= 1 << (i & 7); else b[i >> 3] &= ~(1 << (i & 7)); }
function count(b, from, n) { let c = 0; for (let i = from; i < from + n; i++) c += get(b, i); return c; }

// the free blocks of a range by size: free[k][i] = 1 when the 2^k pieces from i * 2^k are all free
function levels(given, size, maxLog) {
  const free = [new Uint8Array(size)];
  for (let i = 0; i < size; i++) free[0][i] = get(given, i) ^ 1;
  for (let k = 1; k <= maxLog && size >> k; k++) {
    const a = free[k - 1], b = new Uint8Array(size >> k);
    for (let i = 0; i < b.length; i++) b[i] = a[2 * i] & a[2 * i + 1];
    free.push(b);
  }
  return free;
}
// the largest free block's log2, -1 when nothing is free
function biggest(given, size, maxLog) {
  const f = levels(given, size, maxLog);
  for (let k = f.length - 1; k >= 0; k--) if (f[k].includes(1)) return k;
  return -1;
}

// o: { db, pieces(puzzle) -> BigInt (pieces in its keyspace), order(name, count) -> { fwd(BigInt) } (a secret permutation
// of 0 .. count - 1), bytes(name, n) -> n secret bytes, always the same for a name, shuffle(puzzle) -> its current row of `shuffles` ({ idx, hash, ranges }), legacy(puzzle, chunk) ->
// null (never handed out), 'done', 'out' (never to be handed out here) or 'back' (given back: free again, and out of the
// old list by this very call), randomInt(n), now(), open: ranges worked on at once, packLog: the largest pack's log2 }
function createRanges(o) {
  const { db } = o, OPEN = o.open || 64, PACK_LOG = Math.min(RANGE_LOG, o.packLog == null ? 7 : o.packLog);
  const cols = db.prepare('PRAGMA table_info(shuffles)').all();
  if (cols.length && !cols.some((c) => c.name === 'ranges')) db.exec('ALTER TABLE shuffles ADD COLUMN ranges INTEGER DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS range_pages (puzzle INTEGER, page INTEGER, taken BLOB, done BLOB, PRIMARY KEY (puzzle, page)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ranges (puzzle INTEGER, r INTEGER, opened INTEGER, free INTEGER, big INTEGER, ndone INTEGER, given BLOB, done BLOB, PRIMARY KEY (puzzle, r));
    CREATE INDEX IF NOT EXISTS ranges_big ON ranges (puzzle, big, r) WHERE free > 0;`);
  // free: pieces to hand out; big: log2 of the largest free block (-1: none); ndone: pieces credited

  const sizeOf = (puzzle) => { const n = o.pieces(puzzle); return n < BigInt(RANGE_PIECES) ? Number(n) : RANGE_PIECES; };
  const countOf = (puzzle) => { const n = o.pieces(puzzle) >> BigInt(RANGE_LOG); return n > 0n ? n : 1n; };
  // (a range's number is a JS number: past 2^53 of them, from #100 on, two would share a row. Nothing is handed out
  // then; stats() goes on, so the page does)
  const rangesOf = (puzzle) => { const n = countOf(puzzle); if (n - 1n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ranges: puzzle #' + puzzle + ' has more ranges than can be told apart'); return n; };
  const at = (chunk) => { const c = BigInt(chunk); return { r: Number(c >> BigInt(RANGE_LOG)), i: Number(c & BigInt(RANGE_PIECES - 1)) }; };

  function bits(puzzle, r) {
    const p = db.prepare('SELECT taken, done FROM range_pages WHERE puzzle = ? AND page = ?').get(puzzle, Math.floor(r / PAGE));
    return p ? { taken: get(p.taken, r % PAGE), done: get(p.done, r % PAGE) } : { taken: 0, done: 0 };
  }
  function mark(puzzle, r, col, on) {
    const page = Math.floor(r / PAGE);
    db.prepare(`INSERT OR IGNORE INTO range_pages (puzzle, page, taken, done) VALUES (?, ?, zeroblob(${PAGE / 8}), zeroblob(${PAGE / 8}))`).run(puzzle, page);
    const b = Buffer.from(db.prepare(`SELECT ${col} AS b FROM range_pages WHERE puzzle = ? AND page = ?`).get(puzzle, page).b);
    put(b, r % PAGE, 1, on);
    db.prepare(`UPDATE range_pages SET ${col} = ? WHERE puzzle = ? AND page = ?`).run(b, puzzle, page);
  }

  // inside batch() the ranges changed are kept here and written once, at its end
  let held = null;
  function load(puzzle, r) {
    const h = held && held.get(puzzle + ':' + r);
    if (h) return h.x;
    const x = db.prepare('SELECT given, done FROM ranges WHERE puzzle = ? AND r = ?').get(puzzle, r);
    return x ? { given: Buffer.from(x.given), done: Buffer.from(x.done) } : null;
  }
  // write a range's bits; a range with every piece credited loses its row and is done
  function save(puzzle, r, x) {
    if (held) { held.set(puzzle + ':' + r, { puzzle, r, x }); return; }
    const size = sizeOf(puzzle), nd = count(x.done, 0, size);
    if (nd === size) {
      db.prepare('DELETE FROM ranges WHERE puzzle = ? AND r = ?').run(puzzle, r);
      mark(puzzle, r, 'done', 1);
      ranks.delete(puzzle + ':' + r);
      return;
    }
    db.prepare(`INSERT INTO ranges (puzzle, r, opened, free, big, ndone, given, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (puzzle, r) DO UPDATE SET free = excluded.free, big = excluded.big, ndone = excluded.ndone, given = excluded.given, done = excluded.done`)
      .run(puzzle, r, o.now(), size - count(x.given, 0, size), biggest(x.given, size, PACK_LOG), nd, x.given, x.done);
  }

  // the next range of the secret order never opened before, its row made; null when there is none left
  function open(puzzle) {
    const sh = o.shuffle(puzzle);
    if (!sh) return null;
    const n = rangesOf(puzzle), P = o.order('ranges|' + puzzle + '|' + sh.idx + '|' + sh.hash, n), size = sizeOf(puzzle);
    let ctr = BigInt(sh.ranges || 0), got = null;
    while (ctr < n && got === null) {
      const r = Number(P.fwd(ctr)); ctr++;
      if (bits(puzzle, r).taken) continue;
      const x = { given: Buffer.alloc(Math.ceil(size / 8)), done: Buffer.alloc(Math.ceil(size / 8)) };
      const base = BigInt(r) << BigInt(RANGE_LOG);
      for (let i = 0; i < size; i++) {
        const l = o.legacy ? o.legacy(puzzle, (base + BigInt(i)).toString()) : null;
        if (l === 'done' || l === 'out') put(x.given, i, 1, 1);
        if (l === 'done') put(x.done, i, 1, 1);
      }
      mark(puzzle, r, 'taken', 1);
      save(puzzle, r, x);
      if (count(x.given, 0, size) < size) got = r;
    }
    db.prepare('UPDATE shuffles SET ranges = ? WHERE puzzle = ? AND idx = ?').run(Number(ctr), puzzle, sh.idx);
    return got;
  }

  // a range's own secret order: rank[i] = the turn of piece i. Kept in memory for the ranges in use
  const ranks = new Map();
  function rankOf(puzzle, r) {
    const k = puzzle + ':' + r;
    let a = ranks.get(k);
    if (a) return a;
    // 32 secret bits a piece, sorted (ties by the piece): under a ms, where the ranges' own permutation (made for
    // counts no list could hold) would take ~90 ms for 4096
    const size = sizeOf(puzzle), b = o.bytes('range|' + puzzle + '|' + r, 4 * size), s = new Float64Array(size);
    for (let i = 0; i < size; i++) s[i] = b.readUInt32LE(4 * i) * RANGE_PIECES + i;
    s.sort();
    a = new Uint16Array(size);
    for (let t = 0; t < size; t++) a[s[t] % RANGE_PIECES] = t;
    ranks.set(k, a);
    if (ranks.size > 4 * OPEN) ranks.delete(ranks.keys().next().value);
    return a;
  }
  // the block of 2^k pieces to hand out: out of the smallest free blocks that hold one (so small packs do not break up
  // the large ones), the first in the range's order; -1 when none is free
  function choose(given, size, k, rank) {
    const f = levels(given, size, PACK_LOG);
    for (let L = k; L < f.length; L++) {
      let best = -1, turn = Infinity;
      for (let i = 0; i < f[L].length; i++) {
        if (!f[L][i] || (L + 1 < f.length && f[L + 1][i >> 1])) continue; // free, and not part of a larger free block
        const t = rank[i << L];
        if (t < turn) { turn = t; best = i; }
      }
      if (best < 0) continue;
      // inside it, the part of 2^k pieces that comes first
      let part = -1; turn = Infinity;
      for (let i = best << (L - k); i < (best + 1) << (L - k); i++) if (rank[i << k] < turn) { turn = rank[i << k]; part = i; }
      return part << k;
    }
    return -1;
  }

  // a pack of `want` pieces (rounded down to a power of two), less only when no range has that many in a row and none is
  // left to open: { chunk: BigInt (its first piece), n } or null (nothing left).
  // Of the ranges with a block that large the OPEN most used up are drawn from: small packs finish the leftovers, large
  // ones never see them. Leftovers (a big redo leaves thousands of ranges with a piece or two) are neither read nor
  // counted as ranges in work, so they cost nothing and do not keep new ones from being opened
  const fitting = db.prepare('SELECT r, big FROM ranges INDEXED BY ranges_big WHERE puzzle = ? AND free > 0 AND big >= ? ORDER BY big, r LIMIT ' + OPEN);
  const largest = db.prepare('SELECT big FROM ranges INDEXED BY ranges_big WHERE puzzle = ? AND free > 0 ORDER BY big DESC LIMIT 1');
  function take(puzzle, want) {
    let k = Math.max(0, Math.min(PACK_LOG, Math.floor(Math.log2(Math.max(1, want)))));
    let fit = fitting.all(puzzle, k);
    // at most OPEN_STEP opened a call (4096 pieces looked up in the old tables each): the first leases after the start
    // fill the set together, none of them waits for all of it
    for (let i = 0; i < OPEN_STEP && fit.length < OPEN && open(puzzle) !== null; i++) fit = fitting.all(puzzle, k);
    if (!fit.length) {
      const m = largest.get(puzzle);
      if (!m) return null;
      k = Math.min(k, m.big); fit = fitting.all(puzzle, k);
    }
    const r = fit[o.randomInt(fit.length)].r;
    const x = load(puzzle, r), i = choose(x.given, sizeOf(puzzle), k, rankOf(puzzle, r));
    if (i < 0) throw new Error('ranges: range ' + r + ' has no block of 2^' + k + ' its row says it has');
    put(x.given, i, 1 << k, 1);
    save(puzzle, r, x);
    return { chunk: (BigInt(r) << BigInt(RANGE_LOG)) + BigInt(i), n: 1 << k };
  }

  // a piece of a range opened already (its bits are kept here, not in the old tables)
  // many changes (never a take()) with each range read and written once; inside the caller's transaction, as all here
  function batch(f) {
    if (held) return f();
    held = new Map();
    let all;
    try { const v = f(); all = held; held = null; for (const h of all.values()) save(h.puzzle, h.r, h.x); return v; } finally { held = null; }
  }
  const owns = (puzzle, chunk) => bits(puzzle, at(chunk).r).taken === 1;
  function reload(puzzle, r) {
    const x = load(puzzle, r);
    if (x) return x;
    // done, its row gone: all of its pieces were credited
    mark(puzzle, r, 'done', 0);
    const b = Math.ceil(sizeOf(puzzle) / 8), full = Buffer.alloc(b);
    put(full, 0, sizeOf(puzzle), 1);
    return { given: Buffer.from(full), done: Buffer.from(full) };
  }
  function change(puzzle, chunk, n, f) {
    const { r, i } = at(chunk);
    if (i + n > sizeOf(puzzle)) throw new Error('ranges: a pack across two ranges');
    if (!owns(puzzle, chunk)) return false;
    const x = reload(puzzle, r);
    f(x, i);
    save(puzzle, r, x);
    return true;
  }
  // each: false when the piece's range was never opened (the old tables have it)
  // n pieces from `chunk` credited
  const credit = (puzzle, chunk, n) => {
    const { r } = at(chunk);
    if (bits(puzzle, r).done) return true;
    return change(puzzle, chunk, n, (x, i) => { put(x.given, i, n, 1); put(x.done, i, n, 1); });
  };
  // n pieces not credited any more, but still handed out (a piece cut into slices, one of them to be searched again)
  const uncredit = (puzzle, chunk, n) => change(puzzle, chunk, n, (x, i) => { put(x.done, i, n, 0); });
  // n pieces free again: given back, run out, or taken back by a redo
  const giveBack = (puzzle, chunk, n) => change(puzzle, chunk, n, (x, i) => { put(x.given, i, n, 0); put(x.done, i, n, 0); });
  // n pieces never to be handed out (a find's): given, not credited
  const close = (puzzle, chunk, n) => change(puzzle, chunk, n, (x, i) => { put(x.given, i, n, 1); });

  function stats(puzzle) {
    const s = db.prepare('SELECT COUNT(*) AS working, COALESCE(SUM(free > 0), 0) AS open, COALESCE(SUM(free), 0) AS free, COALESCE(SUM(ndone), 0) AS ndone FROM ranges WHERE puzzle = ?').get(puzzle);
    let taken = 0, done = 0;
    const pop = (b) => { let c = 0; for (let i = 0; i < b.length; i++) c += ONES[b[i]]; return c; };
    for (const p of db.prepare('SELECT taken, done FROM range_pages WHERE puzzle = ?').iterate(puzzle)) { taken += pop(p.taken); done += pop(p.done); }
    return { total: Number(countOf(puzzle)), taken, done, working: s.working, open: s.open, free: s.free, pieces_done: s.ndone };
  }

  return { take, credit, uncredit, giveBack, close, owns, stats, open, batch, RANGE_PIECES, PACK_MAX: 1 << PACK_LOG };
}

module.exports = { createRanges, RANGE_PIECES, RANGE_LOG };
